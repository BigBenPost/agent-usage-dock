import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  classifyDatabase,
  loadNodeSqlite,
  loadStoreData,
  setMeta,
  StoreBusyError,
} from '../src/db';
import { ensureCutover } from '../src/cutover';
import { refreshUsageV4 } from '../src/ingest';
import { exportRollbackPair, listV4Snapshots, publishSnapshot, restoreFromSnapshot } from '../src/snapshot';
import { insertRecordRow, SqliteUsageStore, validateStore } from '../src/sqliteStore';
import { UsageStore } from '../src/store';
import type { UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';

const claudeLine = (id: string, ts: string, input = 100, output = 20, session = 'cs-1') =>
  JSON.stringify({
    type: 'assistant',
    sessionId: session,
    timestamp: ts,
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: input, output_tokens: output } },
  });

const srcModule = (...parts: string[]) => path.join(__dirname, '..', 'src', ...parts);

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

interface ChildResult { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; }

function runChild(scriptFile: string, env: NodeJS.ProcessEnv, timeout = 120_000): ChildResult {
  const res = spawnSync(process.execPath, [scriptFile], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return { status: res.status, signal: res.signal, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

const cli = srcModule('cli.js');

function cliEnv(home: string, storeDir = path.join(home, 'shared')): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, AGENT_USAGE_DOCK_HOME: storeDir };
  for (const name of ['AGY_TOKEN_TRACKER_HOME', 'AGY_TOKEN_MONITOR_HOME', 'ANTIGRAVITY_HOME', 'DSH_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CURSOR_USAGE_MONITOR_HOME', 'OPENCODE_DATA_DIR', 'OPENCODE_DB', 'XDG_DATA_HOME']) delete env[name];
  return env;
}

/* ------------------------------------------------------------------ A1 */

test('A1: pinned v3 store plus v3 archive migrates to v4 with matching records, days, sessions and cursors', async () => {
  const dir = await temporaryDirectory('p3-a1-');
  const v3File = path.join(dir, 'usage-v3.json');
  const a = claudeRecord('claude:a1-v3', { session: 's-v3', ts: Date.parse('2026-12-01T09:00:00Z') });
  const b = claudeRecord('claude:a1-arch', {
    session: 's-arch', day: '2026-12-02', ts: Date.parse('2026-12-02T09:00:00Z'),
    tokens: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
  });
  const v3 = {
    version: 3,
    records: { [a.id]: a },
    days: {},
    sessions: {},
    files: { '/claude/v3.jsonl': { size: 12, offset: 12, mtimeMs: 1733040000.5, ctimeMs: 1733040001.5 } },
  };
  await fs.writeFile(v3File, JSON.stringify(v3));
  await fs.mkdir(path.join(dir, 'archive'), { recursive: true });
  await fs.writeFile(path.join(dir, 'archive', 'history-ledger-v3.json'), JSON.stringify({
    version: 3,
    updatedAt: '2026-12-03T00:00:00Z',
    days: {
      '2026-12-02': { claude: { 'claude-sonnet-5-5': { requests: 1, input: 50, output: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } } },
    },
    records: { [b.id]: b },
  }));

  const dbFile = path.join(dir, 'usage.db');
  const cut = await ensureCutover(dbFile, { skipInitialSnapshot: true });
  assert.equal(cut.migrated, true);
  assert.equal(cut.migratedFrom, 'usage-v3.json');

  const store = await SqliteUsageStore.open(dbFile, { readOnly: true });
  try {
    assert.equal(store.recordCount, 2);
    assert.deepEqual(Object.keys(store.data.records).sort(), [a.id, b.id].sort());
    assert.deepEqual(store.data.days['2026-12-01'].claude!['claude-sonnet-5-5'], {
      requests: 1, input: 100, output: 20, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0,
    });
    assert.deepEqual(store.data.days['2026-12-02'].claude!['claude-sonnet-5-5'], {
      requests: 1, input: 50, output: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0,
    });
    assert.deepEqual(Object.keys(store.data.sessions ?? {}).sort(), ['claude:s-arch', 'claude:s-v3']);
    assert.deepEqual(store.data.files['/claude/v3.jsonl'], v3.files['/claude/v3.jsonl']);
    assert.equal(store.meta.migration?.state, 'done');
    assert.equal(validateStore(store.handle.db).valid, true);
  } finally {
    store.close();
  }
});

/* ------------------------------------------------------------------ A10 */

test('A10: export --rollback pair loads under the v3 store without resurrecting deleted rows', async () => {
  const dir = await temporaryDirectory('p3-a10-');
  const dbFile = path.join(dir, 'usage.db');
  const keep = claudeRecord('claude:roll-keep');
  const gone = claudeRecord('claude:roll-gone', { tokens: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } });
  const store = await SqliteUsageStore.open(dbFile);
  try {
    await store.handle.withWriteTransaction(db => {
      for (const rec of [keep, gone]) insertRecordRow(db, rec);
      setMeta(db, 'migration', { state: 'done', startedAt: new Date().toISOString() });
    });
    await store.handle.withWriteTransaction(db => {
      db.prepare('DELETE FROM records WHERE id = ?').run(gone.id);
    });
  } finally {
    store.close();
  }

  const staging = path.join(dir, 'rollback');
  const pair = await exportRollbackPair(dbFile, staging);
  assert.equal(pair.recordCount, 1);
  const archive = JSON.parse(await fs.readFile(pair.archiveFile, 'utf8')) as { records: Record<string, unknown> };
  assert.equal(archive.records[gone.id], undefined, 'the exported archive must reflect the deleted row');
  assert.ok(archive.records[keep.id]);

  // Rehearse a v1.4.1 load of the exported pair: restoreArchivedDays must not bring the deleted row back.
  const v3File = path.join(staging, 'usage-v3.json');
  const loaded = await UsageStore.load(v3File);
  await loaded.restoreArchivedDays();
  assert.ok(loaded.data.records[keep.id]);
  assert.equal(loaded.data.records[gone.id], undefined);
  const recovered = await UsageStore.recover(v3File, () => assert.fail('a valid rollback pair must not be quarantined'));
  assert.equal(recovered.data.records[gone.id], undefined);
  assert.ok(recovered.data.records[keep.id]);
  assert.deepEqual(recovered.data.days['2026-12-01'].claude!['claude-sonnet-5-5'], {
    requests: 1, input: 100, output: 20, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0,
  });
});

