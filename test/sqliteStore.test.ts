import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { APP_ID, loadNodeSqlite, loadStoreData, openDatabase, SCHEMA_VERSION, StoreChangedError } from '../src/db';
import { aggregate, canonicalRecords, canonicalSourceRecords, sameRecord, usageRecordProblem } from '../src/reconcile';
import { buildCursorIncomingRecords } from '../src/cursorSync';
import { parseCursorLedger } from '../src/cursorLedger';
import { parseStoreData } from '../src/store';
import {
  assertPortableDbHeader,
  initWorkingSchema,
  insertRecordRow,
  loadSourceRecords,
  loadSummaryFromDb,
  loadValidatedStore,
  loadValidatedSummary,
  replaceDatabaseContents,
  SqliteUsageStore,
  validateStore,
} from '../src/sqliteStore';
import type { UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';

function makeRec(overrides: Partial<UsageRecord> & { id: string; source: UsageRecord['source'] }): UsageRecord {
  return {
    day: '2026-12-01',
    model: 'claude-sonnet-5-5',
    tokens: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0 },
    ts: Date.parse('2026-12-01T10:00:00Z'),
    ...overrides,
  };
}

test('A26: D9 ID rules enforce source prefix and reject surrogates / >U+FFFF', () => {
  const valid = makeRec({ id: 'claude:msg-1', source: 'claude' });
  assert.equal(usageRecordProblem(valid, valid.id), undefined);

  const wrongPrefix = makeRec({ id: 'codex:msg-1', source: 'claude' });
  assert.match(usageRecordProblem(wrongPrefix, wrongPrefix.id) ?? '', /source prefix/);

  const noPrefix = makeRec({ id: 'msg-1', source: 'claude' });
  assert.match(usageRecordProblem(noPrefix, noPrefix.id) ?? '', /source prefix/);

  const emoji = makeRec({ id: 'claude:msg-\u{1F600}', source: 'claude' });
  assert.match(usageRecordProblem(emoji, emoji.id) ?? '', /surrogate|U\+FFFF/);

  const loneHigh = makeRec({ id: 'claude:msg-\uD800', source: 'claude' });
  assert.match(usageRecordProblem(loneHigh, loneHigh.id) ?? '', /surrogate|U\+FFFF/);

  const loneLow = makeRec({ id: 'claude:msg-\uDC00', source: 'claude' });
  assert.match(usageRecordProblem(loneLow, loneLow.id) ?? '', /surrogate|U\+FFFF/);
});

test('A1: v3 to v4 migration parity matches records, days, sessions, firstDay, and files order', async () => {
  const dir = await temporaryDirectory('sqlite-parity-');
  const v3Fixture = {
    version: 3,
    records: {
      'claude:m1': makeRec({ id: 'claude:m1', source: 'claude', session: 's1', project: 'proj-a' }),
      'codex:r1': makeRec({
        id: 'codex:r1', source: 'codex', session: 'cs1', model: 'gpt-5.6-sol',
        tokens: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
        evidence: { kind: 'transcript', revision: 1000, parserVersion: 2, codexTurn: 't1', codexTotal: 60 },
      }),
      'codex:count:cs1:60': makeRec({
        id: 'codex:count:cs1:60', source: 'codex', session: 'cs1', model: 'gpt-5.6-sol',
        tokens: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
        evidence: { kind: 'transcript', revision: 0, parserVersion: 2, codexTurn: 't1' },
      }),
      'dsh:ds1:1': makeRec({
        id: 'dsh:ds1:1', source: 'dsh', session: 'ds1', provider: 'deepseek', model: 'deepseek-flash',
        ts: Date.parse('2026-12-01T08:00:00Z'),
        evidence: { kind: 'transcript', revision: 1000, parserVersion: 4, dshCall: { version: 1, sequences: [1, 2] } },
      }),
      'antigravity:a1': makeRec({
        id: 'antigravity:a1', source: 'antigravity', session: 'ag1', model: 'gemini-4-neon',
        title: 'Title A', project: 'ws',
        evidence: { kind: 'database', revision: 2000, parserVersion: 3, antigravityMetadataAt: 5000 },
      }),
    },
    legacy: {
      days: { '2026-11-01': { claude: { 'claude-sonnet-5-5': { requests: 1, input: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5 } } } },
      before: Date.parse('2026-11-02T00:00:00Z'),
    },
    legacySessions: {
      'claude:old': {
        source: 'claude', id: 'old', first: 1700000000000, last: 1700000001000,
        days: { '2026-11-01': { 'claude-sonnet-5-5': { requests: 1, input: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5 } } },
      },
    },
    hiddenSessions: ['claude:hidden'],
    firstDay: '2026-10-15',
    days: { '2026-12-01': { claude: { 'claude-sonnet-5-5': { requests: 1, input: 100, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0, output: 20 } } } },
    files: {
      '/z/first.jsonl': { size: 123, offset: 123, mtimeMs: 1733050000.25, ctimeMs: 1733050000.5 },
      '/a/second.jsonl': { size: 456, offset: 456, mtimeMs: 1733050001.75, ctimeMs: 1733050001.125 },
    },
  };
  const v3Data = parseStoreData(JSON.stringify(v3Fixture), 'fixture.json');

  const dbFile = path.join(dir, 'usage.db');
  const opened = await openDatabase(dbFile, { createIfMissing: true });
  try {
    initWorkingSchema(opened.db);
    opened.db.exec('BEGIN IMMEDIATE');
    replaceDatabaseContents(opened.db, v3Data, { recordsRev: 1 });
    opened.db.exec('COMMIT');

    const validation = validateStore(opened.db);
    assert.equal(validation.valid, true, validation.valid ? '' : validation.reason);
    const loaded = loadStoreData(opened.db);

    assert.deepEqual(Object.keys(loaded.data.records).sort(), Object.keys(v3Data.records).sort());
    for (const id of Object.keys(v3Data.records)) {
      assert.equal(sameRecord(loaded.data.records[id], v3Data.records[id]), true, `record ${id} parity`);
    }
    assert.deepEqual(loaded.data.days, v3Data.days);
    assert.deepEqual(loaded.data.sessions, v3Data.sessions);
    assert.equal(loaded.data.firstDay, v3Data.firstDay);
    assert.deepEqual(Object.keys(loaded.data.files), ['/z/first.jsonl', '/a/second.jsonl']);
    assert.deepEqual(loaded.data.files['/z/first.jsonl'], v3Data.files['/z/first.jsonl']);
  } finally {
    opened.db.close();
  }
});

