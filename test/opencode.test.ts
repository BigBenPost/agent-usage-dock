import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { listOpenCodeDatabases, openCodeRecord, readOpenCodeTokens, scanOpenCode } from '../src/collectors/opencode';
import { loadNodeSqlite, loadStoreData, openDatabase } from '../src/db';
import { refreshUsageV4 } from '../src/ingest';
import { buildOfflineSnapshot, collectSessionInfos, ExportCancelledError, renderOfflineHtml } from '../src/offlineExport';
import { normalizeConfig } from '../src/configValues';
import { opencodeDbOverride, opencodeHome } from '../src/paths';
import { Pricing, referenceModel } from '../src/pricing';
import { accountingKey } from '../src/projection';
import { SqliteUsageStore, validateStore } from '../src/sqliteStore';
import { groupModels, modelLabel, summarize, toCsv } from '../src/summary';
import { readSessionInfo, findSessionLog } from '../src/sessionInfo';
import { temporaryDirectory } from './temp';

const cli = path.join(__dirname, '..', 'src', 'cli.js');

interface TokensFixture { input?: unknown; output?: unknown; reasoning?: unknown; cache?: unknown }

interface V2Message {
  id: string;
  session: string;
  type?: string;
  time_created: number;
  time_updated: number;
  data: string | Record<string, unknown>;
}

interface V2Session {
  id: string;
  title?: string | null;
  directory?: string | null;
  time_created: number;
  time_updated?: number;
  fork_session_id?: string | null;
  rollup?: { input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number };
}

function tokens(input: number, output: number, reasoning = 0, cacheRead = 0, cacheWrite = 0): TokensFixture {
  return { input, output, reasoning, cache: { read: cacheRead, write: cacheWrite } };
}

function assistantData(tok: unknown, over: { model?: string; provider?: string; completed?: number; created?: number; content?: string } = {}): Record<string, unknown> {
  return {
    role: 'assistant',
    content: over.content ?? 'secret conversation text that must never reach the ledger',
    model: { id: over.model ?? 'deepseek-v4.1-flash-free', providerID: over.provider ?? 'opencode', variant: 'high' },
    tokens: tok,
    time: {
      ...(over.created !== undefined ? { created: over.created } : {}),
      ...(over.completed !== undefined ? { completed: over.completed } : {}),
    },
  };
}

