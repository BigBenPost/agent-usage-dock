import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  availableDaysFromDays,
  availableMonthsFromDays,
  exportScopeFileTag,
  filterDaysByScope,
  filterLegacyByScope,
  formatExportScope,
  isExportScope,
  isMonth,
  matchesExportScope,
  normalizeExportScope,
  type ExportScope,
} from '../src/exportScope';
import { loadNodeSqlite, loadStoreData, setMeta } from '../src/db';
import { recoverStore } from '../src/recover';
import {
  exportPortableSnapshotTo,
  exportV3Json,
  loadV4SnapshotFile,
  publishSnapshot,
  restoreFromSnapshot,
} from '../src/snapshot';
import { insertRecordRow, SqliteUsageStore, upsertFileState, validateStore } from '../src/sqliteStore';
import { UsageRuntime } from '../src/usageRuntime';
import { emptyBucket, type DayRecord, type UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';

const workerPath = path.join(__dirname, '..', 'src', 'usageWorker.js');
const cli = path.join(__dirname, '..', 'src', 'cli.js');

function rec(id: string, day: string, over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id,
    source: 'claude',
    model: 'claude-sonnet-5-5',
    day,
    ts: Date.parse(`${day}T10:00:00Z`),
    session: `sess-${day}`,
    tokens: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, cacheWrite1h: 0 },
    ...over,
  };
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

async function readDb(dbFile: string) {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return loadStoreData(db); } finally { db.close(); }
}

async function seedStore(
  dir: string,
  records: UsageRecord[],
  extra?: (db: ReturnType<ReturnType<typeof loadNodeSqlite>['DatabaseSync']['prototype']['prepare']> extends never ? never : any) => void,
): Promise<string> {
  const dbFile = path.join(dir, 'usage.db');
  await fs.mkdir(dir, { recursive: true });
  const store = await SqliteUsageStore.open(dbFile);
  try {
    await store.handle.withWriteTransaction(db => {
      for (const r of records) insertRecordRow(db, r);
      setMeta(db, 'records_rev', records.length);
      setMeta(db, 'migration', { state: 'done', startedAt: new Date().toISOString() });
      extra?.(db);
    });
  } finally {
    store.close();
  }
  return dbFile;
}

