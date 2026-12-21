import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { cursorCsvRecords, isCursorCsvHeader } from '../src/cursorCsv';
import { cursorRecords } from '../src/cursorLedger';
import { Pricing } from '../src/pricing';
import { isUsageRecord } from '../src/reconcile';
import { SqliteUsageStore } from '../src/sqliteStore';
import { InvalidStoreError, parseStoreData, UsageStore } from '../src/store';
import { summarize } from '../src/summary';
import { temporaryDirectory } from './temp';

const cli = path.join(__dirname, '..', 'src', 'cli.js');
const T = (iso: string): number => Date.parse(iso);
const NOW = T('2026-12-21T12:00:00.000Z');

const SAMPLE_HEADER = [
  'Date',
  'User',
  'PR Author',
  'Repo',
  'PR Number',
  'Cloud Agent ID',
  'Automation ID',
  'Kind',
  'Model',
  'Max Mode',
  'Input (w/ Cache Write)',
  'Input (w/o Cache Write)',
  'Cache Read',
  'Output Tokens',
  'Total Tokens',
  'Cost',
  'Extra Column',
].map(col => `"${col}"`).join(',');

/** 8-row sanitized Cursor CSV covering BOM, CRLF, parenthesised model, Free empty-token row, cache write, extra column, doubled quotes, non-Included kind, and duplicate timestamps. */
const SAMPLE_CSV = '\uFEFF' + [
  SAMPLE_HEADER,
  '"2026-12-21T06:38:32.014Z","user@example.test","","","","","","Included","gemini-4-neon-medium","No","0","29679","27392","4655","61726","0.17","note ""quoted"", ok"',
  '"2026-12-21T06:18:40.693Z","user@example.test","","","","","","Included","gemini-4-neon","No","","","","","","Free","extra-2"',
  '"2026-12-20T05:17:30.856Z","user@example.test","","","","","","Included","claude-haiku-5-5-thinking-high (Auto Balanced)","No","28792","4","9629","2169","40594","0.005","extra-3"',
  '"2026-12-20T04:10:00.000Z","user@example.test","","","","","","On-Demand","auto","No","","","","","","Free","extra-4"',
  '"2026-12-20T04:05:00.000Z","user@example.test","","","","","","Included","agent_review","No","0","500","1000","250","1750","0.02","extra-5"',
  '"2026-12-19T12:00:00.500Z","user@example.test","","","","","","Included","composer-2.5","No","0","100","200","50","350","0.01","dup-1"',
  '"2026-12-19T12:00:00.500Z","user@example.test","","","","","","Included","composer-2.5","No","0","100","200","50","350","0.01","dup-2"',
  '"2026-12-19T12:00:00.500Z","user@example.test","","","","","","Included","gemini-4-neon (Auto Intelligence)","No","10","20","30","40","100","0.01","same-ts-diff-model"',
].join('\r\n') + '\r\n';

const SAMPLE_TOTAL_TOKENS = 61726 + 0 + 40594 + 0 + 1750 + 350 + 350 + 100;

