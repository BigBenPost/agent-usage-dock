import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  assertWriteRuntime,
  BUSY_TIMEOUT_MS,
  classifyDatabase,
  CorruptDatabaseError,
  DbHandle,
  ensurePrivateDbFile,
  ForeignDatabaseError,
  loadNodeSqlite,
  loadStoreData,
  openDatabase,
  parseStoreMeta,
  readMetaMap,
  setMeta,
  sqliteOpenPath,
  tombstonePayloadFor,
  type FileFingerprint,
  type MigrationMeta,
} from './db';
import { legacyDirFor } from './paths';
import { initWorkingSchema, replaceDatabaseContents } from './sqliteStore';
import { listV4Snapshots, loadV4SnapshotFile, publishSnapshot, validateV4SnapshotFile } from './snapshot';
import { backupDir, currentArchiveFile, loadArchive } from './backup';
import { acquireFileLock } from './fileLock';
import { privateDirectory, publishPrivateFile } from './privateFiles';
import { aggregate, mergeLegacy, sameRecord } from './reconcile';
import { mergeData, parseStoreData, type StoreData } from './store';

export function isTombstoneText(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { version?: unknown; migratedTo?: unknown };
    return parsed?.version === 4 && typeof parsed?.migratedTo === 'string' && parsed.migratedTo.length > 0 && Object.keys(parsed).length === 2;
  } catch {
    return false;
  }
}

async function fingerprintFile(file: string): Promise<FileFingerprint> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return { absent: true };
    const buf = await fs.readFile(file);
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { absent: true };
    throw err;
  }
}

function sameFingerprint(a?: FileFingerprint, b?: FileFingerprint): boolean {
  return JSON.stringify(a ?? { absent: true }) === JSON.stringify(b ?? { absent: true });
}

function emptyStoreData(): StoreData {
  return { version: 3, records: {}, days: {}, sessions: {}, files: {} };
}

interface LegacySourceInfo {
  data: StoreData;
  fingerprints: NonNullable<MigrationMeta['source']>;
  migratedFrom: string;
  fallbackFile?: string;
  recordsRev?: number;
}

async function findValidatedV4Backup(
  dbFile: string,
  getTmpDir: () => Promise<string>,
): Promise<{ label: string; file: string; data: StoreData; recordsRev: number } | undefined> {
  const snapshots = await listV4Snapshots(backupDir(dbFile));
  if (!snapshots.length) return undefined;
  let best: { file: string; name: string; recordsRev: number; recordCount: number; fileCount: number } | undefined;
  let tmpDir: string | undefined;
  for (const snapFile of snapshots) {
    let verdict;
    try {
      tmpDir ??= await getTmpDir();
      verdict = await validateV4SnapshotFile(snapFile, tmpDir);
    } catch {
      continue;
    }
    if (!verdict.valid) continue;
    const candidate = { file: snapFile, name: path.basename(snapFile), recordsRev: verdict.meta.recordsRev, recordCount: verdict.recordCount, fileCount: verdict.fileCount };
    if (!best
      || candidate.recordsRev > best.recordsRev
      || (candidate.recordsRev === best.recordsRev && candidate.recordCount > best.recordCount)
      || (candidate.recordsRev === best.recordsRev && candidate.recordCount === best.recordCount && candidate.fileCount > best.fileCount)
      || (candidate.recordsRev === best.recordsRev && candidate.recordCount === best.recordCount && candidate.fileCount === best.fileCount && candidate.name > best.name)) {
      best = candidate;
    }
  }
  if (!best) return undefined;
  const loaded = await loadV4SnapshotFile(best.file, await getTmpDir());
  if (!loaded.valid) return undefined;
  return { label: `backup:${best.name}`, file: best.file, data: loaded.data, recordsRev: loaded.meta.recordsRev };
}