/* ------------------------------------------------------------------ A3 */

test('A3: a child process SIGKILLed after the pending/tombstone cutover steps resumes to one clean v4 store', { timeout: 60_000 }, async () => {
  for (const stop of ['pending', 'tombstone'] as const) {
    const dir = await temporaryDirectory(`p3-a3-${stop}-`);
    const dbFile = path.join(dir, 'usage.db');
    const v3File = path.join(dir, 'usage-v3.json');
    const a = claudeRecord('claude:crash-1');
    const b = claudeRecord('claude:crash-2', { day: '2026-12-02', ts: Date.parse('2026-12-02T10:00:00Z') });
    await fs.writeFile(v3File, JSON.stringify({ version: 3, records: { [a.id]: a, [b.id]: b }, days: {}, sessions: {}, files: {} }));

    const marker = path.join(dir, 'reached.txt');
    const script = path.join(dir, 'cutover-crash.cjs');
    await fs.writeFile(script, [
      `const fs = require('fs');`,
      `const { ensureCutover } = require(${JSON.stringify(srcModule('cutover.js'))});`,
      `(async () => {`,
      `  await ensureCutover(process.env.DB_FILE, { skipInitialSnapshot: true, _stopAfterStep: process.env.STOP_AT });`,
      `  fs.writeFileSync(process.env.MARKER, 'reached');`,
      `  process.kill(process.pid, 'SIGKILL');`,
      `})().catch((error) => { console.error(error); process.exit(1); });`,
    ].join('\n'));
    const res = runChild(script, { DB_FILE: dbFile, STOP_AT: stop, MARKER: marker });
    assert.ok(await fs.stat(marker).then(() => true, () => false), `child did not reach ${stop}: ${res.stderr}`);
    assert.ok(res.signal === 'SIGKILL' || res.status !== 0, `child should not exit cleanly at ${stop}`);

    // The killed process left a valid, resumable database behind (pending migration state).
    const cls = await classifyDatabase(dbFile);
    assert.equal(cls.kind, 'working', `${stop}: ${JSON.stringify(cls)}`);

    const done = await ensureCutover(dbFile, { skipInitialSnapshot: true });
    assert.equal(done.migrated, true, stop);
    const store = await SqliteUsageStore.open(dbFile, { readOnly: true });
    try {
      assert.equal(store.recordCount, 2, stop);
      assert.ok(store.data.records[a.id] && store.data.records[b.id], stop);
      assert.equal(store.meta.migration?.state, 'done', stop);
      assert.equal(validateStore(store.handle.db).valid, true, stop);
    } finally {
      store.close();
    }
  }
});

