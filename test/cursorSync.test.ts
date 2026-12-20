import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { MAX_CURSOR_LEDGER_BYTES } from '../src/cursorSync';
import { fileStamp } from '../src/privateFiles';
import { Pricing } from '../src/pricing';
import { sameAccounting, sameRecord } from '../src/reconcile';
import { refreshUsage } from '../src/scan';
import { UsageStore } from '../src/store';
import { summarize } from '../src/summary';
import type { UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';

const T = (iso: string): number => Date.parse(iso);
type Event = [number, string, number, number, number, number, number, number, string];
const ev = (iso: string, model: string, tokens: [number, number, number, number], conv = '', cents: [number, number] = [5, 8]): Event =>
  [T(iso), model, ...tokens, ...cents, conv];

interface DailyInput {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  chargedCents?: number;
  valueCents?: number;
}

const monitorLedger = (
  events: Event[],
  daily: Record<string, Record<string, DailyInput>> = {},
  extra: { account?: string; lastFetchAt?: number } = {},
) => ({
  version: 1,
  ...(extra.account !== undefined ? { account: extra.account } : { account: 'acct-a' }),
  meta: { lastFetchAt: extra.lastFetchAt ?? T('2026-12-09T10:00:00Z') },
  events,
  daily,
});

async function fixture() {
  const root = await temporaryDirectory('cursor-sync-');
  const monitorHome = path.join(root, 'cursor-monitor');
  await fs.mkdir(monitorHome, { recursive: true });
  const ledgerPath = path.join(monitorHome, 'usage.json');
  const storeFile = path.join(root, 'usage-v3.json');
  const store = await UsageStore.load(storeFile);
  return { root, monitorHome, ledgerPath, storeFile, store };
}

test('initial sync, growing ledger, pruned old events, reordered events, duplicate-ms requests and session backfill', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  const dupNoSess = ev('2026-12-01T10:00:00.000Z', 'composer-2.5', [100, 20, 50, 0], '');
  const dupWithSess = ev('2026-12-01T10:00:00.000Z', 'composer-2.5', [100, 20, 50, 0], 'conv-a');
  const eOld = ev('2026-11-20T08:00:00.000Z', 'claude-4.6-opus-high-thinking', [500, 100, 2000, 100], 'conv-old');
  const t0 = T('2026-12-09T10:00:00Z');

  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([eOld, dupNoSess, dupWithSess])));
  const r1 = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0,
  });
  assert.equal(r1.changed, 3);
  assert.deepEqual(r1.problems, []);
  assert.equal(store.data.sourceHealth?.cursor?.status, 'ok');
  assert.equal(store.data.cursorSync?.account, 'acct-a');
  assert.equal(store.data.cursorSync?.monitorLastFetchAt, T('2026-12-09T10:00:00Z'));
  assert.equal(store.data.files[ledgerPath]?.session, undefined, 'ledger file cursor never sets session');

  // Reorder, backfill missing session on the previously anonymous slot, add a new request, and prune eOld.
  const backfilled = ev('2026-12-01T10:00:00.000Z', 'composer-2.5', [100, 20, 50, 0], 'conv-b');
  const eNew = ev('2026-12-08T12:00:00.000Z', 'gemini-4-argon-high', [300, 80, 1000, 0], 'conv-new');
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([eNew, dupWithSess, backfilled])));
  const r2 = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0 + 60_000,
  });
  assert.equal(r2.changed, 2, 'one new request plus one session backfill');
  assert.equal(Object.keys(store.data.records).length, 4, 'pruned old event is preserved additively and duplicate slots do not multiply');
  const dupSessions = Object.values(store.data.records)
    .filter(rec => rec.ts === T('2026-12-01T10:00:00.000Z'))
    .map(rec => rec.session)
    .sort();
  assert.deepEqual(dupSessions, ['conv-a', 'conv-b']);
});

