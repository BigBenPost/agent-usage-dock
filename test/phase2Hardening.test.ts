import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  APP_ID,
  classifyDatabase,
  encodeAppVersion,
  loadNodeSqlite,
  loadStoreData,
  MIN_COMPATIBLE_SCHEMA_VERSION,
  openDatabase,
  SCHEMA_VERSION,
  setMeta,
  StoreBusyError,
  StoreChangedError,
} from '../src/db';
import { ensureCutover, isTombstoneText } from '../src/cutover';
import { refreshUsageV4 } from '../src/ingest';
import { recoverStore } from '../src/recover';
import { scanAntigravity } from '../src/collectors/antigravity';
import { initWorkingSchema, insertRecordRow, SqliteUsageStore, validateStore } from '../src/sqliteStore';
import type { UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';

const cli = path.join(__dirname, '..', 'src', 'cli.js');

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

const claudeLine = (id: string, ts: string, input: number, output: number, session = 'cs-1') =>
  JSON.stringify({
    type: 'assistant',
    sessionId: session,
    timestamp: ts,
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: input, output_tokens: output } },
  });

function claudeRecord(id: string, over: Partial<UsageRecord> = {}): UsageRecord {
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

/** Sets HOME and the new store-home env var for child processes, clearing every real data-root override. */
function cliEnv(home: string, storeDir = path.join(home, 'shared')): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, AGENT_USAGE_DOCK_HOME: storeDir };
  for (const name of ['AGY_TOKEN_TRACKER_HOME', 'AGY_TOKEN_MONITOR_HOME', 'ANTIGRAVITY_HOME', 'DSH_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CURSOR_USAGE_MONITOR_HOME', 'OPENCODE_DATA_DIR', 'OPENCODE_DB', 'XDG_DATA_HOME']) delete env[name];
  return env;
}

test('Phase 2: SCHEMA_VERSION is a fixed 1005000 schema constant, not package.json derived', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
  const { APP_VERSION } = await import('../src/db');
  assert.equal(pkg.version, '1.5.1');
  assert.equal(APP_VERSION, pkg.version);
  assert.equal(SCHEMA_VERSION, 1_005_000);
  assert.equal(MIN_COMPATIBLE_SCHEMA_VERSION, 1_005_000);
  assert.equal(encodeAppVersion('1.5.0'), SCHEMA_VERSION);
  assert.notEqual(encodeAppVersion('1.6.0'), SCHEMA_VERSION);

  // A future minor release that keeps the layout writes meta.app_version but leaves user_version alone;
  // the current build must still open that database directly with no migration or lockout.
  const dir = await temporaryDirectory('p2-schema-future-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  const rec = claudeRecord('claude:future-1');
  await store.handle.withWriteTransaction(db => {
    insertRecordRow(db, rec);
    setMeta(db, 'app_version', '1.6.0');
    setMeta(db, 'migration', { state: 'done', startedAt: new Date().toISOString() });
  });
  store.close();

  const reopened = await SqliteUsageStore.open(dbFile);
  try {
    assert.equal(reopened.meta.appVersion, '1.6.0');
    assert.equal(reopened.recordCount, 1);
    assert.ok(reopened.data.records['claude:future-1']);
    assert.equal(validateStore(reopened.handle.db).valid, true);
  } finally {
    reopened.close();
  }
});

test('Phase 2: older and newer user_version stores fail closed and stay untouched', async () => {
  const dir = await temporaryDirectory('p2-schema-range-');
  const cases = [
    { label: 'older', userVersion: SCHEMA_VERSION - 1000, kind: 'older-version', message: /older store version/ },
    { label: 'newer', userVersion: SCHEMA_VERSION + 1000, kind: 'newer-version', message: /newer store version/ },
  ] as const;
  for (const c of cases) {
    const dbFile = path.join(dir, `${c.label}.db`);
    const opened = await openDatabase(dbFile, { createIfMissing: true });
    initWorkingSchema(opened.db);
    const rec = claudeRecord(`claude:${c.label}-1`, { day: '2026-12-01' });
    insertRecordRow(opened.db, rec);
    opened.db.exec(`PRAGMA user_version = ${c.userVersion}`);
    opened.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    opened.db.close();

    const before = sha256(await fs.readFile(dbFile));
    assert.equal((await classifyDatabase(dbFile)).kind, c.kind, c.label);
    await assert.rejects(() => openDatabase(dbFile), c.message, `${c.label} openDatabase`);
    await assert.rejects(() => SqliteUsageStore.open(dbFile), c.message, `${c.label} SqliteUsageStore.open`);
    await assert.rejects(() => ensureCutover(dbFile), c.message, `${c.label} ensureCutover`);
    assert.equal(sha256(await fs.readFile(dbFile)), before, `${c.label} database bytes changed`);
  }
});