/* ------------------------------------------------------------------ A17 */

test('A17: a child SIGKILLed right after a spilled scan spill leaves a valid rollback and the next scan converges', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('p3-a17-');
  const claudeHome = path.join(dir, 'claude');
  const dirs = ['a', 'b', 'c'];
  for (const name of dirs) {
    await fs.mkdir(path.join(claudeHome, 'projects', name), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 4; i++) lines.push(claudeLine(`msg_${name}_${i}`, `2026-12-01T10:0${i}:00Z`, 100 + i, 20));
    await fs.writeFile(path.join(claudeHome, 'projects', name, 'c.jsonl'), lines.join('\n') + '\n');
  }
  const dbFile = path.join(dir, 'usage.db');
  const marker = path.join(dir, 'reached.txt');
  const script = path.join(dir, 'spill-crash.cjs');
  await fs.writeFile(script, [
    `const fs = require('fs');`,
    `const { SqliteUsageStore } = require(${JSON.stringify(srcModule('sqliteStore.js'))});`,
    `const { refreshUsageV4 } = require(${JSON.stringify(srcModule('ingest.js'))});`,
    `(async () => {`,
    `  const store = await SqliteUsageStore.open(process.env.DB_FILE, { surface: 'cli' });`,
    `  await refreshUsageV4(store.handle, process.env.AGY_MISSING, false, {`,
    `    source: 'claude', claudeEnabled: true, claudeHome: process.env.CLAUDE_HOME,`,
    `    sinkBudget: { maxRecords: 4, maxJsonBytes: Infinity }, resident: false,`,
    `    onProgress: (p) => {`,
    `      if (p.phase === 'spill') { fs.writeFileSync(process.env.MARKER, 'spill'); process.kill(process.pid, 'SIGKILL'); }`,
    `    },`,
    `  });`,
    `  store.close();`,
    `})().catch((error) => { console.error(error); process.exit(1); });`,
  ].join('\n'));
  const res = runChild(script, {
    DB_FILE: dbFile, CLAUDE_HOME: claudeHome, AGY_MISSING: path.join(dir, 'agy-missing'), MARKER: marker,
  });
  assert.ok(await fs.stat(marker).then(() => true, () => false), `child never reached a spill: ${res.stderr}`);
  assert.ok(res.signal === 'SIGKILL' || res.status !== 0);

  const opened = await SqliteUsageStore.open(dbFile, { readOnly: true });
  try {
    const verdict = validateStore(opened.handle.db);
    assert.equal(verdict.valid, true, verdict.valid ? '' : verdict.reason);
    // The uncommitted spill transaction rolled back: the store is exactly at the pre-scan state.
    assert.equal(opened.recordCount, 0);
  } finally {
    opened.close();
  }

  // A normal pass converges to the complete post-scan state.
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const res2 = await refreshUsageV4(store.handle, path.join(dir, 'agy-missing'), false, {
      source: 'claude', claudeEnabled: true, claudeHome, sinkBudget: { maxRecords: 4, maxJsonBytes: Infinity }, resident: false,
    });
    assert.deepEqual(res2.problems, []);
    const loaded = loadStoreData(store.handle.db);
    assert.equal(loaded.recordCount, 12);
    assert.equal(loaded.data.records['claude:msg_a_0'] !== undefined, true);
    assert.equal(validateStore(store.handle.db).valid, true);
  } finally {
    store.close();
  }
});

/* ------------------------------------------------------------------ A24 */

