import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { publishSnapshot } from '../src/snapshot';
import {
  classifyDatabase,
  CorruptDatabaseError,
  DEFAULT_CACHE_PRAGMA_KB,
  loadNodeSqlite,
  loadStoreData,
  setMeta,
  SPILL_CACHE_PRAGMA_KB,
  StoreBusyError,
  StoreChangedError,
} from '../src/db';
import { bumpRecordsRev, insertRecordRow, SqliteUsageStore, upsertFileState, validateStore, writeLastWriter } from '../src/sqliteStore';
import { refreshUsageV4 } from '../src/ingest';
import { scanDir } from '../src/collectors/lines';
import type { UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';

const claudeLine = (id: string, ts: string, input: number, output: number, session = 'cs-1') =>
  JSON.stringify({
    type: 'assistant',
    sessionId: session,
    timestamp: ts,
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: input, output_tokens: output } },
  });

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function sampleRecord(id: string, over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id,
    source: 'claude',
    model: 'claude-sonnet-5-5',
    day: '2026-12-02',
    ts: Date.parse('2026-12-02T10:00:00Z'),
    tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
    ...over,
  };
}

const cli = path.join(__dirname, '..', 'src', 'cli.js');

function cliEnv(storeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_USAGE_DOCK_HOME: storeDir };
  delete env.AGY_TOKEN_TRACKER_HOME;
  delete env.AGY_TOKEN_MONITOR_HOME;
  return env;
}

test('Phase 1: spilled scan publishes the daily snapshot before opening its write session', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-spill-snap-');
  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p1'), { recursive: true });
  const lines: string[] = [];
  for (let i = 0; i < 5; i++) lines.push(claudeLine(`msg_${i}`, `2026-12-01T10:0${i}:00Z`, 100 + i, 20 + i));
  await fs.writeFile(path.join(claudeHome, 'projects', 'p1', 'a.jsonl'), lines.join('\n') + '\n');

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  let snapshotFile: string | undefined;
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy-missing'), false, {
      source: 'claude',
      claudeEnabled: true,
      claudeHome,
      sinkBudget: { maxRecords: 1, maxJsonBytes: Infinity },
      resident: false,
      now: Date.parse('2026-12-18T12:00:00Z'),
      onBeforeFirstWrite: async (nowMs) => {
        const snap = await publishSnapshot(dbFile, 'daily', { now: nowMs, handle: store.handle });
        snapshotFile = snap.file;
      },
    });
    assert.deepEqual(res.problems, []);
    assert.equal(res.spilled, true);
    assert.ok(snapshotFile);
    await fs.stat(snapshotFile!);
    const loaded = loadStoreData(store.handle.db);
    assert.equal(Object.keys(loaded.data.records).length, 5);
  } finally {
    store.close();
  }
});

