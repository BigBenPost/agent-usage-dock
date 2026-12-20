import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  _setSqliteTestHooks,
  loadNodeSqlite,
  loadStoreData,
  openDatabase,
  parseStoreMeta,
  readMetaMap,
  TOMBSTONE_PAYLOAD,
} from '../src/db';
import { ensureCutover, isTombstoneText } from '../src/cutover';
import { refreshUsageV4 } from '../src/ingest';
import { checkPosixHolders, legacyDiskBytes, recoverStore } from '../src/recover';
import { exportRollbackPair, exportV3Json, listV4Snapshots, publishSnapshot, restoreFromSnapshot } from '../src/snapshot';
import { SqliteUsageStore, validateStore } from '../src/sqliteStore';
import { parseStoreData, UsageStore } from '../src/store';
import { currentArchiveFile } from '../src/backup';
import { temporaryDirectory } from './temp';

const sampleRec = (id: string, day = '2026-12-01', output = 20) => ({
  id,
  source: 'claude' as const,
  session: 's1',
  day,
  model: 'claude-sonnet-5-5',
  tokens: { input: 100, output, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0 },
  ts: Date.parse(`${day}T10:00:00Z`),
});

test('A3 & A7: restartable v3->v4 cutover handles crash points, publishes tombstone, and rejects future v3', async () => {
  const dir = await temporaryDirectory('cutover-matrix-');
  const v3File = path.join(dir, 'usage-v3.json');
  const dbFile = path.join(dir, 'usage.db');
  const v3Store = await UsageStore.load(v3File);
  v3Store.add(sampleRec('claude:a', '2026-12-01', 20));
  v3Store.data.files['/x/a.jsonl'] = { size: 10, offset: 10, mtimeMs: 1234.5 };
  await v3Store.save();
  const origBytes = await fs.readFile(v3File, 'utf8');

  // Crash after pending state: v3 gets a concurrent write before resume
  const p1 = await ensureCutover(dbFile, { _stopAfterStep: 'pending', skipInitialSnapshot: true });
  assert.equal(p1.migrated, false);
  const v3Late = await UsageStore.load(v3File);
  v3Late.add(sampleRec('claude:b', '2026-12-02', 30));
  await v3Late.save();

  // Resume from pending through pre-v4
  const p2 = await ensureCutover(dbFile, { _stopAfterStep: 'pre-v4', skipInitialSnapshot: true });
  assert.equal(p2.migrated, false);
  assert.ok(await fs.stat(path.join(dir, 'usage-v3.pre-v4.json')));

  // Complete cutover
  const done = await ensureCutover(dbFile);
  assert.equal(done.migrated, true);
  assert.equal(isTombstoneText(await fs.readFile(v3File, 'utf8')), true);
  assert.equal(await fs.readFile(v3File, 'utf8'), TOMBSTONE_PAYLOAD);

  // Old v3 parser refuses tombstone without modifying it
  assert.throws(() => parseStoreData(TOMBSTONE_PAYLOAD, v3File), /unsupported store version 4/);
  assert.equal(await fs.readFile(v3File, 'utf8'), TOMBSTONE_PAYLOAD);

  // Both pre-crash and late v3 records migrated into v4
  const { DatabaseSync } = loadNodeSqlite();
  const ro = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const loaded = loadStoreData(ro);
    assert.ok(loaded.data.records['claude:a']);
    assert.ok(loaded.data.records['claude:b']);
    assert.equal(loaded.meta.migration?.state, 'done');
  } finally {
    ro.close();
  }

  // Re-running is a no-op; if a real v3 file reappears, it warns without auto-merging
  await fs.writeFile(v3File, origBytes);
  const re = await ensureCutover(dbFile);
  assert.equal(re.migrated, false);
  assert.ok(re.warnings.some(w => /Foreign writer warning/.test(w)));

  // Absent v3 migration still publishes tombstone
  const emptyDir = await temporaryDirectory('cutover-empty-');
  const emptyDb = path.join(emptyDir, 'usage.db');
  await ensureCutover(emptyDb, { skipInitialSnapshot: true });
  assert.equal(isTombstoneText(await fs.readFile(path.join(emptyDir, 'usage-v3.json'), 'utf8')), true);
});