test('folded daily backfill on fresh store preserves exact request counts and skips boundary/overlap days', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  const data = monitorLedger(
    [ev('2025-11-01T01:00:00.000Z', 'composer-2.5', [100, 10, 0, 0], 'c1')],
    {
      '2025-10-29': { 'composer-2.5': { requests: 12, input: 12_000, output: 3_000, cacheRead: 50_000, cacheWrite: 1_000, chargedCents: 99, valueCents: 99 } },
      '2025-10-30': { 'claude-4.6-opus-max-thinking': { requests: 5, input: 5_000, output: 1_000, cacheRead: 0, cacheWrite: 0 } },
      // Boundary day: earliestEventUtcDay (2025-11-01) - 1 = 2025-10-31 -> must NOT be imported.
      '2025-10-31': { 'composer-2.5': { requests: 4, input: 4_000, output: 1_000, cacheRead: 0, cacheWrite: 0 } },
      '2025-11-01': { 'composer-2.5': { requests: 1, input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } },
    },
  );
  await fs.writeFile(ledgerPath, JSON.stringify(data));
  const res = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome,
  });
  assert.equal(res.changed, 3, '1 event + 2 safe folded days');
  assert.ok(store.data.records['cursor:daily:2025-10-29:composer-2.5']);
  assert.ok(store.data.records['cursor:daily:2025-10-30:claude-4.6-opus-max-thinking']);
  assert.equal(store.data.records['cursor:daily:2025-10-31:composer-2.5'], undefined, 'boundary day skipped');
  assert.equal(store.data.records['cursor:daily:2025-11-01:composer-2.5'], undefined, 'event day skipped');

  const octSummary = summarize(store.data, new Pricing(), T('2025-10-31T12:00:00Z'), '2025-10');
  assert.equal(octSummary.totalRequests, 17, 'exact request counts from folded buckets');
  assert.equal(octSummary.legacyHistory, false, 'folded daily records do not trigger legacy aggregate banner');
  assert.equal(octSummary.tokensBySource.cursor.requests, 17);
  assert.equal(octSummary.tokensBySource.cursor.input, 17_000);
});

test('UTC/local double-count guard blocks folded daily when dock holds event-level Cursor records (both with events and empty events)', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  // Dock already has an event-level record on 2025-10-25.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([
    ev('2025-10-25T15:00:00.000Z', 'composer-2.5', [500, 100, 0, 0], 'c-held'),
  ])));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T09:00:00Z'),
  });
  assert.equal(Object.keys(store.data.records).length, 1);

  // Monitor folds 2025-10-25 (and adjacent 2025-10-24 / 2025-10-26) and clears events.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([], {
    '2025-10-20': { 'composer-2.5': { requests: 3, input: 300, output: 30, cacheRead: 0, cacheWrite: 0 } },
    '2025-10-24': { 'composer-2.5': { requests: 2, input: 200, output: 20, cacheRead: 0, cacheWrite: 0 } },
    '2025-10-25': { 'composer-2.5': { requests: 1, input: 500, output: 100, cacheRead: 0, cacheWrite: 0 } },
    '2025-10-26': { 'composer-2.5': { requests: 2, input: 200, output: 20, cacheRead: 0, cacheWrite: 0 } },
  })));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T10:00:00Z'),
  });
  assert.ok(store.data.records['cursor:daily:2025-10-20:composer-2.5'], 'far day imports cleanly');
  assert.equal(store.data.records['cursor:daily:2025-10-24:composer-2.5'], undefined, 'day - 1 blocked when monitor events empty');
  assert.equal(store.data.records['cursor:daily:2025-10-25:composer-2.5'], undefined, 'overlap day blocked');
  assert.equal(store.data.records['cursor:daily:2025-10-26:composer-2.5'], undefined, 'day + 1 blocked when monitor events empty');

  // S1: adjacent day - 1 / day + 1 guard must ALSO apply when incoming events are present.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([
    ev('2025-11-10T10:00:00.000Z', 'composer-2.5', [100, 10, 0, 0], 'c-later'),
  ], {
    '2025-10-21': { 'composer-2.5': { requests: 1, input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } },
    '2025-10-24': { 'composer-2.5': { requests: 2, input: 200, output: 20, cacheRead: 0, cacheWrite: 0 } },
    '2025-10-26': { 'composer-2.5': { requests: 2, input: 200, output: 20, cacheRead: 0, cacheWrite: 0 } },
  })));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T11:00:00Z'),
  });
  assert.ok(store.data.records['cursor:daily:2025-10-21:composer-2.5'], 'non-adjacent day before cutoff imports cleanly');
  assert.equal(store.data.records['cursor:daily:2025-10-24:composer-2.5'], undefined, 'S1: day - 1 blocked even with incoming events');
  assert.equal(store.data.records['cursor:daily:2025-10-26:composer-2.5'], undefined, 'S1: day + 1 blocked even with incoming events');
});

