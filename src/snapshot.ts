import { createHash, randomUUID } from 'crypto';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import {
  assertWriteRuntime,
  BUSY_TIMEOUT_MS,
  classifyDatabase,
  CorruptDatabaseError,
  ForeignDatabaseError,
  iterateRowsAsArrays,
  loadNodeSqlite,
  parseStoreMeta,
  readMetaMap,
  RECORD_SELECT_COLS,
  setMeta,
  sqliteOpenPath,
  withReadSnapshot,
  type DbHandle,
  type LoadedStore,
} from './db';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import {
  gunzipToFile,
  initWorkingSchema,
  loadValidatedStore,
  MAX_DECOMPRESSED_BACKUP_BYTES,
  replaceDatabaseContents,
  validateStore,
  type ValidatedStoreData,
  type ValidationResult,
} from './sqliteStore';
import { backupDir, type ArchiveLedger } from './backup';
import { aggregate, splitBaseline } from './reconcile';
import { privateDirectory, publishPrivateFile, syncDir } from './privateFiles';
import { isDays } from './validation';
import {
  createDayMatcher,
  filterLegacyByScope,
  formatExportScope,
  normalizeExportScope,
  type ExportScope,
} from './exportScope';
import type { UsageRecord } from './types';

export type SnapshotKind = 'daily' | 'pre-rebuild' | 'pre-restore' | 'flush';

export const V4_DAILY_KEEP = 7;
export const V4_PRE_REBUILD_KEEP = 5;
export const V4_PRE_RESTORE_KEEP = 5;
export const V4_FLUSH_KEEP = 5;

const PATTERNS: Record<SnapshotKind, RegExp> = {
  daily: /^usage-\d{4}-\d{2}-\d{2}\.db\.gz$/,
  'pre-rebuild': /^usage-pre-rebuild-.+\.db\.gz$/,
  'pre-restore': /^usage-pre-restore-.+\.db\.gz$/,
  flush: /^usage-flush-.+\.db\.gz$/,
};

const DEFAULT_KEEP: Record<SnapshotKind, number> = {
  daily: V4_DAILY_KEEP,
  'pre-rebuild': V4_PRE_REBUILD_KEEP,
  'pre-restore': V4_PRE_RESTORE_KEEP,
  flush: V4_FLUSH_KEEP,
};

const STALE_TMP_MS = 3_600_000;
const TMP_PREFIX = '.tmp-';

const stampIso = (now: number): string => new Date(now).toISOString().replace(/[:.]/g, '-');

function snapshotFileName(kind: SnapshotKind, now: number): string {
  if (kind === 'daily') return `usage-${new Date(now).toISOString().slice(0, 10)}.db.gz`;
  return `usage-${kind}-${stampIso(now)}.db.gz`;
}

export function listV4Snapshots(dir: string): Promise<string[]> {
  return fs.readdir(dir).then(
    names => names.filter(n => /^usage-(?:\d{4}-\d{2}-\d{2}|(?:pre-rebuild|pre-restore|flush)-.+)\.db\.gz$/.test(n)).sort().map(n => path.join(dir, n)),
    () => [],
  );
}

/** Removes abandoned `.tmp-*` snapshot staging dirs older than 1 hour. */
export async function sweepSnapshotTempDirs(dir: string, now = Date.now()): Promise<void> {
  let names: string[];
  try { names = await fs.readdir(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(TMP_PREFIX)) continue;
    const full = path.join(dir, name);
    try {
      const st = await fs.lstat(full);
      if (st.isDirectory() && now - st.mtimeMs > STALE_TMP_MS) {
        await fs.rm(full, { recursive: true, force: true });
      }
    } catch { /* next pass retries */ }
  }
}

async function pruneKind(dir: string, kind: SnapshotKind, keep: number): Promise<void> {
  const names = (await fs.readdir(dir)).filter(n => PATTERNS[kind].test(n)).sort();
  const toDelete = names.slice(0, Math.max(0, names.length - keep));
  await Promise.all(toDelete.map(n => fs.rm(path.join(dir, n), { force: true })));
}