test('Phase 1: DSH conflict releases the session mutex, records DSH incomplete, and healthy sources still commit', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-dsh-conflict-');
  const dshHome = path.join(dir, 'dsh');
  const sessDir = path.join(dshHome, 'sessions', 'workspace', 'session-fixture');
  await fs.mkdir(sessDir, { recursive: true });
  const monday = Date.parse('2026-11-16T01:00:00Z');
  const header = { type: 'session', version: 4, id: 'session-fixture', createdAt: monday, cwd: '/private/project' };
  const event = (seq: number, type: string, data: unknown) => ({ seq, type, data, time: monday });
  const request = (seq: number) => event(seq, 'request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-flash' } }, reason: 'initial' });
  const message = (seq: number) => event(seq, 'assistant/message', {
    turn: 0,
    step: 0,
    message: { source: { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' } },
    stream: [],
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0 },
  });
  const compress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
  assert.ok(compress, 'zstd support is required');
  const raw = [header, request(0), message(1)].map(r => JSON.stringify(r)).join('\n') + '\n';
  await fs.writeFile(path.join(sessDir, 'session.v4.jsonl.zstd'), compress!(Buffer.from(raw)));

  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p1'), { recursive: true });
  await fs.writeFile(path.join(claudeHome, 'projects', 'p1', 'c.jsonl'), claudeLine('msg_ok', '2026-12-01T10:00:00Z', 100, 20) + '\n');

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const existing: UsageRecord = {
      id: 'dsh:session-fixture:0',
      source: 'dsh',
      session: 'session-fixture',
      provider: 'deepseek',
      model: 'deepseek-flash',
      day: '2026-11-16',
      ts: monday,
      tokens: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0 },
      evidence: { kind: 'transcript', revision: 1, parserVersion: 4, dshCall: { version: 1, sequences: [0, 1] } },
    };
    await store.handle.withWriteTransaction(db => {
      insertRecordRow(db, existing);
    });

    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy-missing'), false, {
      source: 'all',
      antigravityEnabled: false,
      dshEnabled: true,
      dshHome,
      claudeEnabled: true,
      claudeHome,
      codexEnabled: false,
      cursorSyncEnabled: false,
      resident: false,
      now: Date.parse('2026-12-18T12:00:00Z'),
    });
    assert.ok(res.problems.some(p => /Conflicting DSH call identity evidence/.test(p)));
    const statuses = Object.fromEntries(res.sources.map(s => [s.source, s.status]));
    assert.equal(statuses.dsh, 'incomplete');
    assert.equal(statuses.claude, 'ok');
    assert.ok(res.writtenSources.includes('claude'));
    assert.ok(!res.writtenSources.includes('dsh'));

    const loaded = loadStoreData(store.handle.db);
    assert.ok(loaded.data.records['claude:msg_ok']);
    assert.ok(loaded.data.records[existing.id]);
    const dshIds = Object.keys(loaded.data.records).filter(id => id.startsWith('dsh:'));
    assert.deepEqual(dshIds, [existing.id]);
    assert.equal(loaded.meta.sourceHealth?.dsh?.status, 'incomplete');
    assert.ok(loaded.meta.health?.problems.some(p => /Conflicting DSH call identity evidence/.test(p)));
  } finally {
    store.close();
  }
});

test('Phase 1: DbHandle rejects same-chain re-entry but queues unrelated concurrent writers', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-reentrant-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const h = store.handle;
    await assert.rejects(
      h.withWriteTransaction(async () => {
        await h.withWriteTransaction(() => undefined);
      }),
      /Re-entrant write transaction/,
    );

    const session = await h.beginWriteSession();
    try {
      await assert.rejects(h.withWriteTransaction(() => undefined), /Re-entrant write transaction/);
      await assert.rejects(h.beginWriteSession(), /Re-entrant write transaction/);
    } finally {
      session.rollback();
      session.release();
    }

    const order: string[] = [];
    const first = h.withWriteTransaction(async () => {
      order.push('first-start');
      await sleep(30);
      order.push('first-end');
    });
    const second = h.withWriteTransaction(() => { order.push('second'); });
    await Promise.all([first, second]);
    assert.deepEqual(order, ['first-start', 'first-end', 'second']);
  } finally {
    store.close();
  }
});

test('Phase 1: throwing onInvalidate preserves primary error, restores cache_size, releases mutex, and failed COMMIT invalidates once', async () => {
  const dir = await temporaryDirectory('p1-invalidate-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const h = store.handle;
    let invalidateCalls = 0;
    let cacheDuringInvalidate: number | undefined;
    await assert.rejects(
      h.withWriteTransaction(() => { throw new Error('body-failed'); }, {
        cacheSizeKb: SPILL_CACHE_PRAGMA_KB,
        onInvalidate: () => {
          invalidateCalls++;
          cacheDuringInvalidate = Number((h.db.prepare('PRAGMA cache_size').get() as { cache_size?: unknown } | undefined)?.cache_size);
          throw new Error('invalidate-failed');
        },
      }),
      /body-failed/,
    );
    assert.equal(invalidateCalls, 1);
    assert.equal(cacheDuringInvalidate, DEFAULT_CACHE_PRAGMA_KB);
    // If releaseMutex had been skipped, this would hang on the leaked mutex.
    await h.withWriteTransaction(db => {
      db.prepare("INSERT INTO meta(key, value) VALUES ('probe', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify('ok'));
    });

    let invalidations = 0;
    const session = await h.beginWriteSession({ onInvalidate: () => { invalidations++; } });
    session.db.exec('ROLLBACK');
    assert.throws(() => session.commit(), /commit/i);
    session.release();
    assert.equal(invalidations, 1);

    await h.withWriteTransaction(db => { db.prepare('SELECT 1').get(); });
  } finally {
    store.close();
  }
});

test('Phase 1: scanDir rethrows store errors from spill hooks instead of swallowing them as file problems', async () => {
  const dir = await temporaryDirectory('p1-scandir-');
  const root = path.join(dir, 'logs');
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'a.jsonl'), '{"x":1}\n');
  const dbFile = path.join(dir, 'usage.db');

  const problemsA: string[] = [];
  await assert.rejects(
    scanDir(root, {}, () => undefined, problemsA, { onChunkComplete: () => { throw new StoreBusyError(dbFile); } }),
    StoreBusyError,
  );
  assert.deepEqual(problemsA, []);

  const problemsB: string[] = [];
  await assert.rejects(
    scanDir(root, {}, () => undefined, problemsB, { onChunkComplete: () => { throw new StoreChangedError(dbFile); } }),
    StoreChangedError,
  );
  assert.deepEqual(problemsB, []);
});