test('account switch preserves earlier history, records previousAccount/accountChangedAt, and keeps status ok', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([
    ev('2026-12-01T10:00:00Z', 'composer-2.5', [100, 20, 0, 0], 'c-a'),
  ], {}, { account: 'acct-first' })));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T08:00:00Z'),
  });
  assert.equal(store.data.cursorSync?.account, 'acct-first');
  assert.equal(store.data.cursorSync?.accountChangedAt, undefined);

  // User switches Cursor login: monitor wipes old events and writes new account hash + new event.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([
    ev('2026-12-09T09:00:00Z', 'composer-2.5', [200, 40, 0, 0], 'c-b'),
  ], {}, { account: 'acct-second' })));
  const res = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T10:00:00Z'),
  });
  assert.deepEqual(res.problems, []);
  assert.equal(store.data.sourceHealth?.cursor?.status, 'ok');
  assert.equal(Object.keys(store.data.records).length, 2, 'first account history preserved');
  assert.equal(store.data.cursorSync?.account, 'acct-second');
  assert.equal(store.data.cursorSync?.previousAccount, 'acct-first');
  assert.equal(store.data.cursorSync?.accountChangedAt, '2026-12-09T10:00:00.000Z');
});

test('missing file reports not-found without problems; corrupt JSON, bad schema, and oversized file report incomplete while preserving prior data', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  const missing = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorMonitorHome: monitorHome,
  });
  assert.equal(store.data.sourceHealth?.cursor?.status, 'not-found');
  assert.deepEqual(missing.problems, []);

  // Seed good data.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([ev('2026-12-01T10:00:00Z', 'composer-2.5', [100, 20, 0, 0], 'c1')])));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T08:00:00Z'),
  });
  assert.equal(Object.keys(store.data.records).length, 1);

  // Corrupt JSON.
  await fs.writeFile(ledgerPath, '{broken json');
  const corrupt = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T09:00:00Z'),
  });
  assert.equal(store.data.sourceHealth?.cursor?.status, 'incomplete');
  assert.ok(corrupt.problems.some(p => /not valid JSON/.test(p)));
  assert.equal(Object.keys(store.data.records).length, 1, 'prior data kept');

  // Bad schema.
  await fs.writeFile(ledgerPath, JSON.stringify({ version: 99, events: [] }));
  const badSchema = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T10:00:00Z'),
  });
  assert.equal(store.data.sourceHealth?.cursor?.status, 'incomplete');
  assert.ok(badSchema.problems.some(p => /malformed/.test(p)));
  assert.equal(Object.keys(store.data.records).length, 1);

  // Oversized file (> 128 MiB) rejected before reading.
  const origStat = fs.stat;
  let readCalled = false;
  const origRead = fs.readFile;
  fs.stat = (async (p: Parameters<typeof fs.stat>[0], ...rest: unknown[]) => {
    const s = await (origStat as (...a: unknown[]) => Promise<Awaited<ReturnType<typeof fs.stat>>>)(p, ...rest);
    if (path.resolve(String(p)) === path.resolve(ledgerPath)) {
      return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { size: MAX_CURSOR_LEDGER_BYTES + 1, isFile: () => true });
    }
    return s;
  }) as typeof fs.stat;
  fs.readFile = (async (p: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
    if (path.resolve(String(p)) === path.resolve(ledgerPath)) readCalled = true;
    return (origRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  }) as typeof fs.readFile;
  try {
    const big = await refreshUsage(store, storeFile, undefined, false, {
      source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: T('2026-12-09T11:00:00Z'),
    });
    assert.equal(readCalled, false, 'oversized file is rejected before readFile');
    assert.equal(store.data.sourceHealth?.cursor?.status, 'incomplete');
    assert.ok(big.problems.some(p => /128 MiB/.test(p)));
    assert.equal(Object.keys(store.data.records).length, 1);
  } finally {
    fs.stat = origStat;
    fs.readFile = origRead;
  }
});