test('A10 & A11: conditional flush snapshots, restore, export --rollback, and recover', async () => {
  const dir = await temporaryDirectory('snap-recover-');
  const claudeRoot = path.join(dir, 'claude', 'projects', 'p1');
  await fs.mkdir(claudeRoot, { recursive: true });
  await fs.writeFile(path.join(claudeRoot, 'c.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: 'cs-1', timestamp: '2026-12-01T10:00:00Z',
    message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: { input_tokens: 100, output: 20 } },
  }) + '\n');

  const dbFile = path.join(dir, 'usage.db');
  await ensureCutover(dbFile, { skipInitialSnapshot: true });
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'claude', claudeHome: path.join(dir, 'claude'), resident: false,
    });
    assert.deepEqual(res.problems, []);

    const snap1 = await publishSnapshot(dbFile, 'flush', { onlyIfRevChanged: true, handle: store.handle });
    assert.ok(snap1.file);
    assert.equal(snap1.skipped, undefined);
    if (process.platform !== 'win32') {
      assert.equal((await fs.stat(snap1.file!)).mode & 0o777, 0o600);
    }

    // Re-running with unchanged records_rev skips duplicate snapshot
    const snap2 = await publishSnapshot(dbFile, 'flush', { onlyIfRevChanged: true, handle: store.handle });
    assert.equal(snap2.skipped, true);

    // Export v3 JSON and rollback pair
    const exportPath = path.join(dir, 'export.json');
    const exp = await exportV3Json(dbFile, exportPath);
    assert.equal(exp.recordCount, 1);
    const parsedExp = parseStoreData(await fs.readFile(exportPath, 'utf8'), exportPath);
    assert.ok(parsedExp.records['claude:msg_1']);

    const rollbackDir = path.join(dir, 'rollback');
    const pair = await exportRollbackPair(dbFile, rollbackDir);
    assert.equal(pair.recordCount, 1);
    assert.ok(await fs.stat(pair.checksumFile));
    assert.ok(await fs.stat(pair.archiveFile));
    assert.ok(await fs.stat(pair.storeFile));
    assert.equal(await fs.stat(currentArchiveFile(pair.storeFile)).then(s => s.size), await fs.stat(pair.archiveFile).then(s => s.size));

    // Delete a record via restore test: restore from snap1 brings back claude:msg_1 with higher records_rev & new epoch
    const oldEpoch = parseStoreMeta(readMetaMap(store.handle.db)).epoch;
    await store.handle.withWriteTransaction(db => { db.exec('DELETE FROM records'); });
    const restored = await restoreFromSnapshot(store.handle, snap1.file!);
    assert.equal(restored.recordCount, 1);
    assert.ok(restored.preRestoreBackup);
    const afterEpoch = parseStoreMeta(readMetaMap(store.handle.db)).epoch;
    assert.notEqual(afterEpoch, oldEpoch);
    assert.equal(loadStoreData(store.handle.db).recordCount, 1);
  } finally {
    store.close();
  }

  // Simulate physical corruption + source log deletion -> recoverStore restores from snapshot!
  await fs.rm(path.join(dir, 'claude'), { recursive: true, force: true });
  await fs.writeFile(dbFile, 'corrupted bytes not sqlite!');
  const rec = await recoverStore(dbFile, { confirmNoOtherWindows: true });
  assert.ok(rec.quarantineDir);
  assert.equal(rec.recordCount, 1);

  const opened = await openDatabase(dbFile, { readOnly: true });
  try {
    const verdict = validateStore(opened.db);
    assert.equal(verdict.valid, true);
    assert.equal(loadStoreData(opened.db).recordCount, 1);
  } finally {
    opened.db.close();
  }

  // Legacy disk bytes helper and lsof check work cleanly
  assert.equal(typeof await legacyDiskBytes(dir), 'number');
  const holders = await checkPosixHolders(dbFile);
  assert.equal(Array.isArray(holders.pids), true);
  assert.ok((await listV4Snapshots(path.join(dir, 'backups'))).length >= 1);

  // Verify A13 gate blocks recover on unsafe SQLite
  try {
    _setSqliteTestHooks({ version: '3.51.2' });
    await assert.rejects(() => recoverStore(dbFile), /Storage unavailable/);
  } finally {
    _setSqliteTestHooks(undefined);
  }
});