test('Phase 2: genuine v1.5.0 (1005000) store auto-upgrades atomically even across concurrent opens, and rolls back on corrupt row', async () => {
  const dir = await temporaryDirectory('p2-v150-upgrade-');
  const { DatabaseSync } = loadNodeSqlite();
  const makeV150 = (file: string, rows: Array<[string, string, string]>) => {
    const db = new DatabaseSync(file);
    try {
      db.exec(`PRAGMA application_id = ${APP_ID}`);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('CREATE TABLE records (id TEXT PRIMARY KEY, day TEXT NOT NULL, json TEXT NOT NULL) WITHOUT ROWID');
      db.exec('CREATE TABLE files (path TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL) WITHOUT ROWID');
      db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
      const insMeta = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
      insMeta.run('role', JSON.stringify('working'));
      insMeta.run('epoch', JSON.stringify('ep-v150'));
      insMeta.run('records_rev', '5');
      insMeta.run('snapshot_rev', '-1');
      insMeta.run('files_seq', '0');
      insMeta.run('migration', JSON.stringify({ state: 'done', startedAt: '2026-12-19T00:00:00Z' }));
      const insRec = db.prepare('INSERT INTO records(id, day, json) VALUES (?, ?, ?)');
      for (const [id, day, json] of rows) insRec.run(id, day, json);
    } finally {
      db.close();
    }
  };

  // Concurrent two-window upgrade via ensureCutover + SqliteUsageStore.open
  const okFile = path.join(dir, 'v150-ok.db');
  const r1 = claudeRecord('claude:up-1');
  const r2 = claudeRecord('claude:up-2', { day: '2026-12-02', tokens: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } });
  makeV150(okFile, [[r1.id, r1.day, JSON.stringify(r1)], [r2.id, r2.day, JSON.stringify(r2)]]);
  assert.equal((await classifyDatabase(okFile)).kind, 'upgradeable-v150');
  await assert.rejects(() => openDatabase(okFile, { readOnly: true }), /requires upgrade/);

  const cut = await ensureCutover(okFile, { surface: 'editor' });
  assert.equal(cut.migrated, false);
  const [winA, winB] = await Promise.all([
    SqliteUsageStore.open(okFile, { surface: 'editor', resident: 'summary' }),
    SqliteUsageStore.open(okFile, { surface: 'editor', resident: 'summary' }),
  ]);
  try {
    assert.equal(winA.recordCount, 2);
    assert.equal(winB.recordCount, 2);
    assert.ok(winA.data.days['2026-12-01']);
    assert.ok(winA.data.days['2026-12-02']);
    assert.deepEqual(winA.data.records, {});
    assert.equal((await classifyDatabase(okFile)).kind, 'working');
  } finally {
    winA.close();
    winB.close();
  }

  // Corrupt v1.5.0 row rolls back DDL + user_version leaving DB at 1005000 untouched
  const badFile = path.join(dir, 'v150-bad.db');
  makeV150(badFile, [['claude:bad', '2026-12-01', '{broken-json']]);
  await assert.rejects(() => SqliteUsageStore.open(badFile), /invalid JSON/);
  assert.equal((await classifyDatabase(badFile)).kind, 'upgradeable-v150');
});

