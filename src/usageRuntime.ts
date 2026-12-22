import * as os from 'os';
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { ProjectedFileState } from './collectors/lines';
import type { Config } from './config';
import type { ScanProgress } from './ingest';
import type { StoreData } from './store';
import type { ExportScope } from './exportScope';
import type { refreshUsage } from './scan';

/** Slim UI facts only: request ledger, full legacy baseline, and non-UI file cursor metadata stay in the worker (A28). */
export type UsageSnapshot = Omit<StoreData, 'records' | 'files' | 'legacy'> & {
  files: Record<string, ProjectedFileState>;
  legacyHistory: boolean;
};

export type RefreshResult = Awaited<ReturnType<typeof refreshUsage>>;

export interface ExportBackupSummary {
  path: string;
  deviceId?: string;
  recordCount: number;
  scope?: ExportScope;
}

export interface ImportBackupSummary {
  added: number;
  beforeRecords: number;
  afterRecords: number;
  sourceDeviceId?: string;
  sameDevice: boolean;
  exportScope?: ExportScope;
}

export interface FullRuntimeReply {
  unchanged?: false;
  data: UsageSnapshot;
  result?: RefreshResult;
  recovered?: string[];
  damageNotice?: string;
  pruneError?: string;
  recordCount?: number;
  recordsRev?: number;
  exportBackup?: ExportBackupSummary;
  importBackup?: ImportBackupSummary;
}

export interface UnchangedRuntimeReply {
  unchanged: true;
  health?: StoreData['health'];
  sourceHealth?: StoreData['sourceHealth'];
  cursorSync?: StoreData['cursorSync'];
  result?: RefreshResult;
  recovered?: string[];
  damageNotice?: string;
  pruneError?: string;
  recordCount?: number;
  recordsRev?: number;
  exportBackup?: ExportBackupSummary;
  importBackup?: ImportBackupSummary;
}

export type RuntimeReply = FullRuntimeReply | UnchangedRuntimeReply;

export function projectFiles(files: Record<string, { session?: string; source?: 'claude' | 'codex' | 'opencode'; mtimeMs: number }>): Record<string, ProjectedFileState> {
  const out: Record<string, ProjectedFileState> = {};
  for (const [filePath, state] of Object.entries(files)) {
    const projected: ProjectedFileState = { mtimeMs: state.mtimeMs };
    if (state.session !== undefined) projected.session = state.session;
    if (state.source !== undefined) projected.source = state.source;
    out[filePath] = projected;
  }
  return out;
}

export const MIN_WORKER_HEAP_MB = 1536;
export const MAX_WORKER_HEAP_MB = 4096;
export const DEFAULT_STALL_TIMEOUT_MS = 120_000;
export const OOM_HELD_MESSAGE = 'Refresh Now retries once with a higher limit; cli.js export shows what is stored';

export type OomState = 'ok' | 'backoff' | 'held';

export function computeWorkerHeapMb(recordsHint = 0): number {
  const liveNeedMB = 0.43 * (Math.max(0, recordsHint) / 1000);
  const target = Math.round(512 + 2.5 * liveNeedMB);
  return Math.max(MIN_WORKER_HEAP_MB, Math.min(MAX_WORKER_HEAP_MB, target));
}

export function manualRetryHeapMb(baseHeapMb: number): number {
  const totalMb = Math.floor((0.4 * os.totalmem()) / (1024 * 1024));
  const cap = Math.max(MIN_WORKER_HEAP_MB, Math.min(MAX_WORKER_HEAP_MB, totalMb));
  return Math.min(cap, Math.round(baseHeapMb * 1.5));
}

export interface UsageRuntimeOptions {
  workerPath?: string;
  stallTimeoutMs?: number;
  recordsHint?: number;
  onRecordsHint?: (count: number) => void;
  now?: () => number;
  /** Test seam for spawning a custom worker or injecting OOM/stall behavior. */
  createWorker?: (workerPath: string, resourceLimits: { maxOldGenerationSizeMb: number }) => Worker;
}

