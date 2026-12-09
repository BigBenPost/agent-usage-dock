import { promises as fs } from 'fs';
import type { FileState } from './collectors/lines';
import { cursorDailyRecords, CursorMatcher, parseCursorLedger, type ParsedCursorLedger } from './cursorLedger';
import { cursorLedgerFile } from './paths';
import type { CursorSyncState, StoreData } from './store';
import type { UsageRecord } from './types';

export const MAX_CURSOR_LEDGER_BYTES = 128 * 1024 * 1024;
const HOUR_MS = 3_600_000;

export interface CursorSyncOptions {
  cursorSyncEnabled?: boolean;
  cursorSyncIntervalHours?: number;
  cursorMonitorHome?: string;
  forceCursorSync?: boolean;
  rebuild?: boolean;
  now?: number;
  signal?: AbortSignal;
}

export interface CursorSyncPlan {
  root: string;
  status: 'disabled' | 'not-found' | 'ok' | 'incomplete';
  problems: string[];
  changedFiles: number;
  parsed?: ParsedCursorLedger;
  /** New cursor on a successful read; null clears a stale cursor when the file vanishes. */
  fileState?: FileState | null;
  throttled?: boolean;
  unchangedFile?: boolean;
  didSync: boolean;
  updatesAvailable?: boolean;
  checkedAt: string;
}

function lastKnownCursorMs(storeData: Pick<StoreData, 'records' | 'files' | 'cursorSync'>, ledgerPath: string): number {
  let latest = 0;
  const syncedMs = Date.parse(storeData.cursorSync?.lastSyncedAt ?? '');
  if (Number.isFinite(syncedMs)) latest = Math.max(latest, syncedMs);
  const fileMtime = storeData.files[ledgerPath]?.mtimeMs;
  if (typeof fileMtime === 'number' && Number.isFinite(fileMtime)) latest = Math.max(latest, fileMtime);
  for (const rec of Object.values(storeData.records)) {
    if (rec.source === 'cursor' && typeof rec.ts === 'number' && Number.isFinite(rec.ts)) {
      latest = Math.max(latest, rec.ts);
    }
  }
  return latest;
}

/**
 * Evaluates schedule and file-change gates and reads cursor-usage-monitor's ledger outside the store lock.
 * Strictly read-only on `usage.json`; never touches monitor's lock file.
 */
export async function prepareCursorSync(
  storeData: Pick<StoreData, 'records' | 'files' | 'sourceHealth' | 'cursorSync'>,
  options: CursorSyncOptions = {},
): Promise<CursorSyncPlan> {
  options.signal?.throwIfAborted();
  const root = cursorLedgerFile(options.cursorMonitorHome);
  const now = options.now ?? Date.now();
  const checkedAt = new Date(now).toISOString();
  const enabled = options.cursorSyncEnabled === true;
  const force = options.forceCursorSync === true;
  const rebuild = options.rebuild === true;
  const previousHealth = storeData.sourceHealth?.cursor;
  const previousSync = storeData.cursorSync;

  if (!enabled && !force) {
    try {
      const stat = await fs.stat(root);
      if (!stat.isFile()) return { root, status: 'disabled', problems: [], changedFiles: 0, didSync: false, updatesAvailable: false, checkedAt };
      const updatesAvailable = stat.mtimeMs > lastKnownCursorMs(storeData, root);
      return { root, status: 'disabled', problems: [], changedFiles: 0, didSync: false, updatesAvailable, checkedAt };
    } catch (err) {
      if (options.signal?.aborted) throw err;
      return { root, status: 'disabled', problems: [], changedFiles: 0, didSync: false, updatesAvailable: false, checkedAt };
    }
  }

  const intervalHours = options.cursorSyncIntervalHours ?? 24;
  const lastSyncedMs = Date.parse(previousSync?.lastSyncedAt ?? '');
  if (!force && !rebuild && intervalHours > 0 && Number.isFinite(lastSyncedMs)
    && previousHealth?.status === 'ok' && previousHealth.root === root) {
    const elapsed = now - lastSyncedMs;
    if (elapsed >= 0 && elapsed < intervalHours * HOUR_MS) {
      return { root, status: 'ok', problems: [], changedFiles: 0, throttled: true, didSync: false, checkedAt };
    }
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(root);
  } catch (err) {
    if (options.signal?.aborted) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { root, status: 'not-found', problems: [], changedFiles: 0, fileState: null, didSync: false, checkedAt };
    }
    const reason = code ?? (err instanceof Error ? err.message : String(err));
    return { root, status: 'incomplete', problems: [`Cursor ledger unavailable: ${root} (${reason})`], changedFiles: 0, didSync: false, checkedAt };
  }

  if (!stat.isFile()) {
    return { root, status: 'incomplete', problems: [`Cursor ledger is not a regular file: ${root}`], changedFiles: 0, didSync: false, checkedAt };
  }
  if (stat.size > MAX_CURSOR_LEDGER_BYTES) {
    return { root, status: 'incomplete', problems: [`Cursor ledger exceeds 128 MiB limit: ${root}`], changedFiles: 0, didSync: false, checkedAt };
  }

  const prevFile = storeData.files[root];
  if (!force && !rebuild && prevFile && prevFile.size === stat.size && prevFile.mtimeMs === stat.mtimeMs
    && previousHealth?.status === 'ok' && previousHealth.root === root) {
    return { root, status: 'ok', problems: [], changedFiles: 0, unchangedFile: true, didSync: false, checkedAt };
  }

  options.signal?.throwIfAborted();
  let text: string;
  try {
    text = await fs.readFile(root, 'utf8');
  } catch (err) {
    if (options.signal?.aborted) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { root, status: 'not-found', problems: [], changedFiles: 0, fileState: null, didSync: false, checkedAt };
    const reason = code ?? (err instanceof Error ? err.message : String(err));
    return { root, status: 'incomplete', problems: [`Cursor ledger could not be read: ${root} (${reason})`], changedFiles: 0, didSync: false, checkedAt };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { root, status: 'incomplete', problems: [`Cursor ledger is not valid JSON: ${root} (${err instanceof Error ? err.message : String(err)})`], changedFiles: 0, didSync: false, checkedAt };
  }

  let parsed: ParsedCursorLedger;
  try {
    parsed = parseCursorLedger(raw);
  } catch (err) {
    return { root, status: 'incomplete', problems: [`Cursor ledger is malformed: ${root} (${err instanceof Error ? err.message : String(err)})`], changedFiles: 0, didSync: false, checkedAt };
  }

  return {
    root,
    status: 'ok',
    problems: [],
    changedFiles: 1,
    parsed,
    // Leave `session` undefined so activeSessionKeys() never marks Cursor "In use".
    fileState: { size: stat.size, mtimeMs: stat.mtimeMs, offset: stat.size },
    didSync: true,
    checkedAt,
  };
}

