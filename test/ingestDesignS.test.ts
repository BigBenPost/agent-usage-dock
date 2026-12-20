import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { loadStoreData } from '../src/db';
import { refreshUsageV4, ScanSink } from '../src/ingest';
import { insertRecordRow, SqliteUsageStore } from '../src/sqliteStore';
import { refreshUsage } from '../src/scan';
import { UsageStore } from '../src/store';
import type { UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';

const claudeLine = (id: string, ts: string, input: number, output: number, session = 'cs-1') =>
  JSON.stringify({
    type: 'assistant',
    sessionId: session,
    timestamp: ts,
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: input, output_tokens: output } },
  });

const codexMeta = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/work/proj' } });
const codexTurn = (turnId: string) => JSON.stringify({ type: 'turn_context', payload: { turn_id: turnId, model: 'gpt-6.2-sol' } });
const codexResp = (respId: string, turnId: string, ts: string, input: number, output: number) =>
  JSON.stringify({ type: 'token_usage_record', timestamp: ts, payload: { response_id: respId, turn_id: turnId, usage: { input_tokens: input, output_tokens: output }, thread_token_usage: { total_tokens: input + output } } });
const codexCount = (_turnId: string, ts: string, input: number, output: number) =>
  JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output }, last_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } } } });

test('A16 & A29: Design S spill equivalence across budgets 1, 7, 2000, and unlimited matches v3 V0', async () => {
  const dir = await temporaryDirectory('design-s-eq-');
  const claudeRoot = path.join(dir, 'claude', 'projects', 'p1');
  const codexRoot = path.join(dir, 'codex', 'sessions');
  await fs.mkdir(claudeRoot, { recursive: true });
  await fs.mkdir(codexRoot, { recursive: true });

  const cLines: string[] = [];
  for (let i = 0; i < 15; i++) {
    cLines.push(claudeLine(`msg_${i}`, `2026-12-01T10:${String(i).padStart(2, '0')}:00Z`, 100 + i, 20 + i));
    if (i % 3 === 0) cLines.push(claudeLine(`msg_${i}`, `2026-12-01T10:${String(i).padStart(2, '0')}:05Z`, 100 + i, 30 + i));
  }
  await fs.writeFile(path.join(claudeRoot, 'a.jsonl'), cLines.join('\n') + '\n');
  await fs.writeFile(path.join(claudeRoot, 'b.jsonl'), claudeLine('msg_b1', '2026-12-02T09:00:00Z', 50, 10, 'cs-2') + '\n');
  await fs.writeFile(path.join(codexRoot, 'x.jsonl'), [
    codexMeta('thread-1'),
    codexTurn('t1'),
    codexCount('t1', '2026-12-01T11:00:00Z', 200, 40),
    codexResp('r1', 't1', '2026-12-01T11:00:01Z', 200, 40),
  ].join('\n') + '\n');

  const v3File = path.join(dir, 'usage-v3.json');
  const v3Store = await UsageStore.load(v3File);
  await refreshUsage(v3Store, v3File, path.join(dir, 'agy-missing'), false, {
    source: 'all',
    antigravityEnabled: false,
    dshEnabled: false,
    claudeHome: path.join(dir, 'claude'),
    codexHome: path.join(dir, 'codex'),
    cursorSyncEnabled: false,
  });

  for (const maxRecords of [1, 7, 2000, Infinity]) {
    const dbFile = path.join(dir, `usage-${maxRecords}.db`);
    const v4Store = await SqliteUsageStore.open(dbFile);
    try {
      const res = await refreshUsageV4(v4Store.handle, path.join(dir, 'agy-missing'), false, {
        source: 'all',
        antigravityEnabled: false,
        dshEnabled: false,
        claudeHome: path.join(dir, 'claude'),
        codexHome: path.join(dir, 'codex'),
        cursorSyncEnabled: false,
        sinkBudget: { maxRecords, maxJsonBytes: Infinity },
        resident: true,
        residentData: v4Store.data,
        onResidentUpdate: (data, count) => { v4Store.data = data; v4Store.recordCount = count; },
      });
      assert.deepEqual(res.problems, []);
      if (maxRecords === 1) assert.equal(res.spilled, true);

      const loaded = loadStoreData(v4Store.handle.db);
      assert.deepEqual(Object.keys(loaded.data.records).sort(), Object.keys(v3Store.data.records).sort());
      assert.deepEqual(loaded.data.days, v3Store.data.days);
      assert.deepEqual(loaded.data.sessions, v3Store.data.sessions);
      assert.equal(loaded.data.firstDay, v3Store.data.firstDay);

      // Re-run with no changes: S10 no-op sources must open zero write transactions!
      const noop = await refreshUsageV4(v4Store.handle, path.join(dir, 'agy-missing'), false, {
        source: 'all',
        antigravityEnabled: false,
        dshEnabled: false,
        claudeHome: path.join(dir, 'claude'),
        codexHome: path.join(dir, 'codex'),
        cursorSyncEnabled: false,
        now: Date.now() + 1000,
        resident: false,
      });
      assert.deepEqual(noop.writtenSources, []);
    } finally {
      v4Store.close();
    }
  }
});

