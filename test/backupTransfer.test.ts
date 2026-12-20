import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { parseHTML } from 'linkedom';
import { ensureCutover } from '../src/cutover';
import {
  CorruptDatabaseError,
  ensureDeviceId,
  ForeignDatabaseError,
  isDeviceId,
  loadNodeSqlite,
  loadStoreData,
  SCHEMA_VERSION,
  setMeta,
} from '../src/db';
import { normalizeConfig } from '../src/configValues';
import { renderBody } from '../src/panelHtml';
import { Pricing } from '../src/pricing';
import { recoverStore } from '../src/recover';
import {
  exportPortableSnapshotTo,
  exportRollbackPair,
  exportV3Json,
  listV4Snapshots,
  loadV4SnapshotFile,
  publishSnapshot,
  restoreFromSnapshot,
  validateV4SnapshotFile,
} from '../src/snapshot';
import { initWorkingSchema, insertRecordRow, loadImportCandidate, SqliteUsageStore, upsertFileState } from '../src/sqliteStore';
import { summarize } from '../src/summary';
import { UsageRuntime } from '../src/usageRuntime';
import type { UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';

const workerPath = path.join(__dirname, '..', 'src', 'usageWorker.js');
const cli = path.join(__dirname, '..', 'src', 'cli.js');

function rec(id: string, over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id,
    source: 'claude',
    model: 'claude-sonnet-5-5',
    day: '2026-12-01',
    ts: Date.parse('2026-12-01T10:00:00Z'),
    session: 's1',
    tokens: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0 },
    ...over,
  };
}

async function seedStore(dir: string, records: UsageRecord[]): Promise<string> {
  const dbFile = path.join(dir, 'usage.db');
  await fs.mkdir(dir, { recursive: true });
  const store = await SqliteUsageStore.open(dbFile);
  try {
    await store.handle.withWriteTransaction(db => {
      for (const r of records) insertRecordRow(db, r);
      const set = (key: string, value: unknown) => db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
      set('migration', { state: 'done', startedAt: new Date().toISOString() });
    });
  } finally {
    store.close();
  }
  return dbFile;
}

async function readMeta(dbFile: string) {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return loadStoreData(db); } finally { db.close(); }
}

function cliEnv(home: string, storeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, AGENT_USAGE_DOCK_HOME: storeDir };
  for (const name of ['AGY_TOKEN_TRACKER_HOME', 'AGY_TOKEN_MONITOR_HOME', 'ANTIGRAVITY_HOME', 'DSH_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CURSOR_USAGE_MONITOR_HOME', 'OPENCODE_DATA_DIR', 'OPENCODE_DB', 'XDG_DATA_HOME']) delete env[name];
  return env;
}

const withStoreHome = async <T>(dir: string, run: () => Promise<T>): Promise<T> => {
  const saved = process.env.AGENT_USAGE_DOCK_HOME;
  process.env.AGENT_USAGE_DOCK_HOME = dir;
  try { return await run(); } finally {
    if (saved === undefined) delete process.env.AGENT_USAGE_DOCK_HOME; else process.env.AGENT_USAGE_DOCK_HOME = saved;
  }
};

test('device_id is generated once in a filename-safe form and survives restarts and hostname changes', async () => {
  const dir = await temporaryDirectory('backup-device-');
  const dbFile = path.join(dir, 'usage.db');
  let store = await SqliteUsageStore.open(dbFile);
  const first = store.meta.deviceId;
  assert.ok(first && isDeviceId(first), String(first));
  assert.match(first!, /^[a-z0-9][a-z0-9-]{0,47}$/);
  assert.match(first!, /-[0-9a-f]{8}$/);
  // ensureDeviceId never rewrites an existing id, whatever the current hostname would generate.
  assert.equal(ensureDeviceId(store.handle.db), first);
  store.close();

  store = await SqliteUsageStore.open(dbFile);
  try {
    assert.equal(store.meta.deviceId, first);
    assert.equal(store.data.deviceId, first);
  } finally {
    store.close();
  }
});