type ApplyResident = (data: SqliteUsageStore['data'], count: number, rev: number, epoch: string) => void;

function applyToStore(store: SqliteUsageStore): ApplyResident {
  return (data, count, rev, epoch) => {
    store.data = data;
    store.recordCount = count;
    store.meta = {
      ...store.meta,
      epoch,
      recordsRev: rev,
      ...(data.health ? { health: data.health } : {}),
      ...(data.sourceHealth ? { sourceHealth: data.sourceHealth } : {}),
      ...(data.cursorSync ? { cursorSync: data.cursorSync } : {}),
    };
  };
}

test('Phase 1: resident cache reloads when the CLI advanced records_rev', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-cli-resident-');
  const storeDir = path.join(dir, 'store');
  const dbFile = path.join(storeDir, 'usage.db');
  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p1'), { recursive: true });
  await fs.writeFile(path.join(claudeHome, 'projects', 'p1', 'c1.jsonl'), claudeLine('msg_a', '2026-12-01T10:00:00Z', 100, 20) + '\n');

  const windowA = await SqliteUsageStore.open(dbFile);
  try {
    const apply = applyToStore(windowA);
    await refreshUsageV4(windowA.handle, path.join(dir, 'agy-missing'), false, {
      source: 'claude',
      claudeEnabled: true,
      claudeHome,
      resident: true,
      residentData: windowA.data,
      residentEpoch: windowA.meta.epoch,
      residentRecordsRev: windowA.meta.recordsRev,
      onResidentUpdate: apply,
      now: Date.parse('2026-12-18T12:00:00Z'),
    });
    assert.ok(windowA.data.records['claude:msg_a']);
    const loadedEpoch = windowA.meta.epoch;
    const loadedRev = windowA.meta.recordsRev;

    await fs.writeFile(path.join(claudeHome, 'projects', 'p1', 'c2.jsonl'), claudeLine('msg_b', '2026-12-02T10:00:00Z', 50, 10, 'cs-2') + '\n');
    const cliRun = spawnSync(process.execPath, [
      cli, 'flush', '--source', 'claude', '--claude-home', claudeHome, '--home', path.join(dir, 'agy-missing'),
    ], { env: cliEnv(storeDir), encoding: 'utf8' });
    assert.equal(cliRun.status, 0, `stdout:\n${cliRun.stdout}\nstderr:\n${cliRun.stderr}`);

    let updates = 0;
    const res = await refreshUsageV4(windowA.handle, path.join(dir, 'agy-missing'), false, {
      source: 'claude',
      claudeEnabled: true,
      claudeHome,
      resident: true,
      residentData: windowA.data,
      residentEpoch: loadedEpoch,
      residentRecordsRev: loadedRev,
      onResidentUpdate: (data, count, rev, epoch) => { updates++; apply(data, count, rev, epoch); },
      now: Date.parse('2026-12-18T12:01:00Z'),
    });
    assert.equal(res.changed, 0);
    assert.ok(updates > 0);
    assert.ok(windowA.data.records['claude:msg_a']);
    assert.ok(windowA.data.records['claude:msg_b']);
    assert.ok(Object.keys(windowA.data.files).some(k => k.endsWith('c2.jsonl')));
  } finally {
    windowA.close();
  }
});

