import * as path from 'path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import {
  CutoverPendingError,
  DbHandle,
  internRecord,
  isStoreAccessError,
  loadStoreData,
  parseStoreMeta,
  readMetaMap,
  setMeta,
  SPILL_CACHE_PRAGMA_KB,
  StoreChangedError,
  StringInterner,
  withReadSnapshot,
  type StoreMeta,
  type TransactionSession,
} from './db';
import {
  bumpRecordsRev,
  deleteFileState,
  deleteRecordRow,
  hasCodexCountRows,
  lastKnownCursorMsFromDb,
  loadSourceRecords,
  loadSummaryFromDb,
  normalizeUsageRecord,
  readFilesMap,
  readMetaEpochAndRev,
  updateRecordRow,
  upsertFileState,
  upsertRecordRow,
  writeLastWriter,
  type ResidentMode,
} from './sqliteStore';
import { AntigravityMeta, scanAntigravity } from './collectors/antigravity';
import { scanOpenCode } from './collectors/opencode';
import { parseClaudeLine } from './collectors/claudeCode';
import { parseCodexLine } from './collectors/codex';
import { scanDsh } from './collectors/dsh';
import { FileState, isCallbackError, LineScanOptions, markCallbackError, scanDir } from './collectors/lines';
import { buildCursorIncomingRecords, cursorSyncFacts, nextCursorSyncState, prepareCursorSync } from './cursorSync';
import { claudeHome, claudeProjects, codexHome, codexLogRoots, dataPaths, dshHome, opencodeDbOverride, opencodeHome } from './paths';
import { aggregate, canonicalRecords, canonicalSourceRecords, preferredRecord, usageRecordProblem } from './reconcile';
import type { StoreData } from './store';
import { compareCodeUnits } from './validation';
import { promises as fs } from 'fs';
import { SCANNED_SOURCES, SOURCE_LABELS, Source, UsageRecord } from './types';

export const DEFAULT_SINK_MAX_RECORDS = 20_000;
export const DEFAULT_SINK_MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_REPORTED_REJECTIONS = 10;
const antigravityMetaVerified = new WeakMap<DbHandle, { epoch: string; recordsRev: number; updatedAt: number }>();

export interface ScanProgress {
  bytes: number;
  rows: number;
  phase: 'scan' | 'spill' | 'commit' | 'lock-wait' | 'snapshot';
  source?: Source;
}

export interface SinkBudget {
  maxRecords?: number;
  maxJsonBytes?: number;
}

/**
 * Design S bounded per-source ingestion sink.
 * Buffers folded records up to `maxRecords` or `maxJsonBytes`, then spills straight into
 * the source's open `BEGIN IMMEDIATE` transaction (no durable mid-source chunks).
 */
export class ScanSink {
  private readonly maxRecords: number;
  private readonly maxJsonBytes: number;
  private pending = new Map<string, UsageRecord>();
  private pendingBytes = 0;
  private readonly rejectedList: { id: string; reason: string }[] = [];
  private spilled = false;
  private session?: TransactionSession;
  private rebuildCleared = false;
  private accountingChanged = false;
  private anyRowChanged = false;
  private changedCount = 0;
  private readonly changedRecords = new Map<string, UsageRecord>();
  private totalPushed = 0;
  private totalBytes = 0;
  private spillCount = 0;
  private maxBufferedRecords = 0;

  constructor(
    private readonly handle: DbHandle,
    private readonly source: Source,
    private readonly planEpoch: string,
    private readonly rebuild: boolean,
    private readonly rebuildFileKeys: readonly string[],
    private readonly options: {
      budget?: SinkBudget;
      signal?: AbortSignal;
      onProgress?: (p: ScanProgress) => void;
      onInvalidate?: () => void;
      /** Runs before the first write session opens (daily snapshot); must never run while a session holds the mutex. */
      ensureBackup?: () => Promise<void>;
    } = {},
  ) {
    this.maxRecords = options.budget?.maxRecords ?? DEFAULT_SINK_MAX_RECORDS;
    this.maxJsonBytes = options.budget?.maxJsonBytes ?? DEFAULT_SINK_MAX_JSON_BYTES;
  }

  get rejected(): readonly { id: string; reason: string }[] { return this.rejectedList; }
  get hasSpilled(): boolean { return this.spilled; }
  get spills(): number { return this.spillCount; }
  get peakBufferedRecords(): number { return this.maxBufferedRecords; }
  get pushedCount(): number { return this.totalPushed; }
  get pushedBytes(): number { return this.totalBytes; }
  get hasPendingData(): boolean { return this.pending.size > 0 || this.rejectedList.length > 0 || this.spilled; }
  get changed(): number { return this.changedCount; }
  get didAccountingChange(): boolean { return this.accountingChanged; }
  get didAnyRowChange(): boolean { return this.anyRowChanged; }
  get committedRecords(): ReadonlyMap<string, UsageRecord> { return this.changedRecords; }
  get activeSession(): TransactionSession | undefined { return this.session; }

  push(raw: UsageRecord): void {
    const rec = normalizeUsageRecord(raw);
    const problem = usageRecordProblem(rec, rec?.id);
    if (problem) {
      this.rejectedList.push({ id: typeof rec?.id === 'string' ? rec.id : '', reason: problem });
      return;
    }
    this.totalPushed++;
    const size = JSON.stringify(rec).length;
    this.totalBytes += size;

    const prior = this.pending.get(rec.id);
    if (prior) {
      const next = preferredRecord(prior, rec);
      if (next !== prior) {
        this.pendingBytes += JSON.stringify(next).length - JSON.stringify(prior).length;
        this.pending.set(rec.id, next);
      }
    } else {
      this.pending.set(rec.id, rec);
      this.pendingBytes += size;
    }
    if (this.pending.size > this.maxBufferedRecords) this.maxBufferedRecords = this.pending.size;
  }

