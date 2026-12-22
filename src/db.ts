import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';
import { execFile } from 'child_process';
import { existsSync, promises as fs, readFileSync, statSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import { aggregate, canonicalRecords, canonicalSourceRecords, usageRecordProblem, type LegacyBaseline } from './reconcile';
import type { CursorSyncState, ImportedDeviceRecord, StoreData } from './store';
import type { UsageRecord } from './types';
import { isDay, isLegacy, isObject, isTime } from './validation';
import { isExportScope, normalizeExportScope, type ExportScope } from './exportScope';
import { privateDirectory, syncDir } from './privateFiles';
import type { FileState } from './collectors/lines';

declare const __DOCK_BUNDLE_VERSION__: string | undefined;

function resolveAppVersion(): string {
  if (typeof __DOCK_BUNDLE_VERSION__ === 'string' && __DOCK_BUNDLE_VERSION__) {
    return __DOCK_BUNDLE_VERSION__;
  }
  let dir = __dirname;
  for (let i = 0; i < 4; i++) {
    const candidate = path.join(dir, 'package.json');
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown };
        if (typeof parsed.version === 'string' && /^\d+\.\d+\.\d+/.test(parsed.version)) {
          return parsed.version;
        }
      } catch {
        // continue searching upward
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '1.5.2';
}

/** Encodes `major.minor.patch` as a 32-bit SQLite `PRAGMA user_version` integer (`major*1e6 + minor*1e3 + patch`). */
export function encodeAppVersion(version: string): number {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) throw new Error(`Invalid semantic version for SQLite user_version: ${JSON.stringify(version)}`);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (minor >= 1000 || patch >= 1000) {
    throw new Error(`Version component out of range for user_version encoding: ${version}`);
  }
  return major * 1_000_000 + minor * 1_000 + patch;
}

/** Returns the `major.minor` compatibility series integer (patch upgrades/downgrades stay compatible). */
export function schemaSeries(userVersion: number): number {
  return Math.floor(userVersion / 1000);
}

const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const isDeviceId = (value: unknown): value is string => typeof value === 'string' && DEVICE_ID.test(value);

/** `<sanitized short hostname>-<8 hex chars>`; a safe file-name component and a stable identity once persisted. */
export function generateDeviceId(hostname: string = os.hostname()): string {
  const host = hostname.toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 31)
    .replace(/-+$/g, '');
  return `${host || 'device'}-${randomBytes(4).toString('hex')}`;
}

/** Returns the persisted device id, generating one only when `meta.device_id` is missing or malformed. */
export function ensureDeviceId(db: DatabaseSyncType): string {
  const current = parseMetaJson<unknown>(readMetaMap(db).get('device_id'));
  if (isDeviceId(current)) return current;
  const generated = generateDeviceId();
  setMeta(db, 'device_id', generated);
  return generated;
}

export const APP_ID = 1096041777;
export const APP_VERSION = resolveAppVersion();
/** Normalized 16-column 3NF SQLite layout version; independent of `package.json` minor/patch releases. */
export const SCHEMA_VERSION = 1_005_000;
export const MIN_COMPATIBLE_SCHEMA_VERSION = 1_005_000;

export const RECORD_COLUMNS = [
  'id', 'source', 'day', 'model', 'provider', 'session', 'title', 'project',
  'ts', 'requests', 'input', 'cache_read', 'cache_write', 'cache_write_1h', 'output', 'evidence',
] as const;

export const RECORD_SELECT_COLS = RECORD_COLUMNS.join(', ');