test('Phase 2: SqliteUsageStore.open refuses a store whose rows fail streaming validation', async () => {
  const dir = await temporaryDirectory('p2-open-invalid-');
  const dbFile = path.join(dir, 'usage.db');
  const opened = await openDatabase(dbFile, { createIfMissing: true });
  initWorkingSchema(opened.db);
  opened.db.prepare("INSERT INTO records(id, source, day, model, input, cache_read, cache_write, cache_write_1h, output, evidence) VALUES ('claude:bad-json', 'claude', '2026-12-01', 'claude-sonnet-5-5', 1, 0, 0, 0, 1, '{\"broken\":')").run();
  opened.db.close();

  await assert.rejects(() => SqliteUsageStore.open(dbFile), /invalid evidence JSON/);
  await assert.rejects(() => SqliteUsageStore.open(dbFile, { readOnly: true }), /invalid evidence JSON/);

  const dayDb = path.join(dir, 'day-mismatch.db');
  const openedDay = await openDatabase(dayDb, { createIfMissing: true });
  initWorkingSchema(openedDay.db);
  openedDay.db.prepare("INSERT INTO records(id, source, day, model, input, cache_read, cache_write, cache_write_1h, output) VALUES ('claude:bad-day', 'claude', 'invalid-day', 'claude-sonnet-5-5', 1, 0, 0, 0, 1)").run();
  openedDay.db.close();
  await assert.rejects(() => SqliteUsageStore.open(dayDb), /invalid day/);
});

test('Phase 2: recoverStore refuses to quarantine a healthy working store', async () => {
  const dir = await temporaryDirectory('p2-recover-healthy-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const rec = claudeRecord('claude:healthy-1');
    await store.handle.withWriteTransaction(db => {
      insertRecordRow(db, rec);
      setMeta(db, 'migration', { state: 'done', startedAt: new Date().toISOString() });
    });
  } finally {
    store.close();
  }
  const before = sha256(await fs.readFile(dbFile));
  await assert.rejects(() => recoverStore(dbFile, { confirmNoOtherWindows: true }), /healthy.*refusing/i);
  assert.equal(sha256(await fs.readFile(dbFile)), before);
  await assert.rejects(fs.stat(path.join(dir, 'quarantine')));
});

test('Phase 2: lost db beside a tombstone reseeds from the validated backup, then from usage-v3.pre-v4.json', async () => {
  const dir = await temporaryDirectory('p2-tombstone-reseed-');
  const v3File = path.join(dir, 'usage-v3.json');
  const dbFile = path.join(dir, 'usage.db');
  const rec = claudeRecord('claude:reseed-1');
  const v3Data = { version: 3, records: { [rec.id]: rec }, days: {}, sessions: {}, files: {} };
  await fs.writeFile(v3File, JSON.stringify(v3Data));

  const first = await ensureCutover(dbFile, { skipInitialSnapshot: false });
  assert.equal(first.migrated, true);
  assert.equal(isTombstoneText(await fs.readFile(v3File, 'utf8')), true);
  assert.ok(await fs.stat(path.join(dir, 'usage-v3.pre-v4.json')).then(s => s.isFile(), () => false));
  const backups = path.join(dir, 'backups');
  const snaps = (await fs.readdir(backups)).filter(n => n.endsWith('.db.gz'));
  assert.ok(snaps.length > 0, 'expected a daily v4 snapshot to exist');

  // The database disappears but the tombstone and a validated v4 snapshot remain: the snapshot wins.
  for (const name of ['usage.db', 'usage.db-wal', 'usage.db-shm']) await fs.rm(path.join(dir, name), { force: true });
  const fromBackup = await ensureCutover(dbFile, { skipInitialSnapshot: true });
  assert.equal(fromBackup.migrated, true);
  assert.match(fromBackup.migratedFrom ?? '', /^backup:/);
  const afterBackup = await SqliteUsageStore.open(dbFile, { readOnly: true });
  try {
    assert.ok(afterBackup.data.records['claude:reseed-1']);
    assert.equal(afterBackup.meta.migration?.state, 'done');
  } finally {
    afterBackup.close();
  }

  // No snapshot left: the pre-v4 store beside the tombstone is preferred over the archive alone.
  for (const name of ['usage.db', 'usage.db-wal', 'usage.db-shm']) await fs.rm(path.join(dir, name), { force: true });
  await fs.rm(backups, { recursive: true, force: true });
  const fromPreV4 = await ensureCutover(dbFile, { skipInitialSnapshot: true });
  assert.equal(fromPreV4.migrated, true);
  assert.equal(fromPreV4.migratedFrom, 'usage-v3.pre-v4.json');
  const afterPreV4 = await SqliteUsageStore.open(dbFile, { readOnly: true });
  try {
    assert.ok(afterPreV4.data.records['claude:reseed-1']);
    assert.equal(afterPreV4.recordCount, 1);
  } finally {
    afterPreV4.close();
  }
});

