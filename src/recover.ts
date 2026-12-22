import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import {
  assertWriteRuntime,
  BUSY_TIMEOUT_MS,
  classifyDatabase,
  ensurePrivateDbFile,
  loadNodeSqlite,
  openDatabase,
  sqliteOpenPath,
  TOMBSTONE_PAYLOAD,
} from './db';
import { initWorkingSchema, replaceDatabaseContents, validateStore } from './sqliteStore';
import { listV4Snapshots, loadV4SnapshotFile, validateV4SnapshotFile } from './snapshot';
import { backupDir, currentArchiveFile, loadArchive } from './backup';
import { acquireFileLock } from './fileLock';
import { privateDirectory } from './privateFiles';
import { mergeData, parseStoreData, type StoreData } from './store';
import { isTombstoneText } from './cutover';
import { legacyDirFor } from './paths';

export interface HolderCheck {
  pids: number[];
  toolAvailable: boolean;
}

/** Checks for processes holding open handles on `dbFile` or its WAL sidecars using POSIX `lsof`. */
export async function checkPosixHolders(dbFile: string): Promise<HolderCheck> {
  if (process.platform === 'win32') return { pids: [], toolAvailable: false };
  const targets = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`];
  const existing: string[] = [];
  for (const t of targets) {
    if (await fs.stat(t).then(() => true, () => false)) existing.push(t);
  }
  if (!existing.length) return { pids: [], toolAvailable: true };
  return new Promise<HolderCheck>(resolve => {
    execFile('lsof', ['-t', '--', ...existing], { timeout: 5000 }, (err, stdout) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') { resolve({ pids: [], toolAvailable: false }); return; }
        // lsof exits 1 when no matching open files exist.
        if ((err as { code?: number }).code === 1 && !stdout.trim()) {
          resolve({ pids: [], toolAvailable: true });
          return;
        }
        resolve({ pids: [], toolAvailable: false });
        return;
      }
      const pids = [...new Set(stdout.split(/\s+/).map(s => Number(s.trim())).filter(n => Number.isSafeInteger(n) && n > 0 && n !== process.pid))];
      resolve({ pids, toolAvailable: true });
    });
  });
}

async function assertSoleOwnership(dbFile: string, confirmNoOtherWindows: boolean): Promise<void> {
  const cls = await classifyDatabase(dbFile);
  if (cls.kind !== 'corrupt-physical' && cls.kind !== 'uninitialized') {
    const { DatabaseSync } = loadNodeSqlite();
    let db;
    try {
      db = new DatabaseSync(sqliteOpenPath(dbFile), { timeout: 250 });
      db.exec('PRAGMA locking_mode = EXCLUSIVE');
      db.exec('BEGIN EXCLUSIVE');
      db.exec('ROLLBACK');
    } catch (err) {
      throw new Error(`Store ${dbFile} is currently open in another window or process. Close every editor window and retry. (${err instanceof Error ? err.message : String(err)})`);
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  if (process.platform !== 'win32') {
    const holders = await checkPosixHolders(dbFile);
    if (holders.pids.length > 0) {
      throw new Error(`Store ${dbFile} is held open by PID(s) ${holders.pids.join(', ')}. Close every editor window and retry.`);
    }
    if (!holders.toolAvailable && !confirmNoOtherWindows) {
      throw new Error('Cannot prove sole ownership because "lsof" is unavailable. Close every editor window and re-run with --confirm-no-other-windows.');
    }
  }
}

interface RecoveryCandidate {
  label: string;
  recordsRev: number;
  recordCount: number;
  hasFiles: boolean;
  fileCount: number;
  load: () => Promise<StoreData>;
}

async function collectCandidates(dbFile: string, tmpDir: string): Promise<RecoveryCandidate[]> {
  const candidates: RecoveryCandidate[] = [];
  const dir = path.dirname(dbFile);

  for (const snapFile of await listV4Snapshots(backupDir(dbFile))) {
    try {
      const verdict = await validateV4SnapshotFile(snapFile, tmpDir);
      if (verdict.valid && !verdict.meta.exportScope) {
        candidates.push({
          label: path.basename(snapFile),
          recordsRev: verdict.meta.recordsRev,
          recordCount: verdict.recordCount,
          hasFiles: verdict.fileCount > 0,
          fileCount: verdict.fileCount,
          load: async () => {
            const loaded = await loadV4SnapshotFile(snapFile, tmpDir);
            if (!loaded.valid) throw new Error(`${snapFile}: invalid snapshot (${loaded.reason})`);
            return loaded.data;
          },
        });
      }
    } catch {
      // Skip invalid snapshot candidate
    }
  }

  // Fallback candidate: usage-v3.pre-v4.json + legacy archive if present (in db dir or legacy ~/.agy-token-tracker dir).
  const candidateDirs = [dir];
  const legDir = legacyDirFor(dbFile);
  if (path.resolve(legDir) !== path.resolve(dir)) candidateDirs.push(legDir);
  for (const cdir of candidateDirs) {
    const preV4 = path.join(cdir, 'usage-v3.pre-v4.json');
    try {
      const text = await fs.readFile(preV4, 'utf8');
      if (!isTombstoneText(text)) {
        let data = parseStoreData(text, preV4);
        const archiveRoots = [cdir];
        if (path.resolve(legDir) !== path.resolve(cdir)) archiveRoots.push(legDir);
        let archived;
        for (const root of archiveRoots) {
          archived = await loadArchive(path.join(root, 'usage-v3.json'), true).catch(() => undefined);
          if (archived) break;
        }
        if (archived) {
          data = mergeData(data, {
            version: 3,
            records: archived.records ?? {},
            legacy: archived.records ? archived.legacy : { days: archived.days, before: Date.parse(archived.updatedAt) || 0 },
            hiddenSessions: archived.hiddenSessions,
            days: archived.days,
            files: {},
          });
        }
        const loaded = data;
        const fileCount = Object.keys(loaded.files ?? {}).length;
        candidates.push({
          label: 'usage-v3.pre-v4.json',
          recordsRev: 0,
          recordCount: Object.keys(loaded.records ?? {}).length,
          hasFiles: fileCount > 0,
          fileCount,
          load: async () => loaded,
        });
        break;
      }
    } catch {
      // No valid pre-v4 fallback in this dir
    }
  }

  return candidates;
}

export interface RecoverOptions {
  confirmNoOtherWindows?: boolean;
  startEmpty?: boolean;
  understandFactsMayBeLost?: boolean;
  now?: number;
}

export interface RecoverResult {
  quarantineDir?: string;
  recoveredFrom: string;
  recordCount: number;
  recordsRev: number;
}

/**
 * Sole code path allowed to quarantine and replace a physically damaged database file.
 * Fails closed if sole ownership cannot be proved or if no validated candidate exists.
 */
export async function recoverStore(dbFile: string, options: RecoverOptions = {}): Promise<RecoverResult> {
  assertWriteRuntime('cli');
  const maintenanceLockFile = `${dbFile}.maintenance`;
  const lock = await acquireFileLock(maintenanceLockFile);
  const now = options.now ?? Date.now();
  const dir = path.dirname(dbFile);
  const tmpDir = path.join(backupDir(dbFile), `.tmp-recover-${process.pid}-${randomUUID()}`);
  try {
    await assertSoleOwnership(dbFile, Boolean(options.confirmNoOtherWindows));

    const cls = await classifyDatabase(dbFile);
    if (cls.kind === 'working') {
      const { DatabaseSync } = loadNodeSqlite();
      const db = new DatabaseSync(sqliteOpenPath(dbFile), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
      let verdict;
      try { verdict = validateStore(db); } finally { db.close(); }
      if (verdict.valid) {
        throw new Error(`Store ${dbFile} is healthy (${verdict.recordCount} records); refusing to quarantine.`);
      }
    } else if (cls.kind === 'upgradeable-v150' || cls.kind === 'foreign' || cls.kind === 'newer-version' || cls.kind === 'older-version' || cls.kind === 'older-or-incomplete') {
      throw new Error(`Store ${dbFile} is not physically or logically damaged (${cls.kind}); refusing to quarantine.`);
    }

    await privateDirectory(tmpDir);
    const candidates = await collectCandidates(dbFile, tmpDir);
    candidates.sort((a, b) =>
      (b.recordsRev - a.recordsRev)
      || (b.recordCount - a.recordCount)
      || (Number(b.hasFiles) - Number(a.hasFiles))
      || (b.fileCount - a.fileCount)
      || (b.label > a.label ? 1 : b.label < a.label ? -1 : 0));
    const winner = candidates[0];

    if (!winner && !(options.startEmpty && options.understandFactsMayBeLost)) {
      throw new Error('No validated backup or pre-v4 snapshot found. Damaged database was left untouched. Use --start-empty --i-understand-facts-may-be-lost only if you accept starting from an empty store.');
    }

    const data: StoreData = winner ? await winner.load() : { version: 3, records: {}, days: {}, sessions: {}, files: {} };

    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const quarantineDir = path.join(dir, 'quarantine', `${path.basename(dbFile)}.corrupt-${stamp}`);
    const sidecars = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`];
    const moved: { from: string; to: string }[] = [];
    let quarantineDone = false;

    try {
      for (const src of sidecars) {
        if (await fs.stat(src).then(() => true, () => false)) {
          await privateDirectory(quarantineDir);
          const dst = path.join(quarantineDir, path.basename(src));
          await fs.rename(src, dst);
          moved.push({ from: src, to: dst });
        }
      }
      quarantineDone = true;

      await ensurePrivateDbFile(dbFile);
      const opened = await openDatabase(dbFile, { surface: 'cli', allowUninitialized: true });
      try {
        const nextRev = winner ? winner.recordsRev + 1 : 1;
        opened.db.exec('BEGIN IMMEDIATE');
        initWorkingSchema(opened.db);
        replaceDatabaseContents(opened.db, data, {
          recordsRev: nextRev,
          snapshotRev: -1,
          migration: {
            state: 'done',
            startedAt: new Date(now).toISOString(),
            ...(winner ? {} : { recoveredEmptyAt: new Date(now).toISOString() }),
          },
          migratedFrom: winner ? `recover:${winner.label}` : 'recover:empty',
          deviceIdStrategy: 'prefer-source',
          importedDevicesStrategy: 'replace-from-source',
        });
        opened.db.exec('COMMIT');
        return {
          quarantineDir: moved.length ? quarantineDir : undefined,
          recoveredFrom: winner ? winner.label : 'empty',
          recordCount: Object.keys(data.records).length,
          recordsRev: nextRev,
        };
      } finally {
        opened.db.close();
      }
    } catch (err) {
      // Fail closed: remove any partial replacement files (only once quarantine completed) before restoring originals.
      if (quarantineDone) {
        for (const s of sidecars) await fs.rm(s, { force: true }).catch(() => undefined);
      }
      for (const m of moved.reverse()) {
        await fs.rename(m.to, m.from).catch(() => undefined);
      }
      throw err;
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    await lock.release();
  }
}

/** Counts disk bytes currently occupied by legacy v3 files retained for rollback. */
export async function legacyDiskBytes(dir: string): Promise<number> {
  let total = 0;
  const fixed = ['usage-v3.pre-v4.json', 'usage-v2.json', 'usage.json', 'usage.json.bak'];
  for (const name of fixed) {
    total += await fs.stat(path.join(dir, name)).then(s => s.size, () => 0);
  }
  total += await fs.stat(currentArchiveFile(path.join(dir, 'usage-v3.json'))).then(s => s.size, () => 0);
  const bdir = path.join(dir, 'backups');
  const names = await fs.readdir(bdir).catch(() => [] as string[]);
  for (const name of names) {
    if (/^usage-v3-.+\.json$/.test(name)) {
      total += await fs.stat(path.join(bdir, name)).then(s => s.size, () => 0);
    }
  }
  return total;
}

export { TOMBSTONE_PAYLOAD };