export const CREATE_RECORDS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  day TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT,
  session TEXT,
  title TEXT,
  project TEXT,
  ts INTEGER,
  requests INTEGER,
  input INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  evidence TEXT
)`;

export function recordToRowParams(rec: UsageRecord): SQLInputValue[] {
  return [
    rec.id,
    rec.source,
    rec.day,
    rec.model,
    rec.provider ?? null,
    rec.session ?? null,
    rec.title ?? null,
    rec.project ?? null,
    rec.ts ?? null,
    rec.requests ?? null,
    rec.tokens.input,
    rec.tokens.cacheRead,
    rec.tokens.cacheWrite,
    rec.tokens.cacheWrite1h,
    rec.tokens.output,
    rec.evidence !== undefined ? JSON.stringify(rec.evidence) : null,
  ];
}

export type DecodedRow =
  | { ok: true; record: UsageRecord }
  | { ok: false; reason: string };

/**
 * Reconstructs a `UsageRecord` from the 16 normalized `RECORD_COLUMNS` values without coercing
 * native SQLite types, so `usageRecordProblem()` catches any non-STRICT column type corruption.
 */
export function rowValuesToRecord(vals: readonly unknown[]): DecodedRow {
  let evidence: UsageRecord['evidence'] | undefined;
  const rawEvidence = vals[15];
  if (rawEvidence !== null && rawEvidence !== undefined) {
    if (typeof rawEvidence !== 'string') return { ok: false, reason: 'evidence is not text' };
    try { evidence = JSON.parse(rawEvidence) as UsageRecord['evidence']; }
    catch { return { ok: false, reason: 'contains invalid evidence JSON' }; }
  }
  const rec: Record<string, unknown> = {
    id: vals[0],
    source: vals[1],
    day: vals[2],
    model: vals[3],
    tokens: {
      input: vals[10],
      cacheRead: vals[11],
      cacheWrite: vals[12],
      cacheWrite1h: vals[13],
      output: vals[14],
    },
  };
  if (vals[4] !== null && vals[4] !== undefined) rec.provider = vals[4];
  if (vals[5] !== null && vals[5] !== undefined) rec.session = vals[5];
  if (vals[6] !== null && vals[6] !== undefined) rec.title = vals[6];
  if (vals[7] !== null && vals[7] !== undefined) rec.project = vals[7];
  if (vals[8] !== null && vals[8] !== undefined) rec.ts = vals[8];
  if (vals[9] !== null && vals[9] !== undefined) rec.requests = vals[9];
  if (evidence !== undefined) rec.evidence = evidence;
  return { ok: true, record: rec as unknown as UsageRecord };
}

export function rowObjectToValues(row: Record<string, unknown>): unknown[] {
  return [
    row.id, row.source, row.day, row.model, row.provider, row.session, row.title, row.project,
    row.ts, row.requests, row.input, row.cache_read, row.cache_write, row.cache_write_1h, row.output, row.evidence,
  ];
}

export function rowObjectToRecord(row: Record<string, unknown>): DecodedRow {
  return rowValuesToRecord(rowObjectToValues(row));
}

/** Iterates rows of a prepared statement as positional value arrays when supported, avoiding per-row JS object allocation. */
export function* iterateRowsAsArrays(stmt: ReturnType<DatabaseSyncType['prepare']>, ...params: SQLInputValue[]): IterableIterator<unknown[]> {
  if (typeof stmt.setReturnArrays === 'function') {
    stmt.setReturnArrays(true);
    try {
      for (const row of stmt.iterate(...params)) {
        yield row as unknown as unknown[];
      }
    } finally {
      stmt.setReturnArrays(false);
    }
    return;
  }
  for (const row of stmt.iterate(...params)) {
    yield rowObjectToValues(row);
  }
}

/** True when `userVersion` belongs to the supported schema range for this build. */
export function isCompatibleSchemaVersion(userVersion: number): boolean {
  return Number.isSafeInteger(userVersion) && userVersion >= MIN_COMPATIBLE_SCHEMA_VERSION && userVersion <= SCHEMA_VERSION;
}
export const PAGE_SIZE = 4096;
export const JOURNAL_SIZE_LIMIT = 67_108_864; // 64 MiB
export const BUSY_TIMEOUT_MS = 250;
export const RETRY_BUDGET_MS = 90_000;
export const SPILL_CACHE_PRAGMA_KB = -65536; // 64 MiB
export const DEFAULT_CACHE_PRAGMA_KB = -2000; // 2 MiB
export const TOMBSTONE_PAYLOAD = JSON.stringify({ version: 4, migratedTo: 'usage.db' });

/** Builds the legacy `usage-v3.json` tombstone payload pointing old builds at the SQLite store. */
export function tombstonePayloadFor(dbFile: string, legacyDir: string): string {
  if (path.resolve(path.dirname(dbFile)) === path.resolve(legacyDir)) {
    return JSON.stringify({ version: 4, migratedTo: path.basename(dbFile) });
  }
  const defaultTarget = path.join(os.homedir(), '.agent-usage-dock', 'usage.db');
  if (path.resolve(dbFile) === path.resolve(defaultTarget)) {
    return JSON.stringify({ version: 4, migratedTo: '~/.agent-usage-dock/usage.db' });
  }
  return JSON.stringify({ version: 4, migratedTo: dbFile });
}

export const SOURCE_TABLES = ['records', 'files', 'meta'] as const;

export type NodeSqliteModule = { DatabaseSync: typeof DatabaseSyncType };
export type SqliteLoader = () => NodeSqliteModule;

let sqliteLoaderOverride: SqliteLoader | undefined;
let sqliteVersionOverride: string | undefined;
let warningSuppressed = false;

/** Test-only hook to simulate missing `node:sqlite` or older embedded SQLite versions deterministically. */
export function _setSqliteTestHooks(hooks: { loader?: SqliteLoader; version?: string } | undefined): void {
  sqliteLoaderOverride = hooks?.loader;
  sqliteVersionOverride = hooks?.version;
}

/** Suppresses Node's `ExperimentalWarning` for `node:sqlite` without hiding other warnings or real errors. */
export function suppressSqliteExperimentalWarning(): void {
  if (warningSuppressed) return;
  warningSuppressed = true;
  const original = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const text = typeof warning === 'string' ? warning : warning?.message ?? '';
    const type = typeof warning === 'object' && warning ? warning.name : (typeof args[0] === 'string' ? args[0] : (args[0] as { type?: string } | undefined)?.type);
    if ((type === 'ExperimentalWarning' || /ExperimentalWarning/.test(text)) && /SQLite/i.test(text)) return;
    return (original as (...a: unknown[]) => void)(warning, ...args);
  }) as typeof process.emitWarning;
}

/** Lazy loader so `cli.js` stays Node-18 parseable and prints a clean error before touching `node:sqlite`. */
export function loadNodeSqlite(): NodeSqliteModule {
  try {
    if (sqliteLoaderOverride) return sqliteLoaderOverride();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:sqlite') as NodeSqliteModule;
    if (!mod?.DatabaseSync) throw new Error('DatabaseSync missing from node:sqlite');
    return mod;
  } catch (err) {
    throw new StorageUnavailableError(storageUnavailableMessage('cli', undefined, process.versions.node), undefined, err);
  }
}

/** SQLite's Windows VFS still enforces MAX_PATH; the extended-length form lets nested stores and import scratch files open. */
export function sqliteOpenPath(file: string): string {
  if (file === ':memory:' || process.platform !== 'win32') return file;
  return path.toNamespacedPath(file);
}

export function probeNodeSqlite(): { available: true; sqliteVersion: string; mod: NodeSqliteModule } | { available: false; error: string } {
  try {
    const mod = loadNodeSqlite();
    const sqliteVersion = getEmbeddedSqliteVersion(mod);
    return { available: true, sqliteVersion, mod };
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function getEmbeddedSqliteVersion(mod?: NodeSqliteModule): string {
  if (sqliteVersionOverride !== undefined) return sqliteVersionOverride;
  const sqlite = mod ?? loadNodeSqlite();
  const db = new sqlite.DatabaseSync(':memory:');
  try {
    const row = db.prepare('SELECT sqlite_version() AS v').get() as { v?: unknown } | undefined;
    return typeof row?.v === 'string' ? row.v : '';
  } finally {
    db.close();
  }
}

function parseVersion(version: string): [number, number, number] | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

const cmpVersion = (a: [number, number, number], b: [number, number, number]): number =>
  (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);

/**
 * SQLite 3.7.0–3.51.2 carry a WAL-reset race across concurrent processes.
 * Safe floors: >= 3.51.3, OR backports 3.50.7 <= v < 3.51.0, OR 3.44.6 <= v < 3.45.0.
 */
export function walResetSafe(version: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  if (cmpVersion(v, [3, 51, 3]) >= 0) return true;
  if (cmpVersion(v, [3, 50, 7]) >= 0 && cmpVersion(v, [3, 51, 0]) < 0) return true;
  if (cmpVersion(v, [3, 44, 6]) >= 0 && cmpVersion(v, [3, 45, 0]) < 0) return true;
  return false;
}

export function storageUnavailableMessage(surface: 'editor' | 'cli', foundSqlite: string | undefined, nodeVersion = process.versions.node): string {
  const found = foundSqlite ? `SQLite ${foundSqlite}` : 'no node:sqlite support';
  if (surface === 'editor') {
    return `Storage unavailable: this runtime bundles ${found} (Node ${nodeVersion}), which lacks the SQLite 3.51.3+ WAL fix required by agent-usage-dock v1.5.0. Please update your editor (e.g. VS Code 1.123+ / Cursor 3.10+) or roll back to agent-usage-dock v1.4.1.`;
  }
  return `Storage unavailable: this runtime bundles ${found} (Node ${nodeVersion}), which lacks the SQLite 3.51.3+ WAL fix required by agent-usage-dock v1.5.0. Please upgrade Node (22.22.3+ or 24.15.0+) or roll back to agent-usage-dock v1.4.1.`;
}

export class StorageUnavailableError extends Error {
  constructor(message: string, readonly sqliteVersion?: string, cause?: unknown) {
    super(message);
    this.name = 'StorageUnavailableError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export class StoreReplacedError extends Error {
  constructor(readonly file: string) {
    super(`Store file ${file} was replaced while open; refusing to write to the old handle.`);
    this.name = 'StoreReplacedError';
  }
}

export class StoreChangedError extends Error {
  constructor(readonly file: string, message = 'Store epoch changed concurrently; restart scan.') {
    super(`${file}: ${message}`);
    this.name = 'StoreChangedError';
  }
}

export class CutoverPendingError extends Error {
  constructor(readonly file: string) {
    super(`${file}: v3-to-v4 migration cutover is still pending; complete cutover before writing.`);
    this.name = 'CutoverPendingError';
  }
}

export class StoreBusyError extends Error {
  constructor(readonly file: string, message = 'Store is busy in another process.') {
    super(`${file}: ${message}`);
    this.name = 'StoreBusyError';
  }
}

export class ForeignDatabaseError extends Error {
  constructor(readonly file: string, reason: string) {
    super(`${file}: ${reason}`);
    this.name = 'ForeignDatabaseError';
  }
}

export class CorruptDatabaseError extends Error {
  constructor(readonly file: string, reason: string, readonly physical: boolean) {
    super(`${file}: ${reason}`);
    this.name = 'CorruptDatabaseError';
  }
}

/** Store-integrity, concurrency, or SQLite failures that must abort/retry a pass rather than become source problems. */
export function isStoreAccessError(err: unknown): boolean {
  if (err instanceof StoreChangedError || err instanceof StoreBusyError || err instanceof CutoverPendingError
    || err instanceof CorruptDatabaseError || err instanceof StoreReplacedError) return true;
  const e = err as { code?: unknown; errcode?: unknown } | undefined;
  if (!e || typeof e !== 'object') return false;
  if (typeof e.code === 'string' && (e.code.startsWith('SQLITE_') || e.code === 'ERR_SQLITE_ERROR')) return true;
  if (typeof e.errcode === 'number') return true;
  return false;
}

export function assertWriteRuntime(surface: 'editor' | 'cli' = 'cli'): { mod: NodeSqliteModule; sqliteVersion: string } {
  const mod = loadNodeSqlite();
  const sqliteVersion = getEmbeddedSqliteVersion(mod);
  if (!walResetSafe(sqliteVersion)) {
    throw new StorageUnavailableError(storageUnavailableMessage(surface, sqliteVersion), sqliteVersion);
  }
  return { mod, sqliteVersion };
}

export type DbClassification =
  | { kind: 'uninitialized' }
  | { kind: 'working'; journalMode: string; lastWriterHost?: string }
  | { kind: 'upgradeable-v150'; journalMode: string; lastWriterHost?: string }
  | { kind: 'newer-version'; userVersion: number }
  | { kind: 'older-version'; userVersion: number }
  | { kind: 'older-or-incomplete'; userVersion: number; reason: string }
  | { kind: 'foreign'; reason: string }
  | { kind: 'corrupt-physical'; reason: string };

export function isSqliteBusyError(err: unknown): boolean {
  const e = err as { errcode?: number; code?: string; message?: string } | undefined;
  if (!e) return false;
  if (e.errcode === 5 || e.errcode === 6) return true; // SQLITE_BUSY / SQLITE_LOCKED
  if (e.code === 'SQLITE_BUSY' || e.code === 'SQLITE_LOCKED') return true;
  const msg = e.message ?? '';
  return /\b(?:database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED)\b/i.test(msg);
}

export function isPhysicalCorruptError(err: unknown): boolean {
  const e = err as { errcode?: number; code?: string; message?: string } | undefined;
  if (!e) return false;
  if (e.errcode === 11 || e.errcode === 26) return true; // SQLITE_CORRUPT / SQLITE_NOTADB
  if (e.code === 'SQLITE_CORRUPT' || e.code === 'SQLITE_NOTADB') return true;
  const msg = e.message ?? '';
  return /\b(?:file is not a database|database disk image is malformed|SQLITE_NOTADB|SQLITE_CORRUPT)\b/i.test(msg);
}

/** Reads bytes 18–19 of the SQLite header: [1,1] = rollback journal (portable), [2,2] = WAL. */
export async function readJournalHeaderBytes(file: string): Promise<[number, number] | undefined> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, 'r');
    const buf = Buffer.alloc(20);
    const { bytesRead } = await handle.read(buf, 0, 20, 0);
    if (bytesRead < 20) return undefined;
    if (buf.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') return undefined;
    return [buf[18], buf[19]];
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Read-only classification before issuing any write-capable pragma. */
export async function classifyDatabase(file: string, mod?: NodeSqliteModule): Promise<DbClassification> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'uninitialized' };
    throw err;
  }
  if (!stat.isFile()) return { kind: 'foreign', reason: 'store path is not a regular file' };
  if (stat.size === 0) return { kind: 'uninitialized' };

  // Check SQLite magic header first so obvious garbage is classified as physical damage without opening WAL sidecars.
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, 'r');
    const magic = Buffer.alloc(16);
    const { bytesRead } = await handle.read(magic, 0, 16, 0);
    if (bytesRead < 16 || magic.toString('utf8') !== 'SQLite format 3\0') {
      return { kind: 'corrupt-physical', reason: 'file header is not a valid SQLite database' };
    }
  } finally {
    await handle?.close().catch(() => undefined);
  }

  const sqlite = mod ?? loadNodeSqlite();
  let db: DatabaseSyncType | undefined;
  try {
    db = new sqlite.DatabaseSync(sqliteOpenPath(file), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    const appId = Number((db.prepare('PRAGMA application_id').get() as { application_id?: unknown } | undefined)?.application_id ?? 0);
    const userVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
    const journalMode = String((db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined)?.journal_mode ?? '').toLowerCase();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
      .map(r => String(r.name));

    if (appId === 0 && userVersion === 0 && tables.length === 0) {
      return { kind: 'uninitialized' };
    }
    if (appId !== APP_ID) {
      return { kind: 'foreign', reason: `unexpected application_id (${appId}); refusing to touch foreign SQLite database` };
    }
    if (userVersion > SCHEMA_VERSION) {
      return { kind: 'newer-version', userVersion };
    }
    if (userVersion > 0 && userVersion < MIN_COMPATIBLE_SCHEMA_VERSION) {
      return { kind: 'older-version', userVersion };
    }
    if (!tables.includes('meta') || !tables.includes('records') || !tables.includes('files')) {
      return { kind: 'older-or-incomplete', userVersion, reason: 'store is missing required tables' };
    }
    if (!isCompatibleSchemaVersion(userVersion)) {
      return { kind: 'older-or-incomplete', userVersion, reason: `incomplete store schema version ${userVersion} (expected ${MIN_COMPATIBLE_SCHEMA_VERSION}..${SCHEMA_VERSION})` };
    }
    const roleRow = db.prepare("SELECT value FROM meta WHERE key = 'role'").get() as { value?: unknown } | undefined;
    let role: unknown;
    try { role = roleRow?.value !== undefined ? JSON.parse(String(roleRow.value)) : undefined; } catch { role = roleRow?.value; }
    if (role !== 'working') {
      return { kind: 'foreign', reason: `unexpected store role (${String(role)})` };
    }
    const writerRow = db.prepare("SELECT value FROM meta WHERE key = 'last_writer'").get() as { value?: unknown } | undefined;
    let lastWriterHost: string | undefined;
    if (typeof writerRow?.value === 'string') {
      try {
        const parsed = JSON.parse(writerRow.value) as { host?: unknown };
        if (typeof parsed?.host === 'string') lastWriterHost = parsed.host;
      } catch {
        lastWriterHost = undefined;
      }
    }
    const recCols = db.prepare('PRAGMA table_info(records)').all().map(r => String(r.name));
    if (recCols.length === 3 && recCols[0] === 'id' && recCols[1] === 'day' && recCols[2] === 'json') {
      return { kind: 'upgradeable-v150', journalMode, lastWriterHost };
    }
    return { kind: 'working', journalMode, lastWriterHost };
  } catch (err) {
    if (isPhysicalCorruptError(err)) {
      return { kind: 'corrupt-physical', reason: err instanceof Error ? err.message : String(err) };
    }
    throw err;
  } finally {
    try { db?.close(); } catch { /* ignore close errors during classification */ }
  }
}

const checkedWindowsHomes = new Set<string>();

/** On Windows, checks custom store-home ACLs once per path via icacls. */
export async function checkWindowsHomeAcl(dir: string): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;
  if (!process.env.AGENT_USAGE_DOCK_HOME && !process.env.AGY_TOKEN_TRACKER_HOME && !process.env.AGY_TOKEN_MONITOR_HOME) return undefined;
  const resolved = path.resolve(dir);
  if (checkedWindowsHomes.has(resolved)) return undefined;
  checkedWindowsHomes.add(resolved);
  return new Promise<string | undefined>((resolve) => {
    execFile('icacls', [resolved], { timeout: 5000 }, (err, stdout) => {
      if (err) { resolve(undefined); return; }
      const broad = /^\s*(?:Everyone|BUILTIN\\Users|NT AUTHORITY\\Authenticated Users|Authenticated Users)\s*:/im.exec(stdout);
      if (broad) {
        resolve(`Custom data folder ${resolved} grants access to ${broad[0].replace(/:$/, '').trim()}; restrict permissions to your user account.`);
      } else {
        resolve(undefined);
      }
    });
  });
}

export async function ensurePrivateDbFile(file: string): Promise<void> {
  const dir = path.dirname(file);
  await privateDirectory(dir);
  try {
    const handle = await fs.open(file, 'wx', 0o600);
    await handle.close();
    await syncDir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

export interface FileInode { dev: bigint; ino: bigint }

export function statInode(file: string): FileInode | undefined {
  try {
    const s = statSync(file, { bigint: true });
    if (s.ino === 0n) return undefined;
    return { dev: s.dev, ino: s.ino };
  } catch {
    return undefined;
  }
}

export function sameInode(a: FileInode | undefined, b: FileInode | undefined): boolean {
  if (!a || !b) return true;
  return a.dev === b.dev && a.ino === b.ino;
}

export interface OpenedDb {
  readonly file: string;
  readonly db: DatabaseSyncType;
  readonly journalMode: string;
  readonly sqliteVersion: string;
  readonly locationWarnings: string[];
  readonly inode?: FileInode;
  readonly readOnly: boolean;
}

export interface OpenDbOptions {
  readOnly?: boolean;
  surface?: 'editor' | 'cli';
  createIfMissing?: boolean;
  retryBudgetMs?: number;
  allowUninitialized?: boolean;
}

export function applyWritePragmas(db: DatabaseSyncType, file: string): { journalMode: string; warnings: string[] } {
  const warnings: string[] = [];
  const modeRow = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: unknown } | undefined;
  let journalMode = String(modeRow?.journal_mode ?? '').toLowerCase();
  if (journalMode !== 'wal') {
    const fallbackRow = db.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode?: unknown } | undefined;
    journalMode = String(fallbackRow?.journal_mode ?? 'delete').toLowerCase();
    warnings.push(`Unsupported storage location for ${file}: filesystem refused WAL journal mode; running in ${journalMode.toUpperCase()} mode.`);
  }
  db.exec(`PRAGMA synchronous = ${journalMode === 'wal' ? 'NORMAL' : 'FULL'}`);
  db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return { journalMode, warnings };
}

/**
 * Opens the database after running the SQLite WAL-reset gate and read-only classification.
 * Never alters a foreign, newer-version, or physically damaged database.
 */
export async function openDatabase(file: string, options: OpenDbOptions = {}): Promise<OpenedDb> {
  const readOnly = Boolean(options.readOnly);
  const surface = options.surface ?? 'cli';
  const mod = loadNodeSqlite();
  const sqliteVersion = getEmbeddedSqliteVersion(mod);

  if (!readOnly && !walResetSafe(sqliteVersion)) {
    throw new StorageUnavailableError(storageUnavailableMessage(surface, sqliteVersion), sqliteVersion);
  }

  if (readOnly) {
    const cls = await classifyDatabase(file, mod);
    if (cls.kind === 'corrupt-physical') throw new CorruptDatabaseError(file, cls.reason, true);
    if (cls.kind === 'foreign') throw new ForeignDatabaseError(file, cls.reason);
    if (cls.kind === 'newer-version') throw new ForeignDatabaseError(file, `newer store version ${cls.userVersion} (supported: ${MIN_COMPATIBLE_SCHEMA_VERSION}..${SCHEMA_VERSION})`);
    if (cls.kind === 'upgradeable-v150') throw new ForeignDatabaseError(file, 'legacy KV records table requires upgrade; open the extension or run "cli.js flush"');
    if (cls.kind === 'older-version') throw new ForeignDatabaseError(file, `older store version ${cls.userVersion} (supported: ${MIN_COMPATIBLE_SCHEMA_VERSION}..${SCHEMA_VERSION})`);
    if (cls.kind === 'uninitialized') throw new ForeignDatabaseError(file, 'store does not exist or is uninitialized');
    const db = new mod.DatabaseSync(sqliteOpenPath(file), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    return {
      file,
      db,
      journalMode: cls.kind === 'working' ? cls.journalMode : '',
      sqliteVersion,
      locationWarnings: [],
      inode: statInode(file),
      readOnly: true,
    };
  }

  const cls = await classifyDatabase(file, mod);
  if (cls.kind === 'corrupt-physical') throw new CorruptDatabaseError(file, cls.reason, true);
  if (cls.kind === 'foreign') throw new ForeignDatabaseError(file, cls.reason);
  if (cls.kind === 'newer-version') throw new ForeignDatabaseError(file, `newer store version ${cls.userVersion} (supported: ${MIN_COMPATIBLE_SCHEMA_VERSION}..${SCHEMA_VERSION})`);
  if (cls.kind === 'older-version') throw new ForeignDatabaseError(file, `older store version ${cls.userVersion} (supported: ${MIN_COMPATIBLE_SCHEMA_VERSION}..${SCHEMA_VERSION})`);
  if (cls.kind === 'older-or-incomplete' && !options.allowUninitialized) {
    throw new ForeignDatabaseError(file, cls.reason);
  }
  if (cls.kind === 'uninitialized' && options.createIfMissing !== false) {
    await ensurePrivateDbFile(file);
  }

  const warnings: string[] = [];
  const aclWarning = await checkWindowsHomeAcl(path.dirname(file));
  if (aclWarning) warnings.push(aclWarning);

  if ((cls.kind === 'working' || cls.kind === 'upgradeable-v150') && cls.lastWriterHost && cls.lastWriterHost !== os.hostname()) {
    warnings.push(`Store ${file} was last written by host "${cls.lastWriterHost}" (current host: "${os.hostname()}"). Concurrent use across network or cloud-synced folders is unsupported.`);
  }

  const db = new mod.DatabaseSync(sqliteOpenPath(file), { timeout: BUSY_TIMEOUT_MS });
  try {
    const pragmaResult = applyWritePragmas(db, file);
    warnings.push(...pragmaResult.warnings);
    if (cls.kind === 'upgradeable-v150') {
      await upgradeV150ToV160(db, file, options.retryBudgetMs ?? RETRY_BUDGET_MS);
    } else if (cls.kind === 'working') {
      const uv = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
      if (isCompatibleSchemaVersion(uv) && uv < SCHEMA_VERSION) {
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        setMeta(db, 'app_version', APP_VERSION);
      }
    }
    return {
      file,
      db,
      journalMode: pragmaResult.journalMode,
      sqliteVersion,
      locationWarnings: warnings,
      inode: statInode(file),
      readOnly: false,
    };
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}

export interface TransactionOptions {
  signal?: AbortSignal;
  retryBudgetMs?: number;
  onWaitProgress?: (elapsedMs: number) => void;
  cacheSizeKb?: number;
  onInvalidate?: () => void;
}

export interface TransactionSession {
  readonly db: DatabaseSyncType;
  setCacheSize(kb: number): void;
  commit(): void;
  rollback(options?: { invalidate?: boolean }): void;
  release(): void;
}

interface SessionContextStore {
  token?: symbol;
}

/**
 * Serialized SQLite writer handle with an in-process promise mutex, async 90 s busy-retry loop,
 * inode replacement tripwire, and strict commit/rollback cache invalidation.
 *
 * Re-entering `beginWriteSession`/`withWriteTransaction` from the async chain that already holds a
 * `TransactionSession` would wait on the handle's own mutex forever, so an `AsyncLocalStorage` guard
 * throws immediately for that chain only; unrelated callers still queue on the mutex peacefully.
 */
export class DbHandle {
  private mutex: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly sessionContext = new AsyncLocalStorage<SessionContextStore>();
  private activeSessionToken: symbol | undefined;

  constructor(private opened: OpenedDb) {}

  private assertNoReentrantSession(): void {
    const token = this.sessionContext.getStore()?.token;
    if (token !== undefined && token === this.activeSessionToken) {
      throw new Error(`Re-entrant write transaction on ${this.opened.file}: this async chain already holds a TransactionSession.`);
    }
  }

  get file(): string { return this.opened.file; }
  get db(): DatabaseSyncType { return this.opened.db; }
  get journalMode(): string { return this.opened.journalMode; }
  get sqliteVersion(): string { return this.opened.sqliteVersion; }
  get locationWarnings(): readonly string[] { return this.opened.locationWarnings; }
  get isClosed(): boolean { return this.closed; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.opened.db.close(); } catch { /* ignore close errors */ }
  }

  private assertSameInode(): void {
    const current = statInode(this.opened.file);
    if (!sameInode(this.opened.inode, current)) {
      this.close();
      throw new StoreReplacedError(this.opened.file);
    }
  }

  private rollbackSafe(): void {
    if (this.closed) return;
    try {
      if (this.opened.db.isTransaction) this.opened.db.exec('ROLLBACK');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/no transaction is active/i.test(msg)) { /* ignore during rollback cleanup */ }
    }
  }

  /** Opens a long-lived `BEGIN IMMEDIATE` session holding the in-process mutex (used by Design S spilled ingestion). */
  async beginWriteSession(options: TransactionOptions = {}): Promise<TransactionSession> {
    if (this.opened.readOnly) throw new Error('Cannot start a write transaction on a read-only database handle');
    this.assertNoReentrantSession();
    const token = Symbol('usage-store-session');
    const contextStore: SessionContextStore = { token };
    // Marks this async chain before the first await so nested calls from the holder are detected.
    this.sessionContext.enterWith(contextStore);
    return this.acquireWriteSession(options, token, contextStore);
  }

  private async acquireWriteSession(options: TransactionOptions, token: symbol, contextStore?: SessionContextStore): Promise<TransactionSession> {
    if (this.opened.readOnly) throw new Error('Cannot start a write transaction on a read-only database handle');
    const previous = this.mutex;
    let releaseMutex!: () => void;
    this.mutex = new Promise<void>(resolve => { releaseMutex = resolve; });
    await previous;
    let released = false;
    let began = false;
    let cacheChanged = false;
    let finished = false;
    let invalidated = false;
    const restoreCache = () => {
      if (!cacheChanged) return;
      cacheChanged = false;
      if (!this.closed) {
        try { this.opened.db.exec(`PRAGMA cache_size = ${DEFAULT_CACHE_PRAGMA_KB}`); } catch { /* ignore */ }
      }
    };
    const invalidate = (swallowError: boolean) => {
      if (invalidated || !began || this.closed) return;
      invalidated = true;
      if (swallowError) {
        try { options.onInvalidate?.(); } catch { /* never mask primary failure */ }
      } else {
        options.onInvalidate?.();
      }
    };
    const release = () => {
      if (released) return;
      released = true;
      try {
        if (!finished) {
          this.rollbackSafe();
          restoreCache();
          invalidate(true);
        } else {
          restoreCache();
        }
      } finally {
        if (this.activeSessionToken === token) this.activeSessionToken = undefined;
        if (contextStore && contextStore.token === token) contextStore.token = undefined;
        releaseMutex();
      }
    };
    try {
      if (this.closed) throw new Error(`Database handle for ${this.opened.file} is closed`);
      this.assertSameInode();
      options.signal?.throwIfAborted();

      const budget = options.retryBudgetMs ?? RETRY_BUDGET_MS;
      const started = Date.now();
      let lastProgress = started;
      for (;;) {
        options.signal?.throwIfAborted();
        try {
          this.opened.db.exec('BEGIN IMMEDIATE');
          began = true;
          break;
        } catch (err) {
          if (!isSqliteBusyError(err)) throw err;
          const now = Date.now();
          if (now - started >= budget) {
            throw new StoreBusyError(this.opened.file, `timed out waiting for write lock after ${Math.round((now - started) / 1000)}s`);
          }
          if (now - lastProgress >= 10_000) {
            lastProgress = now;
            options.onWaitProgress?.(now - started);
          }
          await sleepAbortable(Math.min(100, 20 + Math.floor((now - started) / 500) * 10), options.signal);
        }
      }
      if (options.cacheSizeKb !== undefined) {
        this.opened.db.exec(`PRAGMA cache_size = ${Math.trunc(options.cacheSizeKb)}`);
        cacheChanged = true;
      }
      this.activeSessionToken = token;
      const session: TransactionSession = {
        db: this.opened.db,
        setCacheSize: (kb: number) => {
          this.opened.db.exec(`PRAGMA cache_size = ${Math.trunc(kb)}`);
          cacheChanged = true;
        },
        commit: () => {
          try {
            this.opened.db.exec('COMMIT');
            finished = true;
            restoreCache();
          } catch (err) {
            const wrapped = isPhysicalCorruptError(err)
              ? new CorruptDatabaseError(this.opened.file, err instanceof Error ? err.message : String(err), true)
              : err;
            finished = true;
            this.rollbackSafe();
            restoreCache();
            invalidate(true);
            throw wrapped;
          }
        },
        rollback: (rollbackOptions) => {
          this.rollbackSafe();
          restoreCache();
          finished = true;
          if (rollbackOptions?.invalidate !== false) invalidate(true);
        },
        release,
      };
      return session;
    } catch (err) {
      release();
      throw err;
    }
  }

  async withWriteTransaction<T>(fn: (db: DatabaseSyncType) => Promise<T> | T, options: TransactionOptions = {}): Promise<T> {
    if (this.opened.readOnly) throw new Error('Cannot start a write transaction on a read-only database handle');
    this.assertNoReentrantSession();
    const token = Symbol('usage-store-session');
    // Never call enterWith here: independent transactions started later in the same outer async
    // context must queue on the mutex, while the callback itself runs under sessionContext.run().
    const session = await this.acquireWriteSession(options, token);
    try {
      const result = await this.sessionContext.run({ token }, () => fn(session.db));
      session.commit();
      return result;
    } finally {
      session.release();
    }
  }
}

/**
 * Atomic, multi-window-safe in-place upgrade from v1.5.0 `records(id, day, json)` to the
 * 16-column 3NF `records` schema (`1_006_000`), followed by best-effort space reclamation.
 */
async function upgradeV150ToV160(db: DatabaseSyncType, file: string, retryBudgetMs: number): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      db.exec('BEGIN IMMEDIATE');
      break;
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
      if (Date.now() - started >= retryBudgetMs) {
        throw new StoreBusyError(file, `timed out waiting to upgrade store schema after ${Math.round((Date.now() - started) / 1000)}s`);
      }
      await sleepAbortable(Math.min(100, 20 + Math.floor((Date.now() - started) / 500) * 10));
    }
  }

  let upgraded = false;
  try {
    const uv = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
    const cols = db.prepare('PRAGMA table_info(records)').all().map(r => String(r.name));
    if (isCompatibleSchemaVersion(uv) && cols.length === RECORD_COLUMNS.length && cols.every((c, i) => c === RECORD_COLUMNS[i])) {
      db.exec('ROLLBACK');
      return;
    }
    if (!isCompatibleSchemaVersion(uv) || cols.length !== 3 || cols[0] !== 'id' || cols[1] !== 'day' || cols[2] !== 'json') {
      db.exec('ROLLBACK');
      throw new ForeignDatabaseError(file, `unexpected store schema version ${uv}`);
    }

    db.exec('DROP TABLE IF EXISTS records_v6');
    db.exec(CREATE_RECORDS_TABLE_SQL.replace('CREATE TABLE IF NOT EXISTS records', 'CREATE TABLE records_v6'));
    const ins = db.prepare(`INSERT INTO records_v6(${RECORD_SELECT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let hasDsh = false;
    let hasCodexCount = false;

    for (const row of db.prepare('SELECT id, day, json FROM records').iterate()) {
      const id = String(row.id);
      const day = String(row.day);
      let parsed: unknown;
      try { parsed = JSON.parse(String(row.json)); }
      catch { throw new CorruptDatabaseError(file, `record ${id} contains invalid JSON`, false); }
      const problem = usageRecordProblem(parsed, id);
      if (problem) throw new CorruptDatabaseError(file, `record ${id}: ${problem}`, false);
      const rec = parsed as UsageRecord;
      if (rec.day !== day) throw new CorruptDatabaseError(file, `record ${id} day column mismatch`, false);
      ins.run(...recordToRowParams(rec));
      if (rec.source === 'dsh') hasDsh = true;
      else if (rec.id.startsWith('codex:count:')) hasCodexCount = true;
    }

    const del = db.prepare('DELETE FROM records_v6 WHERE id = ?');
    const upd = db.prepare(`INSERT OR REPLACE INTO records_v6(${RECORD_SELECT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const src of ['dsh', 'codex'] as const) {
      if (src === 'dsh' && !hasDsh) continue;
      if (src === 'codex' && !hasCodexCount) continue;
      const [lo, hi] = sourcePrefixBounds(src);
      const srcRows: Record<string, UsageRecord> = {};
      for (const vals of iterateRowsAsArrays(db.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records_v6 WHERE id >= ? AND id < ?`), lo, hi)) {
        const decoded = rowValuesToRecord(vals);
        if (!decoded.ok) throw new CorruptDatabaseError(file, `upgrade ${src} row invalid: ${decoded.reason}`, false);
        srcRows[decoded.record.id] = decoded.record;
      }
      const reconciled = canonicalSourceRecords(src, srcRows);
      for (const delId of reconciled.removedIds) del.run(delId);
      for (const updId of reconciled.updatedIds) upd.run(...recordToRowParams(reconciled.kept[updId]));
    }

    db.exec('DROP TABLE records');
    db.exec('ALTER TABLE records_v6 RENAME TO records');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    setMeta(db, 'app_version', APP_VERSION);
    db.exec('COMMIT');
    upgraded = true;
  } catch (err) {
    try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* ignore */ }
    if (err instanceof CorruptDatabaseError || err instanceof ForeignDatabaseError) throw err;
    if (isPhysicalCorruptError(err)) throw new CorruptDatabaseError(file, err instanceof Error ? err.message : String(err), true);
    throw err;
  }

  if (upgraded) {
    try {
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch { /* best effort: another reader may hold a snapshot */ }
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('Aborted')); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Executes multi-table reads inside one consistent SQLite snapshot transaction. */
export function withReadSnapshot<T>(db: DatabaseSyncType, fn: () => T): T {
  const ownTxn = !db.isTransaction;
  if (ownTxn) db.exec('BEGIN');
  try {
    const result = fn();
    if (ownTxn && db.isTransaction) db.exec('COMMIT');
    return result;
  } catch (err) {
    if (ownTxn) {
      try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    throw err;
  }
}

export class StringInterner {
  private readonly map = new Map<string, string>();
  intern<T extends string | undefined>(value: T): T {
    if (value === undefined) return value;
    const hit = this.map.get(value);
    if (hit !== undefined) return hit as T;
    this.map.set(value, value);
    return value;
  }
}

export function internRecord(rec: UsageRecord, interner: StringInterner): UsageRecord {
  rec.source = interner.intern(rec.source);
  rec.day = interner.intern(rec.day);
  rec.model = interner.intern(rec.model);
  if (rec.session !== undefined) rec.session = interner.intern(rec.session);
  if (rec.project !== undefined) rec.project = interner.intern(rec.project);
  return rec;
}

export interface MigrationMeta {
  state: 'pending' | 'done';
  startedAt: string;
  source?: {
    v3?: FileFingerprint;
    archive?: FileFingerprint;
    fallback?: FileFingerprint;
  };
  recoveredEmptyAt?: string;
}

export type FileFingerprint = { absent: true } | { size: number; mtimeMs: number; sha256: string };

export interface StoreMeta {
  role: 'working';
  appVersion?: string;
  deviceId?: string;
  importedDevices?: Record<string, ImportedDeviceRecord>;
  exportScope?: ExportScope;
  epoch: string;
  recordsRev: number;
  snapshotRev: number;
  filesSeq: number;
  legacy?: LegacyBaseline;
  hiddenSessions?: string[];
  firstDay?: string;
  health?: StoreData['health'];
  sourceHealth?: StoreData['sourceHealth'];
  cursorSync?: CursorSyncState;
  antigravityMetaAppliedAt?: number;
  migration?: MigrationMeta;
  migratedFrom?: string;
  lastWriter?: { host: string; pid: number; at: string };
}

export function readMetaMap(db: DatabaseSyncType): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of db.prepare('SELECT key, value FROM meta').iterate()) {
    out.set(String(row.key), String(row.value));
  }
  return out;
}