async function readCompressedDb<T>(
  backupGzFile: string,
  tmpDir: string,
  fn: (db: DatabaseSyncType) => T,
  options: { maxDecompressedBytes?: number } = {},
): Promise<T> {
  const stat = await fs.stat(backupGzFile);
  if (!stat.isFile()) throw new Error(`${backupGzFile}: backup snapshot must be a regular file`);
  await privateDirectory(tmpDir);
  const rawDb = path.join(tmpDir, `snapshot-${randomUUID()}.db`);
  try {
    await gunzipToFile(backupGzFile, rawDb, { maxBytes: options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BACKUP_BYTES });
    const { DatabaseSync } = loadNodeSqlite();
    const ro = new DatabaseSync(sqliteOpenPath(rawDb), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    try { return fn(ro); } finally { ro.close(); }
  } finally {
    await fs.rm(rawDb, { force: true }).catch(() => undefined);
  }
}

/** Decompresses a `.db.gz` snapshot into `tmpDir` and streamingly validates it without loading records. */
export function validateV4SnapshotFile(
  backupGzFile: string,
  tmpDir: string,
  options?: { maxDecompressedBytes?: number },
): Promise<ValidationResult> {
  return readCompressedDb(backupGzFile, tmpDir, db => validateStore(db), options);
}

/** Decompresses and validates a `.db.gz` snapshot, returning loaded `StoreData` for restore/recovery. */
export function loadV4SnapshotFile(
  backupGzFile: string,
  tmpDir: string,
  options?: { maxDecompressedBytes?: number },
): Promise<ValidatedStoreData> {
  return readCompressedDb(backupGzFile, tmpDir, db => loadValidatedStore(db), options);
}

export interface PortableExportResult {
  file: string;
  recordsRev: number;
  recordCount: number;
  scope?: ExportScope;
}

/**
 * Exports a validated portable `.db.gz` to an arbitrary target (for example an external drive) without
 * touching `backups/` or `meta.snapshot_rev`. Full exports use `VACUUM INTO` in a private temp folder;
 * scoped exports (by UTC month or date range) stream matching rows into a fresh portable SQLite DB with
 * `meta.export_scope` so `import` merges cleanly while `restore`/`recover` refuse to overwrite the full store.
 */
export async function exportPortableSnapshotTo(
  dbFile: string,
  targetPath: string,
  options: { onProgress?: () => void; scope?: ExportScope } = {},
): Promise<PortableExportResult> {
  const scope = options.scope ? normalizeExportScope(options.scope) : undefined;
  const cls = await classifyDatabase(dbFile);
  if (cls.kind === 'corrupt-physical') {
    throw new CorruptDatabaseError(dbFile, cls.reason, true);
  }
  if (cls.kind === 'upgradeable-v150') {
    throw new ForeignDatabaseError(dbFile, 'cannot export legacy KV records store before upgrade; open the extension or run "cli.js flush"');
  }
  if (cls.kind !== 'working') {
    const detail = 'reason' in cls
      ? cls.reason
      : ('userVersion' in cls ? `user_version ${cls.userVersion}` : 'store does not exist or is uninitialized');
    throw new ForeignDatabaseError(dbFile, `cannot export ${cls.kind} store (${detail})`);
  }

  const { DatabaseSync } = loadNodeSqlite();
  const dir = backupDir(dbFile);
  await privateDirectory(dir);
  await sweepSnapshotTempDirs(dir, Date.now());
  const tmpDir = path.join(dir, `${TMP_PREFIX}portable-${process.pid}-${randomUUID()}`);
  await fs.mkdir(tmpDir, { mode: 0o700 });
  const rawDb = path.join(tmpDir, 'snapshot.db');
  const target = path.resolve(targetPath);
  const gzTmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let recordsRev = 0;
  let recordCount = 0;
  try {
    const ro = new DatabaseSync(sqliteOpenPath(dbFile), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    try {
      if (!scope) {
        recordsRev = parseStoreMeta(readMetaMap(ro)).recordsRev;
        const pre = await fs.open(rawDb, 'wx', 0o600);
        await pre.close();
        try {
          ro.prepare('VACUUM INTO ?').run(sqliteOpenPath(rawDb));
        } catch {
          await fs.rm(rawDb, { force: true });
          ro.prepare('VACUUM INTO ?').run(sqliteOpenPath(rawDb));
          if (process.platform !== 'win32') await fs.chmod(rawDb, 0o600);
        }
      } else {
        const pre = await fs.open(rawDb, 'wx', 0o600);
        await pre.close();
        const outDb = new DatabaseSync(sqliteOpenPath(rawDb), { timeout: BUSY_TIMEOUT_MS });
        try {
          initWorkingSchema(outDb, { epoch: randomUUID() });
          withReadSnapshot(ro, () => {
            const srcMeta = parseStoreMeta(readMetaMap(ro));
            recordsRev = srcMeta.recordsRev;
            const matches = createDayMatcher(scope);
            const matchedSessions = new Set<string>();
            let earliestDay: string | undefined;
            let matchedCount = 0;

            outDb.exec('BEGIN IMMEDIATE');
            try {
              const ins = outDb.prepare(`INSERT INTO records(${RECORD_SELECT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
              const sel = ro.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records`);
              for (const vals of iterateRowsAsArrays(sel)) {
                const day = typeof vals[2] === 'string' ? vals[2] : String(vals[2] ?? '');
                if (!matches(day)) continue;
                ins.run(...(vals as SQLInputValue[]));
                matchedCount++;
                if (earliestDay === undefined || day < earliestDay) earliestDay = day;
                const source = typeof vals[1] === 'string' ? vals[1] : String(vals[1] ?? '');
                const session = typeof vals[5] === 'string' ? vals[5] : undefined;
                if (session) matchedSessions.add(`${source}:${session}`);
              }

              const filteredLegacy = filterLegacyByScope(srcMeta.legacy, scope);
              if (filteredLegacy) {
                for (const day of Object.keys(filteredLegacy.days)) {
                  if (earliestDay === undefined || day < earliestDay) earliestDay = day;
                }
                for (const key of Object.keys(filteredLegacy.sessions ?? {})) {
                  matchedSessions.add(key);
                }
              }

              if (matchedCount === 0 && !filteredLegacy) {
                throw new Error(`No usage records found for ${formatExportScope(scope)}`);
              }

              setMeta(outDb, 'records_rev', srcMeta.recordsRev);
              if (srcMeta.deviceId) setMeta(outDb, 'device_id', srcMeta.deviceId);
              setMeta(outDb, 'export_scope', scope);
              if (filteredLegacy) setMeta(outDb, 'legacy', filteredLegacy);
              if (earliestDay) setMeta(outDb, 'firstDay', earliestDay);
              if (srcMeta.hiddenSessions?.length) {
                const filteredHidden = srcMeta.hiddenSessions.filter(key => matchedSessions.has(key));
                if (filteredHidden.length > 0) setMeta(outDb, 'hiddenSessions', filteredHidden);
              }
              outDb.exec('COMMIT');
            } catch (err) {
              try { if (outDb.isTransaction) outDb.exec('ROLLBACK'); } catch { /* ignore */ }
              throw err;
            }
          });
        } finally {
          outDb.close();
        }
        if (process.platform !== 'win32') await fs.chmod(rawDb, 0o600);
      }
    } finally {
      ro.close();
    }
    options.onProgress?.();
    const verify = new DatabaseSync(sqliteOpenPath(rawDb), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    try {
      const verdict = validateStore(verify);
      if (!verdict.valid) throw new Error(`Snapshot validation failed: ${verdict.reason}`);
      recordCount = verdict.recordCount;
    } finally {
      verify.close();
    }
    options.onProgress?.();
    await pipeline(
      createReadStream(rawDb),
      createGzip({ level: 6 }),
      createWriteStream(gzTmp, { flags: 'wx', mode: 0o600 }),
    );
    try {
      const syncHandle = await fs.open(gzTmp, 'r+');
      try { await syncHandle.sync(); } finally { await syncHandle.close(); }
    } catch { /* best effort on filesystems without fsync */ }
    try { if (process.platform !== 'win32') await fs.chmod(gzTmp, 0o600); } catch { /* non-POSIX filesystem */ }
    try {
      await fs.rename(gzTmp, target);
    } catch {
      // Some filesystems refuse replacing an existing target with rename; copy and clean up instead.
      await fs.copyFile(gzTmp, target);
      await fs.rm(gzTmp, { force: true }).catch(() => undefined);
    }
    try { await syncDir(path.dirname(target)); } catch { /* best effort */ }
    return { file: target, recordsRev, recordCount, ...(scope ? { scope } : {}) };
  } catch (err) {
    await fs.rm(gzTmp, { force: true }).catch(() => undefined);
    throw err;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface PublishSnapshotResult {
  file?: string;
  recordsRev?: number;
  skipped?: boolean;
}

/**
 * Publishes an immutable, validated `.db.gz` snapshot via a separate read-only connection,
 * `VACUUM INTO ?` (producing a portable rollback-journal DB), read-only `validateStore`,
 * stream-gzip (level 6), `fsync`, atomic rename, and directory `fsync`.
 */
export async function publishSnapshot(
  dbFile: string,
  kind: SnapshotKind,
  options: {
    now?: number;
    keep?: number;
    /** For `daily`: skip if today's snapshot already exists. */
    skipIfExists?: boolean;
    /** For `flush`: skip if `records_rev === snapshot_rev`. */
    onlyIfRevChanged?: boolean;
    /** Update `meta.snapshot_rev` via this handle after publishing. */
    handle?: DbHandle;
  } = {},
): Promise<PublishSnapshotResult> {
  const now = options.now ?? Date.now();
  const keep = options.keep ?? DEFAULT_KEEP[kind];
  const exists = await fs.stat(dbFile).then(s => s.isFile() && s.size > 0, () => false);
  if (!exists) return { skipped: true };

  const dir = backupDir(dbFile);
  await privateDirectory(dir);
  await sweepSnapshotTempDirs(dir, now);

  const name = snapshotFileName(kind, now);
  const target = path.join(dir, name);
  if (kind === 'daily' && options.skipIfExists !== false) {
    if (await fs.stat(target).then(() => true, () => false)) return { skipped: true };
  }

  const { DatabaseSync } = loadNodeSqlite();
  const ro = new DatabaseSync(sqliteOpenPath(dbFile), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  let currentRev: number;
  let snapshotRev: number;
  try {
    const meta = parseStoreMeta(readMetaMap(ro));
    currentRev = meta.recordsRev;
    snapshotRev = meta.snapshotRev;
    if (options.onlyIfRevChanged && currentRev === snapshotRev) {
      return { skipped: true, recordsRev: currentRev };
    }

    const tmpDir = path.join(dir, `${TMP_PREFIX}${process.pid}-${randomUUID()}`);
    await fs.mkdir(tmpDir, { mode: 0o700 });
    const rawDb = path.join(tmpDir, 'snapshot.db');
    const gzTmp = path.join(dir, `.${name}.${process.pid}.${randomUUID()}.tmp`);
    try {
      // Pre-create 0600 file before VACUUM INTO so permissions stay owner-only from creation.
      const pre = await fs.open(rawDb, 'wx', 0o600);
      await pre.close();
      // SQLite VACUUM INTO refuses to overwrite an existing non-empty file; a 0-byte file is accepted in SQLite 3.51+.
      // If SQLite rejects the empty placeholder, unlink and re-run inside the 0700 tmpDir.
      try {
        ro.prepare('VACUUM INTO ?').run(sqliteOpenPath(rawDb));
      } catch {
        await fs.rm(rawDb, { force: true });
        ro.prepare('VACUUM INTO ?').run(sqliteOpenPath(rawDb));
        if (process.platform !== 'win32') await fs.chmod(rawDb, 0o600);
      }

      const verifyDb = new DatabaseSync(sqliteOpenPath(rawDb), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
      try {
        const verdict = validateStore(verifyDb);
        if (!verdict.valid) throw new Error(`Snapshot validation failed: ${verdict.reason}`);
      } finally {
        verifyDb.close();
      }

      await pipeline(
        createReadStream(rawDb),
        createGzip({ level: 6 }),
        createWriteStream(gzTmp, { flags: 'wx', mode: 0o600 }),
      );
      const syncHandle = await fs.open(gzTmp, 'r+');
      try { await syncHandle.sync(); } finally { await syncHandle.close(); }
      await fs.rename(gzTmp, target);
      await syncDir(dir);
    } catch (err) {
      await fs.rm(gzTmp, { force: true }).catch(() => undefined);
      throw err;
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    ro.close();
  }

  await pruneKind(dir, kind, keep);

  if (options.handle && !options.handle.isClosed) {
    await options.handle.withWriteTransaction(db => {
      const liveMeta = parseStoreMeta(readMetaMap(db));
      if (currentRev > liveMeta.snapshotRev) {
        setMeta(db, 'snapshot_rev', currentRev);
      }
    });
  }
  return { file: target, recordsRev: currentRev };
}

/**
 * In-database restore from a `.db.gz` snapshot: gunzips to private temp, validates,
 * takes a `pre-restore` snapshot (aborting on failure), then replaces table contents
 * inside one `BEGIN IMMEDIATE` with a fresh `epoch` and `records_rev = max(live, restored) + 1`.
 */
export async function restoreFromSnapshot(handle: DbHandle, backupGzFile: string, now = Date.now()): Promise<{ recordsRev: number; recordCount: number; preRestoreBackup?: string }> {
  assertWriteRuntime('cli');
  const dir = backupDir(handle.file);
  await privateDirectory(dir);
  const tmpDir = path.join(dir, `${TMP_PREFIX}restore-${process.pid}-${randomUUID()}`);
  await fs.mkdir(tmpDir, { mode: 0o700 });
  try {
    const restored = await loadV4SnapshotFile(backupGzFile, tmpDir);
    if (!restored.valid) throw new Error(`${backupGzFile}: invalid snapshot (${restored.reason})`);
    if (restored.meta.exportScope) {
      throw new Error(`${backupGzFile}: partial export (${formatExportScope(restored.meta.exportScope)}) cannot be used with restore because it would replace the full store; use "import" instead`);
    }

    const pre = await publishSnapshot(handle.file, 'pre-restore', { now });
    const result = await handle.withWriteTransaction(db => {
      const liveMeta = parseStoreMeta(readMetaMap(db));
      const nextRev = Math.max(liveMeta.recordsRev, restored.meta.recordsRev) + 1;
      replaceDatabaseContents(db, restored.data, {
        recordsRev: nextRev,
        snapshotRev: liveMeta.snapshotRev,
        migration: liveMeta.migration,
        migratedFrom: restored.meta.migratedFrom ?? liveMeta.migratedFrom,
        deviceIdStrategy: 'preserve-local',
        importedDevicesStrategy: 'replace-from-source',
      });
      return { recordsRev: nextRev, recordCount: restored.recordCount };
    });
    return { ...result, preRestoreBackup: pre.file };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function loadValidatedExportStore(dbFile: string): Promise<LoadedStore> {
  const cls = await classifyDatabase(dbFile);
  if (cls.kind === 'corrupt-physical') {
    throw new CorruptDatabaseError(dbFile, cls.reason, true);
  }
  if (cls.kind === 'upgradeable-v150') {
    throw new ForeignDatabaseError(dbFile, 'cannot export legacy KV records store before upgrade; open the extension or run "cli.js flush"');
  }
  if (cls.kind !== 'working') {
    const detail = 'reason' in cls
      ? cls.reason
      : ('userVersion' in cls ? `user_version ${cls.userVersion}` : 'store does not exist or is uninitialized');
    throw new ForeignDatabaseError(dbFile, `cannot export ${cls.kind} store (${detail})`);
  }
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(sqliteOpenPath(dbFile), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  try {
    const res = loadValidatedStore(db);
    if (!res.valid) {
      throw new CorruptDatabaseError(dbFile, `cannot export invalid store (${res.reason})`, Boolean(res.physical));
    }
    if (!isDays(res.data.days)) throw new Error('Derived days failed validation');
    return { data: res.data, meta: res.meta, recordCount: res.recordCount };
  } finally {
    db.close();
  }
}

/** Snapshot-reads `dbFile` and writes a v3 JSON export (full or filtered by `scope`) with `0600` + `fsync` + dir `fsync`. */
export async function exportV3Json(
  dbFile: string,
  outFile: string,
  options: { scope?: ExportScope } = {},
): Promise<{ recordCount: number; days: number; sessions: number; scope?: ExportScope }> {
  const scope = options.scope ? normalizeExportScope(options.scope) : undefined;
  const loaded = await loadValidatedExportStore(dbFile);
  if (!scope) {
    const payload = JSON.stringify({ ...loaded.data, ...splitBaseline(loaded.data.legacy) });
    await publishPrivateFile(outFile, payload);
    return {
      recordCount: loaded.recordCount,
      days: Object.keys(loaded.data.days).length,
      sessions: Object.keys(loaded.data.sessions ?? {}).length,
    };
  }

  const matches = createDayMatcher(scope);
  const records: Record<string, UsageRecord> = {};
  const matchedSessions = new Set<string>();
  for (const [id, rec] of Object.entries(loaded.data.records)) {
    if (!matches(rec.day)) continue;
    records[id] = rec;
    if (rec.session) matchedSessions.add(`${rec.source}:${rec.session}`);
  }
  const legacy = filterLegacyByScope(loaded.data.legacy, scope);
  for (const key of Object.keys(legacy?.sessions ?? {})) matchedSessions.add(key);

  const recordCount = Object.keys(records).length;
  if (recordCount === 0 && !legacy) {
    throw new Error(`No usage records found for ${formatExportScope(scope)}`);
  }

  const hiddenSessions = loaded.data.hiddenSessions?.filter(key => matchedSessions.has(key));
  const totals = aggregate(records, legacy, hiddenSessions, true);
  if (!isDays(totals.days)) throw new Error('Derived days failed validation');

  const scopedData = {
    version: 3 as const,
    records,
    days: totals.days,
    sessions: totals.sessions,
    ...(totals.firstDay ? { firstDay: totals.firstDay } : {}),
    ...(hiddenSessions?.length ? { hiddenSessions } : {}),
    files: {},
    ...splitBaseline(legacy),
  };
  await publishPrivateFile(outFile, JSON.stringify(scopedData));
  return {
    recordCount,
    days: Object.keys(totals.days).length,
    sessions: Object.keys(totals.sessions).length,
    scope,
  };
}

/**
 * Exports a single-snapshot consistent `usage-v3.json` + `archive/history-ledger-v3.json` + `SHA256SUMS.txt`
 * pair so rolling back to `v1.4.1` cannot resurrect deleted records or hit a baseline conflict.
 */
export async function exportRollbackPair(dbFile: string, stagingDir: string, now = Date.now()): Promise<{
  storeFile: string;
  archiveFile: string;
  checksumFile: string;
  recordCount: number;
}> {
  const loaded = await loadValidatedExportStore(dbFile);
  const split = splitBaseline(loaded.data.legacy);
  const storeText = JSON.stringify({ ...loaded.data, ...split });
  const archive: ArchiveLedger = {
    version: 3,
    updatedAt: new Date(now).toISOString(),
    days: loaded.data.days,
    records: loaded.data.records,
    ...split,
    hiddenSessions: loaded.data.hiddenSessions,
  };
  const archiveText = JSON.stringify(archive);

  const storeFile = path.join(stagingDir, 'usage-v3.json');
  const archiveFile = path.join(stagingDir, 'archive', 'history-ledger-v3.json');
  const checksumFile = path.join(stagingDir, 'SHA256SUMS.txt');

  await privateDirectory(stagingDir);
  await privateDirectory(path.dirname(archiveFile));
  await publishPrivateFile(storeFile, storeText);
  await publishPrivateFile(archiveFile, archiveText);

  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const sums = `${hash(storeText)}  usage-v3.json\n${hash(archiveText)}  archive/history-ledger-v3.json\n`;
  await publishPrivateFile(checksumFile, sums);

  return { storeFile, archiveFile, checksumFile, recordCount: loaded.recordCount };
}