test('A14: same-ID day move updates column+JSON and expectedEpoch mismatch raises StoreChangedError', async () => {
  const dir = await temporaryDirectory('sqlite-daymove-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const initial = makeRec({
      id: 'claude:move-1', source: 'claude', day: '2026-12-01',
      ts: Date.parse('2026-12-01T00:00:01Z'),
      evidence: { kind: 'transcript', revision: 1, parserVersion: 1 },
    });
    assert.equal(await store.addRecordsBatch([initial]), 1);
    const earlier = makeRec({
      id: 'claude:move-1', source: 'claude', day: '2026-11-30',
      ts: Date.parse('2026-11-30T23:59:59Z'),
      evidence: { kind: 'transcript', revision: 2, parserVersion: 1 },
    });
    assert.equal(await store.addRecordsBatch([earlier]), 1);
    const row = store.handle.db.prepare('SELECT day, ts FROM records WHERE id = ?').get('claude:move-1');
    assert.equal(row?.day, '2026-11-30');
    assert.equal(row?.ts, earlier.ts);
    assert.ok(store.data.days['2026-11-30']);
    assert.equal(store.data.days['2026-12-01'], undefined);

    await assert.rejects(() => store.addRecordsBatch([earlier], 'wrong-epoch'), StoreChangedError);
  } finally {
    store.close();
  }
});

test('A15: validateStore rejects bad rows, day mismatches, extra tables, and raw WAL headers', async () => {
  const dir = await temporaryDirectory('sqlite-validate-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  store.close();

  // Raw WAL header is rejected by assertPortableDbHeader
  await assert.rejects(() => assertPortableDbHeader(dbFile), /WAL-mode database/);

  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbFile);
  try {
    assert.equal(validateStore(db).valid, true);
    db.prepare('INSERT INTO records(id, source, day, model, input, cache_read, cache_write, cache_write_1h, output) VALUES (?, ?, ?, ?, 1, 0, 0, 0, 1)').run(
      'claude:bad-day', 'claude', 'not-a-day', 'claude-sonnet-5-5',
    );
    const badDay = validateStore(db);
    assert.equal(badDay.valid, false);
    assert.match(!badDay.valid ? badDay.reason : '', /invalid day/);
    db.exec('DELETE FROM records');

    db.exec('CREATE TABLE extra_table (x INTEGER)');
    const extra = validateStore(db);
    assert.equal(extra.valid, false);
    assert.match(!extra.valid ? extra.reason : '', /unexpected table set/);
  } finally {
    db.close();
  }

  // Foreign DB with user_version=0 and a table
  const foreignFile = path.join(dir, 'foreign.db');
  const fdb = new DatabaseSync(foreignFile);
  fdb.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY)');
  fdb.close();
  const fdbRo = new DatabaseSync(foreignFile, { readOnly: true });
  try {
    assert.equal(validateStore(fdbRo).valid, false);
  } finally {
    fdbRo.close();
  }

  // Ensure constants match schema spec
  assert.equal(APP_ID, 1096041777);
  assert.equal(SCHEMA_VERSION, 1_005_000);
  void fs;
});