  private async ensureSession(forSpill: boolean): Promise<TransactionSession> {
    if (this.session) {
      if (forSpill) this.session.setCacheSize(SPILL_CACHE_PRAGMA_KB);
      return this.session;
    }
    // The daily snapshot publishes through `handle.withWriteTransaction`, so it must run before this
    // session takes the handle's mutex; doing it after BEGIN would wait on our own mutex forever.
    await this.options.ensureBackup?.();
    const session = await this.handle.beginWriteSession({
      signal: this.options.signal,
      cacheSizeKb: forSpill ? SPILL_CACHE_PRAGMA_KB : undefined,
      onWaitProgress: (_elapsedMs) => this.options.onProgress?.({ bytes: this.totalBytes, rows: this.totalPushed, phase: 'lock-wait', source: this.source }),
      onInvalidate: this.options.onInvalidate,
    });
    try {
      const state = readMetaEpochAndRev(session.db);
      if (state.migrationState === 'pending') throw new CutoverPendingError(this.handle.file);
      if (state.epoch !== this.planEpoch) throw new StoreChangedError(this.handle.file);
      this.session = session;
      if (this.rebuild && !this.rebuildCleared) {
        for (const key of this.rebuildFileKeys) deleteFileState(session.db, key);
        this.rebuildCleared = true;
      }
      return session;
    } catch (err) {
      session.release();
      throw err;
    }
  }

  private flushPendingInto(db: DatabaseSyncType, trackResident: boolean): void {
    if (!this.pending.size) return;
    const ids = [...this.pending.keys()].sort(compareCodeUnits);
    for (const id of ids) {
      const rec = this.pending.get(id)!;
      const res = upsertRecordRow(db, rec);
      if (res.changed) {
        this.anyRowChanged = true;
        if (trackResident) this.changedRecords.set(id, res.stored);
        if (res.accountingChanged) {
          this.accountingChanged = true;
          this.changedCount++;
        }
      }
    }
    this.pending.clear();
    this.pendingBytes = 0;
  }

  /** Called at unit boundaries (one finished file, conversation DB, DSH session, or Cursor import). */
  async maybeSpill(): Promise<void> {
    this.options.signal?.throwIfAborted();
    if (this.pending.size < this.maxRecords && this.pendingBytes < this.maxJsonBytes) return;
    try {
      const session = await this.ensureSession(true);
      this.spilled = true;
      this.spillCount++;
      this.flushPendingInto(session.db, false);
      this.options.onProgress?.({ bytes: this.totalBytes, rows: this.totalPushed, phase: 'spill', source: this.source });
    } catch (err) {
      throw markCallbackError(err);
    }
  }

  /** Opens (if not already spilled) the source transaction and flushes remaining buffered records. */
  async finishRecords(trackResident: boolean): Promise<TransactionSession> {
    this.options.signal?.throwIfAborted();
    const session = await this.ensureSession(this.spilled);
    this.flushPendingInto(session.db, trackResident && !this.spilled);
    return session;
  }

  release(): void {
    const s = this.session;
    this.session = undefined;
    s?.release();
  }
}

export interface RefreshV4Options extends LineScanOptions {
  source?: Source | 'all';
  antigravityEnabled?: boolean;
  dshHome?: string;
  dshEnabled?: boolean;
  claudeHome?: string;
  claudeEnabled?: boolean;
  codexHome?: string;
  codexEnabled?: boolean;
  opencodeHome?: string;
  opencodeEnabled?: boolean;
  cursorSyncEnabled?: boolean;
  cursorSyncIntervalHours?: number;
  cursorMonitorHome?: string;
  forceCursorSync?: boolean;
  now?: number;
  sinkBudget?: SinkBudget;
  /**
   * Resident memory mode:
   * - `'summary'` (editor worker): projects `days`/`sessions` without keeping raw records in V8 heap.
   * - `true` (default): keeps full `StoreData` including `records` in memory.
   * - `false` (CLI `flush`): holds no resident store in memory.
   */
  resident?: boolean | 'summary';
  onProgress?: (p: ScanProgress) => void;
  onBeforeRebuild?: () => Promise<string | undefined>;
  onBeforeFirstWrite?: (nowMs: number) => Promise<void>;
  /** Initial snapshot of resident store data when `resident: true`. */
  residentData?: StoreData;
  /** Epoch/records_rev the resident cache was loaded at, so external writers can trigger a reload. */
  residentEpoch?: string;
  residentRecordsRev?: number;
  onResidentUpdate?: (data: StoreData, recordCount: number, recordsRev: number, epoch: string, meta?: StoreMeta) => void;
  onInvalidate?: () => void;
}

export interface RefreshV4Result {
  changed: number;
  files: number;
  problems: string[];
  sources: { source: Source; status: 'disabled' | 'not-found' | 'ok' | 'incomplete' }[];
  backup?: string;
  writtenSources: Source[];
  spilled: boolean;
  recordsRev: number;
  snapshotRev: number;
  epoch: string;
  attemptedAt: string;
}