interface PendingEntry {
  resolve: (reply: RuntimeReply) => void;
  reject: (error: Error) => void;
  manual: boolean;
  onProgress?: (p: ScanProgress) => void;
}

/** A persistent worker owns loading, reconciliation, serialization and ledger I/O. */
export class UsageRuntime {
  private worker?: Worker;
  private nextId = 0;
  private disposed = false;
  private pending = new Map<number, PendingEntry>();
  private stallTimer?: NodeJS.Timeout;
  private recordsHint: number;
  private oomCount = 0;
  private oomState: OomState = 'ok';
  private oomBackoffUntil = 0;
  private stallCount = 0;
  private stallBackoffUntil = 0;
  private readonly stallTimeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly options: UsageRuntimeOptions = {}) {
    this.recordsHint = options.recordsHint ?? 0;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  get containmentState(): { state: OomState; oomCount: number; backoffUntil: number; stallCount: number; stallBackoffUntil: number; recordsHint: number; heapLimitMb: number } {
    return {
      state: this.oomState,
      oomCount: this.oomCount,
      backoffUntil: this.oomBackoffUntil,
      stallCount: this.stallCount,
      stallBackoffUntil: this.stallBackoffUntil,
      recordsHint: this.recordsHint,
      heapLimitMb: computeWorkerHeapMb(this.recordsHint),
    };
  }

  /** Re-arms automatic polling after a configuration change. */
  resetBackoff(): void {
    this.oomState = 'ok';
    this.oomCount = 0;
    this.oomBackoffUntil = 0;
    this.stallCount = 0;
    this.stallBackoffUntil = 0;
  }

  load(options?: { manual?: boolean }): Promise<RuntimeReply> {
    return this.request({ type: 'load' }, Boolean(options?.manual));
  }

  refresh(cfg: Config, rebuild = false, forceCursorSync = false, options?: { manual?: boolean; onProgress?: (p: ScanProgress) => void }): Promise<RuntimeReply> {
    // VS Code configuration objects can contain Proxy wrappers that fail worker_threads structured cloning.
    return this.request(
      { type: 'refresh', cfg: JSON.parse(JSON.stringify(cfg)) as Config, rebuild, forceCursorSync },
      Boolean(options?.manual || rebuild),
      options?.onProgress,
    );
  }

  /** Writes a validated portable `.db.gz` (full or filtered by `scope`) to a user-chosen path without touching the store's snapshots. */
  exportBackup(targetPath: string, scope?: ExportScope): Promise<RuntimeReply> {
    return this.request({ type: 'exportBackup', targetPath, ...(scope ? { scope } : {}) }, true);
  }

  /** Merges another device's backup into the store and returns the fresh snapshot plus provenance counts. */
  importBackup(sourcePath: string): Promise<RuntimeReply> {
    return this.request({ type: 'importBackup', sourcePath }, true);
  }

  cancel(id?: number): void {
    this.worker?.postMessage({ type: 'cancel', id });
  }

  private clearStallTimer(): void {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = undefined;
    }
  }

  private armStallTimer(): void {
    this.clearStallTimer();
    if (this.stallTimeoutMs <= 0 || this.pending.size === 0) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined;
      if (this.pending.size === 0) return;
      this.stallCount++;
      this.stallBackoffUntil = this.now() + Math.min(30_000 * 2 ** (this.stallCount - 1), 600_000);
      const stalled = new Error(`Usage worker stalled with no progress for ${Math.round(this.stallTimeoutMs / 1000)}s`);
      const worker = this.worker;
      this.worker = undefined;
      let first = true;
      for (const p of this.pending.values()) {
        p.reject(first ? stalled : new Error('Usage worker restarted after stall'));
        first = false;
      }
      this.pending.clear();
      void worker?.terminate();
    }, this.stallTimeoutMs);
    this.stallTimer.unref?.();
  }

  private recordOom(): void {
    this.oomCount++;
    if (this.oomCount >= 3) {
      this.oomState = 'held';
      this.oomBackoffUntil = Infinity;
    } else {
      this.oomState = 'backoff';
      this.oomBackoffUntil = this.now() + Math.min(60_000 * 2 ** this.oomCount, 3_600_000);
    }
  }

  private request(message: object, manual: boolean, onProgress?: (p: ScanProgress) => void): Promise<RuntimeReply> {
    if (this.disposed) return Promise.reject(new Error('Usage worker disposed'));
    const now = this.now();
    if (!manual) {
      if (this.oomState === 'held') {
        return Promise.reject(new Error(OOM_HELD_MESSAGE));
      }
      if (this.oomState === 'backoff' && now < this.oomBackoffUntil) {
        return Promise.reject(new Error(`Usage worker paused after out-of-memory error; retrying in ${Math.ceil((this.oomBackoffUntil - now) / 1000)}s`));
      }
      if (now < this.stallBackoffUntil) {
        return Promise.reject(new Error(`Usage worker paused after stall; retrying in ${Math.ceil((this.stallBackoffUntil - now) / 1000)}s`));
      }
    }

    const baseHeap = computeWorkerHeapMb(this.recordsHint);
    const heapMb = manual && (this.oomState === 'held' || this.oomState === 'backoff')
      ? manualRetryHeapMb(baseHeap)
      : baseHeap;

    const worker = this.worker ??= this.start(heapMb);
    worker.ref();
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const entry: PendingEntry = { resolve, reject, manual, onProgress };
      this.pending.set(id, entry);
      if (!this.stallTimer) this.armStallTimer();
      worker.postMessage({ ...message, id });
    });
  }

  private start(maxOldGenerationSizeMb: number): Worker {
    const workerPath = this.options.workerPath ?? path.join(__dirname, 'usageWorker.js');
    const limits = { maxOldGenerationSizeMb };
    const worker = this.options.createWorker
      ? this.options.createWorker(workerPath, limits)
      : new Worker(workerPath, { resourceLimits: limits });
    worker.on('message', (message: { id: number; progress?: ScanProgress; error?: string; reply?: RuntimeReply }) => {
      if (this.worker !== worker) return;
      const entry = this.pending.get(message.id);
      if (message.progress) {
        if (this.pending.size > 0) this.armStallTimer();
        entry?.onProgress?.(message.progress);
        return;
      }
      if (!entry) return;
      this.pending.delete(message.id);
      if (this.pending.size > 0) {
        this.armStallTimer();
      } else {
        this.clearStallTimer();
        worker.unref();
      }
      if (message.error) {
        entry.reject(new Error(message.error));
      } else if (message.reply) {
        // Successful data reply resets OOM and stall counters.
        this.oomState = 'ok';
        this.oomCount = 0;
        this.oomBackoffUntil = 0;
        this.stallCount = 0;
        this.stallBackoffUntil = 0;
        if (typeof message.reply.recordCount === 'number' && Number.isSafeInteger(message.reply.recordCount) && message.reply.recordCount >= 0) {
          this.recordsHint = message.reply.recordCount;
          this.options.onRecordsHint?.(this.recordsHint);
        }
        entry.resolve(message.reply);
      }
    });
    const failed = (error: Error, isOom: boolean) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.clearStallTimer();
      if (!this.disposed && (isOom || this.pending.size > 0)) {
        if (isOom) this.recordOom();
      }
      const outError = isOom && this.oomState === 'held' ? new Error(OOM_HELD_MESSAGE) : error;
      for (const entry of this.pending.values()) {
        entry.reject(outError);
      }
      this.pending.clear();
    };
    worker.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      const isOom = code === 'ERR_WORKER_OUT_OF_MEMORY' || /out of memory/i.test(err.message);
      failed(err, isOom);
    });
    worker.on('exit', code => {
      if (this.worker !== worker) return;
      failed(new Error('Usage worker exited: ' + code), false);
    });
    return worker;
  }

  dispose(): void {
    this.disposed = true;
    this.clearStallTimer();
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Usage worker disposed'));
    }
    this.pending.clear();
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    // Let an in-progress transaction finish or abort cooperatively so its lock is released.
    worker.postMessage({ type: 'dispose' });
    const timer = setTimeout(() => void worker.terminate(), 5000);
    timer.unref();
    worker.once('exit', () => clearTimeout(timer));
    worker.unref();
  }
}