test('A25: scoped codex and dsh canonicalSourceRecords match full-store canonicalRecords across 200 corpora', () => {
  let seed = 42;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };

  for (let trial = 0; trial < 200; trial++) {
    const all: Record<string, UsageRecord> = {};
    const codexOnly: Record<string, UsageRecord> = {};
    const dshOnly: Record<string, UsageRecord> = {};

    const sid = `cs${trial}`;
    const total = 100 + Math.floor(rand() * 500);
    const ts = Date.parse('2026-12-01T12:00:00Z') + trial * 1000;
    const tokens = { input: 40, output: 10, cacheRead: 5, cacheWrite: 0, cacheWrite1h: 0 };
    const resp = makeRec({
      id: `codex:resp-${trial}`, source: 'codex', session: sid, model: 'gpt-5.6-sol', ts, tokens,
      evidence: { kind: 'transcript', revision: ts, parserVersion: 2, codexTurn: `t${trial}`, codexTotal: total },
    });
    const ctr = makeRec({
      id: `codex:count:${sid}:${total}`, source: 'codex', session: sid, model: 'gpt-5.6-sol', ts, tokens,
      evidence: { kind: 'transcript', revision: 0, parserVersion: 2, codexTurn: `t${trial}` },
    });
    all[resp.id] = resp; codexOnly[resp.id] = resp;
    all[ctr.id] = ctr; codexOnly[ctr.id] = ctr;

    if (rand() > 0.3) {
      const fork = makeRec({
        id: `codex:count:fork-${trial}:${total}`, source: 'codex', session: `fork-${trial}`, model: 'gpt-5.6-sol', ts, tokens,
        evidence: { kind: 'transcript', revision: 0, parserVersion: 2, codexForkFrom: sid },
      });
      all[fork.id] = fork; codexOnly[fork.id] = fork;
    }

    const dshBase = makeRec({
      id: `dsh:ds${trial}:1`, source: 'dsh', session: `ds${trial}`, provider: 'deepseek', model: 'deepseek-flash', ts, tokens,
      evidence: { kind: 'transcript', revision: ts, parserVersion: 4, dshCall: { version: 1, sequences: [1, 2] } },
    });
    all[dshBase.id] = dshBase; dshOnly[dshBase.id] = dshBase;
    if (rand() > 0.4) {
      const oldAlias = makeRec({
        id: `dsh:ds${trial}:2`, source: 'dsh', session: `ds${trial}`, provider: 'deepseek', model: 'deepseek-flash', ts, tokens,
        evidence: { kind: 'transcript', revision: ts - 1, parserVersion: 3 },
      });
      all[oldAlias.id] = oldAlias; dshOnly[oldAlias.id] = oldAlias;
    }

    const other = makeRec({ id: `claude:other-${trial}`, source: 'claude', session: `c${trial}`, ts, tokens });
    all[other.id] = other;

    const fullProblems: string[] = [];
    const full = canonicalRecords(all, fullProblems);
    const scopedCodex = canonicalSourceRecords('codex', codexOnly);
    const scopedDsh = canonicalSourceRecords('dsh', dshOnly);

    const combined: Record<string, UsageRecord> = { ...scopedCodex.kept, ...scopedDsh.kept, [other.id]: other };
    assert.deepEqual(Object.keys(combined).sort(), Object.keys(full).sort());
    assert.deepEqual(scopedCodex.problems, fullProblems);
    for (const id of Object.keys(full)) {
      assert.equal(JSON.stringify(combined[id]), JSON.stringify(full[id]));
    }
    assert.deepEqual(aggregate(combined, undefined, [], true), aggregate(full, undefined, [], true));
  }

  // Verify S3(b) error names conflicting DSH call IDs
  const conflictA = makeRec({
    id: 'dsh:s1:1', source: 'dsh', session: 's1', provider: 'deepseek', model: 'deepseek-flash',
    evidence: { kind: 'transcript', revision: 1, parserVersion: 4, dshCall: { version: 1, sequences: [1, 3] } },
  });
  const conflictB = makeRec({
    id: 'dsh:s1:2', source: 'dsh', session: 's1', provider: 'deepseek', model: 'deepseek-flash',
    evidence: { kind: 'transcript', revision: 1, parserVersion: 4, dshCall: { version: 1, sequences: [2, 3] } },
  });
  assert.throws(() => canonicalSourceRecords('dsh', { [conflictA.id]: conflictA, [conflictB.id]: conflictB }), /dsh:s1:1.*dsh:s1:2/);
});