test('A24: SIGKILL between sources during a rebuild keeps the pre-rebuild snapshot and rerun converges', { timeout: 90_000 }, async () => {
  const dir = await temporaryDirectory('p3-a24-');
  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p3'), { recursive: true });
  const lines = Array.from({ length: 6 }, (_, i) => claudeLine(`msg_rebuild_${i}`, `2026-12-01T10:0${i % 10}:00Z`, 100 + i, 20)).join('\n') + '\n';
  await fs.writeFile(path.join(claudeHome, 'projects', 'p3', 'c.jsonl'), lines);

  const agyHome = path.join(dir, 'agy');
  const transcript = path.join(agyHome, 'brain', 'agy-rebuild-1', '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(transcript, JSON.stringify({
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z',
    input_tokens: 5000, cache_read_tokens: 15000, output_tokens: 400,
  }) + '\n');

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  const options = {
    source: 'all' as const, antigravityEnabled: true, claudeEnabled: true, claudeHome,
    dshEnabled: false, codexEnabled: false, cursorSyncEnabled: false, resident: false,
    sinkBudget: { maxRecords: 2, maxJsonBytes: Infinity },
  };
  let baseline;
  try {
    const first = await refreshUsageV4(store.handle, agyHome, false, options);
    assert.deepEqual(first.problems, []);
    baseline = loadStoreData(store.handle.db);
    assert.ok(Object.keys(baseline.data.records).some(id => id.startsWith('antigravity:')));
    assert.ok(Object.keys(baseline.data.records).some(id => id.startsWith('claude:')));
  } finally {
    store.close();
  }

  const marker = path.join(dir, 'reached.txt');
  const script = path.join(dir, 'rebuild-crash.cjs');
  await fs.writeFile(script, [
    `const fs = require('fs');`,
    `const { SqliteUsageStore } = require(${JSON.stringify(srcModule('sqliteStore.js'))});`,
    `const { refreshUsageV4 } = require(${JSON.stringify(srcModule('ingest.js'))});`,
    `const { publishSnapshot } = require(${JSON.stringify(srcModule('snapshot.js'))});`,
    `(async () => {`,
    `  const store = await SqliteUsageStore.open(process.env.DB_FILE);`,
    `  await refreshUsageV4(store.handle, process.env.AGY_HOME, true, {`,
    `    source: 'all', antigravityEnabled: true, claudeEnabled: true, claudeHome: process.env.CLAUDE_HOME,`,
    `    dshEnabled: false, codexEnabled: false, cursorSyncEnabled: false, resident: false,`,
    `    sinkBudget: { maxRecords: 2, maxJsonBytes: Infinity },`,
    `    onBeforeRebuild: async () => (await publishSnapshot(process.env.DB_FILE, 'pre-rebuild', { handle: store.handle })).file,`,
    `    onProgress: (p) => { if (p.phase === 'commit' && p.source === 'antigravity') { fs.writeFileSync(process.env.MARKER, 'commit'); process.kill(process.pid, 'SIGKILL'); } },`,
    `  });`,
    `  store.close();`,
    `})().catch((error) => { console.error(error); process.exit(1); });`,
  ].join('\n'));
  const res = runChild(script, {
    DB_FILE: dbFile, AGY_HOME: agyHome, CLAUDE_HOME: claudeHome, MARKER: marker,
  });
  assert.ok(await fs.stat(marker).then(() => true, () => false), `child never reached the first rebuild commit: ${res.stderr}`);
  assert.ok(res.signal === 'SIGKILL' || res.status !== 0);

  assert.ok((await listV4Snapshots(path.join(dir, 'backups'))).some(f => path.basename(f).includes('pre-rebuild')), 'pre-rebuild snapshot exists');
  const opened = await SqliteUsageStore.open(dbFile, { readOnly: true });
  try {
    assert.equal(validateStore(opened.handle.db).valid, true);
    assert.ok(opened.recordCount > 0, 'finished sources kept their rebuilt records');
  } finally {
    opened.close();
  }

  const again = await SqliteUsageStore.open(dbFile);
  try {
    const rerun = await refreshUsageV4(again.handle, agyHome, true, options);
    assert.deepEqual(rerun.problems, []);
    const after = loadStoreData(again.handle.db);
    assert.deepEqual(Object.keys(after.data.records).sort(), Object.keys(baseline.data.records).sort());
    assert.deepEqual(after.data.days, baseline.data.days);
    assert.deepEqual(after.data.sessions, baseline.data.sessions);
  } finally {
    again.close();
  }
});

/* ------------------------------------------------------------------ A22 */

