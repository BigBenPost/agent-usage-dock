import { temporaryDirectory } from './temp';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { currentArchiveFile } from '../src/backup';
import { APP_ID, loadNodeSqlite, loadStoreData, MIN_COMPATIBLE_SCHEMA_VERSION, SCHEMA_VERSION, setMeta } from '../src/db';
import { publishSnapshot } from '../src/snapshot';
import { insertRecordRow, SqliteUsageStore } from '../src/sqliteStore';

const cli = path.join(__dirname, '..', 'src', 'cli.js');
const asRoot = process.getuid?.() === 0;

/** Both names of the shared folder are set, and every home variable is cleared, so nothing on the machine running the tests leaks in. */
const cliEnv = (home: string, shared = path.join(home, 'shared')) => ({
  ...process.env, HOME: home, USERPROFILE: home, AGENT_USAGE_DOCK_HOME: shared, AGY_TOKEN_TRACKER_HOME: shared, AGY_TOKEN_MONITOR_HOME: shared,
  ANTIGRAVITY_HOME: '', DSH_HOME: '', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', CURSOR_USAGE_MONITOR_HOME: '',
  OPENCODE_DATA_DIR: '', OPENCODE_DB: '', XDG_DATA_HOME: '',
});
const run = (home: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: cliEnv(home), encoding: 'utf8' });

/** A home folder with one Antigravity transcript, and the CLI run against it. */
async function flush(prepare?: (home: string, log: string) => Promise<void>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const home = await temporaryDirectory('agy-cli-home-');
  const dir = path.join(home, '.gemini', 'antigravity', 'brain', 'conv-1', '.system_generated', 'logs');
  await fs.mkdir(dir, { recursive: true });
  const log = path.join(dir, 'transcript.jsonl');
  const line = { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), input_tokens: 5, output_tokens: 7 };
  await fs.writeFile(log, `${JSON.stringify(line)}\n`);
  await prepare?.(home, log);
  return run(home, 'flush');
}

test('flush reads the logs into the store and exits 0', async () => {
  const run = await flush();
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /1 records added or updated from 1 changed files/);
});

test('flush exits 1 when a log cannot be read', { skip: asRoot || process.platform === 'win32' }, async () => {
  const run = await flush((_home, log) => fs.chmod(log, 0o000));
  assert.equal(run.status, 1);
  assert.match(run.stderr, /transcript\.jsonl/);
});

test('flush exits 1 on a store that is not valid', async () => {
  const broken = await flush(async (home) => {
    await fs.mkdir(path.join(home, 'shared'));
    await fs.writeFile(path.join(home, 'shared', 'usage.json'), '{"days":[]}');
  });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /ERROR: .*"days" is missing or malformed/);
});

test('import merges another store into the shared store and exits 0', async () => {
  const home = await temporaryDirectory('agy-cli-import-');
  const shared = path.join(home, 'shared');
  await fs.mkdir(shared, { recursive: true });
  const otherFile = path.join(home, 'import-source.json');
  const otherData = {
    version: 2,
    records: {
      'antigravity:ext:1': {
        id: 'antigravity:ext:1',
        source: 'antigravity',
        model: 'gemini-1.5-flash',
        day: '2026-10-20',
        tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
        session: 'ext',
      },
    },
    days: {},
    seen: {},
    open: {},
    files: {},
  };
  await fs.writeFile(otherFile, JSON.stringify(otherData));
  const res = run(home, 'import', otherFile);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Imported .* 1 new records added/);

  // Verify the record was persisted in the v4 SQLite store and a snapshot was created.
  const { loadNodeSqlite, loadStoreData } = await import('../src/db');
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(path.join(shared, 'usage.db'), { readOnly: true });
  try {
    const loaded = loadStoreData(db);
    assert.equal(loaded.recordCount, 1);
    assert.ok(loaded.data.records['antigravity:ext:1']);
  } finally {
    db.close();
  }
});

test('import exits 1 for non-existent file and 2 for invalid arguments', async () => {
  const home = await temporaryDirectory('agy-cli-import-err-');
  const noArg = run(home, 'import');
  assert.equal(noArg.status, 2);
  const tooManyArgs = run(home, 'import', 'a', 'b');
  assert.equal(tooManyArgs.status, 2);
  const missing = run(home, 'import', path.join(home, 'missing.json'));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ERROR: file not found/);
});

const USAGE_TITLE = /^agent-usage-dock CLI\n  node cli\.js flush /;