test('A27: Cursor-scoped PK range loading matches full-store CursorMatcher', async () => {
  const dir = await temporaryDirectory('sqlite-cursor-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const t0 = Date.parse('2026-12-01T10:00:00Z');
    const ledger1 = parseCursorLedger({
      version: 1,
      events: [[t0, 'unknown-model', 100, 20, 0, 0, 0, 0, 'conv-1']],
    });
    const first = buildCursorIncomingRecords(ledger1, {});
    await store.addRecordsBatch([...first, makeRec({ id: 'claude:unrelated', source: 'claude' })]);

    const ledger2 = parseCursorLedger({
      version: 1,
      events: [[t0, 'claude-sonnet-5-5', 100, 20, 0, 0, 0, 0, 'conv-1']],
    });
    const scopedCursor = loadSourceRecords(store.handle.db, 'cursor');
    const matchedScoped = buildCursorIncomingRecords(ledger2, scopedCursor);
    const matchedFull = buildCursorIncomingRecords(ledger2, store.data.records);
    assert.deepEqual(matchedScoped, matchedFull);
    assert.equal(matchedScoped.length, 1);
    assert.equal(matchedScoped[0].id, first[0].id);
  } finally {
    store.close();
  }
});

test('WAL store uses synchronous=NORMAL and single-pass loadValidatedStore rejects corrupt rows', async () => {
  const dir = await temporaryDirectory('sqlite-sync-singlepass-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    if (store.handle.journalMode === 'wal') {
      const syncMode = Number((store.handle.db.prepare('PRAGMA synchronous').get() as { synchronous?: unknown } | undefined)?.synchronous ?? -1);
      assert.equal(syncMode, 1, 'WAL working DB should use PRAGMA synchronous = NORMAL (1)');
    }
    await store.addRecordsBatch([makeRec({ id: 'claude:ok-1', source: 'claude' })]);
    const valid = loadValidatedStore(store.handle.db);
    assert.equal(valid.valid, true);
    if (valid.valid) assert.equal(valid.recordCount, 1);

    // Corrupt a row's day column and confirm single-pass loadValidatedStore rejects it.
    store.handle.db.prepare("UPDATE records SET day = 'not-a-day' WHERE id = 'claude:ok-1'").run();
    const invalid = loadValidatedStore(store.handle.db);
    assert.equal(invalid.valid, false);
    assert.match(!invalid.valid ? invalid.reason : '', /invalid day/);
  } finally {
    store.close();
  }
});