test('A18: DSH conflict rolls back only DSH and isolates healthy sources', async () => {
  const dir = await temporaryDirectory('design-s-dsh-iso-');
  const claudeRoot = path.join(dir, 'claude', 'projects', 'p1');
  await fs.mkdir(claudeRoot, { recursive: true });
  await fs.writeFile(path.join(claudeRoot, 'c.jsonl'), claudeLine('msg_ok', '2026-12-01T10:00:00Z', 100, 20) + '\n');

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const conflictA: UsageRecord = {
      id: 'dsh:s1:1', source: 'dsh', session: 's1', provider: 'deepseek', model: 'deepseek-flash',
      day: '2026-12-01', ts: Date.parse('2026-12-01T08:00:00Z'),
      tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
      evidence: { kind: 'transcript', revision: 1, parserVersion: 4, dshCall: { version: 1, sequences: [1, 3] } },
    };
    await store.handle.withWriteTransaction(db => {
      insertRecordRow(db, conflictA);
    });
    // Now run a sink directly with a conflicting DSH record and verify rollback leaves DB loadable
    const sink = new ScanSink(store.handle, 'dsh', store.meta.epoch, false, [], { budget: { maxRecords: 1 } });
    sink.push({ ...conflictA, id: 'dsh:s1:2', evidence: { kind: 'transcript', revision: 2, parserVersion: 4, dshCall: { version: 1, sequences: [2, 3] } } });
    await sink.maybeSpill();
    sink.release(); // simulates rollback on conflict

    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy-missing'), false, {
      source: 'all',
      antigravityEnabled: false,
      dshEnabled: false,
      claudeHome: path.join(dir, 'claude'),
      codexEnabled: false,
      cursorSyncEnabled: false,
      resident: false,
    });
    assert.deepEqual(res.problems, []);
    const loaded = loadStoreData(store.handle.db);
    assert.ok(loaded.data.records['claude:msg_ok']);
    assert.equal(loaded.data.records['dsh:s1:2'], undefined);
  } finally {
    store.close();
  }
});

test('A23 & A24: non-resident CLI flush & per-source rebuild preserves other sources', async () => {
  const dir = await temporaryDirectory('design-s-rebuild-');
  const claudeRoot = path.join(dir, 'claude', 'projects', 'p1');
  const codexRoot = path.join(dir, 'codex', 'sessions');
  await fs.mkdir(claudeRoot, { recursive: true });
  await fs.mkdir(codexRoot, { recursive: true });
  await fs.writeFile(path.join(claudeRoot, 'c.jsonl'), claudeLine('msg_c1', '2026-12-01T10:00:00Z', 100, 20) + '\n');
  await fs.writeFile(path.join(codexRoot, 'x.jsonl'), [
    codexMeta('t-1'), codexTurn('turn-1'), codexResp('r1', 'turn-1', '2026-12-01T10:00:00Z', 50, 10),
  ].join('\n') + '\n');

  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'all', antigravityEnabled: false, dshEnabled: false,
      claudeHome: path.join(dir, 'claude'), codexHome: path.join(dir, 'codex'), cursorSyncEnabled: false, resident: false,
    });
    let preRebuildCalled = 0;
    const rebuilt = await refreshUsageV4(store.handle, path.join(dir, 'agy'), true, {
      source: 'claude', antigravityEnabled: false, dshEnabled: false,
      claudeHome: path.join(dir, 'claude'), codexHome: path.join(dir, 'codex'), cursorSyncEnabled: false, resident: false,
      onBeforeRebuild: async () => { preRebuildCalled++; return 'pre-rebuild.db.gz'; },
    });
    assert.equal(preRebuildCalled, 1);
    assert.equal(rebuilt.backup, 'pre-rebuild.db.gz');
    const loaded = loadStoreData(store.handle.db);
    assert.ok(loaded.data.records['claude:msg_c1']);
    assert.ok(loaded.data.records['codex:r1']);
    assert.ok(Object.keys(loaded.data.files).some(k => k.includes('codex')));
    assert.ok(Object.keys(loaded.data.files).some(k => k.includes('claude')));
  } finally {
    store.close();
  }
});