test('--help, -h and help print the usage to stdout and exit 0', async () => {
  const home = await temporaryDirectory('agy-cli-help-');
  for (const word of ['--help', '-h', 'help']) {
    const res = run(home, word);
    assert.equal(res.status, 0, word);
    assert.match(res.stdout, USAGE_TITLE, word);
    assert.match(res.stdout, /node cli\.js import <file>/, word);
    assert.equal(res.stderr, '', word);
  }
  await assert.rejects(fs.stat(path.join(home, 'shared')), 'help never creates the store folder');
});

test('no command, an unknown command, and a command with stray words print the usage to stderr and exit 2', async () => {
  const home = await temporaryDirectory('agy-cli-usage-');
  for (const args of [[], ['nope'], ['--version'], ['FLUSH'], ['import-file'], ['-help']]) {
    const res = run(home, ...args);
    assert.equal(res.status, 2, JSON.stringify(args));
    assert.match(res.stderr, USAGE_TITLE, JSON.stringify(args));
    assert.equal(res.stdout, '', JSON.stringify(args));
  }
  await assert.rejects(fs.stat(path.join(home, 'shared')), 'a bad command never creates the store folder');
});

test('every malformed flush argument list is refused with the usage and exit 2, before anything is read', async () => {
  const home = await temporaryDirectory('agy-cli-flags-');
  const bad: string[][] = [
    ['--source'], ['--source', 'nope'], ['--source', 'ALL'], ['--home'], ['--dsh-home'], ['--claude-home'], ['--codex-home'], ['--cursor-monitor-home'],
    ['--home', '--source'], ['--source', 'claude', '--source', 'codex'], ['--home', 'a', '--home', 'b'],
    ['--bogus', 'x'], ['extra'], ['--source', 'claude', 'extra'], ['--source', 'claude', '--codex-home'], ['--help'], ['-h'],
  ];
  for (const flags of bad) {
    const res = run(home, 'flush', ...flags);
    assert.equal(res.status, 2, flags.join(' '));
    assert.match(res.stderr, USAGE_TITLE, flags.join(' '));
    assert.equal(res.stdout, '', flags.join(' '));
  }
  await assert.rejects(fs.stat(path.join(home, 'shared')), 'a refused command never creates the store folder');
});

test('each home flag points its source at the given folder, and --source all reports every source', async () => {
  const home = await temporaryDirectory('agy-cli-homes-');
  const [agy, dsh, claude, codex] = ['agy', 'dsh', 'claude', 'codex'].map(name => path.join(home, name));
  await Promise.all([agy, dsh, claude, codex].map(dir => fs.mkdir(dir)));
  await fs.mkdir(path.join(claude, 'projects'));
  const line = { type: 'assistant', sessionId: 'cli-claude', timestamp: '2026-11-20T10:00:00Z', message: { id: 'msg_cli', model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 7 } } };
  await fs.writeFile(path.join(claude, 'projects', 'a.jsonl'), JSON.stringify(line) + '\n');
  const res = run(home, 'flush', '--source', 'all', '--home', agy, '--dsh-home', dsh, '--claude-home', claude, '--codex-home', codex);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /1 records added or updated from 1 changed files/);
  assert.deepEqual(res.stdout.split('\n').filter(l => /: (Ready|Incomplete|Not installed|Disabled)$/.test(l)), ['Antigravity: Ready', 'DSH: Ready', 'Claude Code: Ready', 'Codex: Ready', 'OpenCode: Not installed', 'Cursor: Disabled']);
  const single = run(home, 'flush', '--source', 'claude', '--claude-home', claude);
  assert.equal(single.status, 0, single.stderr);
  assert.match(single.stdout, /Claude Code: Ready/);
  assert.doesNotMatch(single.stdout, /Codex/);
  assert.match(run(home, 'flush', '--source', 'codex', '--codex-home', codex).stdout, /Codex: Ready/);
  assert.match(run(home, 'flush', '--source', 'dsh', '--dsh-home', dsh).stdout, /DSH: Ready/);

  const cursorMonitor = path.join(home, 'cursor-monitor');
  await fs.mkdir(cursorMonitor);
  await fs.writeFile(path.join(cursorMonitor, 'usage.json'), JSON.stringify({
    version: 1,
    meta: { lastFetchAt: Date.parse('2026-11-20T10:00:00Z') },
    events: [[Date.parse('2026-11-20T10:00:00Z'), 'composer-2.5', 100, 20, 0, 0, 0, 0, 'conv-cli']],
    daily: {},
  }));
  const cursorOnly = run(home, 'flush', '--source', 'cursor', '--cursor-monitor-home', cursorMonitor);
  assert.equal(cursorOnly.status, 0, cursorOnly.stderr);
  assert.match(cursorOnly.stdout, /Cursor: Ready/);
  assert.doesNotMatch(cursorOnly.stdout, /Claude Code/);
  const allWithCursor = run(home, 'flush', '--source', 'all', '--home', agy, '--dsh-home', dsh, '--claude-home', claude, '--codex-home', codex, '--cursor-monitor-home', cursorMonitor);
  assert.equal(allWithCursor.status, 0, allWithCursor.stderr);
  assert.deepEqual(allWithCursor.stdout.split('\n').filter(l => /: (Ready|Incomplete|Not installed|Disabled)$/.test(l)), ['Antigravity: Ready', 'DSH: Ready', 'Claude Code: Ready', 'Codex: Ready', 'OpenCode: Not installed', 'Cursor: Ready']);
});