test('schedule throttling skips I/O within 24h, 0h follows mtime, and forced sync bypasses gate', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  const t0 = T('2026-12-09T00:00:00Z');
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([ev('2026-12-08T10:00:00Z', 'composer-2.5', [100, 10, 0, 0], 'c1')])));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 24, cursorMonitorHome: monitorHome, now: t0,
  });
  const stampAfterSync = await fileStamp(storeFile);

  // Append a new event on disk, but poll 1 hour later -> 24h gate skips I/O completely and does not rewrite store.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([
    ev('2026-12-08T10:00:00Z', 'composer-2.5', [100, 10, 0, 0], 'c1'),
    ev('2026-12-09T00:30:00Z', 'composer-2.5', [200, 20, 0, 0], 'c2'),
  ])));
  const origStat = fs.stat;
  let ledgerStats = 0;
  fs.stat = (async (p: Parameters<typeof fs.stat>[0], ...rest: unknown[]) => {
    if (path.resolve(String(p)) === path.resolve(ledgerPath)) ledgerStats++;
    return (origStat as (...a: unknown[]) => Promise<Awaited<ReturnType<typeof fs.stat>>>)(p, ...rest);
  }) as typeof fs.stat;
  try {
    const throttled = await refreshUsage(store, storeFile, undefined, false, {
      source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 24, cursorMonitorHome: monitorHome, now: t0 + 10 * 60_000,
    });
    assert.equal(ledgerStats, 0, '24h schedule gate skips stat/read I/O');
    assert.equal(throttled.changed, 0);
    assert.equal(await fileStamp(storeFile), stampAfterSync, 'store is not rewritten while throttled');
  } finally {
    fs.stat = origStat;
  }

  // Forced sync bypasses the 24h gate immediately.
  const forced = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 24, cursorMonitorHome: monitorHome, forceCursorSync: true, now: t0 + 11 * 60_000,
  });
  assert.equal(forced.changed, 1);

  // With 0h cadence and unchanged file, JSON parse is skipped and store is not rewritten.
  const stampAfterForce = await fileStamp(storeFile);
  const origRead = fs.readFile;
  let ledgerReads = 0;
  fs.readFile = (async (p: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
    if (path.resolve(String(p)) === path.resolve(ledgerPath)) ledgerReads++;
    return (origRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  }) as typeof fs.readFile;
  try {
    const idle = await refreshUsage(store, storeFile, undefined, false, {
      source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0 + 12 * 60_000,
    });
    assert.equal(ledgerReads, 0, 'unchanged file skips JSON parse');
    assert.equal(idle.changed, 0);
    assert.equal(await fileStamp(storeFile), stampAfterForce, 'unchanged file does not dirty store');
  } finally {
    fs.readFile = origRead;
  }
});

test('disabled mode uses stat only, never parses usage.json, and detects updatesAvailable', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  const t0 = T('2026-12-09T10:00:00Z');

  // Missing file while disabled -> updatesAvailable false.
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: false, cursorMonitorHome: monitorHome, now: t0,
  });
  assert.equal(store.data.sourceHealth?.cursor?.status, 'disabled');
  assert.equal(store.data.cursorSync?.updatesAvailable, false);

  // Create ledger file -> disabled poll detects updatesAvailable without calling readFile.
  await fs.writeFile(ledgerPath, '{this is not even parsed when disabled');
  const origRead = fs.readFile;
  let ledgerReads = 0;
  fs.readFile = (async (p: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
    if (path.resolve(String(p)) === path.resolve(ledgerPath)) ledgerReads++;
    return (origRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  }) as typeof fs.readFile;
  try {
    await refreshUsage(store, storeFile, undefined, false, {
      source: 'cursor', cursorSyncEnabled: false, cursorMonitorHome: monitorHome, now: t0 + 60_000,
    });
    assert.equal(ledgerReads, 0, 'disabled mode never reads usage.json');
    assert.equal(store.data.sourceHealth?.cursor?.status, 'disabled');
    assert.equal(store.data.cursorSync?.updatesAvailable, true);
  } finally {
    fs.readFile = origRead;
  }

  // After a real sync, updatesAvailable clears when mtime is no newer than lastSyncedAt/file mtime.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([ev('2026-12-09T09:00:00Z', 'composer-2.5', [50, 10, 0, 0], 'c1')])));
  const past = new Date(t0);
  await fs.utimes(ledgerPath, past, past);
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: false, forceCursorSync: true, cursorMonitorHome: monitorHome, now: t0 + 120_000,
  });
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: false, cursorMonitorHome: monitorHome, now: t0 + 180_000,
  });
  assert.equal(store.data.cursorSync?.updatesAvailable, false);
});

