import { Dirent, promises as fs } from 'fs';
import * as path from 'path';
import { isStoreAccessError } from '../db';
import { opencodeDbOverride } from '../paths';
import { dayOfMs, describe, FileState, isCallbackError, isGone, LineScanOptions, markCallbackError, MAX_SKIPPED_SAMPLES, MAX_TIME_MS, projectName, realFirst, safeModel, UNKNOWN_MODEL } from './lines';
import { SqliteSession } from './sqlite';
import { SOURCE_LABELS, type Source, type Tokens, type UsageRecord } from '../types';
import { usageRecordProblem } from '../reconcile';

export const OPENCODE_PARSER_VERSION = 1;
export const OPENCODE_SOURCE: Source = 'opencode';

interface OpenCodeScanOptions extends LineScanOptions {
  onUnitComplete?: () => Promise<void> | void;
}

const DB_NAME = /^opencode(?:-[^/]+)?\.db$/i;

/**
 * Lists `opencode.db` and its channel databases (`opencode-*.db`) under the OpenCode data folder.
 * Symlinks are de-duplicated by real path, and `OPENCODE_DB` (when set and not `:memory:`) names one file directly.
 */
export async function listOpenCodeDatabases(home: string, problems: string[] = []): Promise<string[]> {
  const override = opencodeDbOverride();
  const candidates: string[] = [];
  if (override) {
    try {
      if ((await fs.stat(override)).isFile()) candidates.push(override);
      else problems.push(`OpenCode database is not a file: ${override}`);
    } catch (err) {
      problems.push(`cannot read OpenCode database ${override}: ${describe(err)}`);
    }
  } else {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(home, { withFileTypes: true });
    } catch (err) {
      problems.push(`cannot list OpenCode data folder ${home}: ${describe(err)}`);
      return [];
    }
    for (const entry of realFirst(entries)) {
      if (DB_NAME.test(entry.name)) candidates.push(path.join(home, entry.name));
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const file of candidates) {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) continue;
      const real = await fs.realpath(file);
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(file);
    } catch (err) {
      if (!isGone(err)) problems.push(`cannot read OpenCode database ${file}: ${describe(err)}`);
    }
  }
  return out;
}

interface OpenCodeRevision {
  key: string;
  time: number;
  size: number;
  identity?: string;
}