test('Phase 1: resident cache reloads when this window writes alongside another writer', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-two-window-');
  const dbFile = path.join(dir, 'usage.db');
  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p1'), { recursive: true });
  await fs.writeFile(path.join(claudeHome, 'projects', 'p1', 'c1.jsonl'), claudeLine('msg_init', '2026-12-01T10:00:00Z', 100, 20) + '\n');

  const windowA = await SqliteUsageStore.open(dbFile);
  const windowB = await SqliteUsageStore.open(dbFile);
  try {
    const applyA = applyToStore(windowA);
    await refreshUsageV4(windowA.handle, path.join(dir, 'agy-missing'), false, {
      source: 'claude', claudeEnabled: true, claudeHome, resident: true,
      residentData: windowA.data, residentEpoch: windowA.meta.epoch, residentRecordsRev: windowA.meta.recordsRev,
      onResidentUpdate: applyA,
    });
    assert.ok(windowA.data.records['claude:msg_init']);

    await fs.writeFile(path.join(claudeHome, 'projects', 'p1', 'c2.jsonl'), claudeLine('msg_local', '2026-12-02T10:00:00Z', 60, 15, 'cs-2') + '\n');
    const external = sampleRecord('claude:external-1', { session: 'cs-ext' });
    const res = await refreshUsageV4(windowA.handle, path.join(dir, 'agy-missing'), false, {
      source: 'claude', claudeEnabled: true, claudeHome, resident: true,
      residentData: windowA.data, residentEpoch: windowA.meta.epoch, residentRecordsRev: windowA.meta.recordsRev,
      onResidentUpdate: applyA,
      onBeforeFirstWrite: async () => {
        await windowB.handle.withWriteTransaction(db => {
          insertRecordRow(db, external);
          bumpRecordsRev(db);
          writeLastWriter(db);
        });
      },
    });
    assert.ok(res.writtenSources.includes('claude'));
    assert.ok(windowA.data.records['claude:msg_local']);
    assert.ok(windowA.data.records['claude:external-1']);
  } finally {
    windowB.close();
    windowA.close();
  }
});

test('Phase 1: resident cache resyncs files and meta changed externally without a records_rev bump', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-meta-sync-');
  const dbFile = path.join(dir, 'usage.db');
  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p1'), { recursive: true });
  await fs.writeFile(path.join(claudeHome, 'projects', 'p1', 'c1.jsonl'), claudeLine('msg_init', '2026-12-01T10:00:00Z', 100, 20) + '\n');

  const windowA = await SqliteUsageStore.open(dbFile);
  const windowB = await SqliteUsageStore.open(dbFile);
  try {
    const applyA = applyToStore(windowA);
    const nowIso = new Date().toISOString();
    await refreshUsageV4(windowA.handle, path.join(dir, 'agy-missing'), false, {
      source: 'claude', claudeEnabled: true, claudeHome, resident: true,
      residentData: windowA.data, residentEpoch: windowA.meta.epoch, residentRecordsRev: windowA.meta.recordsRev,
      onResidentUpdate: applyA,
    });

    const externalFile = path.join(dir, 'external', 'other.jsonl');
    await windowB.handle.withWriteTransaction(db => {
      upsertFileState(db, externalFile, { size: 12, mtimeMs: 1234, offset: 12 });
      setMeta(db, 'health', {
        root: path.join(dir, 'agy-missing'),
        attemptedAt: nowIso,
        succeededAt: nowIso,
        problems: ['external warning'],
      });
      setMeta(db, 'sourceHealth', {
        ...(windowA.data.sourceHealth ?? {}),
        dsh: { root: path.join(dir, 'dsh-external'), status: 'incomplete', attemptedAt: nowIso, problems: ['external dsh warning'] },
      });
      setMeta(db, 'cursorSync', { lastCheckedAt: nowIso, lastSyncedAt: nowIso });
      writeLastWriter(db);
    });

    const res = await refreshUsageV4(windowA.handle, path.join(dir, 'agy-missing'), false, {
      source: 'claude', claudeEnabled: true, claudeHome, resident: true,
      residentData: windowA.data, residentEpoch: windowA.meta.epoch, residentRecordsRev: windowA.meta.recordsRev,
      onResidentUpdate: applyA,
      now: Date.parse(nowIso),
    });
    assert.deepEqual(res.writtenSources, []);
    assert.equal(windowA.data.firstDay, '2026-12-01', 'external-meta-only sync must preserve derived firstDay');
    assert.ok(windowA.data.files[externalFile]);
    assert.deepEqual(windowA.data.health?.problems, ['external warning']);
    assert.deepEqual(windowA.data.sourceHealth?.dsh?.problems, ['external dsh warning']);
    assert.equal(windowA.data.cursorSync?.lastSyncedAt, nowIso);
  } finally {
    windowB.close();
    windowA.close();
  }
});

