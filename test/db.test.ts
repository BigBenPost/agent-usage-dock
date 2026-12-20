import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  _setSqliteTestHooks,
  APP_ID,
  assertWriteRuntime,
  classifyDatabase,
  CorruptDatabaseError,
  CREATE_RECORDS_TABLE_SQL,
  DbHandle,
  DEFAULT_CACHE_PRAGMA_KB,
  loadNodeSqlite,
  openDatabase,
  SCHEMA_VERSION,
  sqliteOpenPath,
  SPILL_CACHE_PRAGMA_KB,
  StorageUnavailableError,
  StoreReplacedError,
  walResetSafe,
  withReadSnapshot,
} from '../src/db';
import { loadV4SnapshotFile, publishSnapshot } from '../src/snapshot';
import { SqliteUsageStore } from '../src/sqliteStore';
import { temporaryDirectory } from './temp';

function initMinimalWorkingDb(file: string, metaExtras: Record<string, unknown> = {}): void {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA page_size = 4096');
    db.exec(`PRAGMA application_id = ${APP_ID}`);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec(CREATE_RECORDS_TABLE_SQL);
    db.exec('CREATE TABLE files (path TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL) WITHOUT ROWID');
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
    const ins = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
    ins.run('role', JSON.stringify('working'));
    ins.run('epoch', JSON.stringify('ep-1'));
    ins.run('records_rev', JSON.stringify(0));
    ins.run('snapshot_rev', JSON.stringify(-1));
    ins.run('files_seq', JSON.stringify(0));
    for (const [k, v] of Object.entries(metaExtras)) ins.run(k, JSON.stringify(v));
  } finally {
    db.close();
  }
}

test('A13: walResetSafe matches exact SQLite WAL-reset fix and backport boundaries', () => {
  assert.equal(walResetSafe('3.44.5'), false);
  assert.equal(walResetSafe('3.44.6'), true);
  assert.equal(walResetSafe('3.44.9'), true);
  assert.equal(walResetSafe('3.45.0'), false);
  assert.equal(walResetSafe('3.50.6'), false);
  assert.equal(walResetSafe('3.50.7'), true);
  assert.equal(walResetSafe('3.51.0'), false);
  assert.equal(walResetSafe('3.51.2'), false);
  assert.equal(walResetSafe('3.51.3'), true);
  assert.equal(walResetSafe('3.52.0'), true);
  assert.equal(walResetSafe('3.54.1'), true);
  assert.equal(walResetSafe('invalid'), false);
  assert.equal(walResetSafe(''), false);
});