test('A3: recoverStore fails closed when no validated snapshot candidate exists', async () => {
  const dir = await temporaryDirectory('recover-fail-closed-');
  const dbFile = path.join(dir, 'usage.db');
  await fs.writeFile(dbFile, 'corrupted-no-backups');
  await assert.rejects(() => recoverStore(dbFile, { confirmNoOtherWindows: true }), /No validated backup/);
  assert.equal(await fs.readFile(dbFile, 'utf8'), 'corrupted-no-backups');

  // Explicit --start-empty --i-understand-facts-may-be-lost succeeds
  const empty = await recoverStore(dbFile, { confirmNoOtherWindows: true, startEmpty: true, understandFactsMayBeLost: true });
  assert.equal(empty.recoveredFrom, 'empty');
  assert.equal(empty.recordCount, 0);
});

test('cross-directory cutover migrates ~/.agy-token-tracker/usage-v3.json to ~/.agent-usage-dock/usage.db', async () => {
  const fakeHome = await temporaryDirectory('cutover-crossdir-');
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  const savedEnv = [process.env.AGENT_USAGE_DOCK_HOME, process.env.AGY_TOKEN_TRACKER_HOME, process.env.AGY_TOKEN_MONITOR_HOME];
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  delete process.env.AGENT_USAGE_DOCK_HOME;
  delete process.env.AGY_TOKEN_TRACKER_HOME;
  delete process.env.AGY_TOKEN_MONITOR_HOME;
  try {
    const legacyDir = path.join(fakeHome, '.agy-token-tracker');
    const newDir = path.join(fakeHome, '.agent-usage-dock');
    const newDb = path.join(newDir, 'usage.db');
    await fs.mkdir(legacyDir, { recursive: true });
    const legacyV3 = path.join(legacyDir, 'usage-v3.json');
    const v3Rec = {
      id: 'claude:cross-1', source: 'claude', session: 's1', day: '2026-12-01', ts: Date.parse('2026-12-01T01:00:00Z'),
      model: 'claude-sonnet-5-5', tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
    };
    const v3Data = { version: 3, records: { [v3Rec.id]: v3Rec }, days: {}, sessions: {}, files: {} };
    await fs.writeFile(legacyV3, JSON.stringify(v3Data));

    const res = await ensureCutover(newDb, { skipInitialSnapshot: true });
    assert.equal(res.migrated, true);
    assert.equal(res.migratedFrom, 'usage-v3.json');
    assert.equal(JSON.parse(await fs.readFile(legacyV3, 'utf8')).version, 4);
    assert.ok(await fs.stat(path.join(legacyDir, 'usage-v3.pre-v4.json')).then(s => s.isFile(), () => false));
    assert.equal(await fs.stat(newDb).then(s => s.isFile(), () => false), true);
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
    if (savedEnv[0] === undefined) delete process.env.AGENT_USAGE_DOCK_HOME; else process.env.AGENT_USAGE_DOCK_HOME = savedEnv[0];
    if (savedEnv[1] === undefined) delete process.env.AGY_TOKEN_TRACKER_HOME; else process.env.AGY_TOKEN_TRACKER_HOME = savedEnv[1];
    if (savedEnv[2] === undefined) delete process.env.AGY_TOKEN_MONITOR_HOME; else process.env.AGY_TOKEN_MONITOR_HOME = savedEnv[2];
  }
});