test('Cross-device backup round-trip through UsageRuntime: export, import, provenance, idempotence', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('backup-roundtrip-');
  const dirA = path.join(root, 'device-a');
  const dirB = path.join(root, 'device-b');
  const recordsA = [rec('claude:a1'), rec('claude:a2', { session: 's2' })];
  const recordsB = [rec('claude:b1', { session: 'b-session', tokens: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } })];
  const dbA = await seedStore(dirA, recordsA);
  const dbB = await seedStore(dirB, recordsB);
  const metaA = await readMeta(dbA);
  const metaB = await readMeta(dbB);
  assert.ok(metaA.meta.deviceId && metaB.meta.deviceId && metaA.meta.deviceId !== metaB.meta.deviceId);
  const deviceA = metaA.meta.deviceId!;
  const deviceB = metaB.meta.deviceId!;
  const backupsA = path.join(dirA, 'backups');

  const rtA = new UsageRuntime({ workerPath });
  let rtB: UsageRuntime | undefined;
  try {
    await withStoreHome(dirA, async () => {
      const loaded = await rtA.load();
      assert.ok('data' in loaded);
      assert.equal(loaded.data.deviceId, deviceA);
    });
    const targetA = path.join(root, 'export', 'agent-usage-dock-' + deviceA + '-2026-12-19.db.gz');
    await fs.mkdir(path.dirname(targetA), { recursive: true });
    const exported = await withStoreHome(dirA, () => rtA.exportBackup(targetA));
    assert.equal(exported.unchanged, true);
    assert.equal(exported.exportBackup?.path, path.resolve(targetA));
    assert.equal(exported.exportBackup?.deviceId, deviceA);
    assert.equal(exported.exportBackup?.recordCount, 2);
    assert.ok(await fs.stat(targetA).then(s => s.isFile(), () => false));
    assert.deepEqual(await listV4Snapshots(backupsA), [], 'export must not add backups snapshots');
    assert.deepEqual(await fs.readdir(backupsA), [], 'no temp files are left behind');

    let beforeFiles = '';
    rtB = new UsageRuntime({ workerPath });
    await withStoreHome(dirB, async () => {
      const loaded = await rtB!.load();
      assert.ok('data' in loaded);
      assert.equal(loaded.data.deviceId, deviceB);
      beforeFiles = JSON.stringify(loaded.data.files);
    });

    await withStoreHome(dirB, async () => {
      const imported = await rtB!.importBackup(targetA);
      assert.ok('data' in imported);
      assert.equal(imported.data.deviceId, deviceB, 'local device id must never be overwritten by import');
      assert.equal(JSON.stringify(imported.data.files), beforeFiles, 'files stay untouched');
      assert.equal(imported.importBackup?.added, 2);
      assert.equal(imported.importBackup?.beforeRecords, 1);
      assert.equal(imported.importBackup?.afterRecords, 3);
      assert.equal(imported.importBackup?.sourceDeviceId, deviceA);
      assert.equal(imported.importBackup?.sameDevice, false);
      assert.equal(imported.data.importedDevices?.[deviceA]?.recordsAdded, 2);
      assert.equal(imported.data.importedDevices?.[deviceA]?.totalImported, 2);
      assert.ok(Number.isFinite(Date.parse(imported.data.importedDevices![deviceA].lastImportedAt)));

      const second = await rtB!.importBackup(targetA);
      assert.equal(second.importBackup?.added, 0);
      assert.equal(second.importBackup?.afterRecords, 3);
      assert.ok('data' in second);
      assert.equal(second.data.importedDevices?.[deviceA]?.totalImported, 2);
      assert.equal(second.data.importedDevices?.[deviceA]?.recordsAdded, 0);
    });

    const mergedB = await readMeta(dbB);
    assert.equal(mergedB.meta.deviceId, deviceB);
    assert.equal(mergedB.data.deviceId, deviceB);
    assert.equal(Object.keys(mergedB.data.records).length, 3);
    assert.ok(mergedB.data.records['claude:a1']);
    assert.equal(mergedB.meta.importedDevices?.[deviceA]?.totalImported, 2);
  } finally {
    rtA.dispose();
    rtB?.dispose();
  }
});

test('Bidirectional backup imports converge both devices to identical records, days, sessions and totals', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('backup-bidir-');
  const dirA = path.join(root, 'device-a');
  const dirB = path.join(root, 'device-b');
  const dbA = await seedStore(dirA, [rec('claude:bi-a', { session: 'sa' })]);
  const dbB = await seedStore(dirB, [rec('claude:bi-b', { session: 'sb', day: '2026-12-02', ts: Date.parse('2026-12-02T10:00:00Z') })]);
  const deviceA = (await readMeta(dbA)).meta.deviceId!;
  const deviceB = (await readMeta(dbB)).meta.deviceId!;

  const rtA = new UsageRuntime({ workerPath });
  const rtB = new UsageRuntime({ workerPath });
  try {
    await withStoreHome(dirA, () => rtA.load());
    await withStoreHome(dirB, () => rtB.load());
    const fromA = path.join(root, 'from-a.db.gz');
    const fromB = path.join(root, 'from-b.db.gz');
    await withStoreHome(dirA, () => rtA.exportBackup(fromA));
    await withStoreHome(dirB, () => rtB.exportBackup(fromB));
    const impB = await withStoreHome(dirB, () => rtB.importBackup(fromA));
    assert.equal(impB.importBackup?.added, 1);
    const impA = await withStoreHome(dirA, () => rtA.importBackup(fromB));
    assert.equal(impA.importBackup?.added, 1);

    const a = await readMeta(dbA);
    const b = await readMeta(dbB);
    assert.deepEqual(Object.keys(a.data.records).sort(), Object.keys(b.data.records).sort());
    assert.deepEqual(a.data.days, b.data.days);
    assert.deepEqual(a.data.sessions, b.data.sessions);
    assert.deepEqual(a.data.records, b.data.records);
    assert.deepEqual(Object.keys(a.data.records).sort(), ['claude:bi-a', 'claude:bi-b']);
    assert.equal(a.meta.deviceId, deviceA);
    assert.equal(b.meta.deviceId, deviceB);
    assert.ok(a.meta.importedDevices?.[deviceB]);
    assert.ok(b.meta.importedDevices?.[deviceA]);
  } finally {
    rtA.dispose();
    rtB.dispose();
  }
});