test('A22: a second window polls around a spilled scan, restore bumps the epoch and the scan restarts with no lost update', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('p3-a22-');
  const claudeHome = path.join(dir, 'claude');
  await fs.mkdir(path.join(claudeHome, 'projects', 'p22'), { recursive: true });
  const logFile = path.join(claudeHome, 'projects', 'p22', 'c.jsonl');
  await fs.writeFile(logFile, claudeLine('msg_before', '2026-12-01T10:00:00Z', 100, 20) + '\n');

  const dbFile = path.join(dir, 'usage.db');
  const windowA = await SqliteUsageStore.open(dbFile);
  let windowB: SqliteUsageStore | undefined;
  try {
    const opts = {
      source: 'claude' as const, claudeEnabled: true, claudeHome, resident: false as const,
      sinkBudget: { maxRecords: 1, maxJsonBytes: Infinity },
    };
    await refreshUsageV4(windowA.handle, path.join(dir, 'agy'), false, opts);
    const snap = await publishSnapshot(dbFile, 'flush', { onlyIfRevChanged: false, handle: windowA.handle });
    assert.ok(snap.file);

    windowB = await SqliteUsageStore.open(dbFile);
    const baseline = loadStoreData(windowB.handle.db);
    assert.equal(baseline.recordCount, 1);

    // Another window holds the write lock: B reports StoreBusy instead of blocking the caller forever.
    const held = await windowA.handle.beginWriteSession();
    try {
      await assert.rejects(
        () => windowB!.handle.withWriteTransaction(() => undefined, { retryBudgetMs: 80 }),
        StoreBusyError,
      );
    } finally {
      held.rollback();
      held.release();
    }

    // A new line is written after the snapshot; then a spilled scan starts. On its first session B restores
    // the snapshot, which changes epoch, so A's pass gets StoreChangedError and restarts (refreshUsageV4 retry).
    await fs.appendFile(logFile, claudeLine('msg_after', '2026-12-01T11:00:00Z', 50, 5) + '\n');
    let restored = false;
    const originalBegin = windowA.handle.beginWriteSession.bind(windowA.handle);
    (windowA.handle as unknown as { beginWriteSession: typeof windowA.handle.beginWriteSession }).beginWriteSession = async (options) => {
      if (!restored) {
        restored = true;
        await restoreFromSnapshot(windowB!.handle, snap.file!);
      }
      return originalBegin(options);
    };

    const res = await refreshUsageV4(windowA.handle, path.join(dir, 'agy'), false, opts);
    assert.equal(restored, true, 'restore should have happened during the pass');
    assert.deepEqual(res.problems, []);
    const after = loadStoreData(windowA.handle.db);
    assert.ok(after.data.records['claude:msg_before'], 'snapshot record is still present');
    assert.ok(after.data.records['claude:msg_after'], 'the scan restarted and collected the new record');
    assert.equal(after.recordCount, 2);
    assert.equal(validateStore(windowA.handle.db).valid, true);
  } finally {
    windowB?.close();
    windowA.close();
  }
});

/* ------------------------------------------------------------------ A12 */