test('cursorCsvRecords parses BOM, CRLF, quoted fields, parenthesised models, cache writes, Free rows, extra columns, and duplicate timestamps', () => {
  assert.equal(isCursorCsvHeader(SAMPLE_CSV), true);
  assert.equal(isCursorCsvHeader('{"version":1,"events":[]}'), false);

  const records = cursorCsvRecords(SAMPLE_CSV);
  assert.equal(records.length, 8);
  assert.ok(records.every(rec => isUsageRecord(rec, rec.id)));
  assert.equal(new Set(records.map(r => r.id)).size, 8, 'every row including duplicate-timestamp rows has a unique id');

  const [neon, freeNeon, haikuAuto, autoFree, review, dup1, dup2, sameTsOther] = records;

  assert.deepEqual({ ...neon, id: undefined }, {
    id: undefined,
    source: 'cursor',
    day: '2026-12-21',
    model: 'gemini-4-neon-medium',
    tokens: { input: 29679, cacheRead: 27392, cacheWrite: 0, cacheWrite1h: 0, output: 4655 },
    ts: T('2026-12-21T06:38:32.014Z'),
  });

  assert.deepEqual({ ...freeNeon, id: undefined }, {
    id: undefined,
    source: 'cursor',
    day: '2026-12-21',
    model: 'gemini-4-neon',
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0 },
    ts: T('2026-12-21T06:18:40.693Z'),
  });

  assert.equal(haikuAuto.model, 'claude-haiku-5-5-thinking-high (Auto Balanced)');
  assert.deepEqual(haikuAuto.tokens, { input: 4, cacheRead: 9629, cacheWrite: 28792, cacheWrite1h: 0, output: 2169 });

  assert.equal(autoFree.model, 'auto');
  assert.deepEqual(autoFree.tokens, { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0 });
  assert.equal(review.model, 'agent_review');

  assert.equal(dup2.id, `${dup1.id}:1`, 'identical duplicate-timestamp rows get a :1 suffix');
  assert.notEqual(sameTsOther.id, dup1.id);
  assert.equal(sameTsOther.model, 'gemini-4-neon (Auto Intelligence)');

  const tokenSum = records.reduce(
    (sum, r) => sum + r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite + r.tokens.cacheWrite1h + r.tokens.output,
    0,
  );
  assert.equal(tokenSum, SAMPLE_TOTAL_TOKENS);

  const serialized = JSON.stringify(records);
  assert.equal(serialized.includes('user@example.test'), false, 'user email is never stored');
  assert.equal(serialized.includes('On-Demand'), false, 'Kind is never stored');
  assert.equal(serialized.includes('0.17'), false, 'Cursor Cost is never stored');
});

test('cursorCsvRecords matches columns by name in any order and defaults cacheWrite to 0 when omitted', () => {
  const csv = [
    'Output Tokens,Model,Extra,Cache Read,Date,Input (w/o Cache Write)',
    '40,composer-2.5,ignored,20,2026-12-20T10:00:00.000Z,10',
  ].join('\n');

  const records = cursorCsvRecords(csv);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].tokens, { input: 10, cacheRead: 20, cacheWrite: 0, cacheWrite1h: 0, output: 40 });
  assert.equal(records[0].model, 'composer-2.5');
  assert.equal(records[0].ts, T('2026-12-20T10:00:00.000Z'));
});

test('cursorCsvRecords rejects missing required columns and bad dates with clear messages', () => {
  const missingModel = [
    '"Date","Input (w/o Cache Write)","Cache Read","Output Tokens"',
    '"2026-12-21T06:38:32.014Z","10","20","30"',
  ].join('\n');
  assert.throws(() => cursorCsvRecords(missingModel), /missing required column: Model/);

  const missingMultiple = '"Date","Model"\n"2026-12-21T06:38:32.014Z","composer-2.5"\n';
  assert.throws(
    () => cursorCsvRecords(missingMultiple),
    /missing required columns: Input \(w\/o Cache Write\), Cache Read, Output Tokens/,
  );

  const badDate = [
    '"Date","Model","Input (w/o Cache Write)","Cache Read","Output Tokens"',
    '"2026-12-21T06:38:32.014Z","composer-2.5","1","2","3"',
    '"not-a-date","composer-2.5","1","2","3"',
  ].join('\n');
  assert.throws(() => cursorCsvRecords(badDate), /row 3 has an invalid Date/);

  const rolloverDate = [
    '"Date","Model","Input (w/o Cache Write)","Cache Read","Output Tokens"',
    '"2026-02-30T00:00:00.000Z","composer-2.5","1","2","3"',
  ].join('\n');
  assert.throws(() => cursorCsvRecords(rolloverDate), /row 2 has an invalid Date/);

  const offsetlessDate = [
    '"Date","Model","Input (w/o Cache Write)","Cache Read","Output Tokens"',
    '"2026-12-21T06:38:32.014","composer-2.5","1","2","3"',
  ].join('\n');
  assert.throws(() => cursorCsvRecords(offsetlessDate), /row 2 has an invalid Date/);

  const badCount = [
    '"Date","Model","Input (w/o Cache Write)","Cache Read","Output Tokens"',
    '"2026-12-21T06:38:32.014Z","composer-2.5","-5","2","3"',
  ].join('\n');
  assert.throws(() => cursorCsvRecords(badCount), /row 2 has an invalid Input \(w\/o Cache Write\) count/);
});