test('Phase 1: concurrent empty-DB SqliteUsageStore.open() does not reset epoch, records_rev, or files_seq', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-concurrent-empty-open-');
  const dbFile = path.join(dir, 'usage.db');
  const stores = await Promise.all(
    Array.from({ length: 6 }, () => SqliteUsageStore.open(dbFile, { allowEmpty: true })),
  );
  try {
    const epochs = new Set(stores.map(s => s.meta.epoch));
    const deviceIds = new Set(stores.map(s => s.meta.deviceId));
    assert.equal(epochs.size, 1, 'all concurrent opens must observe a single initialized epoch');
    assert.equal(deviceIds.size, 1, 'all concurrent opens must observe a single device_id');

    // Insert file cursors and advance records_rev via one handle, then verify a late open preserves them.
    await stores[0].handle.withWriteTransaction(db => {
      upsertFileState(db, path.join(dir, 'a.jsonl'), { size: 10, mtimeMs: 1, offset: 10 });
      upsertFileState(db, path.join(dir, 'b.jsonl'), { size: 20, mtimeMs: 2, offset: 20 });
      bumpRecordsRev(db);
    });

    const late = await SqliteUsageStore.open(dbFile, { allowEmpty: true });
    try {
      assert.equal(late.meta.epoch, stores[0].meta.epoch);
      assert.equal(late.meta.recordsRev, 1);
      assert.equal(late.meta.filesSeq, 2);
      const verdict = validateStore(late.handle.db);
      assert.equal(verdict.valid, true);
    } finally {
      late.close();
    }
  } finally {
    for (const s of stores) s.close();
  }
});

test('Phase 1: physical B-tree corruption with intact page-1 header yields CorruptDatabaseError(physical=true)', async () => {
  const dir = await temporaryDirectory('p1-btree-corrupt-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    await store.handle.withWriteTransaction(db => {
      for (let i = 0; i < 80; i++) {
        const rec = sampleRecord(`claude:btree-${String(i).padStart(3, '0')}`, { session: `sess-${i}` });
        insertRecordRow(db, rec);
      }
    });
    store.handle.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    store.close();
  }

  // Corrupt page 2+ (leaving page-1 SQLite header and sqlite_master intact) so classifyDatabase sees 'working'
  // while validateStore detects physical B-tree damage via quick_check / SQLITE_CORRUPT.
  const buf = await fs.readFile(dbFile);
  assert.ok(buf.length >= 8192, `expected multi-page database, got ${buf.length} bytes`);
  buf.fill(0xff, 4096, 4096 + 512);
  await fs.writeFile(dbFile, buf);

  const cls = await classifyDatabase(dbFile);
  assert.equal(cls.kind, 'working');

  const { DatabaseSync } = loadNodeSqlite();
  const ro = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const verdict = validateStore(ro);
    assert.equal(verdict.valid, false);
    if (!verdict.valid) assert.equal(verdict.physical, true);
  } finally {
    ro.close();
  }

  await assert.rejects(
    () => SqliteUsageStore.open(dbFile),
    (err: unknown) => {
      assert.ok(err instanceof CorruptDatabaseError);
      assert.equal(err.physical, true);
      return true;
    },
  );
});