test('A19: streaming spill callbacks keep ScanSink bounded across multiple files', async () => {
  const dir = await temporaryDirectory('design-s-bounded-');
  const claudeRoot = path.join(dir, 'claude', 'projects', 'p1');
  await fs.mkdir(claudeRoot, { recursive: true });
  for (let f = 0; f < 10; f++) {
    const lines: string[] = [];
    for (let i = 0; i < 5; i++) {
      lines.push(claudeLine(`msg_${f}_${i}`, `2026-12-01T10:${String(f).padStart(2, '0')}:${String(i).padStart(2, '0')}Z`, 10 + i, 5));
    }
    await fs.writeFile(path.join(claudeRoot, `f${f}.jsonl`), lines.join('\n') + '\n');
  }
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const spills: number[] = [];
    const res = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'claude',
      claudeHome: path.join(dir, 'claude'),
      sinkBudget: { maxRecords: 5, maxJsonBytes: Infinity },
      resident: false,
      onProgress: (p) => { if (p.phase === 'spill') spills.push(p.rows); },
    });
    assert.deepEqual(res.problems, []);
    assert.equal(res.spilled, true);
    assert.ok(spills.length >= 9, `expected repeated per-file spills, got ${spills.length}`);
    assert.equal(loadStoreData(store.handle.db).recordCount, 50);
  } finally {
    store.close();
  }
});

test('Idle poll after 15+ minutes writes zero SQLite transactions while returning fresh attemptedAt', async () => {
  const dir = await temporaryDirectory('design-s-idle-no-write-');
  const claudeRoot = path.join(dir, 'claude', 'projects', 'p1');
  await fs.mkdir(claudeRoot, { recursive: true });
  await fs.writeFile(path.join(claudeRoot, 's1.jsonl'), claudeLine('msg_1', '2026-12-01T10:00:00Z', 100, 20) + '\n');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const t0 = Date.parse('2026-12-01T10:00:00Z');
    const first = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'claude',
      claudeHome: path.join(dir, 'claude'),
      now: t0,
    });
    assert.equal(first.changed, 1);
    const metaBefore = store.handle.db.prepare("SELECT value FROM meta WHERE key = 'last_writer'").get() as { value: string };
    const healthBefore = store.handle.db.prepare("SELECT value FROM meta WHERE key = 'health'").get() as { value: string };

    const t1 = t0 + 30 * 60_000;
    const second = await refreshUsageV4(store.handle, path.join(dir, 'agy'), false, {
      source: 'claude',
      claudeHome: path.join(dir, 'claude'),
      now: t1,
    });
    assert.deepEqual(second.writtenSources, []);
    assert.equal(second.attemptedAt, new Date(t1).toISOString());
    const metaAfter = store.handle.db.prepare("SELECT value FROM meta WHERE key = 'last_writer'").get() as { value: string };
    const healthAfter = store.handle.db.prepare("SELECT value FROM meta WHERE key = 'health'").get() as { value: string };
    assert.equal(metaAfter.value, metaBefore.value, 'idle poll must not write last_writer');
    assert.equal(healthAfter.value, healthBefore.value, 'idle poll must not write meta.health heartbeat');
  } finally {
    store.close();
  }
});