test('Phase 2: a brand-new user with no legacy folder gets no tombstone', async () => {
  const fakeHome = await temporaryDirectory('p2-new-user-');
  const saved = [process.env.HOME, process.env.USERPROFILE, process.env.AGENT_USAGE_DOCK_HOME, process.env.AGY_TOKEN_TRACKER_HOME, process.env.AGY_TOKEN_MONITOR_HOME];
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  delete process.env.AGENT_USAGE_DOCK_HOME;
  delete process.env.AGY_TOKEN_TRACKER_HOME;
  delete process.env.AGY_TOKEN_MONITOR_HOME;
  try {
    const storeDir = path.join(fakeHome, '.agent-usage-dock');
    const dbFile = path.join(storeDir, 'usage.db');
    await ensureCutover(dbFile, { skipInitialSnapshot: true });
    assert.ok(await fs.stat(dbFile).then(s => s.isFile(), () => false));
    await assert.rejects(fs.stat(path.join(fakeHome, '.agy-token-tracker')));
  } finally {
    if (saved[0] === undefined) delete process.env.HOME; else process.env.HOME = saved[0];
    if (saved[1] === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved[1];
    if (saved[2] === undefined) delete process.env.AGENT_USAGE_DOCK_HOME; else process.env.AGENT_USAGE_DOCK_HOME = saved[2];
    if (saved[3] === undefined) delete process.env.AGY_TOKEN_TRACKER_HOME; else process.env.AGY_TOKEN_TRACKER_HOME = saved[3];
    if (saved[4] === undefined) delete process.env.AGY_TOKEN_MONITOR_HOME; else process.env.AGY_TOKEN_MONITOR_HOME = saved[4];
  }
});

test('Phase 2: cli check exits 1 for an INVALID working store and for a DAMAGED file, 0 when healthy', async () => {
  const home = await temporaryDirectory('p2-cli-check-');
  const storeDir = path.join(home, 'shared');
  await fs.mkdir(storeDir, { recursive: true });
  const dbFile = path.join(storeDir, 'usage.db');

  // Healthy
  const opened = await openDatabase(dbFile, { createIfMissing: true });
  initWorkingSchema(opened.db);
  const rec = claudeRecord('claude:check-1');
  insertRecordRow(opened.db, rec);
  opened.db.close();
  let res = spawnSync(process.execPath, [cli, 'check'], { env: cliEnv(home, storeDir), encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Health: OK/);

  // Working store, invalid row
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbFile);
  db.exec("UPDATE records SET evidence = '{not-json'");
  db.close();
  res = spawnSync(process.execPath, [cli, 'check'], { env: cliEnv(home, storeDir), encoding: 'utf8' });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /Health: INVALID/);

  // Physically damaged file
  await fs.writeFile(dbFile, 'not a sqlite database at all');
  res = spawnSync(process.execPath, [cli, 'check'], { env: cliEnv(home, storeDir), encoding: 'utf8' });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /Health: DAMAGED/);
});

test('Phase 1 follow-up: a writer started later from the same async chain queues behind the first', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p2-delayed-concurrency-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const h = store.handle;
    const order: string[] = [];
    const p1 = h.withWriteTransaction(async () => {
      order.push('first-start');
      await new Promise(resolve => setTimeout(resolve, 80));
      order.push('first-end');
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    const p2 = h.withWriteTransaction(() => { order.push('second'); });
    await Promise.all([p1, p2]);
    assert.deepEqual(order, ['first-start', 'first-end', 'second']);
  } finally {
    store.close();
  }
});