test('Raw WAL usage.db without its -wal file is rejected by import without changing the target store', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('backup-raw-wal-');
  const dirA = path.join(root, 'device-a');
  const dirB = path.join(root, 'device-b');
  const dbA = await seedStore(dirA, [rec('claude:raw-a')]);
  const dbB = await seedStore(dirB, [rec('claude:raw-b')]);

  // Copy only the main database file: its header still says WAL mode, and the sidecar that makes it portable is gone.
  const rawCopy = path.join(root, 'raw-usage.db');
  await fs.copyFile(dbA, rawCopy);
  assert.equal((await readMeta(dbB)).data.records['claude:raw-a'], undefined);
  const before = await readMeta(dbB);

  const rtB = new UsageRuntime({ workerPath });
  try {
    await withStoreHome(dirB, () => rtB.load());
    await withStoreHome(dirB, () => assert.rejects(() => rtB.importBackup(rawCopy), /raw WAL-mode database cannot be imported|WAL-mode/i));
    const after = await readMeta(dbB);
    assert.deepEqual(Object.keys(after.data.records), Object.keys(before.data.records));
    assert.equal(after.meta.deviceId, before.meta.deviceId);
    assert.equal(after.meta.importedDevices, undefined);
    assert.equal(after.recordCount, before.recordCount);
  } finally {
    rtB.dispose();
  }
});