test('A12: CLI fails closed with a clean message on Node 20 (no node:sqlite) and on old SQLite, without touching data', async () => {
  const noSqliteHome = await temporaryDirectory('p3-a12-nosqlite-');
  const preload = path.join(noSqliteHome, 'no-sqlite.cjs');
  await fs.writeFile(preload, [
    `const Module = require('module');`,
    `const load = Module._load;`,
    `Module._load = function (request, parent, isMain) {`,
    `  if (request === 'node:sqlite') { const e = new Error('No such built-in module: node:sqlite'); e.code = 'ERR_UNKNOWN_BUILTIN_MODULE'; throw e; }`,
    `  return load.call(this, request, parent, isMain);`,
    `};`,
  ].join('\n'));
  const storeDir = path.join(noSqliteHome, 'shared');
  const res = spawnSync(process.execPath, ['--require', preload, cli, 'flush', '--source', 'all'], {
    env: cliEnv(noSqliteHome, storeDir), encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /Storage unavailable/);
  assert.doesNotMatch(res.stderr, /ERR_UNKNOWN_BUILTIN_MODULE/);
  assert.match(res.stderr, /Node .*22\.22\.3\+ or 24\.15\.0\+/);
  await assert.rejects(fs.stat(path.join(storeDir, 'usage.db')), 'a refused runtime touches no store');
  await assert.rejects(fs.stat(storeDir), 'a refused runtime creates no store folder');

  // Old-SQLite guard: spoof the embedded sqlite_version() probe in a child preload and expect a clean refusal too.
  const oldHome = await temporaryDirectory('p3-a12-oldsqlite-');
  const oldPreload = path.join(oldHome, 'old-sqlite.cjs');
  await fs.writeFile(oldPreload, [
    `const Module = require('module');`,
    `const load = Module._load;`,
    `Module._load = function (request, parent, isMain) {`,
    `  const mod = load.call(this, request, parent, isMain);`,
    `  if (request === 'node:sqlite') {`,
    `    const Real = mod.DatabaseSync;`,
    `    class Spoofed extends Real {`,
    `      prepare(sql) {`,
    `        if (String(sql).includes('sqlite_version()')) return { get: () => ({ v: '3.51.2' }), all: () => [{ v: '3.51.2' }] };`,
    `        return super.prepare(sql);`,
    `      }`,
    `    }`,
    `    return { ...mod, DatabaseSync: Spoofed };`,
    `  }`,
    `  return mod;`,
    `};`,
  ].join('\n'));
  const oldStore = path.join(oldHome, 'shared');
  const oldRes = spawnSync(process.execPath, ['--require', oldPreload, cli, 'flush', '--source', 'all'], {
    env: cliEnv(oldHome, oldStore), encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(oldRes.status, 1, oldRes.stderr);
  assert.match(oldRes.stderr, /Storage unavailable/);
  assert.match(oldRes.stderr, /SQLite 3\.51\.2/);
  await assert.rejects(fs.stat(path.join(oldStore, 'usage.db')));
});

/* ------------------------------------------------------------------ Antigravity no-op poll */

test('Phase 3: an unchanged Antigravity poll opens zero write transactions and triggers zero resident reloads', async () => {
  const dir = await temporaryDirectory('p3-agy-noop-');
  const agyHome = path.join(dir, 'agy');
  const transcript = path.join(agyHome, 'brain', 'agy-meta-1', '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(transcript, JSON.stringify({
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z',
    input_tokens: 5000, cache_read_tokens: 15000, output_tokens: 400,
  }) + '\n');
  const { DatabaseSync } = loadNodeSqlite();
  const sdb = new DatabaseSync(path.join(agyHome, 'conversation_summaries.db'));
  try {
    sdb.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT)');
    sdb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('agy-meta-1', 'A title', '["file:///work/proj"]', '2026-12-01T10:00:00Z');
  } finally {
    sdb.close();
  }

  const dbFile = path.join(dir, 'usage.db');
  const first = await SqliteUsageStore.open(dbFile);
  try {
    const firstRun = await refreshUsageV4(first.handle, agyHome, false, {
      source: 'antigravity', antigravityEnabled: true, resident: false, now: Date.parse('2026-12-01T12:00:00Z'),
    });
    assert.deepEqual(firstRun.problems, []);
    assert.ok(firstRun.writtenSources.includes('antigravity'));
  } finally {
    first.close();
  }

  const window = await SqliteUsageStore.open(dbFile);
  try {
    const rec = loadStoreData(window.handle.db).data.records['antigravity:agy-meta-1:1'];
    assert.ok(rec);
    assert.equal(rec.title, 'A title');
    assert.equal(rec.project, 'proj');
    assert.ok((rec.evidence?.antigravityMetadataAt ?? -1) > 0);

    let writes = 0;
    let reloads = 0;
    const original = window.handle.withWriteTransaction.bind(window.handle);
    (window.handle as unknown as { withWriteTransaction: typeof window.handle.withWriteTransaction }).withWriteTransaction = ((fn: Parameters<typeof original>[0], opts?: Parameters<typeof original>[1]) => {
      writes++;
      return original(fn, opts);
    }) as typeof window.handle.withWriteTransaction;

    const res = await refreshUsageV4(window.handle, agyHome, false, {
      source: 'antigravity', antigravityEnabled: true, resident: true,
      residentData: window.data, residentEpoch: window.meta.epoch, residentRecordsRev: window.meta.recordsRev,
      onResidentUpdate: () => { reloads++; },
      now: Date.parse('2026-12-01T12:00:10Z'),
    });
    assert.equal(writes, 0, 'an unchanged Antigravity poll must not open a write transaction');
    assert.equal(reloads, 0, 'an unchanged Antigravity poll must not reload the resident cache');
    assert.equal(res.changed, 0);
    assert.deepEqual(res.writtenSources, []);
    assert.deepEqual(res.problems, []);
  } finally {
    window.close();
  }
});