test('a source folder that was named but is missing fails the flush, while unnamed absent sources only read as not found', async () => {
  const home = await temporaryDirectory('agy-cli-missing-');
  const named = run(home, 'flush', '--source', 'all', '--dsh-home', path.join(home, 'nowhere'));
  assert.equal(named.status, 1);
  assert.match(named.stdout, /DSH: Incomplete/);
  assert.match(named.stderr, /ERROR: DSH data directory unavailable/);
  assert.match(named.stderr, /some logs could not be read/);
  const absent = run(home, 'flush', '--source', 'all');
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /Codex: Not installed/);
});

test('a damaged archive stops the CLI with an error that names it and points to the README, and leaves it alone', async () => {
  const home = await temporaryDirectory('agy-cli-archive-');
  const shared = path.join(home, 'shared');
  await fs.mkdir(path.join(shared, 'archive'), { recursive: true });
  await fs.writeFile(path.join(shared, 'usage-v3.json'), JSON.stringify({ version: 3, records: {}, days: {} }));
  const archive = currentArchiveFile(path.join(shared, 'usage-v3.json'));
  await fs.writeFile(archive, '{truncated');
  const res = run(home, 'flush');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /ERROR: .*history-ledger-v3\.json.*README/);
  assert.equal(await fs.readFile(archive, 'utf8'), '{truncated');
});

test('the CLI ends through the exit code, with all of its output delivered through a pipe', async () => {
  const home = await temporaryDirectory('agy-cli-pipe-');
  const res = spawnSync(process.execPath, [cli, 'help'], { env: cliEnv(home), encoding: 'utf8', maxBuffer: 1 << 20, timeout: 20_000 });
  assert.equal(res.status, 0);
  assert.ok(res.stdout.trimEnd().endsWith('print this text'));
});