async function databaseRevision(file: string): Promise<OpenCodeRevision> {
  const stat = await fs.stat(file, { bigint: true });
  const home = await fs.realpath(file).catch(() => file);
  const wal = await fs.stat(home + '-wal', { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  const identity = stat.ino === 0n ? undefined : `${stat.dev}:${stat.ino}`;
  return {
    key: [identity, stat.size, stat.mtimeMs, stat.ctimeMs, wal?.ino, wal?.size, wal?.mtimeMs, wal?.ctimeMs, OPENCODE_PARSER_VERSION].join(':'),
    time: Math.max(Number(stat.mtimeMs), Number(stat.ctimeMs), wal ? Number(wal.mtimeMs) : 0, wal ? Number(wal.ctimeMs) : 0),
    size: Number(stat.size),
    ...(identity ? { identity } : {}),
  };
}

interface OpenCodeSchema { v2: boolean; v1: boolean }

async function detectSchema(session: SqliteSession, file: string): Promise<OpenCodeSchema> {
  const rows = await session.rows(file, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_message', 'session', 'message')");
  const names = new Set(rows.map(row => String(row.name)));
  return { v2: names.has('session_v2') && names.has('session_message'), v1: names.has('session') && names.has('message') };
}

interface OpenCodeRow {
  id: unknown; session_id: unknown; time_created: unknown; time_updated: unknown; data: unknown;
  title: unknown; directory: unknown; session_time_created?: unknown; fork_session_id?: unknown;
}

function v2Query(after: number): string {
  return `SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data,
                 s.title, s.directory, s.time_created AS session_time_created, s.fork_session_id
          FROM session_message AS m
          JOIN session_v2 AS s ON s.id = m.session_id
          WHERE m.type = 'assistant'
            AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)
            AND m.time_updated >= ${after}`;
}

function v1Query(after: number): string {
  return `SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data,
                 s.title, s.directory, s.time_created AS session_time_created, NULL AS fork_session_id
          FROM message AS m
          JOIN session AS s ON s.id = m.session_id
          WHERE (NOT json_valid(m.data) OR json_extract(m.data, '$.role') = 'assistant')
            AND m.time_updated >= ${after}`;
}

type TokenRead = { ok: true; tokens?: Tokens } | { ok: false; reason: string };

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isTimeMs = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME_MS;

/**
 * Maps OpenCode's `TokenUsage.Info`: input already excludes cache reads, output excludes reasoning, while the bill
 * charges output + reasoning at the output rate.
 */
export function readOpenCodeTokens(raw: unknown): TokenRead {
  if (raw === null || raw === undefined) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'tokens is not an object' };
  const tokens = raw as Record<string, unknown>;
  if (!isCount(tokens.input)) return { ok: false, reason: 'tokens.input is missing or invalid' };
  if (!isCount(tokens.output)) return { ok: false, reason: 'tokens.output is missing or invalid' };
  const reasoning = tokens.reasoning === undefined || tokens.reasoning === null ? 0 : tokens.reasoning;
  if (!isCount(reasoning)) return { ok: false, reason: 'tokens.reasoning is invalid' };
  const cache = tokens.cache;
  let cacheRead = 0;
  let cacheWrite = 0;
  if (cache !== undefined && cache !== null) {
    if (typeof cache !== 'object' || Array.isArray(cache)) return { ok: false, reason: 'tokens.cache is not an object' };
    const c = cache as Record<string, unknown>;
    if (c.read !== undefined && c.read !== null) {
      if (!isCount(c.read)) return { ok: false, reason: 'tokens.cache.read is invalid' };
      cacheRead = c.read;
    }
    if (c.write !== undefined && c.write !== null) {
      if (!isCount(c.write)) return { ok: false, reason: 'tokens.cache.write is invalid' };
      cacheWrite = c.write;
    }
  }
  if (tokens.output > Number.MAX_SAFE_INTEGER - reasoning) return { ok: false, reason: 'token total exceeds the safe integer range' };
  const mapped: Tokens = { input: tokens.input, cacheRead, cacheWrite, cacheWrite1h: 0, output: tokens.output + reasoning };
  if (mapped.input === 0 && mapped.output === 0 && mapped.cacheRead === 0 && mapped.cacheWrite === 0) return { ok: true };
  return { ok: true, tokens: mapped };
}

function providerOf(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][\w.:/@+-]{0,99}$/.test(value) && !(value in Object.prototype) ? value : undefined;
}

interface OpenCodeBuild {
  record?: UsageRecord;
  skip?: boolean;
  problem?: string;
}

/** Converts one assistant row into an accounting record. Never keeps the message text or any credential fields. */
export function openCodeRecord(row: OpenCodeRow, parserVersion = OPENCODE_PARSER_VERSION): OpenCodeBuild {
  if (typeof row.id !== 'string' || row.id.length === 0) return { problem: 'message has no valid id' };
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(row.data));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { problem: 'message data is not an object' };
    data = parsed as Record<string, unknown>;
  } catch {
    return { problem: 'message data contains invalid JSON' };
  }
  const read = readOpenCodeTokens(data.tokens);
  if (!read.ok) return { problem: read.reason };
  if (!read.tokens) return { skip: true };

  const time = (data.time && typeof data.time === 'object' ? data.time : {}) as Record<string, unknown>;
  const timestamp = typeof time.completed === 'number' && Number.isFinite(time.completed)
    ? time.completed
    : typeof time.created === 'number' && Number.isFinite(time.created)
      ? time.created
      : isTimeMs(row.time_created) ? row.time_created : undefined;
  if (timestamp === undefined) return { problem: 'message has no valid timestamp' };
  const day = dayOfMs(timestamp);
  if (!day) return { problem: 'message timestamp is out of range' };
  if (!isTimeMs(row.time_updated)) return { problem: 'message has no valid time_updated revision' };
  const revision = row.time_updated;

  const model = (data.model && typeof data.model === 'object' ? data.model : {}) as Record<string, unknown>;
  // OpenCode v1 stored modelID/providerID at the top level of message.data; v2 nests them under model.
  const rawModel = typeof model.id === 'string' && model.id
    ? model.id
    : typeof data.modelID === 'string' && data.modelID
      ? data.modelID
      : undefined;
  const provider = providerOf(model.providerID) ?? providerOf(data.providerID);
  const title = typeof row.title === 'string' && row.title ? row.title : undefined;
  const project = projectName(row.directory);
  const session = typeof row.session_id === 'string' && row.session_id ? row.session_id : undefined;

  const record: UsageRecord = {
    id: `opencode:${row.id}`,
    source: 'opencode',
    ...(provider ? { provider } : {}),
    model: safeModel(rawModel ?? UNKNOWN_MODEL),
    day,
    ts: timestamp,
    tokens: read.tokens,
    ...(session ? { session } : {}),
    ...(title ? { title } : {}),
    ...(project ? { project } : {}),
    evidence: { kind: 'database', revision, parserVersion, ...(rawModel !== undefined ? { rawModel } : {}) },
  };
  const invalid = usageRecordProblem(record, record.id);
  if (invalid) return { problem: `invalid usage record ${record.id}: ${invalid}` };
  return { record };
}

/**
 * Streams OpenCode's assistant messages into usage records. One pass per changed database; the previous maximum
 * `time_updated` is re-read (`>=`) so same-millisecond updates with a smaller id are not missed. Rebuilds, a new
 * inode and parser bumps rescan from zero. Channel databases are separate files with their own cursors.
 */