test('Phase 1 follow-up: scanAntigravity rethrows store errors raised by its transcript spill hook', async () => {
  const root = await temporaryDirectory('p2-agy-spill-');
  const brainDir = path.join(root, 'brain');
  const dir = path.join(brainDir, 'conv-1', '.system_generated', 'logs');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'transcript.jsonl'), JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    created_at: '2026-11-07T12:01:00Z',
    input_tokens: 5000,
    output_tokens: 400,
  }) + '\n');
  const dbFile = path.join(root, 'usage.db');

  const problemsA: string[] = [];
  await assert.rejects(
    scanAntigravity(brainDir, path.join(root, 'empty.db'), {}, () => undefined, problemsA, undefined, {
      onChunkComplete: () => { throw new StoreBusyError(dbFile); },
    }),
    StoreBusyError,
  );
  assert.deepEqual(problemsA, []);

  const problemsB: string[] = [];
  await assert.rejects(
    scanAntigravity(brainDir, path.join(root, 'empty.db'), {}, () => undefined, problemsB, undefined, {
      onChunkComplete: () => { throw new StoreChangedError(dbFile); },
    }),
    StoreChangedError,
  );
  assert.deepEqual(problemsB, []);
});

test('Phase 2: a mid-spill failure in one source rolls back SQLite, releases mutex, isolates resident cache, and healthy sources commit', { timeout: 30_000 }, async () => {
  const dir = await temporaryDirectory('p2-d11-isolation-');
  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p2'), { recursive: true });
  await fs.writeFile(
    path.join(claudeHome, 'projects', 'p2', 'c.jsonl'),
    [
      claudeLine('msg_p2_a', '2026-12-01T10:00:00Z', 100, 20),
      claudeLine('msg_p2_b', '2026-12-01T10:01:00Z', 120, 30),
    ].join('\n') + '\n',
  );

  const agyHome = path.join(dir, 'agy');
  const transcript = path.join(agyHome, 'brain', 'agy-1', '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(transcript, JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-01T10:00:00Z',
    input_tokens: 5000,
    cache_read_tokens: 15000,
    output_tokens: 400,
  }) + '\n');

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const boom = new Error('claude fixture failed mid-spill');
    let spilledSeen = false;
    const res = await refreshUsageV4(store.handle, agyHome, false, {
      source: 'all',
      antigravityEnabled: true,
      claudeEnabled: true,
      claudeHome,
      dshEnabled: false,
      codexEnabled: false,
      opencodeEnabled: false,
      cursorSyncEnabled: false,
      sinkBudget: { maxRecords: 1, maxJsonBytes: Infinity },
      resident: true,
      residentData: store.data,
      residentEpoch: store.meta.epoch,
      residentRecordsRev: store.meta.recordsRev,
      onResidentUpdate: (data, count, rev, epoch, meta) => {
        store.data = data;
        store.recordCount = count;
        if (meta) store.meta = meta;
        else store.meta = { ...store.meta, epoch, recordsRev: rev };
      },
      now: Date.parse('2026-12-18T12:00:00Z'),
      onProgress: p => {
        if (p.phase === 'spill' && p.source === 'claude') {
          spilledSeen = true;
          throw boom;
        }
      },
    });
    assert.equal(spilledSeen, true, 'Claude must actually spill into an open write session before throwing');
    const statuses = Object.fromEntries(res.sources.map(s => [s.source, s.status]));
    assert.equal(statuses.antigravity, 'ok');
    assert.equal(statuses.claude, 'incomplete');
    assert.ok(res.problems.includes('claude fixture failed mid-spill'));
    assert.ok(res.writtenSources.includes('antigravity'));
    assert.ok(!res.writtenSources.includes('claude'));

    const loaded = loadStoreData(store.handle.db);
    assert.ok(Object.keys(loaded.data.records).some(id => id.startsWith('antigravity:')));
    assert.ok(!Object.keys(loaded.data.records).some(id => id.startsWith('claude:')), 'spilled Claude rows must be rolled back from SQLite');
    assert.deepEqual(Object.keys(store.data.records).sort(), Object.keys(loaded.data.records).sort(), 'resident cache must match SQLite after per-source rollback');
    assert.equal(loaded.meta.sourceHealth?.claude?.status, 'incomplete');
    assert.ok(loaded.meta.sourceHealth?.claude?.problems.some(p => /claude fixture failed mid-spill/.test(p)));
    assert.ok(loaded.meta.health?.problems.some(p => /claude fixture failed mid-spill/.test(p)));

    // Without the injected spill failure, Claude commits cleanly; verify mutex is free and both records persist.
    const recovered = await refreshUsageV4(store.handle, agyHome, false, {
      source: 'all',
      antigravityEnabled: true,
      claudeEnabled: true,
      claudeHome,
      dshEnabled: false,
      codexEnabled: false,
      opencodeEnabled: false,
      cursorSyncEnabled: false,
      resident: true,
      residentData: store.data,
      residentEpoch: store.meta.epoch,
      residentRecordsRev: store.meta.recordsRev,
      onResidentUpdate: (data, count, rev, epoch, meta) => {
        store.data = data;
        store.recordCount = count;
        if (meta) store.meta = meta;
        else store.meta = { ...store.meta, epoch, recordsRev: rev };
      },
      now: Date.parse('2026-12-18T12:05:00Z'),
    });
    assert.equal(Object.fromEntries(recovered.sources.map(s => [s.source, s.status])).claude, 'ok');
    const after = loadStoreData(store.handle.db);
    assert.ok(after.data.records['claude:msg_p2_a']);
    assert.ok(after.data.records['claude:msg_p2_b']);
    assert.deepEqual(Object.keys(store.data.records).sort(), Object.keys(after.data.records).sort());
    assert.equal(after.meta.sourceHealth?.claude?.status, 'ok');
  } finally {
    store.close();
  }
});