test('Phase 1: OPENCODE_DB in a shared parent directory preserves sibling cursors on rebuild and prunes deleted siblings', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-oc-shared-parent-');
  const sharedParent = path.join(dir, 'shared-parent');
  await fs.mkdir(sharedParent, { recursive: true });
  const ocDb = path.join(sharedParent, 'custom-opencode.db');
  const siblingClaude = path.join(sharedParent, 'sibling-claude.jsonl');
  const deletedSibling = path.join(sharedParent, 'deleted-sibling.jsonl');
  await fs.writeFile(siblingClaude, claudeLine('msg_sib', '2026-12-01T10:00:00Z', 10, 5) + '\n');

  // Create a valid empty OpenCode v1 schema DB at ocDb.
  const { DatabaseSync } = loadNodeSqlite();
  const ocdb = new DatabaseSync(ocDb);
  try {
    ocdb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)');
    ocdb.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
  } finally {
    ocdb.close();
  }

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  const savedOcDb = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = ocDb;
  try {
    await store.handle.withWriteTransaction(db => {
      upsertFileState(db, siblingClaude, { size: 100, mtimeMs: 1000, offset: 100, source: 'claude' });
      upsertFileState(db, deletedSibling, { size: 50, mtimeMs: 900, offset: 50 });
      upsertFileState(db, ocDb, { size: 4096, mtimeMs: 1000, offset: 0, source: 'opencode' });
    });
    store.reload();

    await refreshUsageV4(store.handle, path.join(dir, 'agy-missing'), true, {
      source: 'opencode',
      opencodeEnabled: true,
      opencodeHome: path.join(dir, 'oc-home-missing'),
      resident: false,
    });
    const afterRebuild = loadStoreData(store.handle.db);
    assert.ok(afterRebuild.data.files[siblingClaude], 'opencode rebuild must not wipe sibling source cursor');
    assert.ok(afterRebuild.data.files[deletedSibling], 'opencode rebuild must not wipe untagged sibling cursor');

    // pruneFiles with exactFiles=[ocDb] must prune deletedSibling in sharedParent while keeping ocDb.
    store.reload();
    const pruned = await store.pruneFiles([path.join(dir, 'oc-home-missing')], [ocDb]);
    assert.equal(pruned, 1);
    assert.equal(store.data.files[deletedSibling], undefined);
    assert.ok(store.data.files[siblingClaude]);
    assert.ok(store.data.files[ocDb]);
  } finally {
    if (savedOcDb === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = savedOcDb;
    store.close();
  }
});

test('Phase 1: scanDsh emits scan progress heartbeats via onUnitComplete', { timeout: 20_000 }, async () => {
  const dir = await temporaryDirectory('p1-dsh-progress-');
  const dshHome = path.join(dir, 'dsh');
  const sessDir = path.join(dshHome, 'sessions', 'workspace', 'sess-progress');
  await fs.mkdir(sessDir, { recursive: true });
  const monday = Date.parse('2026-11-16T01:00:00Z');
  const header = { type: 'session', version: 4, id: 'sess-progress', createdAt: monday, cwd: '/private/project' };
  const event = (seq: number, type: string, data: unknown) => ({ seq, type, data, time: monday });
  const request = (seq: number) => event(seq, 'request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-flash' } }, reason: 'initial' });
  const message = (seq: number) => event(seq, 'assistant/message', {
    turn: 0,
    step: 0,
    message: { source: { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' } },
    stream: [],
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0 },
  });
  const compress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
  assert.ok(compress, 'zstd support is required');
  const raw = [header, request(0), message(1)].map(r => JSON.stringify(r)).join('\n') + '\n';
  await fs.writeFile(path.join(sessDir, 'session.v4.jsonl.zstd'), compress!(Buffer.from(raw)));

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  const progressEvents: { phase: string; source?: string; rows: number }[] = [];
  try {
    await refreshUsageV4(store.handle, path.join(dir, 'agy-missing'), false, {
      source: 'dsh',
      dshEnabled: true,
      dshHome,
      resident: false,
      onProgress: p => { progressEvents.push({ phase: p.phase, source: p.source, rows: p.rows }); },
    });
    const dshScans = progressEvents.filter(p => p.source === 'dsh' && p.phase === 'scan');
    assert.ok(dshScans.length >= 2, `expected per-unit plus final scan progress for dsh, got ${dshScans.length}`);
  } finally {
    store.close();
  }
});