export async function scanOpenCode(
  home: string,
  files: Record<string, FileState>,
  emit: (record: UsageRecord) => void,
  problems: string[] = [],
  options: OpenCodeScanOptions = {},
): Promise<number> {
  const label: string = SOURCE_LABELS.opencode;
  const problemsBeforeList = problems.length;
  const databases = await listOpenCodeDatabases(home, problems);
  const listingClean = problems.length === problemsBeforeList;
  const session = new SqliteSession(options.signal);
  let changed = 0;
  try {
    for (const dbFile of databases) {
      options.signal?.throwIfAborted();
      try {
        const revision = await databaseRevision(dbFile);
        const before = files[dbFile];
        const sameIdent = !revision.identity || !before?.identity || before.identity === revision.identity;
        const parserMatches = before?.parserVersion === OPENCODE_PARSER_VERSION;
        if (before && sameIdent && parserMatches && before.fingerprint === revision.key && (!options.strict || before.strictRead)) {
          const skipped = skippedMessage(label, dbFile, before.skipped);
          if (skipped) problems.push(skipped);
          continue;
        }
        // Re-read from zero on strict passes (so cached non-strict skips cannot hide) and whenever prior
        // unreadable rows were recorded (so incremental polls never drop the skipped problem or miscount it).
        const full = options.strict || !before || !sameIdent || !parserMatches || (before.skipped?.count ?? 0) > 0;
        const after = full ? 0 : (isTimeMs(before.dbCursor) && before.dbCursor > 0 ? before.dbCursor : 0);
        const schema = await detectSchema(session, dbFile);
        if (!schema.v2 && !schema.v1) {
          problems.push(`OpenCode database has no supported session tables: ${dbFile}`);
          continue;
        }
        let maxUpdated = after;
        let unreadable = 0;
        const samples: { offset: number; reason: string }[] = [];
        const handleRows = async (rows: Record<string, unknown>[]): Promise<void> => {
          for (const raw of rows) {
            const row = raw as unknown as OpenCodeRow;
            const updated = isTimeMs(row.time_updated) ? row.time_updated : undefined;
            const built = openCodeRecord(row);
            if (built.problem) {
              const reason = built.problem;
              const rowLabel = typeof row.id === 'string' && row.id ? row.id : '(missing id)';
              if (options.strict) throw new Error(`Invalid OpenCode usage record ${rowLabel}: ${reason}`);
              unreadable++;
              if (samples.length < MAX_SKIPPED_SAMPLES) samples.push({ offset: updated ?? 0, reason });
              continue;
            }
            if (updated !== undefined && updated > maxUpdated) maxUpdated = updated;
            if (built.skip) continue;
            emit(built.record!);
          }
          if (options.onUnitComplete) {
            try { await options.onUnitComplete(); }
            catch (err) { throw markCallbackError(err); }
          }
        };
        const sql = schema.v2 ? v2Query(after) : v1Query(after);
        await session.stream(dbFile, sql, handleRows);
        if (options.strict && (await databaseRevision(dbFile)).key !== revision.key) {
          throw new Error('OpenCode database changed during flush');
        }

        if (unreadable > 0) {
          const skipped = skippedMessage(label, dbFile, { count: unreadable, samples });
          if (skipped) problems.push(skipped);
        }
        const next: FileState = {
          size: revision.size,
          mtimeMs: revision.time,
          offset: revision.size,
          source: 'opencode',
          ...(revision.identity ? { identity: revision.identity } : {}),
          fingerprint: revision.key,
          parserVersion: OPENCODE_PARSER_VERSION,
          dbCursor: maxUpdated,
          strictRead: options.strict === true,
          ...(unreadable > 0 ? { skipped: { count: unreadable, samples } } : {}),
        };
        if (JSON.stringify(next) !== JSON.stringify(before)) {
          files[dbFile] = next;
          changed++;
        }
      } catch (err) {
        if (options.signal?.aborted || isStoreAccessError(err) || isCallbackError(err)) throw err;
        problems.push(`cannot read OpenCode database ${dbFile}: ${err instanceof Error ? err.message : String(err)}`);
      }
      await options.onUnitComplete?.();
    }
    if (listingClean) {
      options.signal?.throwIfAborted();
      const current = new Set(databases);
      for (const [file, state] of Object.entries(files)) {
        if (state.source === 'opencode' && !current.has(file)) {
          delete files[file];
          changed++;
        }
      }
    }
  } finally {
    await session.close();
  }
  return changed;
}

function skippedMessage(label: string, file: string, skipped: FileState['skipped']): string | undefined {
  if (!skipped || skipped.count < 1) return undefined;
  const first = skipped.samples[0];
  if (!first) return undefined;
  const where = first.offset > 0
    ? `${skipped.count === 1 ? '' : 'first '}at timestamp ${first.offset}: ${first.reason}`
    : `${skipped.count === 1 ? '' : 'first: '}${first.reason}`;
  return `${label}: ${skipped.count} unreadable message${skipped.count === 1 ? '' : 's'} skipped in ${file} (${where}); later usage is still collected.`;
}