test('exportScope validation, formatting, file tags, and day/legacy filtering', () => {
  assert.equal(isMonth('2026-01'), true);
  assert.equal(isMonth('2026-12'), true);
  assert.equal(isMonth('2026-00'), false);
  assert.equal(isMonth('2026-13'), false);
  assert.equal(isMonth('2026-1'), false);

  assert.deepEqual(
    normalizeExportScope({ kind: 'month', months: ['2026-12', '2026-10', '2026-12'] }),
    { kind: 'month', months: ['2026-10', '2026-12'] },
  );
  assert.deepEqual(
    normalizeExportScope({ kind: 'range', from: '2026-12-01', to: '' }),
    { kind: 'range', from: '2026-12-01' },
  );

  assert.throws(() => normalizeExportScope({ kind: 'month', months: [] }), /at least one YYYY-MM/);
  assert.throws(() => normalizeExportScope({ kind: 'month', months: ['2026-13'] }), /Invalid export month/);
  assert.throws(() => normalizeExportScope({ kind: 'range' }), /specify a start date/);
  assert.throws(() => normalizeExportScope({ kind: 'range', from: '2026-02-30' }), /Invalid start date/);
  assert.throws(() => normalizeExportScope({ kind: 'range', from: '2026-12-20', to: '2026-12-10' }), /after end date/);

  assert.equal(isExportScope({ kind: 'month', months: ['2026-12'] }), true);
  assert.equal(isExportScope({ kind: 'range', from: '2026-12-01', to: '2026-12-31' }), true);
  assert.equal(isExportScope({ kind: 'range', from: '2026-12-31', to: '2026-12-01' }), false);
  assert.equal(isExportScope({ kind: 'range' }), false);
  assert.equal(isExportScope({ kind: 'month', months: [] }), false);
  assert.equal(isExportScope({ kind: 'other' }), false);

  assert.equal(formatExportScope({ kind: 'month', months: ['2026-12'] }), '2026-12');
  assert.equal(formatExportScope({ kind: 'month', months: ['2026-11', '2026-12'] }), '2026-11, 2026-12');
  assert.equal(formatExportScope({ kind: 'month', months: ['2026-09', '2026-10', '2026-11', '2026-12'] }), '2026-09..2026-12');
  assert.equal(formatExportScope({ kind: 'month', months: ['2026-01', '2026-03', '2026-05', '2026-07'] }), '2026-01..2026-07 (4 months)');
  assert.equal(formatExportScope({ kind: 'range', from: '2026-12-10', to: '2026-12-22' }), '2026-12-10..2026-12-22');
  assert.equal(formatExportScope({ kind: 'range', from: '2026-12-10', to: '2026-12-10' }), '2026-12-10');
  assert.equal(formatExportScope({ kind: 'range', from: '2026-12-10' }), 'from 2026-12-10');
  assert.equal(formatExportScope({ kind: 'range', to: '2026-12-22' }), 'through 2026-12-22');

  assert.equal(exportScopeFileTag({ kind: 'month', months: ['2026-12'] }), '2026-12');
  assert.equal(exportScopeFileTag({ kind: 'month', months: ['2026-11', '2026-12'] }), '2026-11_2026-12');
  assert.equal(exportScopeFileTag({ kind: 'month', months: ['2026-09', '2026-10', '2026-11', '2026-12'] }), '2026-09_to_2026-12');
  assert.equal(exportScopeFileTag({ kind: 'month', months: ['2026-01', '2026-03', '2026-05', '2026-07'] }), '2026-01_to_2026-07_4m');
  assert.equal(exportScopeFileTag({ kind: 'range', from: '2026-12-10', to: '2026-12-22' }), '2026-12-10_to_2026-12-22');
  assert.equal(exportScopeFileTag({ kind: 'range', from: '2026-12-10' }), 'from_2026-12-10');
  assert.equal(exportScopeFileTag({ kind: 'range', to: '2026-12-22' }), 'to_2026-12-22');

  assert.equal(matchesExportScope('2026-12-15', { kind: 'month', months: ['2026-12'] }), true);
  assert.equal(matchesExportScope('2026-11-30', { kind: 'month', months: ['2026-12'] }), false);
  assert.equal(matchesExportScope('2026-12-10', { kind: 'range', from: '2026-12-10', to: '2026-12-20' }), true);
  assert.equal(matchesExportScope('2026-12-09', { kind: 'range', from: '2026-12-10', to: '2026-12-20' }), false);

  const b = { ...emptyBucket(), requests: 1, input: 50 };
  const days: Record<string, DayRecord> = {
    '2026-10-05': { claude: { 'claude-sonnet-5-5': b } },
    '2026-12-01': { claude: { 'claude-sonnet-5-5': b } },
    '2026-12-15': { claude: { 'claude-sonnet-5-5': b } },
  };
  assert.deepEqual(availableMonthsFromDays(days), ['2026-12', '2026-10']);
  assert.deepEqual(availableDaysFromDays(days), ['2026-10-05', '2026-12-01', '2026-12-15']);
  assert.deepEqual(Object.keys(filterDaysByScope(days, { kind: 'month', months: ['2026-12'] })).sort(), ['2026-12-01', '2026-12-15']);

  const legacy = {
    before: Date.parse('2026-12-31T00:00:00Z'),
    days,
    sessions: {
      'claude:old': {
        source: 'claude' as const,
        id: 'old',
        first: Date.parse('2026-10-05T00:00:00Z'),
        last: Date.parse('2026-12-01T00:00:00Z'),
        days: {
          '2026-10-05': { 'claude-sonnet-5-5': b },
          '2026-12-01': { 'claude-sonnet-5-5': b },
        },
      },
    },
  };
  const slicedLegacy = filterLegacyByScope(legacy, { kind: 'month', months: ['2026-12'] });
  assert.ok(slicedLegacy);
  assert.deepEqual(Object.keys(slicedLegacy.days).sort(), ['2026-12-01', '2026-12-15']);
  assert.deepEqual(Object.keys(slicedLegacy.sessions?.['claude:old']?.days ?? {}), ['2026-12-01']);
  assert.equal(filterLegacyByScope(legacy, { kind: 'month', months: ['2026-11'] }), undefined);
});