test('zero-token Free CSV rows count as requests with zero cost and do not distort pricing', () => {
  const csv = [
    '"Date","Model","Input (w/o Cache Write)","Cache Read","Output Tokens","Cost"',
    '"2026-12-21T06:18:40.693Z","gemini-4-neon","","","","Free"',
    '"2026-12-21T06:19:00.000Z","auto","","","","Free"',
  ].join('\n');

  const data = parseStoreData(csv, 'free.csv');
  const pricing = new Pricing();
  const month = summarize(data, pricing, NOW, '2026-12');
  assert.equal(month.totalRequests, 2);
  assert.equal(month.tokensTotal, 0);
  assert.equal(month.total, 0);
  assert.equal(month.bySource.cursor, 0);
  assert.deepEqual(month.unpriced, [], 'zero-token rows do not trigger unpriced warnings or estimated cost');
});

test('importing the same CSV twice adds zero on the second run, and invalid CSV leaves the store untouched', async () => {
  const dir = await temporaryDirectory('cursor-csv-repeat-');
  const dbFile = path.join(dir, 'usage.db');
  const csvFile = path.join(dir, 'team-usage-events-123-2026-12-21.csv');
  const badCsvFile = path.join(dir, 'missing-col.csv');
  await fs.writeFile(csvFile, SAMPLE_CSV);
  await fs.writeFile(badCsvFile, '"Date","Model","Cache Read","Output Tokens"\n"2026-12-21T06:38:32.014Z","composer-2.5","1","2"\n');

  const store = await SqliteUsageStore.open(dbFile);
  try {
    const first = await store.absorb(csvFile);
    assert.equal(first.ok, true);
    if (!first.ok) throw new Error('expected ok');
    assert.equal(first.added, 8);
    assert.equal(first.afterRecords, 8);

    const second = await store.absorb(csvFile);
    assert.equal(second.ok, true);
    if (!second.ok) throw new Error('expected ok');
    assert.equal(second.added, 0);
    assert.equal(second.afterRecords, 8);

    // Header-detected file without .csv extension also deduplicates completely.
    const noExtFile = path.join(dir, 'cursor-export.txt');
    await fs.writeFile(noExtFile, SAMPLE_CSV);
    const third = await store.absorb(noExtFile);
    assert.equal(third.ok, true);
    if (!third.ok) throw new Error('expected ok');
    assert.equal(third.added, 0);
    assert.equal(third.afterRecords, 8);

    // Missing required column throws naming the column and leaves store untouched.
    await assert.rejects(
      () => store.absorb(badCsvFile),
      (err: unknown) => err instanceof InvalidStoreError && /Input \(w\/o Cache Write\)/.test(err.message),
    );
    assert.equal(store.recordCount, 8);

    // Unknown non-CSV file keeps the existing invalid-JSON error.
    const unknownFile = path.join(dir, 'notes.txt');
    await fs.writeFile(unknownFile, 'hello world');
    await assert.rejects(
      () => store.absorb(unknownFile),
      (err: unknown) => err instanceof InvalidStoreError && /not valid JSON/.test(err.message),
    );
    assert.equal(store.recordCount, 8);
  } finally {
    store.close();
  }
});