function parseMetaJson<T>(raw: string | undefined): T | undefined {
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

const isStamp = (v: unknown): boolean => typeof v === 'string' && Number.isFinite(Date.parse(v));
const isHealthShape = (v: unknown): v is NonNullable<StoreData['health']> =>
  isObject(v) && typeof v.root === 'string' && isStamp(v.attemptedAt)
  && (v.succeededAt === undefined || isStamp(v.succeededAt))
  && Array.isArray(v.problems) && v.problems.every(p => typeof p === 'string');
const isCursorSyncShape = (v: unknown): v is CursorSyncState =>
  isObject(v)
  && (v.lastSyncedAt === undefined || isStamp(v.lastSyncedAt))
  && (v.lastCheckedAt === undefined || isStamp(v.lastCheckedAt))
  && (v.monitorLastFetchAt === undefined || isTime(v.monitorLastFetchAt))
  && (v.account === undefined || typeof v.account === 'string')
  && (v.previousAccount === undefined || typeof v.previousAccount === 'string')
  && (v.accountChangedAt === undefined || isStamp(v.accountChangedAt))
  && (v.updatesAvailable === undefined || typeof v.updatesAvailable === 'boolean');

export function parseStoreMeta(metaMap: Map<string, string>): StoreMeta {
  const role = parseMetaJson<string>(metaMap.get('role'));
  const appVersion = parseMetaJson<string>(metaMap.get('app_version'));
  const epoch = parseMetaJson<string>(metaMap.get('epoch')) ?? '';
  const recordsRev = parseMetaJson<number>(metaMap.get('records_rev')) ?? 0;
  const snapshotRev = parseMetaJson<number>(metaMap.get('snapshot_rev')) ?? -1;
  const filesSeq = parseMetaJson<number>(metaMap.get('files_seq')) ?? 0;
  const legacyRaw = parseMetaJson<unknown>(metaMap.get('legacy'));
  const legacy = legacyRaw !== undefined && isLegacy(legacyRaw) ? legacyRaw : undefined;
  const hiddenRaw = parseMetaJson<unknown>(metaMap.get('hiddenSessions'));
  const hiddenSessions = Array.isArray(hiddenRaw) && hiddenRaw.every(x => typeof x === 'string') ? hiddenRaw : undefined;
  const firstDayRaw = parseMetaJson<unknown>(metaMap.get('firstDay'));
  const firstDay = typeof firstDayRaw === 'string' && isDay(firstDayRaw) ? firstDayRaw : undefined;
  const healthRaw = parseMetaJson<unknown>(metaMap.get('health'));
  const health = isHealthShape(healthRaw) ? healthRaw : undefined;
  const sourceHealthRaw = parseMetaJson<StoreData['sourceHealth']>(metaMap.get('sourceHealth'));
  const cursorSyncRaw = parseMetaJson<unknown>(metaMap.get('cursorSync'));
  const cursorSync = isCursorSyncShape(cursorSyncRaw) ? cursorSyncRaw : undefined;
  const antigravityMetaRaw = parseMetaJson<unknown>(metaMap.get('antigravity_meta_applied_at'));
  const antigravityMetaAppliedAt = typeof antigravityMetaRaw === 'number' && Number.isFinite(antigravityMetaRaw) ? antigravityMetaRaw : undefined;
  const migration = parseMetaJson<MigrationMeta>(metaMap.get('migration'));
  const migratedFrom = parseMetaJson<string>(metaMap.get('migratedFrom'));
  const lastWriter = parseMetaJson<StoreMeta['lastWriter']>(metaMap.get('last_writer'));
  const deviceRaw = parseMetaJson<unknown>(metaMap.get('device_id'));
  const deviceId = isDeviceId(deviceRaw) ? deviceRaw : undefined;
  const importedRaw = parseMetaJson<unknown>(metaMap.get('imported_devices'));
  const importedDevices = parseImportedDevices(importedRaw);
  const exportScopeRaw = parseMetaJson<unknown>(metaMap.get('export_scope'));
  const exportScope = isExportScope(exportScopeRaw) ? normalizeExportScope(exportScopeRaw) : undefined;
  return {
    role: role === 'working' ? 'working' : 'working',
    ...(typeof appVersion === 'string' && appVersion ? { appVersion } : {}),
    epoch,
    recordsRev: Number.isSafeInteger(recordsRev) && recordsRev >= 0 ? recordsRev : 0,
    snapshotRev: Number.isSafeInteger(snapshotRev) ? snapshotRev : -1,
    filesSeq: Number.isSafeInteger(filesSeq) && filesSeq >= 0 ? filesSeq : 0,
    ...(legacy ? { legacy } : {}),
    ...(hiddenSessions ? { hiddenSessions } : {}),
    ...(firstDay ? { firstDay } : {}),
    ...(health ? { health } : {}),
    ...(sourceHealthRaw && isObject(sourceHealthRaw) ? { sourceHealth: sourceHealthRaw } : {}),
    ...(cursorSync ? { cursorSync } : {}),
    ...(antigravityMetaAppliedAt !== undefined ? { antigravityMetaAppliedAt } : {}),
    ...(migration ? { migration } : {}),
    ...(migratedFrom ? { migratedFrom } : {}),
    ...(lastWriter ? { lastWriter } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(importedDevices ? { importedDevices } : {}),
    ...(exportScope ? { exportScope } : {}),
  };
}

function parseImportedDevices(raw: unknown): Record<string, ImportedDeviceRecord> | undefined {
  if (!isObject(raw)) return undefined;
  const out: Record<string, ImportedDeviceRecord> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!isDeviceId(id) || !isObject(value)) continue;
    const lastImportedAt = typeof value.lastImportedAt === 'string' && Number.isFinite(Date.parse(value.lastImportedAt)) ? value.lastImportedAt : undefined;
    const recordsAdded = typeof value.recordsAdded === 'number' && Number.isSafeInteger(value.recordsAdded) && value.recordsAdded >= 0 ? value.recordsAdded : undefined;
    const totalImported = typeof value.totalImported === 'number' && Number.isSafeInteger(value.totalImported) && value.totalImported >= 0 ? value.totalImported : undefined;
    if (lastImportedAt && recordsAdded !== undefined && totalImported !== undefined) out[id] = { lastImportedAt, recordsAdded, totalImported };
  }
  return Object.keys(out).length ? out : undefined;
}