test('Scoped portable .db.gz export filters records/legacy/hiddenSessions, drops local files, and merges cleanly cross-device', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('scoped-export-rt-');
  const dirA = path.join(root, 'device-a');
  const dirB = path.join(root, 'device-b');

  const recordsA = [
    rec('claude:oct-1', '2026-10-15', { session: 's-oct' }),
    rec('claude:nov-1', '2026-11-30', { session: 's-cross' }),
    rec('claude:dec-1', '2026-12-01', { session: 's-cross' }),
    rec('claude:dec-2', '2026-12-15', { session: 's-dec' }),
    rec('claude:dec-3', '2026-12-22', { session: 's-dec' }),
  ];
  const recordsB = [
    rec('claude:b-oct', '2026-10-10', { session: 'b-oct' }),
    rec('claude:nov-1', '2026-11-30', { session: 's-cross' }),
  ];

  const dbA = await seedStore(dirA, recordsA, db => {
    upsertFileState(db, '/private/device-a/log.jsonl', { size: 123, mtimeMs: 1000, offset: 123, source: 'claude' });
    setMeta(db, 'hiddenSessions', ['claude:s-oct', 'claude:s-dec']);
  });
  const dbB = await seedStore(dirB, recordsB);
  const deviceA = (await readDb(dbA)).meta.deviceId!;
  const deviceB = (await readDb(dbB)).meta.deviceId!;

  const rtA = new UsageRuntime({ workerPath });
  const rtB = new UsageRuntime({ workerPath });
  try {
    await withStoreHome(dirA, () => rtA.load());
    await withStoreHome(dirB, () => rtB.load());

    // 1. Export single month (2026-12)
    const decFile = path.join(root, 'dec-only.db.gz');
    const decScope: ExportScope = { kind: 'month', months: ['2026-12'] };
    const expDec = await withStoreHome(dirA, () => rtA.exportBackup(decFile, decScope));
    assert.equal(expDec.exportBackup?.recordCount, 3);
    assert.deepEqual(expDec.exportBackup?.scope, decScope);

    // Inspect the exported .db.gz directly
    const inspectTmp = path.join(root, 'inspect-dec');
    const loadedDec = await loadV4SnapshotFile(decFile, inspectTmp);
    assert.equal(loadedDec.valid, true);
    if (!loadedDec.valid) throw new Error('unreachable');
    assert.deepEqual(Object.keys(loadedDec.data.records).sort(), ['claude:dec-1', 'claude:dec-2', 'claude:dec-3']);
    assert.deepEqual(loadedDec.data.files, {}, 'partial export omits local file cursors');
    assert.equal(loadedDec.meta.deviceId, deviceA);
    assert.deepEqual(loadedDec.meta.exportScope, decScope);
    assert.deepEqual(loadedDec.data.hiddenSessions, ['claude:s-dec'], 'only hidden sessions in scope are included');

    // 2. Import monthly export into device B: merges 2026-12 without touching device B's 2026-10 or 2026-11
    const impB = await withStoreHome(dirB, () => rtB.importBackup(decFile));
    assert.ok('data' in impB);
    assert.equal(impB.importBackup?.added, 3);
    assert.equal(impB.importBackup?.sourceDeviceId, deviceA);
    assert.deepEqual(impB.importBackup?.exportScope, decScope);
    assert.equal(impB.data.deviceId, deviceB);

    const afterB = await readDb(dbB);
    assert.deepEqual(Object.keys(afterB.data.records).sort(), ['claude:b-oct', 'claude:dec-1', 'claude:dec-2', 'claude:dec-3', 'claude:nov-1']);
    assert.equal(afterB.meta.exportScope, undefined, 'live store never adopts imported export_scope');
    assert.deepEqual(Object.keys(afterB.data.sessions?.['claude:s-cross']?.days ?? {}).sort(), ['2026-11-30', '2026-12-01'], 'cross-month session reassembles whole');

    // Re-importing is idempotent
    const impB2 = await withStoreHome(dirB, () => rtB.importBackup(decFile));
    assert.equal(impB2.importBackup?.added, 0);

    // 3. Export date range (2026-12-10..2026-12-20)
    const rangeFile = path.join(root, 'mid-dec.db.gz');
    const rangeScope: ExportScope = { kind: 'range', from: '2026-12-10', to: '2026-12-20' };
    const expRange = await withStoreHome(dirA, () => rtA.exportBackup(rangeFile, rangeScope));
    assert.equal(expRange.exportBackup?.recordCount, 1);
    assert.deepEqual(expRange.exportBackup?.scope, rangeScope);
    const loadedRange = await loadV4SnapshotFile(rangeFile, path.join(root, 'inspect-range'));
    assert.equal(loadedRange.valid, true);
    if (!loadedRange.valid) throw new Error('unreachable');
    assert.deepEqual(Object.keys(loadedRange.data.records), ['claude:dec-2']);
    assert.deepEqual(loadedRange.meta.exportScope, rangeScope);

    // 4. Empty range fails cleanly without creating target file
    const emptyFile = path.join(root, 'empty-range.db.gz');
    await withStoreHome(dirA, () => assert.rejects(
      () => rtA.exportBackup(emptyFile, { kind: 'range', from: '2027-01-01', to: '2027-01-31' }),
      /No usage records found for 2027-01-01\.\.2027-01-31/,
    ));
    await assert.rejects(fs.stat(emptyFile));
  } finally {
    rtA.dispose();
    rtB.dispose();
  }
});