function sourceFileKeys(
  files: Record<string, FileState>,
  source: Source,
  roots: readonly string[],
  exactFiles: readonly string[] = [],
): string[] {
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const prefixes = roots.map(r => {
    const resolved = fold(path.resolve(r));
    return resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
  });
  const exactSet = new Set([...exactFiles, ...(source === 'cursor' ? roots : [])].map(r => fold(path.resolve(r))));
  const keys: string[] = [];
  for (const [key, state] of Object.entries(files)) {
    if (state.source !== undefined) {
      if (state.source === source) keys.push(key);
      continue;
    }
    const fk = fold(path.resolve(key));
    if (exactSet.has(fk)) {
      keys.push(key);
      continue;
    }
    if (source !== 'cursor' && prefixes.some(p => fk.startsWith(p))) {
      keys.push(key);
    }
  }
  return keys;
}

function sameSourceHealth(
  prev: NonNullable<StoreData['sourceHealth']>[Source] | undefined,
  next: { root: string; status: 'disabled' | 'not-found' | 'ok' | 'incomplete'; problems: string[] },
): boolean {
  if (!prev) return false;
  return prev.root === next.root && prev.status === next.status
    && JSON.stringify(prev.problems) === JSON.stringify(next.problems);
}

const MAX_STORE_CHANGE_RETRIES = 3;

function reportRejectedList(rejected: readonly { id: string; reason: string }[], source: Source, problems: string[]): boolean {
  if (!rejected.length) return false;
  for (const { id, reason } of rejected.slice(0, MAX_REPORTED_REJECTIONS)) {
    problems.push(`Rejected usage record ${id} (${source}): ${reason}`);
  }
  if (rejected.length > MAX_REPORTED_REJECTIONS) {
    problems.push(`and ${rejected.length - MAX_REPORTED_REJECTIONS} more rejected usage records (${source})`);
  }
  return true;
}

/**
 * Design S per-source ingestion over a single SQLite (WAL) working store.
 * Each source runs its own transaction unit (`D11`). Unchanged sources open zero write transactions.
 * A failure or DSH `S3(b)` conflict rolls back only that source and never blocks the others.
 */