/** Matches incoming Cursor events one-to-one against held records and applies the folded-day boundary guard. */
export function buildCursorIncomingRecords(parsed: ParsedCursorLedger, heldRecords: Record<string, UsageRecord>): UsageRecord[] {
  const matcher = new CursorMatcher(heldRecords);
  const events: UsageRecord[] = [];
  for (const rec of [...parsed.events].sort((a, b) => Number(!a.session) - Number(!b.session))) {
    const id = matcher.slot(rec);
    events.push(id === rec.id ? rec : { ...rec, id });
  }
  const daily = cursorDailyRecords(parsed.daily, events, heldRecords);
  return [...events, ...daily];
}

/** Durable fields of CursorSyncState whose change warrants persisting the store (excludes volatile lastCheckedAt). */
export function cursorSyncFacts(cs?: CursorSyncState): Record<string, unknown> | undefined {
  if (!cs) return undefined;
  return {
    lastSyncedAt: cs.lastSyncedAt,
    monitorLastFetchAt: cs.monitorLastFetchAt,
    account: cs.account,
    previousAccount: cs.previousAccount,
    accountChangedAt: cs.accountChangedAt,
    updatesAvailable: cs.updatesAvailable,
  };
}

/** Computes the next CursorSyncState under the lock from the previous state and the outcome of this sync pass. */
export function nextCursorSyncState(
  previous: CursorSyncState | undefined,
  plan: CursorSyncPlan,
  finalStatus: CursorSyncPlan['status'],
): CursorSyncState | undefined {
  if (plan.throttled) return previous;
  const next: CursorSyncState = { ...(previous ?? {}), lastCheckedAt: plan.checkedAt };
  if (plan.status === 'disabled') {
    next.updatesAvailable = Boolean(plan.updatesAvailable);
    return next;
  }
  next.updatesAvailable = false;
  if (plan.unchangedFile) return next;
  if (plan.didSync && finalStatus === 'ok') {
    next.lastSyncedAt = plan.checkedAt;
    if (plan.parsed?.lastFetchAt !== undefined) next.monitorLastFetchAt = plan.parsed.lastFetchAt;
    const incomingAccount = plan.parsed?.account;
    if (incomingAccount) {
      if (previous?.account && previous.account !== incomingAccount) {
        next.previousAccount = previous.account;
        next.accountChangedAt = plan.checkedAt;
      }
      next.account = incomingAccount;
    }
    return next;
  }
  return next;
}