test('restoreFromSnapshot and recoverStore refuse partial/scoped .db.gz exports so full history cannot be wiped', async () => {
  const root = await temporaryDirectory('scoped-restore-guard-');
  const storeDir = path.join(root, 'store');
  const dbFile = await seedStore(storeDir, [
    rec('claude:nov', '2026-11-10'),
    rec('claude:dec', '2026-12-10'),
  ]);

  const partialGz = path.join(root, 'partial-2026-12.db.gz');
  await exportPortableSnapshotTo(dbFile, partialGz, { scope: { kind: 'month', months: ['2026-12'] } });

  // restoreFromSnapshot must fail closed without altering live DB
  const store = await SqliteUsageStore.open(dbFile, { surface: 'cli', resident: false });
  try {
    await assert.rejects(
      () => restoreFromSnapshot(store.handle, partialGz),
      /partial export \(2026-12\) cannot be used with restore.*use "import" instead/i,
    );
  } finally {
    store.close();
  }
  const untouched = await readDb(dbFile);
  assert.deepEqual(Object.keys(untouched.data.records).sort(), ['claude:dec', 'claude:nov']);

  // recoverStore must skip a partial export even if copied into backups/ under a snapshot filename
  const fullSnap = await publishSnapshot(dbFile, 'daily', { now: Date.parse('2026-12-15T00:00:00Z') });
  assert.ok(fullSnap.file);
  const fakeNewerPartial = path.join(storeDir, 'backups', 'usage-2026-12-22.db.gz');
  await fs.copyFile(partialGz, fakeNewerPartial);

  // Corrupt the live DB physically, then recover: must pick the full snapshot, NOT the partial one
  await fs.writeFile(dbFile, Buffer.from('corrupt-bytes-not-sqlite'));
  const recovered = await recoverStore(dbFile, { confirmNoOtherWindows: true });
  assert.equal(recovered.recoveredFrom, path.basename(fullSnap.file));
  assert.equal(recovered.recordCount, 2);
  const afterRecover = await readDb(dbFile);
  assert.deepEqual(Object.keys(afterRecover.data.records).sort(), ['claude:dec', 'claude:nov']);
});

test('validateStore rejects malformed meta.export_scope', async () => {
  const dir = await temporaryDirectory('scoped-invalid-meta-');
  const dbFile = await seedStore(dir, [rec('claude:1', '2026-12-01')], db => {
    setMeta(db, 'export_scope', { kind: 'range', from: '2026-12-20', to: '2026-12-10' });
  });
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const verdict = validateStore(db);
    assert.equal(verdict.valid, false);
    if (!verdict.valid) assert.match(verdict.reason, /invalid meta\.export_scope/);
  } finally {
    db.close();
  }
});