test('loadSummaryFromDb and loadValidatedSummary match aggregate(canonicalRecords) across mixed sources, tiers, clears, and legacy', async () => {
  const dir = await temporaryDirectory('sqlite-summary-parity-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    const monPeak = Date.parse('2026-11-16T02:00:00Z');
    const satOff = Date.parse('2026-11-21T02:00:00Z');
    const fixtures: UsageRecord[] = [
      makeRec({ id: 'claude:r1', source: 'claude', day: '2026-11-16', ts: monPeak, session: 's1', title: 'Alpha', project: 'projA' }),
      makeRec({ id: 'claude:r2', source: 'claude', day: '2026-11-16', ts: monPeak, session: 's1', title: 'Beta', project: 'projB' }),
      makeRec({ id: 'claude:empty-sess', source: 'claude', day: '2026-11-16', ts: monPeak, session: '' }),
      makeRec({ id: 'dsh:ds1:1', source: 'dsh', provider: 'deepseek', model: 'deepseek-flash', day: '2026-11-16', ts: monPeak, session: 'ds1', evidence: { kind: 'transcript', revision: 1, parserVersion: 4, dshCall: { version: 1, sequences: [1, 2] } } }),
      makeRec({ id: 'dsh:ds1:2', source: 'dsh', provider: 'deepseek', model: 'deepseek-flash', day: '2026-11-16', ts: monPeak, session: 'ds1', evidence: { kind: 'transcript', revision: 0, parserVersion: 3 } }),
      makeRec({ id: 'dsh:ds1:3', source: 'dsh', provider: 'deepseek', model: 'deepseek-flash', day: '2026-11-21', ts: satOff, session: 'ds1' }),
      makeRec({ id: 'opencode:oc1', source: 'opencode', provider: 'openrouter', model: 'claude-sonnet-5-5', day: '2026-11-17', session: 'oc1', title: 'OC' }),
      makeRec({ id: 'antigravity:a1', source: 'antigravity', model: 'gemini-4-hydrogen', day: '2026-11-18', ts: Date.parse('2026-11-18T10:00:00Z'), session: 'agy1', title: 'Old Title', project: 'OldProj' }),
      makeRec({ id: 'antigravity:a2', source: 'antigravity', model: 'gemini-4-hydrogen', day: '2026-11-18', ts: Date.parse('2026-11-18T09:00:00Z'), session: 'agy1', evidence: { kind: 'transcript', revision: 0, parserVersion: 3, antigravityMetadataAt: 9999 } }),
      makeRec({ id: 'codex:resp-1', source: 'codex', model: 'gpt-6.2-sol', day: '2026-11-19', ts: Date.parse('2026-11-19T10:00:00Z'), session: 'cx1', evidence: { kind: 'transcript', revision: 1, parserVersion: 2, codexTurn: 't1', codexTotal: 150 } }),
      makeRec({ id: 'codex:count:cx1:150', source: 'codex', model: 'gpt-6.2-sol', day: '2026-11-19', ts: Date.parse('2026-11-19T10:00:00Z'), session: 'cx1', evidence: { kind: 'transcript', revision: 0, parserVersion: 2, codexTurn: 't1' } }),
    ];
    await store.handle.withWriteTransaction(db => {
      for (const r of fixtures) insertRecordRow(db, r);
      db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
        'hiddenSessions', JSON.stringify(['opencode:oc1']),
      );
      db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
        'legacy', JSON.stringify({
          before: Date.parse('2026-11-16T23:59:59Z'),
          days: { '2026-11-16': { claude: { 'claude-sonnet-5-5': { requests: 5, input: 500, output: 100, cacheRead: 50, cacheWrite: 0, cacheWrite1h: 0 } } } },
          sessions: { 'claude:s1': { source: 'claude', id: 's1', first: monPeak - 1000, last: monPeak, days: { '2026-11-16': { 'claude-sonnet-5-5': { requests: 4, input: 400, output: 80, cacheRead: 40, cacheWrite: 0, cacheWrite1h: 0 } } } } },
        }),
      );
    });

    const full = loadStoreData(store.handle.db);
    const summary = loadSummaryFromDb(store.handle.db);
    const validatedSummary = loadValidatedSummary(store.handle.db);
    assert.equal(validatedSummary.valid, true);
    assert.deepEqual(summary.data.days, full.data.days);
    assert.deepEqual(summary.data.sessions, full.data.sessions);
    assert.equal(summary.data.firstDay, full.data.firstDay);
    assert.deepEqual(summary.data.records, {});
    if (validatedSummary.valid) {
      assert.deepEqual(validatedSummary.data.days, full.data.days);
      assert.deepEqual(validatedSummary.data.sessions, full.data.sessions);
      assert.equal(validatedSummary.data.firstDay, full.data.firstDay);
    }
  } finally {
    store.close();
  }
});

test('resident: summary mode keeps store.data.records empty across open, addRecordsBatch, reload, and absorb', async () => {
  const dir = await temporaryDirectory('sqlite-summary-resident-');
  const dbFile = path.join(dir, 'usage.db');
  const peerFile = path.join(dir, 'peer.json');
  await fs.writeFile(peerFile, JSON.stringify({
    version: 3,
    records: { 'claude:peer-1': makeRec({ id: 'claude:peer-1', source: 'claude', day: '2026-12-02', session: 'sp' }) },
    days: { '2026-12-02': { claude: { 'claude-sonnet-5-5': { requests: 1, input: 100, output: 20, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0 } } } },
    files: {},
  }));

  const store = await SqliteUsageStore.open(dbFile, { resident: 'summary' });
  try {
    assert.equal(store.residentMode, 'summary');
    assert.deepEqual(store.data.records, {});
    await store.addRecordsBatch([makeRec({ id: 'claude:local-1', source: 'claude', day: '2026-12-01', session: 'sl' })]);
    assert.deepEqual(store.data.records, {});
    assert.ok(store.data.days['2026-12-01']);
    assert.equal(store.recordCount, 1);

    const absorbed = await store.absorb(peerFile);
    assert.equal(absorbed.ok, true);
    assert.deepEqual(store.data.records, {});
    assert.ok(store.data.days['2026-12-02']);
    assert.equal(store.recordCount, 2);

    store.reload();
    assert.deepEqual(store.data.records, {});
    assert.equal(store.recordCount, 2);
  } finally {
    store.close();
  }
});