async function loadLegacyV3Source(dir: string, v3File: string, dbFile: string, getTmpDir: () => Promise<string>): Promise<LegacySourceInfo> {
  const archiveFile = currentArchiveFile(v3File);
  const v3Fp = await fingerprintFile(v3File);
  const archiveFp = await fingerprintFile(archiveFile);
  let fallbackFp: FileFingerprint = { absent: true };
  let fallbackFile: string | undefined;
  let migratedFrom = 'empty';
  let base: StoreData | undefined;
  let tombstone = false;

  if (!('absent' in v3Fp)) {
    const text = await fs.readFile(v3File, 'utf8');
    if (isTombstoneText(text)) {
      tombstone = true;
    } else {
      base = parseStoreData(text, v3File, v3Fp.mtimeMs); // throws InvalidStoreError or unsupported version untouched
      migratedFrom = 'usage-v3.json';
    }
  }

  if (!base) {
    const backup = await findValidatedV4Backup(dbFile, getTmpDir);
    if (backup) {
      return {
        data: backup.data,
        fingerprints: { v3: v3Fp, archive: archiveFp, fallback: await fingerprintFile(backup.file) },
        migratedFrom: backup.label,
        fallbackFile: backup.file,
        recordsRev: backup.recordsRev,
      };
    }
  }

  if (!base && tombstone) {
    const preV4Dirs = [dir];
    const storeDir = path.dirname(dbFile);
    if (path.resolve(storeDir) !== path.resolve(dir)) preV4Dirs.push(storeDir);
    for (const cdir of preV4Dirs) {
      const preV4 = path.join(cdir, 'usage-v3.pre-v4.json');
      const fp = await fingerprintFile(preV4);
      if ('absent' in fp) continue;
      try {
        const text = await fs.readFile(preV4, 'utf8');
        if (isTombstoneText(text)) continue;
        base = parseStoreData(text, preV4, fp.mtimeMs);
        fallbackFp = fp;
        fallbackFile = preV4;
        migratedFrom = 'usage-v3.pre-v4.json';
        break;
      } catch {
        // Skip an unreadable pre-v4 copy and fall back to the archive like before.
      }
    }
  }

  if (!base) {
    // Check legacy v2/v1 files in sharedDir and ~/.agy-token-monitor
    for (const candidateDir of [dir, path.join(os.homedir(), '.agy-token-monitor')]) {
      for (const name of ['usage-v2.json', 'usage.json']) {
        const candidate = path.join(candidateDir, name);
        const fp = await fingerprintFile(candidate);
        if ('absent' in fp) continue;
        const text = await fs.readFile(candidate, 'utf8');
        base = parseStoreData(text, candidate, fp.mtimeMs);
        fallbackFp = fp;
        fallbackFile = candidate;
        migratedFrom = name;
        break;
      }
      if (base) break;
    }
  }

  const out = base ?? emptyStoreData();
  const archived = await loadArchive(v3File, migratedFrom !== 'usage-v3.json');
  if (archived) {
    const archBaseline = archived.records ? archived.legacy : { days: archived.days, before: Date.parse(archived.updatedAt) || 0 };
    const archStore: StoreData = {
      version: 3,
      records: archived.records ?? {},
      legacy: archBaseline,
      hiddenSessions: archived.hiddenSessions,
      days: archived.days,
      files: {},
    };
    const merged = mergeData(out, archStore);
    // Preserve v3 file cursor order and metadata verbatim.
    merged.files = { ...out.files };
    if (out.health) merged.health = out.health;
    if (out.sourceHealth) merged.sourceHealth = out.sourceHealth;
    if (out.cursorSync) merged.cursorSync = out.cursorSync;
    if (!merged.firstDay && out.firstDay) merged.firstDay = out.firstDay;
    if (out.legacy && !merged.legacy) merged.legacy = mergeLegacy(out.legacy, undefined);
    if (migratedFrom === 'empty') migratedFrom = 'archive/history-ledger-v3.json';
    return {
      data: merged,
      fingerprints: { v3: v3Fp, archive: archiveFp, fallback: fallbackFp },
      migratedFrom,
      fallbackFile,
    };
  }

  return {
    data: out,
    fingerprints: { v3: v3Fp, archive: archiveFp, fallback: fallbackFp },
    migratedFrom,
    fallbackFile,
  };
}