test('exportV3Json supports month and date-range scopes and strips unrelated records/files', async () => {
  const root = await temporaryDirectory('scoped-v3-json-');
  const storeDir = path.join(root, 'store');
  const dbFile = await seedStore(storeDir, [
    rec('claude:nov', '2026-11-15'),
    rec('claude:dec-a', '2026-12-05'),
    rec('claude:dec-b', '2026-12-20'),
  ], db => {
    upsertFileState(db, '/private/log.jsonl', { size: 10, mtimeMs: 1, offset: 10, source: 'claude' });
  });

  const outJson = path.join(root, 'dec.json');
  const res = await exportV3Json(dbFile, outJson, { scope: { kind: 'range', from: '2026-12-10' } });
  assert.equal(res.recordCount, 1);
  assert.equal(res.days, 1);
  const parsed = JSON.parse(await fs.readFile(outJson, 'utf8'));
  assert.deepEqual(Object.keys(parsed.records), ['claude:dec-b']);
  assert.deepEqual(parsed.files, {});

  await assert.rejects(
    () => exportV3Json(dbFile, path.join(root, 'none.json'), { scope: { kind: 'month', months: ['2026-09'] } }),
    /No usage records found for 2026-09/,
  );
});

test('CLI export supports --month, --from, --to for both .db.gz and .json, plus import scope output and restore refusal', async () => {
  const root = await temporaryDirectory('scoped-cli-');
  const srcDir = path.join(root, 'src-store');
  const dstDir = path.join(root, 'dst-store');
  await seedStore(srcDir, [
    rec('claude:oct', '2026-10-12'),
    rec('claude:nov', '2026-11-18'),
    rec('claude:dec-1', '2026-12-05'),
    rec('claude:dec-2', '2026-12-20'),
  ]);
  await seedStore(dstDir, [rec('claude:dst-sep', '2026-09-01')]);

  const runSrc = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: cliEnv(root, srcDir), encoding: 'utf8' });
  const runDst = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: cliEnv(root, dstDir), encoding: 'utf8' });

  // Portable .db.gz export by comma-separated + repeated --month
  const gzMulti = path.join(root, 'oct-dec.db.gz');
  const expGz = runSrc('export', gzMulti, '--month', '2026-10,2026-12');
  assert.equal(expGz.status, 0, expGz.stderr);
  assert.match(expGz.stdout, /\(2026-10, 2026-12\): 3 records\./);

  // Import into dst store prints scope and merges only those 3 records
  const imp = runDst('import', gzMulti);
  assert.equal(imp.status, 0, imp.stderr);
  assert.match(imp.stdout, /\(2026-10, 2026-12\) into .*3 new records added/);
  const dstAfter = await readDb(path.join(dstDir, 'usage.db'));
  assert.deepEqual(Object.keys(dstAfter.data.records).sort(), ['claude:dec-1', 'claude:dec-2', 'claude:dst-sep', 'claude:oct']);

  // Restore refuses partial .db.gz
  const badRestore = runDst('restore', gzMulti);
  assert.equal(badRestore.status, 1);
  assert.match(badRestore.stderr, /partial export.*cannot be used with restore/i);

  // JSON export by --from / --to
  const jsonRange = path.join(root, 'range.json');
  const expJson = runSrc('export', '--from', '2026-11-01', '--to', '2026-12-10', jsonRange);
  assert.equal(expJson.status, 0, expJson.stderr);
  assert.match(expJson.stdout, /\(2026-11-01\.\.2026-12-10\): 2 records across 2 days/);
  const parsed = JSON.parse(await fs.readFile(jsonRange, 'utf8'));
  assert.deepEqual(Object.keys(parsed.records).sort(), ['claude:dec-1', 'claude:nov']);

  // Invalid argument combinations exit 2
  for (const badArgs of [
    ['export', path.join(root, 'x.json'), '--month', '2026-13'],
    ['export', path.join(root, 'x.json'), '--from', '2026-02-30'],
    ['export', path.join(root, 'x.json'), '--from', '2026-12-20', '--to', '2026-12-10'],
    ['export', path.join(root, 'x.json'), '--month', '2026-12', '--from', '2026-12-01'],
    ['export', path.join(root, 'x.json'), '--from', '2026-12-01', '--from', '2026-12-02'],
    ['export', '--month', '2026-12'],
  ]) {
    const res = runSrc(...badArgs);
    assert.equal(res.status, 2, `${badArgs.join(' ')}: got ${res.status}\n${res.stdout}\n${res.stderr}`);
  }

  // Empty range exits 1 and writes no file
  const noneFile = path.join(root, 'none.db.gz');
  const emptyRes = runSrc('export', noneFile, '--month', '2025-01');
  assert.equal(emptyRes.status, 1);
  assert.match(emptyRes.stderr, /No usage records found for 2025-01/);
  await assert.rejects(fs.stat(noneFile));
});