test('cli check and the dashboard storage details show the Device ID and imported peer summaries', async () => {
  const home = await temporaryDirectory('backup-display-');
  const storeDir = path.join(home, 'shared');
  await fs.mkdir(storeDir, { recursive: true });
  const dbFile = path.join(storeDir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  let deviceId = '';
  try {
    deviceId = store.meta.deviceId!;
    await store.handle.withWriteTransaction(db => {
      db.prepare("INSERT INTO meta(key, value) VALUES ('imported_devices', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ 'peer-host-0123abcd': { lastImportedAt: '2026-12-18T10:00:00.000Z', recordsAdded: 5, totalImported: 12 } }));
      db.prepare("INSERT INTO meta(key, value) VALUES ('migration', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ state: 'done', startedAt: '2026-12-18T10:00:00.000Z' }));
    });
  } finally {
    store.close();
  }

  const res = spawnSync(process.execPath, [cli, 'check'], { env: cliEnv(home, storeDir), encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`Device ID: ${deviceId}`));
  assert.match(res.stdout, /Imported device: peer-host-0123abcd .*records added 5.*total imported 12/);

  const summary = summarize({
    days: {},
    sessions: {},
    storage: {
      ledger: '/home/me/.agent-usage-dock/usage.db',
      archive: '/home/me/.agent-usage-dock/archive',
      deviceId,
      importedDevices: { 'peer-host-0123abcd': { lastImportedAt: '2026-12-18T10:00:00.000Z', recordsAdded: 5, totalImported: 12 } },
    },
  }, new Pricing(), Date.parse('2026-12-19T12:00:00Z'));
  const html = renderBody(summary, normalizeConfig({}));
  const { document } = parseHTML(html);
  const details = document.querySelector('[data-key="storage-details"]')!;
  assert.match(details.textContent!, new RegExp(deviceId));
  assert.match(details.textContent!, /Device ID/);
  assert.match(details.textContent!, /Imported devices/);
  assert.match(details.textContent!, /peer-host-0123abcd/);
  assert.match(details.textContent!, /total 12/);
});

test('Importing a portable backup saved with a plain .gz extension succeeds', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('backup-plain-gz-');
  const dirA = path.join(root, 'device-a');
  const dirB = path.join(root, 'device-b');
  await seedStore(dirA, [rec('claude:gz-a1')]);
  await seedStore(dirB, [rec('claude:gz-b1')]);

  const rtA = new UsageRuntime({ workerPath });
  const rtB = new UsageRuntime({ workerPath });
  try {
    await withStoreHome(dirA, () => rtA.load());
    await withStoreHome(dirB, () => rtB.load());
    const targetGz = path.join(root, 'laptop-backup.gz');
    await withStoreHome(dirA, () => rtA.exportBackup(targetGz));
    const imported = await withStoreHome(dirB, () => rtB.importBackup(targetGz));
    assert.equal(imported.importBackup?.added, 1);
    assert.equal(imported.importBackup?.afterRecords, 2);
  } finally {
    rtA.dispose();
    rtB.dispose();
  }
});

test('Concurrent SqliteUsageStore.open() safely initializes a missing device_id without SQLITE_BUSY', async () => {
  const dir = await temporaryDirectory('backup-device-race-');
  const dbFile = await seedStore(dir, [rec('claude:race-1')]);
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbFile);
  try {
    db.prepare("DELETE FROM meta WHERE key = 'device_id'").run();
  } finally {
    db.close();
  }

  const [s1, s2] = await Promise.all([
    SqliteUsageStore.open(dbFile),
    SqliteUsageStore.open(dbFile),
  ]);
  try {
    assert.ok(s1.meta.deviceId && isDeviceId(s1.meta.deviceId));
    assert.equal(s1.meta.deviceId, s2.meta.deviceId);
    assert.equal(s1.data.deviceId, s2.data.deviceId);
  } finally {
    s1.close();
    s2.close();
  }
});

test('Import rejects corrupt/truncated .db.gz, gzip-wrapped non-SQLite, foreign application_id, and newer user_version', async () => {
  const root = await temporaryDirectory('backup-rejects-');
  const targetDir = path.join(root, 'target');
  const targetDb = await seedStore(targetDir, [rec('claude:stay')]);
  const store = await SqliteUsageStore.open(targetDb);
  try {
    // 1. Truncated / corrupt .db.gz
    const truncatedGz = path.join(root, 'truncated.db.gz');
    const validGz = zlib.gzipSync(Buffer.from('some payload to truncate'));
    await fs.writeFile(truncatedGz, validGz.subarray(0, Math.max(4, validGz.length - 8)));
    await assert.rejects(() => store.absorb(truncatedGz));

    // 2. Gzip-wrapped non-SQLite text
    const nonSqliteGz = path.join(root, 'not-sqlite.db.gz');
    await fs.writeFile(nonSqliteGz, zlib.gzipSync(Buffer.from('plain text, definitely not SQLite')));
    await assert.rejects(() => store.absorb(nonSqliteGz), /not a valid SQLite/i);

    // 3. Foreign application_id (.db and .db.gz)
    const { DatabaseSync } = loadNodeSqlite();
    const foreignDb = path.join(root, 'foreign.db');
    const fdb = new DatabaseSync(foreignDb);
    try {
      fdb.exec('PRAGMA journal_mode = DELETE; CREATE TABLE x (id INTEGER PRIMARY KEY)');
    } finally {
      fdb.close();
    }
    await assert.rejects(() => store.absorb(foreignDb), /unexpected application_id/i);
    const foreignGz = path.join(root, 'foreign.db.gz');
    await fs.writeFile(foreignGz, zlib.gzipSync(await fs.readFile(foreignDb)));
    await assert.rejects(() => store.absorb(foreignGz), /unexpected application_id/i);

    // 4. Newer user_version (.db and .db.gz)
    const newerDb = path.join(root, 'newer.db');
    const ndb = new DatabaseSync(newerDb);
    try {
      ndb.exec('PRAGMA journal_mode = DELETE');
      initWorkingSchema(ndb);
      ndb.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1000}`);
    } finally {
      ndb.close();
    }
    await assert.rejects(() => store.absorb(newerDb), /unexpected user_version/i);
    const newerGz = path.join(root, 'newer.db.gz');
    await fs.writeFile(newerGz, zlib.gzipSync(await fs.readFile(newerDb)));
    await assert.rejects(() => store.absorb(newerGz), /unexpected user_version/i);

    // Target store remains completely untouched.
    assert.deepEqual(Object.keys(store.data.records), ['claude:stay']);
  } finally {
    store.close();
  }
});

test('Backup import and snapshot reads enforce gunzip size cap, JSON size cap, temp cleanup, and non-regular file guard', async () => {
  const root = await temporaryDirectory('backup-limits-');
  const tmpDir = path.join(root, 'tmp');
  const bombGz = path.join(root, 'bomb.db.gz');
  // Compress 64 KiB of zeros (tiny on disk, huge ratio) and test with a 1 KiB limit.
  await fs.writeFile(bombGz, zlib.gzipSync(Buffer.alloc(64 * 1024, 0)));

  await assert.rejects(
    () => loadImportCandidate(bombGz, tmpDir, { maxDecompressedBytes: 1024 }),
    /exceeds safety limit/i,
  );
  assert.deepEqual(await fs.readdir(tmpDir), [], 'overflow gunzip must delete temp .db file in loadImportCandidate');

  const snapTmp = path.join(root, 'snap-tmp');
  await assert.rejects(
    () => validateV4SnapshotFile(bombGz, snapTmp, { maxDecompressedBytes: 1024 }),
    /exceeds safety limit/i,
  );
  assert.deepEqual(await fs.readdir(snapTmp), [], 'overflow gunzip must delete temp .db file in validateV4SnapshotFile');

  await assert.rejects(
    () => loadV4SnapshotFile(bombGz, snapTmp, { maxDecompressedBytes: 1024 }),
    /exceeds safety limit/i,
  );
  assert.deepEqual(await fs.readdir(snapTmp), [], 'overflow gunzip must delete temp .db file in loadV4SnapshotFile');

  // JSON size cap
  const bigJson = path.join(root, 'big.json');
  await fs.writeFile(bigJson, JSON.stringify({ version: 3, records: {}, days: {}, files: {}, pad: 'x'.repeat(2048) }));
  await assert.rejects(
    () => loadImportCandidate(bigJson, tmpDir, { maxJsonBytes: 512 }),
    /JSON import exceeds safety limit/i,
  );

  // Non-regular file guard: directory (cross-platform)
  const dirAsInput = path.join(root, 'not-a-file');
  await fs.mkdir(dirAsInput);
  await assert.rejects(
    () => loadImportCandidate(dirAsInput, tmpDir),
    /must be a regular file/i,
  );

  // Non-regular file guard: POSIX FIFO (must fail immediately without blocking on open)
  if (process.platform !== 'win32') {
    const fifo = path.join(root, 'pipe.db.gz');
    const mk = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    if (mk.status === 0) {
      await assert.rejects(
        () => loadImportCandidate(fifo, tmpDir),
        /must be a regular file/i,
      );
    }
  }
});

test('Import supports uncompressed portable .db, gzip-magic without .gz, export target overwrite, and multi-source/legacy/hiddenSessions merge', async () => {
  const root = await temporaryDirectory('backup-formats-');
  const srcDir = path.join(root, 'src');
  const dstDir = path.join(root, 'dst');
  const srcDb = await seedStore(srcDir, [
    rec('claude:src-1', { session: 'sc-1' }),
    rec('codex:src-2', { source: 'codex', model: 'gpt-6.2-sol', session: 'sx-1', day: '2026-12-02', ts: Date.parse('2026-12-02T10:00:00Z') }),
  ]);
  const srcStore = await SqliteUsageStore.open(srcDb);
  let srcDeviceId = '';
  try {
    srcDeviceId = srcStore.meta.deviceId!;
    await srcStore.handle.withWriteTransaction(db => {
      setMeta(db, 'legacy', {
        before: Date.parse('2026-11-01T00:00:00Z'),
        days: {
          '2026-10-15': {
            claude: { 'claude-sonnet-5-5': { requests: 2, input: 300, output: 60, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } },
          },
        },
      });
      setMeta(db, 'hiddenSessions', ['claude:hidden-from-src']);
    });
  } finally {
    srcStore.close();
  }

  // Export portable .db.gz, then overwrite an existing file at targetPath.
  const targetGz = path.join(root, 'export-overwrite.db.gz');
  await fs.writeFile(targetGz, 'stale-target-content');
  const exported = await exportPortableSnapshotTo(srcDb, targetGz);
  assert.equal(exported.recordCount, 2);
  const rootFiles = await fs.readdir(root);
  assert.ok(!rootFiles.some(n => n.endsWith('.tmp')), 'no temp files left next to overwritten export target');

  // Uncompressed portable .db (gunzipped portable snapshot)
  const portableDb = path.join(root, 'portable.db');
  await fs.writeFile(portableDb, zlib.gunzipSync(await fs.readFile(targetGz)));

  // Gzip-magic file without a .gz extension
  const magicNoExt = path.join(root, 'backup-no-ext.bin');
  await fs.copyFile(targetGz, magicNoExt);

  // Import uncompressed portable .db into dst1 (checking multi-source, legacy, hiddenSessions)
  const dst1Db = await seedStore(dstDir, [rec('claude:dst-1', { session: 'sd-1' })]);
  const dst1 = await SqliteUsageStore.open(dst1Db);
  try {
    await dst1.handle.withWriteTransaction(db => {
      setMeta(db, 'hiddenSessions', ['claude:hidden-local']);
    });
    dst1.reload();
    const r1 = await dst1.absorb(portableDb);
    assert.equal(r1.ok, true);
    if (r1.ok) {
      assert.equal(r1.added, 2);
      assert.equal(r1.sourceDeviceId, srcDeviceId);
      assert.equal(r1.sameDevice, false);
    }
    assert.ok(dst1.data.records['claude:src-1']);
    assert.ok(dst1.data.records['codex:src-2']);
    assert.ok(dst1.data.records['claude:dst-1']);
    assert.ok(dst1.data.legacy?.days['2026-10-15'], 'legacy baseline must merge');
    assert.deepEqual(
      [...(dst1.data.hiddenSessions ?? [])].sort(),
      ['claude:hidden-from-src', 'claude:hidden-local'],
    );
  } finally {
    dst1.close();
  }

  // Import gzip-magic file without .gz extension into dst2
  const dst2Db = await seedStore(path.join(root, 'dst2'), []);
  const dst2 = await SqliteUsageStore.open(dst2Db);
  try {
    const r2 = await dst2.absorb(magicNoExt);
    assert.equal(r2.ok, true);
    if (r2.ok) assert.equal(r2.added, 2);
    assert.ok(dst2.data.records['codex:src-2']);
  } finally {
    dst2.close();
  }
});

test('ensureCutover recovers v4 backup with monotonic records_rev, preserves device_id, and recovers default home when legacy dir is absent', async () => {
  // 1. Monotonic records_rev + device_id preservation in custom store dir
  const dir = await temporaryDirectory('cutover-v4-rev-');
  const dbFile = await seedStore(dir, [rec('claude:rev-1')]);
  const orig = await readMeta(dbFile);
  const origDeviceId = orig.meta.deviceId!;
  const store = await SqliteUsageStore.open(dbFile);
  try {
    await store.handle.withWriteTransaction(db => {
      setMeta(db, 'records_rev', 7);
    });
  } finally {
    store.close();
  }
  const snap = await publishSnapshot(dbFile, 'daily', { now: Date.parse('2026-12-19T12:00:00Z'), skipIfExists: false });
  assert.ok(snap.file);
  for (const name of ['usage.db', 'usage.db-wal', 'usage.db-shm']) await fs.rm(path.join(dir, name), { force: true });

  const cut = await ensureCutover(dbFile, { skipInitialSnapshot: false });
  assert.equal(cut.migrated, true);
  assert.match(cut.migratedFrom ?? '', /^backup:/);
  const after = await readMeta(dbFile);
  assert.equal(after.meta.recordsRev, 8, 'records_rev must advance monotonically past restored backup rev 7');
  assert.equal(after.meta.deviceId, origDeviceId, 'empty-DB cutover recovery must preserve backup device_id');
  assert.ok(after.data.records['claude:rev-1']);

  // 2. Default home recovery when ~/.agy-token-tracker does NOT exist (legacyDirExists === false)
  const fakeHome = await temporaryDirectory('cutover-default-home-');
  const saved = [process.env.HOME, process.env.USERPROFILE, process.env.AGENT_USAGE_DOCK_HOME, process.env.AGY_TOKEN_TRACKER_HOME, process.env.AGY_TOKEN_MONITOR_HOME];
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  delete process.env.AGENT_USAGE_DOCK_HOME;
  delete process.env.AGY_TOKEN_TRACKER_HOME;
  delete process.env.AGY_TOKEN_MONITOR_HOME;
  try {
    const defaultDir = path.join(fakeHome, '.agent-usage-dock');
    const defaultDb = await seedStore(defaultDir, [rec('claude:default-home-1')]);
    const origDefaultDevice = (await readMeta(defaultDb)).meta.deviceId!;
    const st = await SqliteUsageStore.open(defaultDb);
    try {
      await st.handle.withWriteTransaction(db => { setMeta(db, 'records_rev', 5); });
    } finally {
      st.close();
    }
    await publishSnapshot(defaultDb, 'daily', { now: Date.parse('2026-12-19T12:00:00Z'), skipIfExists: false });
    for (const name of ['usage.db', 'usage.db-wal', 'usage.db-shm']) await fs.rm(path.join(defaultDir, name), { force: true });

    const res = await ensureCutover(defaultDb, { skipInitialSnapshot: true });
    assert.equal(res.migrated, true);
    assert.match(res.migratedFrom ?? '', /^backup:/);
    const recovered = await readMeta(defaultDb);
    assert.ok(recovered.data.records['claude:default-home-1']);
    assert.equal(recovered.meta.recordsRev, 6);
    assert.equal(recovered.meta.deviceId, origDefaultDevice);
    await assert.rejects(fs.stat(path.join(fakeHome, '.agy-token-tracker')), 'legacy directory must still not be created');
  } finally {
    if (saved[0] === undefined) delete process.env.HOME; else process.env.HOME = saved[0];
    if (saved[1] === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved[1];
    if (saved[2] === undefined) delete process.env.AGENT_USAGE_DOCK_HOME; else process.env.AGENT_USAGE_DOCK_HOME = saved[2];
    if (saved[3] === undefined) delete process.env.AGY_TOKEN_TRACKER_HOME; else process.env.AGY_TOKEN_TRACKER_HOME = saved[3];
    if (saved[4] === undefined) delete process.env.AGY_TOKEN_MONITOR_HOME; else process.env.AGY_TOKEN_MONITOR_HOME = saved[4];
  }
});

test('recoverStore breaks ties by fileCount then descending label, preserves device_id, and rolls back partial quarantine failure', async () => {
  // 1. Tie-breaking by fileCount and descending label + device_id preservation
  const dir = await temporaryDirectory('recover-tiebreak-');
  const dbFile = await seedStore(dir, [rec('claude:v1')]);
  const origDeviceId = (await readMeta(dbFile)).meta.deviceId!;
  const store = await SqliteUsageStore.open(dbFile);
  try {
    await store.handle.withWriteTransaction(db => {
      setMeta(db, 'records_rev', 3);
      upsertFileState(db, path.join(dir, 'f1.jsonl'), { size: 10, mtimeMs: 1, offset: 10 });
    });
  } finally {
    store.close();
  }
  await publishSnapshot(dbFile, 'daily', { now: Date.parse('2026-12-17T12:00:00Z'), skipIfExists: false });

  // Second snapshot: same records_rev=3, same recordCount=1, MORE files (2 files) -> beats 1-file snapshot.
  const store2 = await SqliteUsageStore.open(dbFile);
  try {
    await store2.handle.withWriteTransaction(db => {
      upsertFileState(db, path.join(dir, 'f2.jsonl'), { size: 20, mtimeMs: 2, offset: 20 });
    });
  } finally {
    store2.close();
  }
  await publishSnapshot(dbFile, 'daily', { now: Date.parse('2026-12-18T12:00:00Z'), skipIfExists: false });

  // Third snapshot: same records_rev=3, same recordCount=1, same fileCount=2, NEWER label (2026-12-19 > 2026-12-18) -> must win!
  const store3 = await SqliteUsageStore.open(dbFile);
  try {
    await store3.handle.withWriteTransaction(db => {
      db.prepare('UPDATE records SET session = ? WHERE id = ?').run('s-tie-win', 'claude:v1');
    });
  } finally {
    store3.close();
  }
  await publishSnapshot(dbFile, 'daily', { now: Date.parse('2026-12-19T12:00:00Z'), skipIfExists: false });

  // Physically damage usage.db and test partial quarantine rollback first!
  const damagedBytes = Buffer.from('physically damaged database file!');
  const walBytes = Buffer.from('original wal sidecar bytes');
  await fs.writeFile(dbFile, damagedBytes);
  await fs.writeFile(`${dbFile}-wal`, walBytes);

  const fixedNow = Date.parse('2026-12-20T00:00:00Z');
  const stamp = new Date(fixedNow).toISOString().replace(/[:.]/g, '-');
  const blockingDst = path.join(dir, 'quarantine', `${path.basename(dbFile)}.corrupt-${stamp}`, `${path.basename(dbFile)}-wal`);
  await fs.mkdir(blockingDst, { recursive: true });
  await fs.writeFile(path.join(blockingDst, 'keep'), 'non-empty-dir-blocks-rename');

  await assert.rejects(() => recoverStore(dbFile, { now: fixedNow, confirmNoOtherWindows: true }));
  // Both usage.db (restored from quarantine) and usage.db-wal (never deleted!) must remain intact.
  assert.deepEqual(await fs.readFile(dbFile), damagedBytes);
  assert.deepEqual(await fs.readFile(`${dbFile}-wal`), walBytes);

  // Now recover cleanly with a fresh timestamp and verify winner + device_id preservation.
  const recovered = await recoverStore(dbFile, { now: fixedNow + 1000, confirmNoOtherWindows: true });
  assert.equal(recovered.recoveredFrom, 'usage-2026-12-19.db.gz');
  assert.equal(recovered.recordsRev, 4);
  const after = await readMeta(dbFile);
  assert.equal(after.data.records['claude:v1']?.session, 's-tie-win');
  assert.equal(after.meta.deviceId, origDeviceId, 'recoverStore must preserve the backup device_id');
});

test('restoreFromSnapshot preserves local device_id and sanitizes imported_devices (drops stale peers and self-reference)', async () => {
  const root = await temporaryDirectory('restore-sanitize-');
  const dirA = path.join(root, 'device-a');
  const dirB = path.join(root, 'device-b');
  const dbA = await seedStore(dirA, [rec('claude:local-a')]);
  const dbB = await seedStore(dirB, [rec('claude:snap-b')]);

  const deviceA = (await readMeta(dbA)).meta.deviceId!;
  const deviceB = (await readMeta(dbB)).meta.deviceId!;
  assert.notEqual(deviceA, deviceB);

  // Live store A has a stale peer that does not exist in snapshot B.
  const storeA = await SqliteUsageStore.open(dbA);
  try {
    await storeA.handle.withWriteTransaction(db => {
      setMeta(db, 'imported_devices', {
        'stale-peer-11111111': { lastImportedAt: '2026-12-19T00:00:00.000Z', recordsAdded: 3, totalImported: 3 },
      });
    });

    // Snapshot B carries both a valid peer AND deviceA itself (self-reference when restored onto A).
    const storeB = await SqliteUsageStore.open(dbB);
    try {
      await storeB.handle.withWriteTransaction(db => {
        setMeta(db, 'imported_devices', {
          [deviceA]: { lastImportedAt: '2026-12-18T00:00:00.000Z', recordsAdded: 1, totalImported: 1 },
          'valid-peer-22222222': { lastImportedAt: '2026-12-18T01:00:00.000Z', recordsAdded: 4, totalImported: 9 },
        });
      });
    } finally {
      storeB.close();
    }
    const snapB = await publishSnapshot(dbB, 'daily', { now: Date.parse('2026-12-19T12:00:00Z'), skipIfExists: false });
    assert.ok(snapB.file);

    await restoreFromSnapshot(storeA.handle, snapB.file!);
    const afterA = await readMeta(dbA);
    assert.equal(afterA.meta.deviceId, deviceA, 'restoreFromSnapshot must preserve local device_id');
    assert.equal(afterA.meta.importedDevices?.['stale-peer-11111111'], undefined, 'stale post-snapshot peer must be dropped');
    assert.equal(afterA.meta.importedDevices?.[deviceA], undefined, 'self-reference device_id must be filtered out');
    assert.deepEqual(afterA.meta.importedDevices?.['valid-peer-22222222'], {
      lastImportedAt: '2026-12-18T01:00:00.000Z',
      recordsAdded: 4,
      totalImported: 9,
    });
  } finally {
    storeA.close();
  }
});

test('exportV3Json and exportRollbackPair fail closed on foreign, newer-version, and invalid stores', async () => {
  const root = await temporaryDirectory('export-fail-closed-');
  const { DatabaseSync } = loadNodeSqlite();

  // Foreign DB
  const foreignDb = path.join(root, 'foreign.db');
  const fdb = new DatabaseSync(foreignDb);
  try { fdb.exec('CREATE TABLE t (x INTEGER)'); } finally { fdb.close(); }
  await assert.rejects(() => exportV3Json(foreignDb, path.join(root, 'out-foreign.json')), ForeignDatabaseError);
  await assert.rejects(() => exportRollbackPair(foreignDb, path.join(root, 'rb-foreign')), ForeignDatabaseError);

  // Newer user_version DB
  const newerDb = path.join(root, 'newer.db');
  const ndb = new DatabaseSync(newerDb);
  try {
    initWorkingSchema(ndb);
    ndb.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1000}`);
  } finally { ndb.close(); }
  await assert.rejects(() => exportV3Json(newerDb, path.join(root, 'out-newer.json')), ForeignDatabaseError);
  await assert.rejects(() => exportRollbackPair(newerDb, path.join(root, 'rb-newer')), ForeignDatabaseError);

  // Logically invalid working DB
  const badDb = path.join(root, 'invalid.db');
  const bdb = new DatabaseSync(badDb);
  try {
    initWorkingSchema(bdb);
    bdb.prepare("INSERT INTO records(id, source, day, model, input, cache_read, cache_write, cache_write_1h, output, evidence) VALUES ('claude:bad', 'claude', '2026-12-01', 'claude-sonnet-5-5', 1, 0, 0, 0, 1, '{broken-json')").run();
  } finally { bdb.close(); }
  await assert.rejects(() => exportV3Json(badDb, path.join(root, 'out-bad.json')), CorruptDatabaseError);
  await assert.rejects(() => exportRollbackPair(badDb, path.join(root, 'rb-bad')), CorruptDatabaseError);
});