test('CSV and equivalent usage.json ledger share identical ids and never double-count in either import order', async () => {
  const ledgerObj = {
    version: 1,
    meta: { lastFetchAt: NOW },
    events: [
      [T('2026-12-21T06:38:32.014Z'), 'gemini-4-neon-medium', 29679, 4655, 27392, 0, 17, 20, 'conv-neon'],
      [T('2026-12-21T06:18:40.693Z'), 'gemini-4-neon', 0, 0, 0, 0, 0, 0, ''],
      [T('2026-12-20T05:17:30.856Z'), 'claude-haiku-5-5-thinking-high (Auto Balanced)', 4, 2169, 9629, 28792, 1, 1, 'conv-haiku'],
      [T('2026-12-19T12:00:00.500Z'), 'composer-2.5', 100, 50, 200, 0, 1, 1, 'conv-dup'],
      [T('2026-12-19T12:00:00.500Z'), 'composer-2.5', 100, 50, 200, 0, 1, 1, 'conv-dup'],
    ],
    daily: {},
  };

  // Direct id parity check between cursorCsvRecords and cursorRecords.
  const csvRecs = cursorCsvRecords(SAMPLE_CSV);
  const ledgerRecs = cursorRecords(ledgerObj);
  for (const lr of ledgerRecs) {
    assert.ok(csvRecs.some(cr => cr.id === lr.id), `CSV should produce the same id ${lr.id} for ${lr.model}`);
  }

  const dir = await temporaryDirectory('cursor-csv-overlap-');
  const csvFile = path.join(dir, 'cursor.csv');
  const jsonFile = path.join(dir, 'usage.json');
  await fs.writeFile(csvFile, SAMPLE_CSV);
  await fs.writeFile(jsonFile, JSON.stringify(ledgerObj));

  // Order 1: usage.json first, then CSV (5 overlapping + 3 CSV-only = 8 total, keeping sessions).
  const db1 = path.join(dir, 'order1.db');
  const store1 = await SqliteUsageStore.open(db1);
  try {
    const r1 = await store1.absorb(jsonFile);
    assert.equal(r1.ok && r1.added, 5);
    const r2 = await store1.absorb(csvFile);
    assert.equal(r2.ok && r2.added, 3, 'only the 3 non-overlapping CSV rows are added');
    assert.equal(store1.recordCount, 8);
    assert.equal(store1.data.records[ledgerRecs[0].id]?.session, 'conv-neon', 'existing session is preserved');
    assert.equal(store1.data.records[ledgerRecs[2].id]?.session, 'conv-haiku', 'parenthesised model preserves session');
  } finally {
    store1.close();
  }

  // Order 2: CSV first, then usage.json (0 new records added; sessions backfilled in place).
  const db2 = path.join(dir, 'order2.db');
  const store2 = await SqliteUsageStore.open(db2);
  try {
    const r1 = await store2.absorb(csvFile);
    assert.equal(r1.ok && r1.added, 8);
    const r2 = await store2.absorb(jsonFile);
    assert.equal(r2.ok && r2.added, 0, 'all 5 usage.json events match existing CSV records');
    assert.equal(store2.recordCount, 8);
    assert.equal(store2.data.records[ledgerRecs[0].id]?.session, 'conv-neon', 'session is backfilled onto CSV record');
    assert.equal(store2.data.records[ledgerRecs[2].id]?.session, 'conv-haiku');
  } finally {
    store2.close();
  }

  // Legacy UsageStore.absorb path also matches without double counting.
  const v3File = path.join(dir, 'usage-v3.json');
  const legacyStore = await UsageStore.load(v3File);
  assert.equal(await legacyStore.absorb(jsonFile), true);
  assert.equal(await legacyStore.absorb(csvFile), true);
  assert.equal(Object.keys(legacyStore.data.records).length, 8);
});

test('CLI import handles Cursor CSV end-to-end and --help mentions CSV', async () => {
  const home = await temporaryDirectory('cursor-csv-cli-');
  const shared = path.join(home, 'shared');
  const csvFile = path.join(home, 'team-usage-events-1-2026-12-21.csv');
  await fs.writeFile(csvFile, SAMPLE_CSV);

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    AGENT_USAGE_DOCK_HOME: shared,
    AGY_TOKEN_TRACKER_HOME: shared,
    AGY_TOKEN_MONITOR_HOME: shared,
    ANTIGRAVITY_HOME: '',
    DSH_HOME: '',
    CLAUDE_CONFIG_DIR: '',
    CODEX_HOME: '',
    CURSOR_USAGE_MONITOR_HOME: '',
    OPENCODE_DATA_DIR: '',
    OPENCODE_DB: '',
    XDG_DATA_HOME: '',
  };

  const help = spawnSync(process.execPath, [cli, '--help'], { env, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /import <file>.*CSV/);

  const first = spawnSync(process.execPath, [cli, 'import', csvFile], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /8 new records added/);

  const second = spawnSync(process.execPath, [cli, 'import', csvFile], { env, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /0 new records added \(total 8 records/);
});