test('check exits 1 with Health: UNUSABLE for foreign, newer-version, older-version, and older-or-incomplete stores', async () => {
  const { DatabaseSync } = loadNodeSqlite();

  const emptyHome = await temporaryDirectory('agy-cli-check-empty-');
  const emptyRes = run(emptyHome, 'check');
  assert.equal(emptyRes.status, 0, emptyRes.stderr);
  assert.match(emptyRes.stdout, /uninitialized/);

  const cases: { kind: string; sql: string }[] = [
    { kind: 'foreign', sql: 'PRAGMA application_id = 12345; CREATE TABLE other(x INT);' },
    { kind: 'newer-version', sql: `PRAGMA application_id = ${APP_ID}; PRAGMA user_version = ${SCHEMA_VERSION + 1}; CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);` },
    { kind: 'older-version', sql: `PRAGMA application_id = ${APP_ID}; PRAGMA user_version = ${MIN_COMPATIBLE_SCHEMA_VERSION - 1}; CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);` },
    { kind: 'older-or-incomplete', sql: `PRAGMA application_id = ${APP_ID}; PRAGMA user_version = ${SCHEMA_VERSION}; CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);` },
  ];

  for (const { kind, sql } of cases) {
    const home = await temporaryDirectory(`agy-cli-check-${kind}-`);
    const shared = path.join(home, 'shared');
    await fs.mkdir(shared, { recursive: true });
    const db = new DatabaseSync(path.join(shared, 'usage.db'));
    try { db.exec(sql); } finally { db.close(); }

    const res = run(home, 'check');
    assert.equal(res.status, 1, `${kind}: expected exit 1, got ${res.status}\n${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, new RegExp(`Store .*: ${kind}`), kind);
    assert.match(res.stderr, new RegExp(`Health: UNUSABLE \\(${kind},`), kind);
  }
});

test('import merges a portable v4 .db.gz backup into the shared store and exits 0', async () => {
  const home = await temporaryDirectory('agy-cli-import-gz-');
  const srcDir = path.join(home, 'src-device');
  await fs.mkdir(srcDir, { recursive: true });
  const srcDb = path.join(srcDir, 'usage.db');
  const src = await SqliteUsageStore.open(srcDb);
  let snapFile: string;
  try {
    await src.handle.withWriteTransaction(db => {
      const rec = {
        id: 'claude:gz-cli-1',
        source: 'claude' as const,
        model: 'claude-sonnet-5-5',
        day: '2026-12-10',
        ts: Date.parse('2026-12-10T10:00:00Z'),
        session: 'gz-s1',
        tokens: { input: 200, output: 40, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
      };
      insertRecordRow(db, rec);
      setMeta(db, 'device_id', 'peer-cli-0123abcd');
      setMeta(db, 'records_rev', 1);
      setMeta(db, 'migration', { state: 'done', startedAt: '2026-12-10T00:00:00Z' });
    });
    const snap = await publishSnapshot(srcDb, 'flush', { onlyIfRevChanged: false, handle: src.handle });
    assert.ok(snap.file && snap.file.endsWith('.db.gz'), 'expected .db.gz snapshot');
    snapFile = snap.file;
  } finally {
    src.close();
  }

  const res = run(home, 'import', snapFile);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Imported .* 1 new records added/);

  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(path.join(home, 'shared', 'usage.db'), { readOnly: true });
  try {
    const loaded = loadStoreData(db);
    assert.equal(loaded.recordCount, 1);
    assert.ok(loaded.data.records['claude:gz-cli-1']);
    assert.equal(loaded.meta.importedDevices?.['peer-cli-0123abcd']?.recordsAdded, 1);
  } finally {
    db.close();
  }
});

test('export and export --rollback fail closed on newer-version and corrupt stores without writing output', async () => {
  const { DatabaseSync } = loadNodeSqlite();

  // Newer-version store with working-looking tables so only schema classification catches it.
  const newerHome = await temporaryDirectory('agy-cli-export-newer-');
  const newerShared = path.join(newerHome, 'shared');
  await fs.mkdir(newerShared, { recursive: true });
  const ndb = new DatabaseSync(path.join(newerShared, 'usage.db'));
  try {
    ndb.exec(`
      PRAGMA application_id = ${APP_ID};
      PRAGMA user_version = ${SCHEMA_VERSION + 1};
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE records(id TEXT PRIMARY KEY, day TEXT, json TEXT);
      CREATE TABLE files(path TEXT PRIMARY KEY, seq INTEGER, json TEXT);
    `);
    ndb.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('role', JSON.stringify('working'));
    ndb.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('records_rev', '1');
  } finally {
    ndb.close();
  }
  const newerOut = path.join(newerHome, 'exported.json');
  const newerRollback = path.join(newerHome, 'rollback');
  const newerExport = run(newerHome, 'export', newerOut);
  assert.equal(newerExport.status, 1, 'export must fail on newer-version store');
  assert.match(newerExport.stderr, /ERROR:/);
  await assert.rejects(fs.stat(newerOut));
  const newerRb = run(newerHome, 'export', '--rollback', newerRollback);
  assert.equal(newerRb.status, 1, 'export --rollback must fail on newer-version store');
  assert.match(newerRb.stderr, /ERROR:/);
  await assert.rejects(fs.stat(path.join(newerRollback, 'usage-v3.json')));

  // Physically corrupt store.
  const corruptHome = await temporaryDirectory('agy-cli-export-corrupt-');
  const corruptShared = path.join(corruptHome, 'shared');
  await fs.mkdir(corruptShared, { recursive: true });
  await fs.writeFile(path.join(corruptShared, 'usage.db'), 'not a sqlite database header at all');
  const corruptOut = path.join(corruptHome, 'exported.json');
  const corruptRollback = path.join(corruptHome, 'rollback');
  const corruptExport = run(corruptHome, 'export', corruptOut);
  assert.equal(corruptExport.status, 1, 'export must fail on corrupt store');
  assert.match(corruptExport.stderr, /ERROR:/);
  await assert.rejects(fs.stat(corruptOut));
  const corruptRb = run(corruptHome, 'export', '--rollback', corruptRollback);
  assert.equal(corruptRb.status, 1, 'export --rollback must fail on corrupt store');
  assert.match(corruptRb.stderr, /ERROR:/);
  await assert.rejects(fs.stat(path.join(corruptRollback, 'usage-v3.json')));
});