export interface CutoverResult {
  migrated: boolean;
  warnings: string[];
  migratedFrom?: string;
}

/**
 * Restartable v3 -> v4 cutover (D3): holds `usage-v3.json.lock` through tombstone publish
 * and `meta.migration.state = 'done'`. Safe to interrupt and re-run at any step.
 */
export async function ensureCutover(
  dbFile: string,
  options: { surface?: 'editor' | 'cli'; skipInitialSnapshot?: boolean; _stopAfterStep?: 'pending' | 'pre-v4' | 'tombstone' } = {},
): Promise<CutoverResult> {
  const dir = path.dirname(dbFile);
  const legacyDir = legacyDirFor(dbFile);
  const sameDir = path.resolve(legacyDir) === path.resolve(dir);
  const v3File = path.join(legacyDir, 'usage-v3.json');
  const preV4File = path.join(legacyDir, 'usage-v3.pre-v4.json');
  const legacyDirExists = sameDir || await fs.stat(legacyDir).then(s => s.isDirectory(), () => false);
  const warnings: string[] = [];

  // Fast path: check if DB already exists with migration state === 'done'
  const cls = await classifyDatabase(dbFile);
  if (cls.kind === 'corrupt-physical') throw new CorruptDatabaseError(dbFile, cls.reason, true);
  if (cls.kind === 'foreign') throw new ForeignDatabaseError(dbFile, cls.reason);
  if (cls.kind === 'newer-version') throw new ForeignDatabaseError(dbFile, `newer store version ${cls.userVersion}`);
  if (cls.kind === 'older-version') throw new ForeignDatabaseError(dbFile, `older store version ${cls.userVersion}`);

  if (cls.kind === 'working' || cls.kind === 'upgradeable-v150') {
    const { DatabaseSync } = loadNodeSqlite();
    const ro = new DatabaseSync(sqliteOpenPath(dbFile), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    let migration: MigrationMeta | undefined;
    try {
      migration = parseStoreMeta(readMetaMap(ro)).migration;
    } finally {
      ro.close();
    }
    if (migration?.state === 'done') {
      // Check whether a real non-tombstone usage-v3.json reappeared (foreign writer).
      const v3Text = await fs.readFile(v3File, 'utf8').catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return undefined;
        throw e;
      });
      if (v3Text !== undefined && !isTombstoneText(v3Text)) {
        warnings.push(`Foreign writer warning: ${v3File} reappeared after migration to ${path.basename(dbFile)}. It was left untouched and will not be auto-merged.`);
      }
      return { migrated: false, warnings };
    }
  }

  assertWriteRuntime(options.surface ?? 'cli');

  // Brand-new users with no legacy directory should not get an empty ~/.agy-token-tracker created just for a tombstone.
  const lockTarget = legacyDirExists ? v3File : path.join(dir, 'usage-cutover');
  const lock = await acquireFileLock(lockTarget);
  let cutoverTmpDir: string | undefined;
  const getTmpDir = async (): Promise<string> => {
    if (!cutoverTmpDir) {
      cutoverTmpDir = path.join(backupDir(dbFile), `.tmp-cutover-${process.pid}-${randomUUID()}`);
      await privateDirectory(cutoverTmpDir);
    }
    return cutoverTmpDir;
  };
  try {
    // Re-classify under lock in case another process completed cutover while we waited.
    const lockedCls = await classifyDatabase(dbFile);
    if (lockedCls.kind === 'corrupt-physical') throw new CorruptDatabaseError(dbFile, lockedCls.reason, true);
    if (lockedCls.kind === 'foreign') throw new ForeignDatabaseError(dbFile, lockedCls.reason);
    if (lockedCls.kind === 'newer-version') throw new ForeignDatabaseError(dbFile, `newer store version ${lockedCls.userVersion}`);
    if (lockedCls.kind === 'older-version') throw new ForeignDatabaseError(dbFile, `older store version ${lockedCls.userVersion}`);

    let existingPending = false;
    if (lockedCls.kind === 'working' || lockedCls.kind === 'upgradeable-v150') {
      const { DatabaseSync } = loadNodeSqlite();
      const ro = new DatabaseSync(sqliteOpenPath(dbFile), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
      try {
        const meta = parseStoreMeta(readMetaMap(ro));
        if (meta.migration?.state === 'done') return { migrated: false, warnings };
        existingPending = meta.migration?.state === 'pending';
      } finally {
        ro.close();
      }
    }

    await ensurePrivateDbFile(dbFile);
    const opened = await openDatabase(dbFile, { surface: options.surface ?? 'cli', allowUninitialized: true });
    const handle = new DbHandle(opened);
    try {
      let currentMeta = (() => {
        const hasMeta = handle.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
        return hasMeta ? parseStoreMeta(readMetaMap(handle.db)) : undefined;
      })();
      const recoveringEmpty = !currentMeta || (!existingPending && currentMeta.recordsRev === 0);

      if (!currentMeta) {
        await handle.withWriteTransaction(db => {
          const liveHasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
          if (!liveHasMeta) initWorkingSchema(db);
        });
        currentMeta = parseStoreMeta(readMetaMap(handle.db));
      }

      const startedAt = currentMeta.migration?.startedAt ?? new Date().toISOString();
      let sourceInfo: LegacySourceInfo;
      if (legacyDirExists) {
        sourceInfo = await loadLegacyV3Source(legacyDir, v3File, dbFile, getTmpDir);
      } else {
        const backup = await findValidatedV4Backup(dbFile, getTmpDir);
        if (backup) {
          sourceInfo = {
            data: backup.data,
            fingerprints: {
              v3: { absent: true as const },
              archive: { absent: true as const },
              fallback: await fingerprintFile(backup.file),
            },
            migratedFrom: backup.label,
            fallbackFile: backup.file,
            recordsRev: backup.recordsRev,
          };
        } else {
          sourceInfo = {
            data: emptyStoreData(),
            fingerprints: { v3: { absent: true as const }, archive: { absent: true as const }, fallback: { absent: true as const } },
            migratedFrom: 'empty',
          };
        }
      }

      // Step 4 & 5: load (or merge on resume if source fingerprint drifted), verify parity, loop until stable.
      let targetRecordsRev = Math.max(currentMeta.recordsRev, sourceInfo.recordsRev ?? 0) + 1;
      for (let round = 0; round < 5; round++) {
        if (round > 0) {
          targetRecordsRev = Math.max(targetRecordsRev, (sourceInfo.recordsRev ?? 0) + 1);
        }
        let dataToWrite = sourceInfo.data;
        if (existingPending && round === 0) {
          const existing = loadStoreData(handle.db).data;
          dataToWrite = mergeData(existing, sourceInfo.data);
          dataToWrite.files = { ...sourceInfo.data.files, ...existing.files };
        }
        const expectedAgg = aggregate(dataToWrite.records, dataToWrite.legacy, dataToWrite.hiddenSessions, true);
        const expectedFirstDay = expectedAgg.firstDay ?? dataToWrite.firstDay;
        const migration: MigrationMeta = {
          state: 'pending',
          startedAt,
          source: sourceInfo.fingerprints,
        };

        await handle.withWriteTransaction(db => {
          replaceDatabaseContents(db, dataToWrite, {
            recordsRev: targetRecordsRev,
            snapshotRev: -1,
            migration,
            migratedFrom: sourceInfo.migratedFrom,
            deviceIdStrategy: recoveringEmpty ? 'prefer-source' : 'preserve-local',
            importedDevicesStrategy: recoveringEmpty ? 'replace-from-source' : 'preserve-local',
          });
          // Assert record count, per-record JSON equality, and aggregate equality BEFORE COMMIT.
          const countRow = db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n?: unknown } | undefined;
          const expectedIds = Object.keys(dataToWrite.records);
          if (Number(countRow?.n ?? 0) !== expectedIds.length) {
            throw new Error(`Cutover parity mismatch: row count ${countRow?.n} !== ${expectedIds.length}`);
          }
          const loaded = loadStoreData(db);
          for (const id of expectedIds) {
            if (!loaded.data.records[id] || !sameRecord(loaded.data.records[id], dataToWrite.records[id])) {
              throw new Error(`Cutover parity mismatch on record ${id}`);
            }
          }
          if (JSON.stringify(loaded.data.days) !== JSON.stringify(expectedAgg.days)) {
            throw new Error('Cutover parity mismatch on derived days');
          }
          if (JSON.stringify(loaded.data.sessions) !== JSON.stringify(expectedAgg.sessions)) {
            throw new Error('Cutover parity mismatch on derived sessions');
          }
          if (loaded.data.firstDay !== expectedFirstDay) {
            throw new Error(`Cutover parity mismatch on firstDay (${loaded.data.firstDay} !== ${expectedFirstDay})`);
          }
        });

        existingPending = true;
        if (options._stopAfterStep === 'pending') return { migrated: false, warnings, migratedFrom: sourceInfo.migratedFrom };

        // Re-fingerprint sources while holding the legacy lock; repeat if anything shifted.
        if (!legacyDirExists) break;
        const afterV3 = await fingerprintFile(v3File);
        const afterArch = await fingerprintFile(currentArchiveFile(v3File));
        const afterFallback = sourceInfo.fallbackFile
          ? await fingerprintFile(sourceInfo.fallbackFile)
          : { absent: true as const };

        const v3NowIsTombstone = !('absent' in afterV3) && isTombstoneText(await fs.readFile(v3File, 'utf8'));
        const v3Stable = v3NowIsTombstone || sameFingerprint(sourceInfo.fingerprints.v3, afterV3);
        const archStable = sameFingerprint(sourceInfo.fingerprints.archive, afterArch);
        const fbStable = sameFingerprint(sourceInfo.fingerprints.fallback, afterFallback);
        if (v3Stable && archStable && fbStable) break;
        sourceInfo = await loadLegacyV3Source(legacyDir, v3File, dbFile, getTmpDir);
      }

      // Step 6: preserve usage-v3.pre-v4.json (0600, skip if SHA-256 already matches).
      if (legacyDirExists) {
        const v3SourceFp = sourceInfo.fingerprints.v3;
        if (v3SourceFp && !('absent' in v3SourceFp)) {
          const currentV3Bytes = await fs.readFile(v3File, 'utf8');
          if (!isTombstoneText(currentV3Bytes)) {
            const preFp = await fingerprintFile(preV4File);
            if ('absent' in preFp || preFp.sha256 !== v3SourceFp.sha256) {
              await publishPrivateFile(preV4File, currentV3Bytes, lock.assertHeld);
            }
          }
        }
      }
      if (options._stopAfterStep === 'pre-v4') return { migrated: false, warnings, migratedFrom: sourceInfo.migratedFrom };

      // Step 7: publish tombstone even when usage-v3.json was absent so old builds cannot rebuild v3 from archive.
      if (legacyDirExists) {
        await publishPrivateFile(v3File, tombstonePayloadFor(dbFile, legacyDir), lock.assertHeld);
      }
      if (options._stopAfterStep === 'tombstone') return { migrated: false, warnings, migratedFrom: sourceInfo.migratedFrom };

      // Step 8: mark migration done and publish initial snapshot.
      await handle.withWriteTransaction(db => {
        const live = parseStoreMeta(readMetaMap(db));
        setMeta(db, 'migration', { ...(live.migration ?? { startedAt }), state: 'done' });
      });

      if (!options.skipInitialSnapshot) {
        await publishSnapshot(dbFile, 'daily', { handle, skipIfExists: false });
      }
      return { migrated: true, warnings, migratedFrom: sourceInfo.migratedFrom };
    } finally {
      handle.close();
    }
  } finally {
    if (cutoverTmpDir) await fs.rm(cutoverTmpDir, { recursive: true, force: true }).catch(() => undefined);
    await lock.release();
  }
}