test('A13: runtime gate refuses writes on affected SQLite and missing node:sqlite while read-only still works', async () => {
  const dir = await temporaryDirectory('db-gate-');
  const file = path.join(dir, 'usage.db');
  initMinimalWorkingDb(file);

  try {
    _setSqliteTestHooks({ version: '3.51.2' });
    assert.throws(() => assertWriteRuntime('editor'), (err: unknown) => {
      assert.ok(err instanceof StorageUnavailableError);
      assert.match(err.message, /SQLite 3\.51\.2/);
      assert.match(err.message, /VS Code 1\.123\+/);
      assert.match(err.message, /v1\.4\.1/);
      return true;
    });
    assert.throws(() => assertWriteRuntime('cli'), (err: unknown) => {
      assert.ok(err instanceof StorageUnavailableError);
      assert.match(err.message, /Node \(22\.22\.3\+/);
      return true;
    });
    await assert.rejects(() => openDatabase(file, { surface: 'cli' }), StorageUnavailableError);
    const ro = await openDatabase(file, { readOnly: true });
    ro.db.close();

    _setSqliteTestHooks({ loader: () => { throw new Error('missing'); } });
    assert.throws(() => loadNodeSqlite(), StorageUnavailableError);
  } finally {
    _setSqliteTestHooks(undefined);
  }
});

test('A15: classifyDatabase distinguishes uninitialized, working, newer, older, foreign, and corrupt DBs', async () => {
  const dir = await temporaryDirectory('db-classify-');
  const missing = path.join(dir, 'missing.db');
  assert.deepEqual(await classifyDatabase(missing), { kind: 'uninitialized' });

  const empty = path.join(dir, 'empty.db');
  await fs.writeFile(empty, '');
  assert.deepEqual(await classifyDatabase(empty), { kind: 'uninitialized' });

  const working = path.join(dir, 'working.db');
  initMinimalWorkingDb(working);
  const wCls = await classifyDatabase(working);
  assert.equal(wCls.kind, 'working');

  const foreign = path.join(dir, 'foreign.db');
  const { DatabaseSync } = loadNodeSqlite();
  const fdb = new DatabaseSync(foreign);
  fdb.exec('CREATE TABLE other (x INTEGER)');
  fdb.close();
  assert.equal((await classifyDatabase(foreign)).kind, 'foreign');

  const newer = path.join(dir, 'newer.db');
  const ndb = new DatabaseSync(newer);
  ndb.exec(`PRAGMA application_id = ${APP_ID}; PRAGMA user_version = ${SCHEMA_VERSION + 1000}`);
  ndb.close();
  assert.equal((await classifyDatabase(newer)).kind, 'newer-version');

  // Any user_version above the fixed schema version is a newer store and fails closed.
  const patchSibling = path.join(dir, 'patch.db');
  initMinimalWorkingDb(patchSibling);
  const pdb = new DatabaseSync(patchSibling);
  pdb.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 7}`);
  pdb.close();
  assert.equal((await classifyDatabase(patchSibling)).kind, 'newer-version');

  const older = path.join(dir, 'older.db');
  const odb = new DatabaseSync(older);
  odb.exec(`PRAGMA application_id = ${APP_ID}; PRAGMA user_version = ${SCHEMA_VERSION - 1000}`);
  odb.close();
  assert.equal((await classifyDatabase(older)).kind, 'older-version');

  const corrupt = path.join(dir, 'corrupt.db');
  await fs.writeFile(corrupt, 'not a sqlite file at all!!!');
  assert.equal((await classifyDatabase(corrupt)).kind, 'corrupt-physical');
});

test('PRAGMA user_version uses a fixed schema constant while meta keeps package.json version', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
  const { APP_VERSION, MIN_COMPATIBLE_SCHEMA_VERSION, encodeAppVersion } = await import('../src/db');
  assert.equal(APP_VERSION, pkg.version);
  assert.equal(encodeAppVersion('1.5.0'), 1_005_000);
  assert.equal(encodeAppVersion('1.5.3'), 1_005_003);
  assert.equal(SCHEMA_VERSION, 1_005_000);
  assert.equal(MIN_COMPATIBLE_SCHEMA_VERSION, 1_005_000);
});

test('A5 & A8: openDatabase creates 0600 files, enables WAL, and warns on foreign last_writer host', async () => {
  const dir = await temporaryDirectory('db-perms-');
  const file = path.join(dir, 'usage.db');
  const opened = await openDatabase(file, { createIfMissing: true });
  try {
    assert.equal(opened.journalMode, 'wal');
    if (process.platform !== 'win32') {
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    }
  } finally {
    opened.db.close();
  }

  const foreignHostDb = path.join(dir, 'foreign-host.db');
  initMinimalWorkingDb(foreignHostDb, { last_writer: { host: 'other-machine.invalid', pid: 123, at: '2026-12-01T00:00:00Z' } });
  const opened2 = await openDatabase(foreignHostDb);
  try {
    assert.ok(opened2.locationWarnings.some(w => /other-machine\.invalid/.test(w)));
  } finally {
    opened2.db.close();
  }
});

test('SQLite stores and snapshots work in paths beyond the Windows MAX_PATH limit', async () => {
  const root = await temporaryDirectory('db-long-path-');
  const dir = path.join(root, ...Array.from({ length: 5 }, (_, i) => `segment-${i}-${'x'.repeat(32)}`));
  const file = path.join(dir, 'usage.db');
  await fs.mkdir(dir, { recursive: true });
  assert.ok(file.length > 260, `expected a path over 260 characters, got ${file.length}`);
  if (process.platform === 'win32') assert.match(sqliteOpenPath(file), /^\\\\\?\\/);

  const store = await SqliteUsageStore.open(file);
  let snapshotFile: string | undefined;
  try {
    const snapshot = await publishSnapshot(file, 'daily', { handle: store.handle, now: Date.parse('2026-12-19T00:00:00Z') });
    snapshotFile = snapshot.file;
    assert.ok(snapshotFile && snapshotFile.length > 260);
  } finally {
    store.close();
  }

  const reopened = await SqliteUsageStore.open(file, { readOnly: true });
  try {
    assert.equal(reopened.handle.db.prepare("SELECT value FROM meta WHERE key = 'role'").get()?.value, JSON.stringify('working'));
  } finally {
    reopened.close();
  }

  const restored = await loadV4SnapshotFile(snapshotFile, path.join(root, 'verify'));
  assert.equal(restored.valid, true);
});

test('A14: DbHandle enforces rollback invalidation, read snapshot consistency, and inode tripwire', async () => {
  const dir = await temporaryDirectory('db-handle-');
  const file = path.join(dir, 'usage.db');
  initMinimalWorkingDb(file);
  const handle = new DbHandle(await openDatabase(file));
  let invalidated = 0;
  try {
    await handle.withWriteTransaction(db => {
      db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('k1', JSON.stringify('v1'));
    });
    await assert.rejects(() => handle.withWriteTransaction(db => {
      db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('k2', JSON.stringify('v2'));
      throw new Error('boom');
    }, { onInvalidate: () => { invalidated++; } }), /boom/);
    assert.equal(invalidated, 1);

    const seen = withReadSnapshot(handle.db, () => {
      const a = handle.db.prepare("SELECT value FROM meta WHERE key = 'k1'").get();
      const b = handle.db.prepare("SELECT value FROM meta WHERE key = 'k2'").get();
      return { a, b };
    });
    assert.equal(seen.a?.value, JSON.stringify('v1'));
    assert.equal(seen.b, undefined);

    if (process.platform !== 'win32') {
      const replacement = path.join(dir, 'replacement.db');
      initMinimalWorkingDb(replacement);
      await fs.rename(replacement, file);
      let invalidateCalls = 0;
      await assert.rejects(
        () => handle.withWriteTransaction(() => undefined, {
          onInvalidate: () => {
            invalidateCalls++;
            // Would throw "database is not open" if invoked on a closed handle.
            handle.db.prepare('SELECT 1').get();
          },
        }),
        StoreReplacedError,
      );
      assert.equal(handle.isClosed, true);
      assert.equal(invalidateCalls, 0);
    }
  } finally {
    handle.close();
  }
});

test('DbHandle preserves physical CorruptDatabaseError, restores PRAGMA cache_size before invalidate, and skips invalidate on clean no-op rollback', async () => {
  const dir = await temporaryDirectory('db-handle-hardening-');
  const file = path.join(dir, 'usage.db');
  initMinimalWorkingDb(file);
  const handle = new DbHandle(await openDatabase(file));
  const readCacheSize = () => Number((handle.db.prepare('PRAGMA cache_size').get() as { cache_size?: unknown } | undefined)?.cache_size);
  try {
    // Clean no-op rollback skips onInvalidate and still restores PRAGMA cache_size.
    let noopInvalidates = 0;
    const noopSession = await handle.beginWriteSession({
      cacheSizeKb: SPILL_CACHE_PRAGMA_KB,
      onInvalidate: () => { noopInvalidates++; },
    });
    assert.equal(readCacheSize(), SPILL_CACHE_PRAGMA_KB);
    noopSession.rollback({ invalidate: false });
    noopSession.release();
    assert.equal(noopInvalidates, 0);
    assert.equal(readCacheSize(), DEFAULT_CACHE_PRAGMA_KB);

    // Pre-BEGIN abort skips onInvalidate and releases mutex.
    let preBeginInvalidates = 0;
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled-before-begin'));
    await assert.rejects(
      () => handle.withWriteTransaction(() => undefined, {
        signal: aborted.signal,
        onInvalidate: () => { preBeginInvalidates++; },
      }),
      /cancelled-before-begin/,
    );
    assert.equal(preBeginInvalidates, 0);

    // Physical SQLITE_CORRUPT on COMMIT propagates CorruptDatabaseError(physical=true) intact
    // even when onInvalidate throws, and restores PRAGMA cache_size BEFORE calling onInvalidate.
    let cacheDuringInvalidate: number | undefined;
    const corruptSession = await handle.beginWriteSession({
      cacheSizeKb: SPILL_CACHE_PRAGMA_KB,
      onInvalidate: () => {
        cacheDuringInvalidate = readCacheSize();
        throw new Error('reload-failed-on-corrupt');
      },
    });
    assert.equal(readCacheSize(), SPILL_CACHE_PRAGMA_KB);
    const origExec = handle.db.exec.bind(handle.db);
    (handle.db as { exec: (sql: string) => void }).exec = (sql: string) => {
      if (sql === 'COMMIT') {
        throw Object.assign(new Error('database disk image is malformed'), { errcode: 11, code: 'SQLITE_CORRUPT' });
      }
      return origExec(sql);
    };
    try {
      assert.throws(
        () => corruptSession.commit(),
        (err: unknown) => {
          assert.ok(err instanceof CorruptDatabaseError);
          assert.equal(err.physical, true);
          assert.match(err.message, /malformed/);
          return true;
        },
      );
    } finally {
      (handle.db as { exec: (sql: string) => void }).exec = origExec;
      corruptSession.release();
    }
    assert.equal(cacheDuringInvalidate, DEFAULT_CACHE_PRAGMA_KB);
    assert.equal(readCacheSize(), DEFAULT_CACHE_PRAGMA_KB);

    // Mutex was released cleanly after the failed commit.
    await handle.withWriteTransaction(db => { db.prepare('SELECT 1').get(); });
  } finally {
    handle.close();
  }
});