export async function refreshUsageV4(
  handle: DbHandle,
  configured?: string,
  rebuild = false,
  options: RefreshV4Options = {},
): Promise<RefreshV4Result> {
  const residentMode: ResidentMode = options.resident === 'summary' ? 'summary' : options.resident === false ? 'none' : 'full';
  const resident = residentMode !== 'none';
  const trackFullResident = residentMode === 'full';
  const selected = options.source ?? 'antigravity';
  const paths = dataPaths(configured);
  const dsh = dshHome(options.dshHome);
  const claude = claudeHome(options.claudeHome);
  const codex = codexHome(options.codexHome);
  const nowMs = options.now ?? Date.now();
  const stamp = new Date(nowMs).toISOString();

  let backup: string | undefined;
  let preBackupAttempted = false;
  let dailyBackupDone = false;
  const dailyBackupProblems: string[] = [];

  for (let attempt = 0; attempt < MAX_STORE_CHANGE_RETRIES; attempt++) {
    try {
      const result = await runPass();
      return result;
    } catch (err) {
      if (err instanceof StoreChangedError && attempt + 1 < MAX_STORE_CHANGE_RETRIES) {
        options.onInvalidate?.();
        continue;
      }
      throw err;
    }
  }
  throw new StoreChangedError(handle.file, 'Repeated concurrent epoch changes during scan.');

  async function runPass(): Promise<RefreshV4Result> {
    if (rebuild && !preBackupAttempted) {
      preBackupAttempted = true;
      backup = await options.onBeforeRebuild?.();
    }

    const plan = withReadSnapshot(handle.db, () => {
      const meta = parseStoreMeta(readMetaMap(handle.db));
      const allFiles = readFilesMap(handle.db);
      return { meta, allFiles };
    });

    if (plan.meta.migration?.state === 'pending') {
      throw new CutoverPendingError(handle.file);
    }

    const planEpoch = plan.meta.epoch;
    const residentBaseEpoch = options.residentEpoch ?? plan.meta.epoch;
    const residentBaseRev = options.residentRecordsRev ?? plan.meta.recordsRev;
    let ownRevBumps = 0;
    const allProblems: string[] = [];
    const sourceStatuses: RefreshV4Result['sources'] = [];
    const writtenSources: Source[] = [];
    let totalChanged = 0;
    let totalFiles = 0;
    let anySpilled = false;
    let anyWrite = false;
    const residentRecordPatches = new Map<string, UsageRecord>();
    const residentRecordDeletes: string[] = [];

    const ensureDailyBackup = async (): Promise<void> => {
      if (dailyBackupDone || !options.onBeforeFirstWrite) return;
      dailyBackupDone = true;
      try {
        await options.onBeforeFirstWrite(nowMs);
      } catch (err) {
        dailyBackupProblems.push(`Daily backup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    const recordSourceFailure = async (source: Source, root: string, sourceProblems: string[]): Promise<void> => {
      await handle.withWriteTransaction(db => {
        const liveMeta = parseStoreMeta(readMetaMap(db));
        const liveSourceHealth = { ...(liveMeta.sourceHealth ?? {}) };
        const prevSrcH = liveSourceHealth[source];
        const effectiveRoot = root || prevSrcH?.root || '';
        liveSourceHealth[source] = {
          root: effectiveRoot,
          status: 'incomplete',
          attemptedAt: stamp,
          succeededAt: prevSrcH?.root === effectiveRoot ? prevSrcH.succeededAt : undefined,
          problems: sourceProblems,
        };
        setMeta(db, 'sourceHealth', liveSourceHealth);
        const allSrcProblems = [...new Set([...dailyBackupProblems, ...Object.values(liveSourceHealth).flatMap(h => h.problems), ...handle.locationWarnings])];
        setMeta(db, 'health', { root: paths.home, attemptedAt: stamp, succeededAt: liveMeta.health?.succeededAt, problems: allSrcProblems });
        writeLastWriter(db);
      }, { onInvalidate: options.onInvalidate });
    };

    const sourcesToRun: Source[] = [];
    for (const src of SCANNED_SOURCES) {
      if (selected === 'all' || selected === src) sourcesToRun.push(src);
    }
    if (selected === 'all' || selected === 'cursor') sourcesToRun.push('cursor');

    for (const source of sourcesToRun) {
      options.signal?.throwIfAborted();
      const ocOverride = source === 'opencode' ? opencodeDbOverride() : undefined;
      const sourceRoots = source === 'antigravity'
        ? [paths.brain, paths.conversations]
        : source === 'dsh'
          ? [path.join(dsh, 'sessions')]
          : source === 'claude'
            ? [claudeProjects(claude)]
            : source === 'codex'
              ? codexLogRoots(codex)
              : source === 'opencode'
                ? [opencodeHome(options.opencodeHome)]
                : [];
      const exactSourceFiles = source === 'opencode' && ocOverride ? [ocOverride] : [];

      const existingKeys = source === 'cursor'
        ? []
        : sourceFileKeys(plan.allFiles, source, sourceRoots, exactSourceFiles);
      const beforeFiles: Record<string, FileState> = {};
      for (const k of existingKeys) beforeFiles[k] = JSON.parse(JSON.stringify(plan.allFiles[k])) as FileState;
      const workingFiles: Record<string, FileState> = rebuild ? {} : JSON.parse(JSON.stringify(beforeFiles)) as Record<string, FileState>;

      const sink = new ScanSink(handle, source, planEpoch, rebuild, existingKeys, {
        budget: options.sinkBudget,
        signal: options.signal,
        onProgress: options.onProgress,
        onInvalidate: options.onInvalidate,
        ensureBackup: ensureDailyBackup,
      });

      let problems: string[] = [];
      let changedFiles = 0;
      let status: 'disabled' | 'not-found' | 'ok' | 'incomplete' = 'ok';
      let root = '';
      let antigravityMeta: { sessions: Map<string, AntigravityMeta>; updatedAt: number } | undefined;
      const antigravityForks = new Map<string, number>();
      let cursorPlan: Awaited<ReturnType<typeof prepareCursorSync>> | undefined;

      const reportScanProgress = (): void => {
        options.onProgress?.({ bytes: sink.pushedBytes, rows: sink.pushedCount, phase: 'scan', source });
      };

      try {
        if (source === 'cursor') {
          const cursorStoreView = withReadSnapshot(handle.db, () => {
            const meta = parseStoreMeta(readMetaMap(handle.db));
            return {
              files: readFilesMap(handle.db),
              sourceHealth: meta.sourceHealth,
              cursorSync: meta.cursorSync,
              records: {} as Record<string, UsageRecord>,
            };
          });
          const cursorOpts = {
            cursorSyncEnabled: options.cursorSyncEnabled,
            cursorSyncIntervalHours: options.cursorSyncIntervalHours,
            cursorMonitorHome: options.cursorMonitorHome,
            forceCursorSync: options.forceCursorSync,
            rebuild,
            now: nowMs,
            signal: options.signal,
          };
          if (!cursorOpts.cursorSyncEnabled && !cursorOpts.forceCursorSync) {
            cursorPlan = await prepareCursorSync(cursorStoreView, cursorOpts);
            if (cursorPlan.status === 'disabled') {
              try {
                const st = await fs.stat(cursorPlan.root);
                if (st.isFile()) {
                  const syncedMs = Date.parse(cursorStoreView.cursorSync?.lastSyncedAt ?? '');
                  const synced = Number.isFinite(syncedMs) ? syncedMs : 0;
                  cursorPlan.updatesAvailable = st.mtimeMs > synced && st.mtimeMs > lastKnownCursorMsFromDb(handle.db);
                }
              } catch { /* absent */ }
            }
          } else {
            cursorPlan = await prepareCursorSync(cursorStoreView, cursorOpts);
          }
          root = cursorPlan.root;
          status = cursorPlan.status;
          problems = [...cursorPlan.problems];
          changedFiles = cursorPlan.changedFiles;
          if (cursorPlan.fileState && status === 'ok') workingFiles[root] = cursorPlan.fileState;
          else if (cursorPlan.fileState === null) delete workingFiles[root];
          // Include cursor's file key for before/after diff
          if (plan.allFiles[root]) beforeFiles[root] = plan.allFiles[root];
        } else {
          const enabled = source === 'antigravity' ? options.antigravityEnabled
            : source === 'dsh' ? options.dshEnabled
              : source === 'claude' ? options.claudeEnabled
                : source === 'opencode' ? options.opencodeEnabled
                  : options.codexEnabled;
          const required = source === 'antigravity'
            ? (selected === 'antigravity' || !!(configured || process.env.ANTIGRAVITY_HOME))
            : source === 'dsh'
              ? (selected === 'dsh' || !!(options.dshHome || process.env.DSH_HOME))
              : source === 'claude'
                ? (selected === 'claude' || !!(options.claudeHome || process.env.CLAUDE_CONFIG_DIR))
                : source === 'opencode'
                  ? (selected === 'opencode' || !!(options.opencodeHome || process.env.OPENCODE_DATA_DIR || process.env.OPENCODE_DB))
                  : (selected === 'codex' || !!(options.codexHome || process.env.CODEX_HOME));
          root = source === 'antigravity' ? paths.home : source === 'dsh' ? dsh : source === 'claude' ? claude : source === 'opencode' ? (ocOverride ? path.dirname(ocOverride) : opencodeHome(options.opencodeHome)) : codex;

          if (enabled === false) {
            status = 'disabled';
          } else {
            let isDir = false;
            if (ocOverride) {
              // OPENCODE_DB names one file directly; let scanOpenCode validate it even when opencodeHome is absent.
              isDir = true;
            } else {
              try { isDir = (await fs.stat(root)).isDirectory(); }
              catch (err) {
                if (options.signal?.aborted) throw err;
                if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !required) {
                  status = 'not-found';
                } else {
                  const reason = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
                  problems.push(`${SOURCE_LABELS[source]} data directory unavailable: ${root} (${reason})`);
                  status = 'incomplete';
                }
              }
            }
            if (isDir) {
              if (source === 'antigravity') {
                const identityFiles = { ...plan.allFiles };
                try {
                  changedFiles = await scanAntigravity(
                    paths.brain,
                    paths.db,
                    workingFiles,
                    rec => { sink.push(rec); },
                    problems,
                    paths.conversations,
                    {
                      ...options,
                      identityFiles,
                      onMetadata: (sessions, updatedAt) => { antigravityMeta = { sessions, updatedAt }; },
                      onForkCutoff: (sid, through) => {
                        const prev = antigravityForks.get(sid);
                        if (prev === undefined || through > prev) antigravityForks.set(sid, through);
                      },
                      onChunkComplete: () => sink.maybeSpill(),
                      onUnitComplete: async () => { await sink.maybeSpill(); reportScanProgress(); },
                    },
                  );
                } catch (err) {
                  if (options.signal?.aborted || isStoreAccessError(err) || isCallbackError(err)) throw err;
                  problems.push(err instanceof Error ? err.message : String(err));
                }
                await sink.maybeSpill();
              } else if (source === 'dsh') {
                const dshResult = await scanDsh(dsh, workingFiles, options.signal, undefined, {
                  onRecord: rec => sink.push(rec),
                  onUnitComplete: async () => { await sink.maybeSpill(); reportScanProgress(); },
                });
                problems.push(...dshResult.problems);
                changedFiles = dshResult.changedFiles;
                await sink.maybeSpill();
              } else if (source === 'opencode') {
                changedFiles = await scanOpenCode(opencodeHome(options.opencodeHome), workingFiles, rec => sink.push(rec), problems, {
                  ...options,
                  onUnitComplete: async () => { await sink.maybeSpill(); reportScanProgress(); },
                });
                await sink.maybeSpill();
              } else {
                const roots = source === 'claude' ? [claudeProjects(claude)] : codexLogRoots(codex);
                const parse = source === 'claude' ? parseClaudeLine : parseCodexLine;
                for (const scanRoot of roots) {
                  changedFiles += await scanDir(scanRoot, workingFiles, (line, state) => {
                    const rec = parse(line, state);
                    if (!rec) return;
                    sink.push(rec);
                  }, problems, {
                    ...options,
                    label: SOURCE_LABELS[source],
                    onChunkComplete: () => sink.maybeSpill(),
                    onFileComplete: async () => { await sink.maybeSpill(); reportScanProgress(); },
                  });
                }
                await sink.maybeSpill();
              }
              options.onProgress?.({ bytes: sink.pushedBytes, rows: sink.pushedCount, phase: 'scan', source });
              status = problems.length ? 'incomplete' : 'ok';
            }
          }
        }

        if (reportRejectedList(sink.rejected, source, problems)) status = 'incomplete';

        // Compute file cursor delta
        const allCursorKeys = new Set([...Object.keys(beforeFiles), ...Object.keys(workingFiles)]);
        let cursorDelta = false;
        if (rebuild && existingKeys.length > 0) cursorDelta = true;
        else {
          for (const key of allCursorKeys) {
            if (JSON.stringify(beforeFiles[key]) !== JSON.stringify(workingFiles[key])) {
              cursorDelta = true;
              break;
            }
          }
        }

        const prevHealth = plan.meta.sourceHealth?.[source];
        const skipHealthUpdate = source === 'cursor' && cursorPlan?.throttled;
        const healthChanged = !skipHealthUpdate && !sameSourceHealth(prevHealth, { root, status, problems });
        const hasCursorSyncWork = source === 'cursor' && !!cursorPlan && (
          cursorPlan.didSync ||
          JSON.stringify(cursorSyncFacts(plan.meta.cursorSync)) !== JSON.stringify(cursorSyncFacts(nextCursorSyncState(plan.meta.cursorSync, cursorPlan, status)))
        );
        // Unchanged Antigravity polls must not open a write transaction just because metadata exists:
        // check read-only whether any carrier is still older than the metadata revision.
        const toAntigravityMeta = antigravityMeta;
        const metaCarriersNeedWrite = (() => {
          if (!toAntigravityMeta || toAntigravityMeta.sessions.size === 0) return false;
          if (source !== 'antigravity') return false;
          if (!rebuild && !sink.hasPendingData) {
            if (plan.meta.antigravityMetaAppliedAt === toAntigravityMeta.updatedAt) return false;
            const cached = antigravityMetaVerified.get(handle);
            if (cached && cached.epoch === planEpoch && cached.recordsRev === plan.meta.recordsRev && cached.updatedAt === toAntigravityMeta.updatedAt) {
              return false;
            }
          }
          const needs = withReadSnapshot(handle.db, () => {
            const stmt = handle.db.prepare(
              "SELECT session, MAX(COALESCE(CAST(json_extract(evidence, '$.antigravityMetadataAt') AS INTEGER), -1)) AS max_at FROM records WHERE id >= ? AND id < ? AND session IS NOT NULL AND session != '' GROUP BY session",
            );
            for (const row of stmt.iterate('antigravity:', 'antigravity;')) {
              const sid = String(row.session);
              if (!toAntigravityMeta.sessions.has(sid)) continue;
              if (Number(row.max_at ?? -1) < toAntigravityMeta.updatedAt) return true;
            }
            return false;
          });
          if (!needs && !rebuild && !sink.hasPendingData) {
            antigravityMetaVerified.set(handle, { epoch: planEpoch, recordsRev: plan.meta.recordsRev, updatedAt: toAntigravityMeta.updatedAt });
          }
          return needs;
        })();

        // S10: Short-circuit no-op sources — open NO write transaction at all!
        if (!rebuild && !sink.hasPendingData && !cursorDelta && !healthChanged && !hasCursorSyncWork && !metaCarriersNeedWrite && antigravityForks.size === 0) {
          sourceStatuses.push({ source, status });
          allProblems.push(...problems);
          totalFiles += changedFiles;
          continue;
        }

        const session = await sink.finishRecords(trackFullResident);
        try {
          const db = session.db;
          let srcAccountingChanged = sink.didAccountingChange;
          let srcChangedCount = sink.changed;
          let srcDataWritten = sink.hasSpilled || srcAccountingChanged || sink.didAnyRowChange;
          const srcResidentPatches = new Map<string, UsageRecord>();
          const srcResidentDeletes: string[] = [];

          // Prune steps inherited from a parent conversation before applying metadata carriers.
          if (source === 'antigravity' && antigravityForks.size > 0) {
            const rangeStmt = db.prepare('SELECT id FROM records WHERE id >= ? AND id < ?');
            for (const [sid, through] of antigravityForks) {
              const prefix = `antigravity:${sid}:`;
              const upper = `antigravity:${sid};`;
              for (const row of rangeStmt.iterate(prefix, upper)) {
                const id = String(row.id);
                const suffix = id.slice(prefix.length);
                if (!/^\d+$/.test(suffix)) continue;
                const step = Number(suffix);
                if (Number.isSafeInteger(step) && step <= through) {
                  deleteRecordRow(db, id);
                  srcAccountingChanged = true;
                  srcDataWritten = true;
                  if (trackFullResident && !sink.hasSpilled) srcResidentDeletes.push(id);
                }
              }
            }
          }

          // Antigravity metadata carriers: apply once over antigravity: rows with deterministic tie-break
          if (source === 'antigravity' && antigravityMeta) {
            const agyRows = loadSourceRecords(db, 'antigravity');
            const carriers = new Map<string, UsageRecord>();
            for (const rec of Object.values(agyRows)) {
              if (!rec.session || !antigravityMeta.sessions.has(rec.session)) continue;
              const prior = carriers.get(rec.session);
              const recAt = rec.evidence?.antigravityMetadataAt ?? -1;
              const priorAt = prior?.evidence?.antigravityMetadataAt ?? -1;
              if (!prior || recAt > priorAt || (recAt === priorAt && compareCodeUnits(rec.id, prior.id) < 0)) {
                carriers.set(rec.session, rec);
              }
            }
            for (const [sid, rec] of carriers) {
              if ((rec.evidence?.antigravityMetadataAt ?? -1) >= antigravityMeta.updatedAt) continue;
              const meta = antigravityMeta.sessions.get(sid)!;
              const updated: UsageRecord = {
                ...rec,
                title: meta.title,
                project: meta.project,
                evidence: { kind: 'transcript', revision: 0, parserVersion: 3, ...rec.evidence, antigravityMetadataAt: antigravityMeta.updatedAt },
              };
              const res = upsertRecordRow(db, updated);
              if (res.changed) {
                srcDataWritten = true;
                if (trackFullResident && !sink.hasSpilled) srcResidentPatches.set(updated.id, res.stored);
                if (res.accountingChanged) { srcAccountingChanged = true; srcChangedCount++; }
              }
            }
          }

          // Cursor import finalization: read held cursor: rows once, run single matcher + daily guard
          if (source === 'cursor' && cursorPlan?.didSync && cursorPlan.parsed) {
            const heldCursor = loadSourceRecords(db, 'cursor');
            const incoming = buildCursorIncomingRecords(cursorPlan.parsed, heldCursor);
            for (const rawRec of incoming) {
              const rec = normalizeUsageRecord(rawRec);
              const problem = usageRecordProblem(rec, rec?.id);
              if (problem) {
                problems.push(`Rejected usage record ${rec?.id ?? ''} (cursor): ${problem}`);
                status = 'incomplete';
                continue;
              }
              const res = upsertRecordRow(db, rec);
              if (res.changed) {
                srcDataWritten = true;
                if (trackFullResident && !sink.hasSpilled) srcResidentPatches.set(rec.id, res.stored);
                if (res.accountingChanged) { srcAccountingChanged = true; srcChangedCount++; }
              }
            }
          }

          // Scoped alias reconciliation for codex / dsh
          if ((source === 'codex' || source === 'dsh') && (srcDataWritten || rebuild)) {
            if (source === 'dsh' || hasCodexCountRows(db)) {
              const srcRows = loadSourceRecords(db, source);
              const reconciled = canonicalSourceRecords(source, srcRows);
              for (const delId of reconciled.removedIds) {
                deleteRecordRow(db, delId);
                srcAccountingChanged = true;
                srcDataWritten = true;
                if (trackFullResident && !sink.hasSpilled) srcResidentDeletes.push(delId);
              }
              for (const updId of reconciled.updatedIds) {
                const rec = reconciled.kept[updId];
                updateRecordRow(db, rec);
                srcDataWritten = true;
                if (trackFullResident && !sink.hasSpilled) srcResidentPatches.set(updId, rec);
              }
              if (source === 'codex' && reconciled.problems.length) {
                problems.push(...reconciled.problems);
                status = 'incomplete';
              }
            }
          }

          // Check if anything actually changed when only antigravityMeta triggered opening the txn
          const liveFiles = cursorDelta || rebuild ? readFilesMap(db) : {};
          let filesWritten = false;
          if (rebuild || cursorDelta) {
            const cursorKeysToApply = new Set([...Object.keys(beforeFiles), ...Object.keys(workingFiles)]);
            for (const key of cursorKeysToApply) {
              if (rebuild || JSON.stringify(liveFiles[key]) === JSON.stringify(beforeFiles[key])) {
                if (workingFiles[key]) {
                  if (upsertFileState(db, key, workingFiles[key])) {
                    filesWritten = true;
                  }
                } else {
                  if (deleteFileState(db, key)) {
                    filesWritten = true;
                  }
                }
              }
            }
          }

          const liveMeta = parseStoreMeta(readMetaMap(db));
          const liveSourceHealth = { ...(liveMeta.sourceHealth ?? {}) };
          let metaChanged = false;
          if (!skipHealthUpdate) {
            const prevSrcH = liveSourceHealth[source];
            const succeededAt = source === 'cursor' && cursorPlan?.unchangedFile
              ? prevSrcH?.succeededAt
              : status === 'ok' ? stamp : prevSrcH?.root === root ? prevSrcH.succeededAt : undefined;
            const nextSrcH = { root, status, attemptedAt: stamp, succeededAt, problems };
            if (!sameSourceHealth(prevSrcH, nextSrcH) || !prevSrcH) {
              liveSourceHealth[source] = nextSrcH;
              setMeta(db, 'sourceHealth', liveSourceHealth);
              metaChanged = true;
            }
          }
          if (source === 'cursor' && cursorPlan) {
            const nextSync = nextCursorSyncState(liveMeta.cursorSync, cursorPlan, status);
            if (JSON.stringify(nextSync) !== JSON.stringify(liveMeta.cursorSync)) {
              setMeta(db, 'cursorSync', nextSync);
              metaChanged = true;
            }
          }

          if (srcDataWritten || filesWritten || metaChanged || srcAccountingChanged) {
            if (source === 'antigravity') {
              if (antigravityMeta) {
                if (liveMeta.antigravityMetaAppliedAt !== antigravityMeta.updatedAt) {
                  setMeta(db, 'antigravity_meta_applied_at', antigravityMeta.updatedAt);
                }
              } else if (srcDataWritten && liveMeta.antigravityMetaAppliedAt !== undefined) {
                setMeta(db, 'antigravity_meta_applied_at', undefined);
              }
            }
            if (srcAccountingChanged) {
              bumpRecordsRev(db);
              ownRevBumps++;
            }
            const allSrcProblems = [...new Set([...dailyBackupProblems, ...Object.values(liveSourceHealth).flatMap(h => h.problems), ...handle.locationWarnings])];
            setMeta(db, 'health', {
              root: paths.home,
              attemptedAt: stamp,
              succeededAt: allSrcProblems.length ? liveMeta.health?.succeededAt : stamp,
              problems: allSrcProblems,
            });
            writeLastWriter(db);
            session.commit();
            anyWrite = true;
            writtenSources.push(source);
            if (sink.hasSpilled) anySpilled = true;
            if (trackFullResident && !sink.hasSpilled) {
              for (const [id, rec] of sink.committedRecords) residentRecordPatches.set(id, rec);
              for (const delId of srcResidentDeletes) {
                residentRecordPatches.delete(delId);
                residentRecordDeletes.push(delId);
              }
              for (const [id, rec] of srcResidentPatches) residentRecordPatches.set(id, rec);
            }
            totalChanged += srcChangedCount;
            options.onProgress?.({ bytes: sink.pushedBytes, rows: sink.pushedCount, phase: 'commit', source });
          } else {
            session.rollback({ invalidate: false });
          }
        } catch (err) {
          session.rollback();
          throw err;
        } finally {
          sink.release();
        }
      } catch (err) {
        // D11: isolate any single-source non-cancellation failure to that source's transaction and health.
        sink.release();
        if (options.signal?.aborted || isStoreAccessError(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        status = 'incomplete';
        problems.push(message);
        await recordSourceFailure(source, root, problems);
      } finally {
        sink.release();
      }

      sourceStatuses.push({ source, status });
      allProblems.push(...problems);
      totalFiles += changedFiles;
    }

    // Only write meta.health on an otherwise no-op pass when a daily backup problem needs surfacing.
    if (!anyWrite && dailyBackupProblems.length > 0) {
      await handle.withWriteTransaction(db => {
        const liveMeta = parseStoreMeta(readMetaMap(db));
        const allSrcProblems = [...new Set([...dailyBackupProblems, ...Object.values(liveMeta.sourceHealth ?? {}).flatMap(h => h.problems), ...handle.locationWarnings])];
        setMeta(db, 'health', {
          root: paths.home,
          attemptedAt: stamp,
          succeededAt: allSrcProblems.length ? liveMeta.health?.succeededAt : stamp,
          problems: allSrcProblems,
        });
        writeLastWriter(db);
      }, { onInvalidate: options.onInvalidate });
    }

    const preexistingDrift = plan.meta.epoch !== residentBaseEpoch || plan.meta.recordsRev !== residentBaseRev;
    const needFilesSnapshot = resident && Boolean(options.onResidentUpdate) && !anySpilled && Boolean(options.residentData) && !preexistingDrift;
    const { finalMeta, filesNow } = withReadSnapshot(handle.db, () => ({
      finalMeta: parseStoreMeta(readMetaMap(handle.db)),
      filesNow: needFilesSnapshot ? readFilesMap(handle.db) : undefined,
    }));
    if (resident && options.onResidentUpdate) {
      const revDrifted = finalMeta.epoch !== residentBaseEpoch || finalMeta.recordsRev !== residentBaseRev + ownRevBumps;
      if (anySpilled || !options.residentData || preexistingDrift || revDrifted) {
        // Spilled passes keep no record diff, and another writer (another window or the CLI) moved
        // epoch/records_rev, so rebuild the resident cache from SQLite instead of patching it.
        const reloaded = residentMode === 'summary' ? loadSummaryFromDb(handle.db) : loadStoreData(handle.db);
        options.onResidentUpdate(reloaded.data, reloaded.recordCount, reloaded.meta.recordsRev, reloaded.meta.epoch, reloaded.meta);
      } else {
        const base = options.residentData;
        const snapshotFiles = filesNow!;
        const metaFacts = (src: {
          health?: StoreData['health'];
          sourceHealth?: StoreData['sourceHealth'];
          cursorSync?: StoreData['cursorSync'];
          firstDay?: string;
          hiddenSessions?: string[];
          legacy?: StoreData['legacy'];
          deviceId?: string;
          importedDevices?: StoreData['importedDevices'];
        }): string => JSON.stringify({
          health: src.health,
          sourceHealth: src.sourceHealth,
          cursorSync: src.cursorSync,
          firstDay: src.firstDay,
          hiddenSessions: src.hiddenSessions,
          legacy: src.legacy,
          deviceId: src.deviceId,
          importedDevices: src.importedDevices,
        });
        // `meta.firstDay` is optional while StoreData.firstDay is derived from the records; treat the
        // derived value as equal so an unchanged poll does not look like an external meta change.
        const finalFactsSource = { ...finalMeta, firstDay: finalMeta.firstDay ?? base.firstDay };
        const externallyChanged = metaFacts(finalFactsSource) !== metaFacts(base) || JSON.stringify(snapshotFiles) !== JSON.stringify(base.files);
        if (anyWrite || externallyChanged) {
          if (residentMode === 'summary') {
            const reloaded = loadSummaryFromDb(handle.db);
            options.onResidentUpdate(reloaded.data, reloaded.recordCount, reloaded.meta.recordsRev, reloaded.meta.epoch, reloaded.meta);
          } else {
            const records = base.records;
            if (anyWrite) {
              const interner = new StringInterner();
              for (const delId of residentRecordDeletes) delete records[delId];
              for (const [id, rec] of residentRecordPatches) {
                records[id] = internRecord(structuredClone(rec), interner);
              }
            }
            const codexProblems: string[] = [];
            const canonical = anyWrite ? canonicalRecords(records, codexProblems) : records;
            const totals = anyWrite ? aggregate(canonical, finalMeta.legacy, finalMeta.hiddenSessions, true) : undefined;
            const firstDay = totals ? (totals.firstDay ?? finalMeta.firstDay) : (finalMeta.firstDay ?? base.firstDay);
            const problems = anyWrite ? codexProblems : (base.codexProblems ?? []);
            const updated: StoreData = {
              version: 3,
              records: canonical,
              days: totals ? totals.days : base.days,
              sessions: totals ? totals.sessions : base.sessions,
              files: snapshotFiles,
              ...(finalMeta.legacy ? { legacy: finalMeta.legacy } : {}),
              ...(finalMeta.hiddenSessions ? { hiddenSessions: finalMeta.hiddenSessions } : {}),
              ...(finalMeta.health ? { health: finalMeta.health } : {}),
              ...(finalMeta.sourceHealth ? { sourceHealth: finalMeta.sourceHealth } : {}),
              ...(finalMeta.cursorSync ? { cursorSync: finalMeta.cursorSync } : {}),
              ...(problems.length ? { codexProblems: problems } : {}),
              ...(firstDay ? { firstDay } : {}),
              ...(finalMeta.deviceId ? { deviceId: finalMeta.deviceId } : {}),
              ...(finalMeta.importedDevices ? { importedDevices: finalMeta.importedDevices } : {}),
            };
            options.onResidentUpdate(updated, Object.keys(canonical).length, finalMeta.recordsRev, finalMeta.epoch, finalMeta);
          }
        }
      }
    }

    return {
      changed: totalChanged,
      files: totalFiles,
      problems: [...dailyBackupProblems, ...allProblems],
      sources: sourceStatuses,
      backup,
      writtenSources,
      spilled: anySpilled,
      recordsRev: finalMeta.recordsRev,
      snapshotRev: finalMeta.snapshotRev,
      epoch: finalMeta.epoch,
      attemptedAt: stamp,
    };
  }
}