test('Rebuild History preserves Cursor history even after monitor ledger is pruned or removed', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([
    ev('2026-11-01T10:00:00Z', 'composer-2.5', [100, 20, 0, 0], 'c1'),
  ], {
    '2025-10-01': { 'composer-2.5': { requests: 7, input: 700, output: 140, cacheRead: 0, cacheWrite: 0 } },
  })));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome,
  });
  assert.equal(Object.keys(store.data.records).length, 2);

  await fs.rm(ledgerPath);
  await refreshUsage(store, storeFile, undefined, true, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome,
  });
  assert.equal(Object.keys(store.data.records).length, 2, 'rebuild retains all Cursor event and daily records');
});

test('CLI flush --source cursor and import with folded daily buckets both work end-to-end', async () => {
  const root = await temporaryDirectory('cursor-cli-sync-');
  const shared = path.join(root, 'shared');
  const monitorHome = path.join(root, 'monitor');
  await fs.mkdir(monitorHome, { recursive: true });
  const ledgerPath = path.join(monitorHome, 'usage.json');
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger(
    [ev('2026-12-09T08:00:00Z', 'composer-2.5', [500, 100, 0, 0], 'c-live')],
    { '2025-09-10': { 'composer-2.5': { requests: 4, input: 4_000, output: 800, cacheRead: 0, cacheWrite: 0 } } },
  )));
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, AGY_TOKEN_TRACKER_HOME: shared, AGY_TOKEN_MONITOR_HOME: shared,
    ANTIGRAVITY_HOME: '', DSH_HOME: '', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', CURSOR_USAGE_MONITOR_HOME: '',
  };

  const flushed = spawnSync(process.execPath, [cli, 'flush', '--source', 'cursor', '--cursor-monitor-home', monitorHome], { env, encoding: 'utf8' });
  assert.equal(flushed.status, 0, flushed.stderr);
  assert.match(flushed.stdout, /2 records added or updated from 1 changed files/);
  assert.match(flushed.stdout, /Cursor: Ready/);

  const sharedImport = path.join(root, 'shared-import');
  const imported = spawnSync(process.execPath, [cli, 'import', ledgerPath], {
    env: { ...env, AGY_TOKEN_TRACKER_HOME: sharedImport, AGY_TOKEN_MONITOR_HOME: sharedImport }, encoding: 'utf8',
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, /2 new records added/);
  const { loadNodeSqlite, loadStoreData } = await import('../src/db');
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(path.join(sharedImport, 'usage.db'), { readOnly: true });
  try {
    const loaded = loadStoreData(db);
    assert.equal(loaded.data.days['2025-09-10'].cursor!['composer-2.5'].requests, 4);
  } finally {
    db.close();
  }
});