function makeV2Db(file: string, sessions: V2Session[], messages: V2Message[]): void {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, title TEXT, directory TEXT, fork_session_id TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0)`);
    db.exec(`CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`);
    const insS = db.prepare('INSERT INTO session_v2(id, title, directory, fork_session_id, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const s of sessions) {
      insS.run(s.id, s.title ?? null, s.directory ?? null, s.fork_session_id ?? null, s.time_created, s.time_updated ?? s.time_created, s.rollup?.input ?? 0, s.rollup?.output ?? 0, s.rollup?.reasoning ?? 0, s.rollup?.cacheRead ?? 0, s.rollup?.cacheWrite ?? 0);
    }
    const insM = db.prepare('INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)');
    let seq = 0;
    for (const m of messages) {
      insM.run(m.id, m.session, m.type ?? 'assistant', seq++, m.time_created, m.time_updated, typeof m.data === 'string' ? m.data : JSON.stringify(m.data));
    }
  } finally {
    db.close();
  }
}

function makeV1Db(file: string, sessions: { id: string; title?: string; directory?: string; time_created: number }[], messages: V2Message[]): void {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER NOT NULL)');
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)');
    const insS = db.prepare('INSERT INTO session(id, title, directory, time_created) VALUES (?, ?, ?, ?)');
    for (const s of sessions) insS.run(s.id, s.title ?? null, s.directory ?? null, s.time_created);
    const insM = db.prepare('INSERT INTO message(id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
    for (const m of messages) insM.run(m.id, m.session, m.time_created, m.time_updated, typeof m.data === 'string' ? m.data : JSON.stringify(m.data));
  } finally {
    db.close();
  }
}

const T0 = Date.parse('2026-12-01T10:00:00Z');

function cliEnv(home: string, storeDir = path.join(home, '.agent-usage-dock')): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, AGENT_USAGE_DOCK_HOME: storeDir };
  for (const name of ['AGY_TOKEN_TRACKER_HOME', 'AGY_TOKEN_MONITOR_HOME', 'ANTIGRAVITY_HOME', 'DSH_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CURSOR_USAGE_MONITOR_HOME', 'OPENCODE_DATA_DIR', 'OPENCODE_DB', 'XDG_DATA_HOME']) delete env[name];
  return env;
}

test('OpenCode v2: token mapping matches the session_v2 rollup columns', async () => {
  const dir = await temporaryDirectory('opencode-v2-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const dbFile = path.join(dir, 'usage.db');
  const db = path.join(home, 'opencode.db');

  const msgs: V2Message[] = [
    { id: 'msg_b', session: 'ses_a', time_created: T0, time_updated: T0 + 1, data: assistantData(tokens(1000, 200, 300, 50, 7), { completed: T0 + 1, content: 'SECRET-CONTENT-MARKER' }) },
    { id: 'msg_c', session: 'ses_a', time_created: T0 + 10, time_updated: T0 + 20, data: assistantData(tokens(2000, 10), { completed: T0 + 20 }) },
    { id: 'msg_null', session: 'ses_a', time_created: T0 + 30, time_updated: T0 + 30, data: { role: 'assistant', time: { completed: T0 + 30 }, error: { name: 'APIError' } } },
    { id: 'msg_zero', session: 'ses_a', time_created: T0 + 40, time_updated: T0 + 40, data: assistantData(tokens(0, 0, 0, 0, 0), { completed: T0 + 40 }) },
    { id: 'msg_user', session: 'ses_a', type: 'user', time_created: T0 + 50, time_updated: T0 + 50, data: { role: 'user', text: 'hello' } },
  ];
  const rollup = { input: 3000, output: 210, reasoning: 300, cacheRead: 50, cacheWrite: 7 };
  makeV2Db(db, [{ id: 'ses_a', title: 'Fix the dock', directory: '/work/Project-X', time_created: T0 - 1, rollup }], msgs);

  const store = await SqliteUsageStore.open(dbFile);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
      now: T0 + 1000,
    });
    assert.deepEqual(res.problems, []);
    assert.deepEqual(res.sources, [{ source: 'opencode', status: 'ok' }]);
    const loaded = loadStoreData(store.handle.db);
    assert.equal(loaded.recordCount, 2);
    const a = loaded.data.records['opencode:msg_b'];
    const b = loaded.data.records['opencode:msg_c'];
    assert.ok(a && b);
    assert.deepEqual(a.tokens, { input: 1000, cacheRead: 50, cacheWrite: 7, cacheWrite1h: 0, output: 500 });
    assert.deepEqual(b.tokens, { input: 2000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 10 });
    assert.equal(a.source, 'opencode');
    assert.equal(a.model, 'deepseek-v4.1-flash-free');
    assert.equal(a.provider, 'opencode');
    assert.equal(a.session, 'ses_a');
    assert.equal(a.title, 'Fix the dock');
    assert.equal(a.project, 'Project-X');
    assert.equal(a.day, '2026-12-01');
    assert.equal(a.ts, T0 + 1);
    assert.deepEqual(a.evidence, { kind: 'database', revision: T0 + 1, parserVersion: 1, rawModel: 'deepseek-v4.1-flash-free' });
    assert.ok(!JSON.stringify(a).includes('SECRET-CONTENT-MARKER'), 'conversation text must not reach the ledger');

    const bucket = loaded.data.days['2026-12-01'].opencode![accountingKey(a)];
    assert.equal(bucket.input, rollup.input);
    assert.equal(bucket.output, rollup.output + rollup.reasoning);
    assert.equal(bucket.cacheRead, rollup.cacheRead);
    assert.equal(bucket.cacheWrite, rollup.cacheWrite);
    assert.equal(bucket.requests, 2);
    assert.equal(validateStore(store.handle.db).valid, true);
  } finally {
    store.close();
  }
});

test('OpenCode v2: incremental scans pick up streaming updates and same-millisecond smaller ids', async () => {
  const dir = await temporaryDirectory('opencode-stream-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  const dbFile = path.join(dir, 'usage.db');
  const session = { id: 'ses_s', title: 'Stream', directory: '/work/proj', time_created: T0 - 100 };
  makeV2Db(db, [session], [
    { id: 'msg_1', session: 'ses_s', time_created: T0, time_updated: T0 + 100, data: assistantData(tokens(10, 1), { completed: T0 }) },
  ]);

  const store = await SqliteUsageStore.open(dbFile);
  try {
    const options = { source: 'opencode' as const, opencodeEnabled: true, opencodeHome: home, resident: false, now: T0 + 1000 };
    const first = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, options);
    assert.deepEqual(first.problems, []);
    assert.equal(loadStoreData(store.handle.db).recordCount, 1);

    // unchanged: no write, no rescan
    const same = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, options);
    assert.deepEqual(same.writtenSources, []);
    assert.equal(same.changed, 0);

    const { DatabaseSync } = loadNodeSqlite();
    const w = new DatabaseSync(db);
    try {
      // A new message whose time_updated equals the previous maximum but whose id sorts before the others.
      w.prepare('INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'msg_0', 'ses_s', 'assistant', 9, T0 + 50, T0 + 100, JSON.stringify(assistantData(tokens(20, 2), { completed: T0 + 50 })),
      );
      // A later edit of msg_1 with changed token counts.
      w.prepare('UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?').run(
        JSON.stringify(assistantData(tokens(30, 3), { completed: T0 })), T0 + 200, 'msg_1',
      );
    } finally {
      w.close();
    }

    const second = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, options);
    assert.deepEqual(second.problems, []);
    const loaded = loadStoreData(store.handle.db);
    assert.ok(loaded.data.records['opencode:msg_0'], 'same-millisecond smaller id is scanned with >=');
    assert.equal(loaded.data.records['opencode:msg_1'].tokens.input, 30);
    assert.equal(loaded.data.records['opencode:msg_0'].tokens.input, 20);
    assert.equal(loaded.recordCount, 2);
  } finally {
    store.close();
  }
});

test('OpenCode v2: fork sessions only count messages from the fork point onward', async () => {
  const dir = await temporaryDirectory('opencode-fork-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  const dbFile = path.join(dir, 'usage.db');
  const forkAt = T0 + 500;
  makeV2Db(db, [
    { id: 'ses_parent', title: 'Parent', directory: '/work/p', time_created: T0 - 1000 },
    { id: 'ses_fork', title: 'Fork', directory: '/work/p', time_created: forkAt, fork_session_id: 'ses_parent' },
  ], [
    { id: 'p1', session: 'ses_parent', time_created: T0, time_updated: T0, data: assistantData(tokens(100, 10), { completed: T0 }) },
    { id: 'f_old', session: 'ses_fork', time_created: forkAt - 10, time_updated: forkAt - 10, data: assistantData(tokens(999, 99), { completed: forkAt - 10 }) },
    { id: 'f_new', session: 'ses_fork', time_created: forkAt, time_updated: forkAt + 50, data: assistantData(tokens(200, 20), { completed: forkAt }) },
  ]);

  const store = await SqliteUsageStore.open(dbFile);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.deepEqual(res.problems, []);
    const loaded = loadStoreData(store.handle.db);
    assert.deepEqual(Object.keys(loaded.data.records).sort(), ['opencode:f_new', 'opencode:p1']);
    assert.equal(loaded.data.records['opencode:f_old'], undefined);
  } finally {
    store.close();
  }
});

test('OpenCode: null-token rows are skipped silently, malformed tokens fail strict mode and are reported otherwise', async () => {
  const dir = await temporaryDirectory('opencode-malformed-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  const session = { id: 'ses_m', title: 'Malformed', directory: '/work/m', time_created: T0 - 1 };
  makeV2Db(db, [session], [
    { id: 'good', session: 'ses_m', time_created: T0, time_updated: T0, data: assistantData(tokens(100, 10), { completed: T0 }) },
    { id: 'nulls', session: 'ses_m', time_created: T0 + 1, time_updated: T0 + 1, data: { role: 'assistant', tokens: null, time: { completed: T0 + 1 } } },
  ]);

  const nonStrictFile = path.join(dir, 'non-strict.db');
  const store = await SqliteUsageStore.open(nonStrictFile);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.deepEqual(res.problems, [], 'a null-token (failed request) row is skipped without a problem');
    assert.equal(loadStoreData(store.handle.db).recordCount, 1);
  } finally {
    store.close();
  }

  const badFile = path.join(dir, 'bad.db');
  const { DatabaseSync } = loadNodeSqlite();
  const w = new DatabaseSync(db);
  try {
    w.prepare('INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'bad1', 'ses_m', 'assistant', 20, T0 + 2, T0 + 2, JSON.stringify(assistantData({ input: -5, output: 2 })),
    );
  } finally {
    w.close();
  }
  const nonStrict = await SqliteUsageStore.open(badFile);
  try {
    const res = await refreshUsageV4(nonStrict.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.ok(res.problems.some(p => /OpenCode: 1 unreadable message skipped/.test(p)), JSON.stringify(res.problems));
    assert.ok(loadStoreData(nonStrict.handle.db).data.records['opencode:good'], 'the readable rows are still collected');
    assert.equal(loadStoreData(nonStrict.handle.db).data.records['opencode:bad1'], undefined);
    const stateAfter = loadStoreData(nonStrict.handle.db).data.files[db];
    assert.equal(stateAfter.skipped?.count, 1, 'the skipped count is persisted with the cursor');
    assert.notEqual(stateAfter.strictRead, true, 'a non-strict poll is not marked as strict');

    const options = { source: 'opencode' as const, opencodeEnabled: true, opencodeHome: home, resident: false };
    const again = await refreshUsageV4(nonStrict.handle, path.join(dir, 'agy'), false, options);
    assert.ok(again.problems.some(p => /OpenCode: 1 unreadable message skipped/.test(p)), 'an unchanged poll must keep reporting the skipped row');
    assert.equal(again.sources.find(s => s.source === 'opencode')?.status, 'incomplete');
    assert.deepEqual(again.writtenSources, [], 'the unchanged cache hit opens no write transaction');

    // A strict flush must not trust a cache produced by a non-strict poll: it re-reads and fails on the bad row.
    const strictRetry = await refreshUsageV4(nonStrict.handle, path.join(dir, 'agy'), false, { ...options, strict: true });
    assert.ok(strictRetry.problems.some(p => /Invalid OpenCode usage record bad1/.test(p)), JSON.stringify(strictRetry.problems));
    assert.equal(strictRetry.sources.find(s => s.source === 'opencode')?.status, 'incomplete');
  } finally {
    nonStrict.close();
  }

  const strictFile = path.join(dir, 'strict.db');
  const strict = await SqliteUsageStore.open(strictFile);
  try {
    const res = await refreshUsageV4(strict.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false, strict: true,
    });
    assert.ok(res.problems.some(p => /Invalid OpenCode usage record bad1/.test(p)), JSON.stringify(res.problems));
    assert.equal(res.sources.find(s => s.source === 'opencode')?.status, 'incomplete');
    assert.equal(loadStoreData(strict.handle.db).data.records['opencode:bad1'], undefined, 'the malformed row is not in the ledger');
  } finally {
    strict.close();
  }
});

test('OpenCode v1 fallback: legacy session + message tables are read with the same mapping', async () => {
  const dir = await temporaryDirectory('opencode-v1-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  const dbFile = path.join(dir, 'usage.db');
  makeV1Db(db, [{ id: 'ses_v1', title: 'Old data', directory: '/work/old', time_created: T0 - 100 }], [
    { id: 'legacy1', session: 'ses_v1', time_created: T0, time_updated: T0 + 5, data: { role: 'assistant', tokens: tokens(11, 2, 3, 4, 5), modelID: 'claude-sonnet-5-5', providerID: 'anthropic', time: { completed: T0 + 5 } } },
    { id: 'user_row', session: 'ses_v1', time_created: T0 + 9, time_updated: T0 + 9, data: { role: 'user', text: 'hi' } },
  ]);

  const store = await SqliteUsageStore.open(dbFile);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.deepEqual(res.problems, []);
    const loaded = loadStoreData(store.handle.db);
    assert.equal(loaded.recordCount, 1);
    const rec = loaded.data.records['opencode:legacy1'];
    assert.ok(rec);
    assert.deepEqual(rec.tokens, { input: 11, cacheRead: 4, cacheWrite: 5, cacheWrite1h: 0, output: 5 });
    assert.equal(rec.title, 'Old data');
    assert.equal(rec.project, 'old');
    assert.equal(rec.provider, 'anthropic');
  } finally {
    store.close();
  }
});

test('OpenCode: channel databases and OPENCODE_DB are discovered', async () => {
  const dir = await temporaryDirectory('opencode-discovery-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const dbFile = path.join(dir, 'usage.db');
  const main = path.join(home, 'opencode.db');
  const channel = path.join(home, 'opencode-dev.db');
  makeV2Db(main, [{ id: 'ses_main', title: 'Main', directory: '/work/main', time_created: T0 - 1 }], [
    { id: 'm_main', session: 'ses_main', time_created: T0, time_updated: T0, data: assistantData(tokens(10, 1), { completed: T0 }) },
  ]);
  makeV2Db(channel, [{ id: 'ses_chan', title: 'Dev', directory: '/work/dev', time_created: T0 - 1 }], [
    { id: 'm_chan', session: 'ses_chan', time_created: T0, time_updated: T0, data: assistantData(tokens(20, 2), { completed: T0 }) },
  ]);
  await fs.writeFile(path.join(home, 'opencode.db-wal'), '');
  await fs.writeFile(path.join(home, 'not-opencode.db'), 'ignored');

  const store = await SqliteUsageStore.open(dbFile);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.deepEqual(res.problems, []);
    const loaded = loadStoreData(store.handle.db);
    assert.equal(loaded.recordCount, 2, 'the -wal file is not a database');
    assert.ok(loaded.data.records['opencode:m_main']);
    assert.ok(loaded.data.records['opencode:m_chan']);
  } finally {
    store.close();
  }

  const override = path.join(dir, 'override.db');
  makeV2Db(override, [{ id: 'ses_over', title: 'Override', directory: '/work/over', time_created: T0 - 1 }], [
    { id: 'm_over', session: 'ses_over', time_created: T0, time_updated: T0, data: assistantData(tokens(30, 3), { completed: T0 }) },
  ]);
  const saved = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = override;
  try {
    const dbFile2 = path.join(dir, 'usage2.db');
    const store2 = await SqliteUsageStore.open(dbFile2);
    try {
      const res = await refreshUsageV4(store2.handle, path.join(dir, 'agy'), false, {
        source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
      });
      assert.deepEqual(res.problems, []);
      assert.ok(loadStoreData(store2.handle.db).data.records['opencode:m_over']);
      assert.equal(loadStoreData(store2.handle.db).recordCount, 1);
    } finally {
      store2.close();
    }
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = saved;
  }
});

test('OpenCode: symlinked databases are de-duplicated by real path', { skip: process.platform === 'win32' }, async () => {
  const dir = await temporaryDirectory('opencode-symlink-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const dbFile = path.join(dir, 'usage.db');
  const main = path.join(home, 'opencode.db');
  makeV2Db(main, [{ id: 'ses_main', title: 'Main', directory: '/work/main', time_created: T0 - 1 }], [
    { id: 'm_main', session: 'ses_main', time_created: T0, time_updated: T0, data: assistantData(tokens(10, 1), { completed: T0 }) },
  ]);
  await fs.symlink(main, path.join(home, 'opencode-link.db'));

  const store = await SqliteUsageStore.open(dbFile);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.deepEqual(res.problems, []);
    const loaded = loadStoreData(store.handle.db);
    assert.equal(loaded.recordCount, 1, 'the symlink is read once');
    assert.ok(loaded.data.records['opencode:m_main']);
  } finally {
    store.close();
  }
});

test('OpenCode: CLI flush --source opencode, CSV and offline HTML all carry the source', { timeout: 60_000 }, async () => {
  const home = await temporaryDirectory('opencode-cli-');
  const dataHome = path.join(home, 'opencode');
  await fs.mkdir(dataHome, { recursive: true });
  const db = path.join(dataHome, 'opencode.db');
  makeV2Db(db, [{ id: 'ses_cli', title: 'CLI session', directory: '/work/cli', time_created: T0 - 1 }], [
    { id: 'm_cli', session: 'ses_cli', time_created: T0, time_updated: T0, data: assistantData(tokens(1000, 100, 50, 20, 0), { model: 'claude-sonnet-5-5', provider: 'anthropic', completed: T0 }) },
  ]);
  const storeDir = path.join(home, '.agent-usage-dock');
  const res = spawnSync(process.execPath, [cli, 'flush', '--source', 'opencode', '--opencode-home', dataHome], {
    env: cliEnv(home, storeDir), encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /1 records added or updated/);
  assert.match(res.stdout, /OpenCode: Ready/);

  const dbFile = path.join(storeDir, 'usage.db');
  const opened = await openDatabase(dbFile, { readOnly: true });
  let loaded;
  try { loaded = loadStoreData(opened.db); } finally { opened.db.close(); }
  assert.equal(loaded.recordCount, 1);
  const pricing = new Pricing();
  const csv = toCsv(loaded.data.days, pricing);
  assert.match(csv, /2026-12-01,opencode,claude-sonnet-5-5,1,1000,20,0,0,150,/);

  const cfg = normalizeConfig({ opencodeHome: dataHome, claudeHome: path.join(home, 'no-claude'), codexHome: path.join(home, 'no-codex'), dshHome: path.join(home, 'no-dsh'), antigravityHome: path.join(home, 'no-agy') });
  const snapshot = await buildOfflineSnapshot(
    { ...loaded.data, files: {}, legacyHistory: false },
    cfg,
    { pluginVersion: '1.5.0', now: T0 + 1000, resolvedTheme: 'light' },
  );
  const info = snapshot.sessionInfos['opencode:ses_cli'];
  assert.equal(info?.title, 'CLI session');
  assert.equal(info?.cwd, '/work/cli');
  assert.equal(info?.firstPrompt, undefined);
  const html = renderOfflineHtml(snapshot);
  assert.match(html, /OpenCode/);
  assert.match(html, /CLI session/);
});

test('OpenCode pricing: all built-in tables apply, vendor prefixes are stripped and deepseek-v4.1-flash-free uses DeepSeek flash rates', () => {
  const pricing = new Pricing();
  assert.equal(pricing.rateFor('claude-sonnet-5-5', 'opencode')?.input, 2);
  assert.equal(pricing.rateFor('gpt-6.2-sol', 'opencode')?.input, 2);
  assert.equal(pricing.rateFor('gemini-3.8-flash', 'opencode')?.input, 0.75);
  assert.equal(referenceModel('anthropic/claude-sonnet-4-5'), 'claude-sonnet-4-5');
  assert.equal(referenceModel('openai/gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(referenceModel('deepseek/deepseek-v4.1-flash-free'), 'deepseek-v4.1-flash-free');
  const flash = pricing.rateFor('deepseek-v4.1-flash', 'opencode');
  const free = pricing.rateFor('deepseek-v4.1-flash-free', 'opencode');
  const prefixedFree = pricing.rateFor('deepseek/deepseek-v4.1-flash-free', 'opencode');
  assert.deepEqual(prefixedFree, free);
  assert.equal(free?.input, flash?.input);
  assert.equal(free?.cacheRead, flash?.cacheRead);
  assert.equal(free?.cacheWrite, flash?.cacheWrite);
  assert.equal(free?.output, flash?.output);
  assert.equal(free?.note, flash?.note);
  assert.equal(flash?.input, 0.30);
  assert.equal(flash?.cacheRead, 0.006);
  assert.equal(flash?.cacheWrite, 0);
  assert.equal(flash?.output, 1.20);
  const priced = pricing.quote({ source: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free', tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } });
  assert.equal(priced.unpriced, false);
  assert.equal(priced.cost, 1.5);
  assert.equal(pricing.rateFor('mystery-model-free', 'opencode'), undefined);

  const zeroed = new Pricing({ 'opencode[opencode]/*-free': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const rate = zeroed.rateFor('deepseek-v4.1-flash-free', 'opencode', 'opencode');
  assert.ok(rate?.overridden);
  const quote = zeroed.quote({ source: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free', tokens: { input: 1000, output: 200, cacheRead: 100, cacheWrite: 0, cacheWrite1h: 0 } });
  assert.equal(quote.unpriced, false);
  assert.equal(quote.cost, 0);
});

test('OpenCode session info: findSessionLog resolves the channel database and the inspector reads title, cwd and prompt', async () => {
  const dir = await temporaryDirectory('opencode-info-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  makeV2Db(path.join(home, 'opencode.db'), [{ id: 'ses_other', title: 'Other', directory: '/work/o', time_created: T0 - 1 }], []);
  makeV2Db(path.join(home, 'opencode-work.db'), [{ id: 'ses_info', title: 'Info title', directory: '/work/info', time_created: T0 - 1 }], [
    { id: 'u1', session: 'ses_info', type: 'user', time_created: T0, time_updated: T0, data: { text: 'How do I fix the dock?' } },
    { id: 'a1', session: 'ses_info', time_created: T0 + 1, time_updated: T0 + 1, data: assistantData(tokens(1, 1), { completed: T0 + 1 }) },
  ]);
  const found = await findSessionLog('opencode', 'ses_info', path.join(dir, 'brain'), { opencodeHome: home });
  assert.equal(found, path.join(home, 'opencode-work.db'));
  const info = await readSessionInfo('opencode', found!, 'ses_info');
  assert.equal(info.title, 'Info title');
  assert.equal(info.cwd, '/work/info');
  assert.equal(info.firstPrompt, 'How do I fix the dock?');
  assert.equal(info.folder, true);
});

test('OpenCode: null optional token fields parse as zero', () => {
  const read = readOpenCodeTokens({ input: 10, output: 5, reasoning: null, cache: { read: null, write: null } });
  assert.equal(read.ok, true);
  if (read.ok) assert.deepEqual(read.tokens, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
});

test('OpenCode: malformed rows stay reported after new messages append and clear once fixed', async () => {
  const dir = await temporaryDirectory('opencode-skip-persist-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  const usageDb = path.join(dir, 'usage.db');
  makeV2Db(db, [{ id: 'ses_p', title: 'Persist', directory: '/work/p', time_created: T0 - 1 }], [
    { id: 'm_bad', session: 'ses_p', time_created: T0, time_updated: T0, data: assistantData({ input: -1, output: 2 }, { completed: T0 }) },
    { id: 'm_good1', session: 'ses_p', time_created: T0 + 1000, time_updated: T0 + 1000, data: assistantData(tokens(10, 1), { completed: T0 + 1000 }) },
  ]);

  const store = await SqliteUsageStore.open(usageDb);
  try {
    const r1 = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.equal(r1.sources[0].status, 'incomplete');
    assert.match(r1.problems.join('\n'), /1 unreadable message skipped/);

    // Append a newer valid message so the DB fingerprint changes and dbCursor moves past m_bad.
    const { DatabaseSync } = loadNodeSqlite();
    const raw = new DatabaseSync(db);
    try {
      raw.prepare('INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'm_good2', 'ses_p', 'assistant', 2, T0 + 5000, T0 + 5000,
        JSON.stringify(assistantData(tokens(20, 2), { completed: T0 + 5000 })),
      );
    } finally { raw.close(); }

    const r2 = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.equal(r2.sources[0].status, 'incomplete', 'appending a good row must not hide the earlier malformed row');
    assert.match(r2.problems.join('\n'), /1 unreadable message skipped/);
    const after2 = loadStoreData(store.handle.db);
    assert.ok(after2.data.records['opencode:m_good1']);
    assert.ok(after2.data.records['opencode:m_good2']);

    // Delete the malformed row: the next pass recovers cleanly to ok.
    const fix = new DatabaseSync(db);
    try { fix.prepare('DELETE FROM session_message WHERE id = ?').run('m_bad'); }
    finally { fix.close(); }

    const r3 = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.equal(r3.sources[0].status, 'ok');
    assert.deepEqual(r3.problems, []);
  } finally {
    store.close();
  }
});

test('OpenCode: OPENCODE_DB works when opencodeHome does not exist and caches unchanged polls', async () => {
  const dir = await temporaryDirectory('opencode-override-missing-home-');
  const missingHome = path.join(dir, 'does-not-exist');
  const override = path.join(dir, 'direct.db');
  const usageDb = path.join(dir, 'usage.db');
  makeV2Db(override, [{ id: 'ses_o', title: 'Direct', directory: '/work/direct', time_created: T0 - 1 }], [
    { id: 'm_o', session: 'ses_o', time_created: T0, time_updated: T0, data: assistantData(tokens(15, 3), { completed: T0 }) },
  ]);

  const saved = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = override;
  const store = await SqliteUsageStore.open(usageDb);
  try {
    const r1 = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: missingHome, resident: false,
    });
    assert.equal(r1.sources[0].status, 'ok');
    assert.deepEqual(r1.problems, []);
    const loaded = loadStoreData(store.handle.db);
    assert.ok(loaded.data.records['opencode:m_o']);
    assert.equal(loaded.data.files[override]?.source, 'opencode');

    const r2 = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: missingHome, resident: false,
    });
    assert.equal(r2.sources[0].status, 'ok');
    assert.equal(r2.files, 0);
    assert.deepEqual(r2.writtenSources, []);
  } finally {
    store.close();
    if (saved === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = saved;
  }
});

test('OpenCode pricing end-to-end: opencode[opencode]/*-free flows through summarize, summarizeSessions and toCsv', async () => {
  const dir = await temporaryDirectory('opencode-provider-e2e-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  const usageDb = path.join(dir, 'usage.db');
  makeV2Db(db, [
    { id: 'ses_free', title: 'Free Zen', directory: '/work/free', time_created: T0 - 10 },
    { id: 'ses_paid', title: 'Paid Route', directory: '/work/paid', time_created: T0 - 10 },
  ], [
    { id: 'm_free', session: 'ses_free', time_created: T0, time_updated: T0, data: assistantData(tokens(1_000_000, 1_000_000), { model: 'deepseek-v4.1-flash-free', provider: 'opencode', completed: T0 }) },
    { id: 'm_paid', session: 'ses_paid', time_created: T0 + 1, time_updated: T0 + 1, data: assistantData(tokens(1_000_000, 1_000_000), { model: 'deepseek-v4.1-flash-free', provider: 'openrouter', completed: T0 + 1 }) },
  ]);

  const store = await SqliteUsageStore.open(usageDb);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false, now: T0 + 1000,
    });
    assert.deepEqual(res.problems, []);
    const loaded = loadStoreData(store.handle.db);
    const pricing = new Pricing({ 'opencode[opencode]/*-free': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    const summary = summarize(loaded.data, pricing, T0 + 1000);

    // Only the openrouter route is billed ($0.30 input + $1.20 output = $1.50); opencode[opencode]/*-free is $0.
    assert.ok(Math.abs(summary.total - 1.5) < 1e-9, `expected total 1.5, got ${summary.total}`);
    assert.ok(Math.abs(summary.bySource.opencode - 1.5) < 1e-9);
    assert.deepEqual(summary.unpriced, []);

    const groups = groupModels(summary.models);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].model, 'deepseek-v4.1-flash-free');
    assert.deepEqual(groups[0].sources, ['opencode']);

    const freeSession = summary.sessions.find(s => s.id === 'ses_free');
    const paidSession = summary.sessions.find(s => s.id === 'ses_paid');
    assert.ok(freeSession && paidSession);
    assert.equal(freeSession.cost, 0);
    assert.equal(freeSession.unpriced, false);
    assert.deepEqual(freeSession.models, ['deepseek-v4.1-flash-free']);
    assert.ok(Math.abs(paidSession.cost - 1.5) < 1e-9);
    assert.deepEqual(paidSession.models, ['deepseek-v4.1-flash-free']);

    const csv = toCsv(loaded.data.days, pricing);
    assert.match(csv, /2026-12-01,opencode,deepseek-v4\.1-flash-free,1,1000000,0,0,0,1000000,0\.0000,opencode,fixed,User override/);
    assert.match(csv, /2026-12-01,opencode,deepseek-v4\.1-flash-free,1,1000000,0,0,0,1000000,1\.5000,openrouter,fixed,/);
  } finally {
    store.close();
  }
});

test('OpenCode pricing: multi-prefix gateway model IDs and prefixed aliases normalize accurately', () => {
  const pricing = new Pricing();
  assert.equal(referenceModel('openrouter/deepseek/deepseek-v4.1-flash-free'), 'deepseek-v4.1-flash-free');
  assert.equal(referenceModel('openrouter/openai/gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(referenceModel('google/models/gemini-2.5-pro'), 'gemini-2.5-pro');
  assert.equal(modelLabel('deepseek/deepseek-flash'), 'deepseek-v4.1-flash');
  assert.equal(modelLabel('openrouter/deepseek/deepseek-flash'), 'deepseek-v4.1-flash');

  assert.equal(pricing.rateFor('openrouter/deepseek/deepseek-v4.1-flash-free', 'opencode')?.input, 0.30);
  assert.equal(pricing.rateFor('openrouter/openai/gpt-6.2-sol', 'opencode')?.input, 2);
  assert.equal(pricing.rateFor('google/models/gemini-2.5-pro', 'opencode')?.input, 1.25);
});

test('OpenCode WAL mode: WAL-only updates trigger incremental scans without touching main DB file size', async () => {
  const dir = await temporaryDirectory('opencode-wal-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  const usageDb = path.join(dir, 'usage.db');
  makeV2Db(db, [{ id: 'ses_w', title: 'WAL', directory: '/work/wal', time_created: T0 - 10 }], [
    { id: 'w1', session: 'ses_w', time_created: T0, time_updated: T0, data: assistantData(tokens(100, 10), { completed: T0 }) },
  ]);

  const { DatabaseSync } = loadNodeSqlite();
  const walSetup = new DatabaseSync(db);
  try {
    walSetup.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  } finally {
    walSetup.close();
  }

  const store = await SqliteUsageStore.open(usageDb);
  try {
    const opts = { source: 'opencode' as const, opencodeEnabled: true, opencodeHome: home, resident: false, now: T0 + 1000 };
    const r1 = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, opts);
    assert.deepEqual(r1.problems, []);
    assert.equal(loadStoreData(store.handle.db).recordCount, 1);

    const beforeStat = await fs.stat(db);
    // Keep the writer open with autocheckpoint disabled so the new frame stays in -wal without modifying main DB.
    const writer = new DatabaseSync(db);
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0;');
      writer.prepare('INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'w2', 'ses_w', 'assistant', 2, T0 + 100, T0 + 100, JSON.stringify(assistantData(tokens(200, 20), { completed: T0 + 100 })),
      );
      const afterStat = await fs.stat(db);
      const walStat = await fs.stat(db + '-wal');
      assert.equal(afterStat.size, beforeStat.size, 'main DB file stays unchanged while update lives in -wal');
      assert.ok(walStat.size > 0, 'new frame resides in -wal');

      const r2 = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, opts);
      assert.deepEqual(r2.problems, []);
      const loaded = loadStoreData(store.handle.db);
      assert.equal(loaded.recordCount, 2);
      assert.equal(loaded.data.records['opencode:w2']?.tokens.input, 200);
    } finally {
      writer.close();
    }
  } finally {
    store.close();
  }
});

test('OpenCode v1: malformed JSON rows do not abort valid assistant rows or firstPrompt lookup', async () => {
  const dir = await temporaryDirectory('opencode-v1-malformed-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  const usageDb = path.join(dir, 'usage.db');
  makeV1Db(db, [{ id: 'ses_v1m', title: 'Legacy Mixed', directory: '/work/v1m', time_created: T0 - 10 }], [
    { id: 'u_empty', session: 'ses_v1m', time_created: T0, time_updated: T0, data: { role: 'user', text: '   ' } },
    { id: 'u_sys', session: 'ses_v1m', time_created: T0 + 1, time_updated: T0 + 1, data: { role: 'user', text: '<system-reminder>internal</system-reminder>' } },
    { id: 'u_bad', session: 'ses_v1m', time_created: T0 + 2, time_updated: T0 + 2, data: '{not valid json' },
    { id: 'u_real', session: 'ses_v1m', time_created: T0 + 3, time_updated: T0 + 3, data: { role: 'user', content: [{ type: 'text', text: '<tag>skip</tag>' }, { type: 'text', text: 'Explain v1 migration' }] } },
    { id: 'a_ok', session: 'ses_v1m', time_created: T0 + 4, time_updated: T0 + 4, data: { role: 'assistant', tokens: tokens(50, 10), modelID: 'claude-sonnet-5-5', providerID: 'anthropic', time: { completed: T0 + 4 } } },
  ]);

  const store = await SqliteUsageStore.open(usageDb);
  try {
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false,
    });
    assert.equal(res.sources[0].status, 'incomplete');
    assert.ok(res.problems.some(p => /1 unreadable message skipped/.test(p) && /at timestamp /.test(p) && !/at step /.test(p)), JSON.stringify(res.problems));
    const loaded = loadStoreData(store.handle.db);
    assert.equal(loaded.recordCount, 1);
    assert.ok(loaded.data.records['opencode:a_ok']);

    const strict = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'opencode', opencodeEnabled: true, opencodeHome: home, resident: false, strict: true,
    });
    assert.equal(strict.sources[0].status, 'incomplete');
    assert.ok(strict.problems.some(p => /Invalid OpenCode usage record u_bad/.test(p)), JSON.stringify(strict.problems));
  } finally {
    store.close();
  }

  const found = await findSessionLog('opencode', 'ses_v1m', path.join(dir, 'brain'), { opencodeHome: home });
  assert.equal(found, db);
  const info = await readSessionInfo('opencode', found!, 'ses_v1m');
  assert.equal(info.title, 'Legacy Mixed');
  assert.equal(info.firstPrompt, 'Explain v1 migration');
});

test('OpenCode validation: rejects empty id, null/empty timestamps, and microsecond cursor poisoning', async () => {
  const baseData = JSON.stringify({ role: 'assistant', tokens: tokens(10, 5), model: { id: '', providerID: 'opencode' }, modelID: 'deepseek-v4.1-flash' });

  // Empty/null id rejected.
  assert.ok(openCodeRecord({ id: null, session_id: 's1', time_created: T0, time_updated: T0, data: baseData, title: null, directory: null }).problem);
  assert.ok(openCodeRecord({ id: '', session_id: 's1', time_created: T0, time_updated: T0, data: baseData, title: null, directory: null }).problem);

  // Null/empty time_created must not coerce to 0 (1970-01-01).
  assert.ok(openCodeRecord({ id: 'm1', session_id: 's1', time_created: null, time_updated: T0, data: baseData, title: null, directory: null }).problem);
  assert.ok(openCodeRecord({ id: 'm1', session_id: 's1', time_created: '', time_updated: T0, data: baseData, title: null, directory: null }).problem);

  // Null/empty/out-of-range time_updated rejected.
  assert.ok(openCodeRecord({ id: 'm1', session_id: 's1', time_created: T0, time_updated: null, data: baseData, title: null, directory: null }).problem);
  assert.ok(openCodeRecord({ id: 'm1', session_id: 's1', time_created: T0, time_updated: '', data: baseData, title: null, directory: null }).problem);
  assert.ok(openCodeRecord({ id: 'm1', session_id: 's1', time_created: T0, time_updated: T0 * 1000, data: baseData, title: null, directory: null }).problem);

  // Empty model.id falls back to modelID; empty session_id omits session.
  const ok = openCodeRecord({ id: 'm_ok', session_id: '', time_created: T0, time_updated: T0, data: baseData, title: null, directory: null });
  assert.ok(ok.record);
  assert.equal(ok.record.model, 'deepseek-v4.1-flash');
  assert.equal(ok.record.session, undefined);

  // Microsecond time_updated on a skipped/invalid row must not poison dbCursor.
  const dir = await temporaryDirectory('opencode-cursor-poison-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  makeV2Db(db, [{ id: 'ses_cp', title: 'Poison', directory: '/work/cp', time_created: T0 - 10 }], [
    { id: 'm_ok1', session: 'ses_cp', time_created: T0, time_updated: T0 + 10, data: assistantData(tokens(10, 1), { completed: T0 }) },
    { id: 'm_micro_null', session: 'ses_cp', time_created: T0 + 1, time_updated: T0 * 1000, data: { role: 'assistant', tokens: null } },
  ]);
  const files: Record<string, import('../src/collectors/lines').FileState> = {};
  const records: import('../src/types').UsageRecord[] = [];
  const problems: string[] = [];
  await scanOpenCode(home, files, r => records.push(r), problems);
  assert.deepEqual(problems, []);
  assert.equal(records.length, 1);
  assert.equal(files[db]?.dbCursor, T0 + 10, 'microsecond time_updated must not advance dbCursor');
});

test('OpenCode env precedence & unsupported schema: OPENCODE_DB=":memory:", OPENCODE_DATA_DIR, XDG_DATA_HOME, and partial tables', async () => {
  const dir = await temporaryDirectory('opencode-env-schema-');
  const xdg = path.join(dir, 'xdg');
  const dataDir = path.join(dir, 'data-dir');
  const explicit = path.join(dir, 'explicit');

  const savedDb = process.env.OPENCODE_DB;
  const savedData = process.env.OPENCODE_DATA_DIR;
  const savedXdg = process.env.XDG_DATA_HOME;
  try {
    process.env.OPENCODE_DB = ':memory:';
    assert.equal(opencodeDbOverride(), undefined, ':memory: is ignored');

    delete process.env.OPENCODE_DATA_DIR;
    process.env.XDG_DATA_HOME = xdg;
    assert.equal(opencodeHome(), path.join(xdg, 'opencode'));

    process.env.OPENCODE_DATA_DIR = dataDir;
    assert.equal(opencodeHome(), dataDir);
    assert.equal(opencodeHome(explicit), explicit);

    // Unsupported schema in opencode.db reports problem cleanly; partial session_v2-only DB is ignored by findSessionLog.
    await fs.mkdir(explicit, { recursive: true });
    const badDb = path.join(explicit, 'opencode.db');
    const { DatabaseSync } = loadNodeSqlite();
    const raw = new DatabaseSync(badDb);
    try {
      raw.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT)');
      raw.prepare('INSERT INTO session_v2(id, title, directory) VALUES (?, ?, ?)').run('ses_only', 'Partial', '/work');
    } finally {
      raw.close();
    }
    assert.equal(await findSessionLog('opencode', 'ses_only', path.join(dir, 'brain'), { opencodeHome: explicit }), undefined);

    const problems: string[] = [];
    await scanOpenCode(explicit, {}, () => {}, problems);
    assert.ok(problems.some(p => /no supported session tables/.test(p)), JSON.stringify(problems));
  } finally {
    if (savedDb === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = savedDb;
    if (savedData === undefined) delete process.env.OPENCODE_DATA_DIR; else process.env.OPENCODE_DATA_DIR = savedData;
    if (savedXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedXdg;
  }
});

test('OpenCode discovery: real file wins over lexicographically earlier symlink and EACCES/ELOOP are reported', { skip: process.platform === 'win32' }, async () => {
  const dir = await temporaryDirectory('opencode-order-err-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const main = path.join(home, 'opencode.db');
  makeV2Db(main, [{ id: 'ses_real', title: 'Real', directory: '/work/real', time_created: T0 - 1 }], []);
  // '-' sorts before '.' in ASCII, so opencode-a.db sorts before opencode.db unless realFirst() runs.
  await fs.symlink(main, path.join(home, 'opencode-a.db'));
  // Self-referential symlink loop must be reported as a problem instead of silently skipped.
  await fs.symlink(path.join(home, 'opencode-loop.db'), path.join(home, 'opencode-loop.db'));

  const problems: string[] = [];
  const listed = await listOpenCodeDatabases(home, problems);
  assert.deepEqual(listed, [main], 'real file must be chosen ahead of symlink');
  assert.ok(problems.some(p => /ELOOP/.test(p)), JSON.stringify(problems));

  // OPENCODE_DB override errors use describe(err) (e.g. ENOENT).
  const savedDb = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = path.join(dir, 'missing-override.db');
  try {
    const missingProblems: string[] = [];
    assert.deepEqual(await listOpenCodeDatabases(home, missingProblems), []);
    assert.ok(missingProblems.some(p => /ENOENT/.test(p)), JSON.stringify(missingProblems));
  } finally {
    if (savedDb === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = savedDb;
  }

  if (process.getuid?.() !== 0) {
    const locked = path.join(dir, 'locked');
    await fs.mkdir(locked, { recursive: true });
    await fs.chmod(locked, 0o000);
    try {
      const eaccesProblems: string[] = [];
      const found = await listOpenCodeDatabases(locked, eaccesProblems);
      assert.deepEqual(found, []);
      assert.ok(eaccesProblems.some(p => /EACCES/.test(p)), JSON.stringify(eaccesProblems));
    } finally {
      await fs.chmod(locked, 0o700);
    }
  }
});

test('OpenCode cursor pruning: deleted channel DB cursors are pruned when listing is clean', async () => {
  const dir = await temporaryDirectory('opencode-prune-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const main = path.join(home, 'opencode.db');
  const channel = path.join(home, 'opencode-dev.db');
  makeV2Db(main, [{ id: 'ses_m', title: 'Main', directory: '/work/m', time_created: T0 - 1 }], [
    { id: 'm1', session: 'ses_m', time_created: T0, time_updated: T0, data: assistantData(tokens(10, 1), { completed: T0 }) },
  ]);
  makeV2Db(channel, [{ id: 'ses_c', title: 'Dev', directory: '/work/c', time_created: T0 - 1 }], [
    { id: 'm2', session: 'ses_c', time_created: T0, time_updated: T0, data: assistantData(tokens(20, 2), { completed: T0 }) },
  ]);

  const usageDb = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(usageDb);
  try {
    const opts = { source: 'opencode' as const, opencodeEnabled: true, opencodeHome: home, resident: false };
    await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, opts);
    assert.ok(loadStoreData(store.handle.db).data.files[main]);
    assert.ok(loadStoreData(store.handle.db).data.files[channel]);

    await fs.unlink(channel);
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, opts);
    assert.deepEqual(res.problems, []);
    const after = loadStoreData(store.handle.db).data.files;
    assert.ok(after[main], 'remaining DB cursor stays');
    assert.equal(after[channel], undefined, 'deleted channel DB cursor is pruned');
  } finally {
    store.close();
  }
});

test('OpenCode offline export: collectSessionInfos reuses shared SQLite session and honors abort signal', async () => {
  const dir = await temporaryDirectory('opencode-export-reuse-');
  const home = path.join(dir, 'opencode');
  await fs.mkdir(home, { recursive: true });
  const db = path.join(home, 'opencode.db');
  makeV2Db(db, [
    { id: 'ses_1', title: 'First', directory: '/work/one', time_created: T0 - 2 },
    { id: 'ses_2', title: 'Second', directory: '/work/two', time_created: T0 - 1 },
  ], [
    { id: 'u1', session: 'ses_1', type: 'user', time_created: T0, time_updated: T0, data: { content: [{ type: 'text', text: 'Prompt one' }] } },
    { id: 'u2', session: 'ses_2', type: 'user', time_created: T0 + 1, time_updated: T0 + 1, data: { text: 'Prompt two' } },
  ]);

  const sessions = {
    'opencode:ses_1': { source: 'opencode' as const, id: 'ses_1', first: T0, last: T0, days: {} },
    'opencode:ses_2': { source: 'opencode' as const, id: 'ses_2', first: T0, last: T0, days: {} },
  };
  const cfg = { antigravityHome: path.join(dir, 'no-agy'), dshHome: path.join(dir, 'no-dsh'), claudeHome: path.join(dir, 'no-claude'), codexHome: path.join(dir, 'no-codex'), opencodeHome: home };
  const infos = await collectSessionInfos(sessions, {}, cfg);
  assert.equal(infos['opencode:ses_1']?.firstPrompt, 'Prompt one');
  assert.equal(infos['opencode:ses_2']?.firstPrompt, 'Prompt two');

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => collectSessionInfos(sessions, {}, cfg, { signal: ac.signal }), ExportCancelledError);
});