test('Phase 2: resident cache stays isolated when a pre-commit error rolls back a source with local patches', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p2-resident-isolation-');
  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p1'), { recursive: true });
  await fs.writeFile(path.join(claudeHome, 'projects', 'p1', 'c.jsonl'), claudeLine('msg_keep', '2026-12-01T10:00:00Z', 100, 20) + '\n');

  const cursorHome = path.join(dir, 'cursor');
  await fs.mkdir(cursorHome, { recursive: true });
  await fs.writeFile(path.join(cursorHome, 'usage.json'), JSON.stringify({
    version: 1,
    events: [[Date.parse('2026-12-01T11:00:00Z'), 'claude-sonnet-5-5', 80, 15, 0, 0, 0, 0]],
  }));

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    // Inject a non-SQLite error right after cursor inserts rows into SQLite (when updating cursorSync meta)
    // so cursor's transaction rolls back while Claude commits normally in the same pass.
    const origPrepare = store.handle.db.prepare.bind(store.handle.db);
    let cursorInserted = false;
    (store.handle.db as { prepare: typeof store.handle.db.prepare }).prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.startsWith('INSERT INTO records')) {
        const origRun = stmt.run.bind(stmt);
        stmt.run = ((...args: unknown[]) => {
          if (typeof args[0] === 'string' && args[0].startsWith('cursor:')) cursorInserted = true;
          return origRun(...(args as Parameters<typeof origRun>));
        }) as typeof stmt.run;
      }
      if (cursorInserted && sql.startsWith('INSERT INTO meta')) {
        const origRun = stmt.run.bind(stmt);
        stmt.run = ((...args: unknown[]) => {
          if (args[0] === 'cursorSync') throw new Error('cursor-pre-commit-boom');
          return origRun(...(args as Parameters<typeof origRun>));
        }) as typeof stmt.run;
      }
      return stmt;
    }) as typeof store.handle.db.prepare;

    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy-missing'), false, {
      source: 'all',
      antigravityEnabled: false,
      dshEnabled: false,
      claudeEnabled: true,
      claudeHome,
      codexEnabled: false,
      opencodeEnabled: false,
      cursorSyncEnabled: true,
      cursorMonitorHome: cursorHome,
      forceCursorSync: true,
      resident: true,
      residentData: store.data,
      residentEpoch: store.meta.epoch,
      residentRecordsRev: store.meta.recordsRev,
      onResidentUpdate: (data, count, rev, epoch, meta) => {
        store.data = data;
        store.recordCount = count;
        if (meta) store.meta = meta;
        else store.meta = { ...store.meta, epoch, recordsRev: rev };
      },
      now: Date.parse('2026-12-18T12:00:00Z'),
    });
    (store.handle.db as { prepare: typeof store.handle.db.prepare }).prepare = origPrepare;

    assert.equal(cursorInserted, true, 'cursor must have inserted records before the pre-commit throw');
    const statuses = Object.fromEntries(res.sources.map(s => [s.source, s.status]));
    assert.equal(statuses.claude, 'ok');
    assert.equal(statuses.cursor, 'incomplete');
    const loaded = loadStoreData(store.handle.db);
    assert.ok(loaded.data.records['claude:msg_keep']);
    assert.ok(!Object.keys(loaded.data.records).some(id => id.startsWith('cursor:')), 'rolled-back cursor rows must not exist in SQLite');
    assert.ok(!Object.keys(store.data.records).some(id => id.startsWith('cursor:')), 'rolled-back cursor rows must not leak into resident cache');
    assert.deepEqual(Object.keys(store.data.records).sort(), Object.keys(loaded.data.records).sort());
  } finally {
    store.close();
  }
});