test('fast-path sameRecord and sameAccounting match exact semantics with and without evidence or requests', () => {
  const base: UsageRecord = {
    id: 'cursor:daily:2025-10-01:composer-2.5', source: 'cursor', day: '2025-10-01', model: 'composer-2.5', requests: 5,
    tokens: { input: 10, cacheRead: 20, cacheWrite: 30, cacheWrite1h: 0, output: 40 },
  };
  const copy = structuredClone(base);
  assert.equal(sameRecord(base, copy), true);
  assert.equal(sameAccounting(base, copy), true);
  assert.equal(sameRecord(base, { ...copy, requests: 6 }), false);
  assert.equal(sameAccounting(base, { ...copy, requests: 6 }), false);
  assert.equal(sameRecord(base, { ...copy, requests: undefined }), false);

  const withEvA: UsageRecord = {
    id: 'antigravity:s1:1', source: 'antigravity', day: '2026-12-01', model: 'gemini-4-neon',
    tokens: { input: 1, cacheRead: 2, cacheWrite: 0, cacheWrite1h: 0, output: 3 },
    evidence: { kind: 'database', revision: 100, parserVersion: 3, rawModel: 'gemini-4-neon' },
  };
  const withEvB: UsageRecord = {
    ...withEvA,
    evidence: { rawModel: 'gemini-4-neon', parserVersion: 3, revision: 200, kind: 'database' },
  };
  assert.equal(sameRecord(withEvA, withEvB), false, 'different revision is not exact sameRecord');
  assert.equal(sameAccounting(withEvA, withEvB), true, 'different revision and key order is sameAccounting');
});

test('Cursor request renamed between unknown-model and real name updates in place without duplicating across sync, import and archive', async () => {
  const { root, monitorHome, ledgerPath, storeFile, store } = await fixture();
  const ts = '2026-12-08T10:00:00.123Z';
  const tokens: [number, number, number, number] = [4, 2619, 9044, 4559];
  const unknownEv = ev(ts, 'unknown-model', tokens, 'conv-haiku');
  const realEv = ev(ts, 'claude-haiku-5-5-thinking-high', tokens, 'conv-haiku');
  const extra1 = ev('2026-12-08T10:05:00.000Z', 'cursor-grok-4.5-high', [16329, 2898, 5668, 0], 'conv-grok');
  const extra2 = ev('2026-12-08T10:06:00.000Z', 'composer-2.5', [1000, 200, 500, 0], 'conv-comp');
  const extra3 = ev('2026-12-08T10:07:00.000Z', 'composer-2.5', [1200, 300, 400, 0], 'conv-comp');
  const t0 = T('2026-12-09T10:00:00Z');

  // 1. Sync ledger with unknown-model + extra1.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([unknownEv, extra1])));
  const r1 = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0,
  });
  assert.equal(r1.changed, 2);
  assert.equal(Object.keys(store.data.records).length, 2);
  const heldUnknown = Object.values(store.data.records).find(r => r.session === 'conv-haiku')!;
  assert.equal(heldUnknown.model, 'unknown-model');
  const heldId = heldUnknown.id;
  const s1 = summarize(store.data, new Pricing(), t0, '2026-12');
  assert.deepEqual(s1.unpriced, ['unknown-model']);

  // 2. Sync ledger with corrected real name + extra2.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([realEv, extra1, extra2])));
  const r2 = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0 + 60_000,
  });
  assert.equal(r2.changed, 2, '1 renamed record + 1 new record');
  assert.equal(Object.keys(store.data.records).length, 3, 'no duplicate record created');
  assert.equal(store.data.records[heldId]?.model, 'claude-haiku-5-5-thinking-high', 'held id is preserved with the real model name');
  assert.equal(Object.values(store.data.records).filter(r => r.model === 'unknown-model').length, 0);
  const s2 = summarize(store.data, new Pricing(), t0, '2026-12');
  assert.equal(s2.unpriced.length, 0, 'renamed Haiku and cursor-grok-4.5-high are both priced');
  const archive2 = JSON.parse(await fs.readFile(path.join(root, 'archive', 'history-ledger-v3.json'), 'utf8'));
  assert.deepEqual(archive2.records, store.data.records, 'working ledger and archive match after rename');

  // 3. Sync the first ledger (unknown-model) again + extra3.
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([unknownEv, extra1, extra3])));
  const r3 = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0 + 120_000,
  });
  assert.equal(r3.changed, 1, 'only extra3 is new; unknown-model does not overwrite or duplicate');
  assert.equal(Object.keys(store.data.records).length, 4);
  assert.equal(store.data.records[heldId]?.model, 'claude-haiku-5-5-thinking-high', 'real name beats unknown-model');
  const archive3 = JSON.parse(await fs.readFile(path.join(root, 'archive', 'history-ledger-v3.json'), 'utf8'));
  assert.deepEqual(archive3.records, store.data.records);

  // 4. Sync the corrected real-name ledger again (must still match the held unknown-hash id!).
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([realEv, extra1, extra2, extra3])));
  const r4 = await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0 + 180_000,
  });
  assert.equal(r4.changed, 0, 're-syncing real name matches held record without duplicating');
  assert.equal(Object.keys(store.data.records).length, 4);
  assert.equal(store.data.records[heldId]?.model, 'claude-haiku-5-5-thinking-high');

  // 5. Same behaviour via store.absorb / mergeData (cli.js import path), including reverse order (real first, then unknown).
  const importDir = path.join(root, 'import-isolated');
  await fs.mkdir(importDir, { recursive: true });
  const importFile = path.join(importDir, 'usage-v3.json');
  const importLedger = path.join(importDir, 'import-cursor.json');
  const importStore = await UsageStore.load(importFile);
  await fs.writeFile(importLedger, JSON.stringify(monitorLedger([realEv])));
  await importStore.absorb(importLedger);
  assert.equal(Object.keys(importStore.data.records).length, 1);
  const realId = Object.keys(importStore.data.records)[0];
  await fs.writeFile(importLedger, JSON.stringify(monitorLedger([unknownEv])));
  await importStore.absorb(importLedger);
  assert.equal(Object.keys(importStore.data.records).length, 1, 'import of unknown-model does not duplicate a held real name');
  assert.equal(importStore.data.records[realId]?.model, 'claude-haiku-5-5-thinking-high');
});