export interface LoadedStore {
  data: StoreData;
  meta: StoreMeta;
  recordCount: number;
}

/**
 * Shared streaming loader used by worker startup/reload, `export`, `check`, and recovery validation.
 * Iterates via `stmt.iterate()` (never `stmt.all()`), parses JSON, interns repeated strings, and
 * derives `days`, `sessions`, `firstDay`, and `codexProblems` inside a single read snapshot.
 */
export function loadStoreData(db: DatabaseSyncType): LoadedStore {
  return withReadSnapshot(db, () => {
    const interner = new StringInterner();
    const meta = parseStoreMeta(readMetaMap(db));
    const records: Record<string, UsageRecord> = {};
    let recordCount = 0;
    const stmt = db.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records`);
    for (const vals of iterateRowsAsArrays(stmt)) {
      const decoded = rowValuesToRecord(vals);
      if (!decoded.ok) throw new Error(`record ${String(vals[0])} ${decoded.reason}`);
      const rec = internRecord(decoded.record, interner);
      records[rec.id] = rec;
      recordCount++;
    }
    const files: Record<string, FileState> = {};
    for (const row of db.prepare('SELECT path, state FROM files ORDER BY seq').iterate()) {
      files[String(row.path)] = JSON.parse(String(row.state)) as FileState;
    }
    const codexProblems: string[] = [];
    const canonical = canonicalRecords(records, codexProblems);
    const totals = aggregate(canonical, meta.legacy, meta.hiddenSessions, true);
    const firstDay = totals.firstDay ?? meta.firstDay;
    const data: StoreData = {
      version: 3,
      records: canonical,
      days: totals.days,
      sessions: totals.sessions,
      files,
      ...(meta.legacy ? { legacy: meta.legacy } : {}),
      ...(meta.hiddenSessions ? { hiddenSessions: meta.hiddenSessions } : {}),
      ...(meta.health ? { health: meta.health } : {}),
      ...(meta.sourceHealth ? { sourceHealth: meta.sourceHealth } : {}),
      ...(meta.cursorSync ? { cursorSync: meta.cursorSync } : {}),
      ...(codexProblems.length ? { codexProblems } : {}),
      ...(firstDay ? { firstDay } : {}),
      ...(meta.deviceId ? { deviceId: meta.deviceId } : {}),
      ...(meta.importedDevices ? { importedDevices: meta.importedDevices } : {}),
    };
    return { data, meta, recordCount };
  });
}

export function setMeta(db: DatabaseSyncType, key: string, value: unknown): void {
  if (value === undefined) {
    db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    return;
  }
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value IS NOT excluded.value')
    .run(key, JSON.stringify(value));
}

/** Exact UTF-8/ASCII primary-key prefix range `[source:, source;)` — never use SQL LIKE. */
export function sourcePrefixBounds(source: string): [string, string] {
  return [`${source}:`, `${source};`];
}