async function seedLargeStore(dbFile: string, count: number): Promise<void> {
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const day = '2026-12-01';
    const base = Date.parse('2026-12-01T00:00:00Z');
    await store.handle.withWriteTransaction(db => {
      for (let i = 0; i < count; i++) {
        const rec: UsageRecord = {
          id: `claude:mem-${i}`,
          source: 'claude',
          model: 'claude-sonnet-5-5',
          day,
          ts: base + i,
          session: `s-${i % 5000}`,
          tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
        };
        insertRecordRow(db, rec);
      }
      setMeta(db, 'migration', { state: 'done', startedAt: new Date().toISOString() });
      setMeta(db, 'records_rev', 1);
      setMeta(db, 'snapshot_rev', -1);
    });
  } finally {
    store.close();
  }
}

/** Runs cli flush in a --max-old-space-size=256 child and returns its peak RSS (KiB) plus the process result. */
async function flushWithMemoryLimit(dir: string, claudeHome: string) {
  const measureFile = path.join(dir, 'measure-rss.cjs');
  const measureOut = path.join(dir, 'peak-rss.txt');
  await fs.writeFile(measureFile, [
    "const fs = require('fs');",
    "process.on('exit', () => { try { fs.writeFileSync(process.env.DOCK_MEASURE_FILE, String(process.resourceUsage().maxRSS)); } catch {} });",
  ].join('\n'));
  await fs.mkdir(path.join(claudeHome, 'projects'), { recursive: true });
  const res = spawnSync(process.execPath, [
    '--max-old-space-size=256',
    '--require', measureFile,
    cli, 'flush', '--source', 'claude', '--claude-home', claudeHome,
  ], {
    env: { ...cliEnv(dir, dir), DOCK_MEASURE_FILE: measureOut },
    encoding: 'utf8',
    timeout: 590_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const rssKb = Number((await fs.readFile(measureOut, 'utf8').catch(() => '0')).trim());
  return { ...res, rssKb };
}

async function assertMemoryBoundedFlush(count: number): Promise<void> {
  const dir = await temporaryDirectory(`p2-mem-${count}-`);
  const dbFile = path.join(dir, 'usage.db');
  await seedLargeStore(dbFile, count);
  const res = await flushWithMemoryLimit(dir, path.join(dir, 'claude'));
  assert.equal(res.status, 0, `flush exited ${res.status}: ${String(res.stderr).slice(-2000)}`);
  assert.match(res.stdout, /records added or updated from 0 changed files/);
  assert.ok(res.rssKb > 0, 'expected the RSS measurement to be recorded');
  assert.ok(res.rssKb <= 250 * 1024, `peak RSS ${(res.rssKb / 1024).toFixed(1)} MiB exceeds 250 MiB`);
  const backups = path.join(dir, 'backups');
  const snaps = (await fs.readdir(backups)).filter(n => n.endsWith('.db.gz'));
  assert.ok(snaps.length > 0, 'post-flush publishSnapshot should have written a snapshot');
}

test('Phase 2: 300K-row cli flush plus post-flush snapshot stays under 256 MB heap and 250 MiB peak RSS', { timeout: 300_000 }, async () => {
  await assertMemoryBoundedFlush(300_000);
});