test('Cursor look-alike requests stay separate: different conversation, tokens, millisecond, or two different real names', async () => {
  const { monitorHome, ledgerPath, storeFile, store } = await fixture();
  const ts = '2026-12-08T11:00:00.500Z';
  const tokens: [number, number, number, number] = [10, 20, 30, 40];
  const baseUnknown = ev(ts, 'unknown-model', tokens, 'conv-1');
  const diffConv = ev(ts, 'claude-haiku-5-5-thinking-high', tokens, 'conv-2');
  const noConv = ev(ts, 'claude-haiku-5-5-thinking-high', tokens, '');
  const diffTokens = ev(ts, 'claude-haiku-5-5-thinking-high', [10, 21, 30, 40], 'conv-1');
  const diffMs = ev('2026-12-08T11:00:00.501Z', 'claude-haiku-5-5-thinking-high', tokens, 'conv-1');
  const t0 = T('2026-12-09T10:00:00Z');

  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([baseUnknown])));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0,
  });
  assert.equal(Object.keys(store.data.records).length, 1);

  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([baseUnknown, diffConv, noConv, diffTokens, diffMs])));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0 + 60_000,
  });
  assert.equal(Object.keys(store.data.records).length, 5, 'none of the look-alikes merged into baseUnknown');

  // Now rename baseUnknown to real name A, then bring in a second real name B at the exact same ts, tokens, conv-1.
  const realA = ev(ts, 'claude-sonnet-5-5-high', tokens, 'conv-1');
  const realB = ev(ts, 'composer-2.5', tokens, 'conv-1');
  await fs.writeFile(ledgerPath, JSON.stringify(monitorLedger([realA, realB])));
  await refreshUsage(store, storeFile, undefined, false, {
    source: 'cursor', cursorSyncEnabled: true, cursorSyncIntervalHours: 0, cursorMonitorHome: monitorHome, now: t0 + 120_000,
  });
  assert.equal(Object.keys(store.data.records).length, 6, 'realA replaced baseUnknown, realB stayed separate as a second real name');
  const atBase = Object.values(store.data.records).filter(r => r.ts === T(ts) && r.session === 'conv-1' && r.tokens.output === 20);
  assert.deepEqual(atBase.map(r => r.model).sort(), ['claude-sonnet-5-5-high', 'composer-2.5']);
});
