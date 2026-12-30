import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fullPassInterval, loadConversationMetadata, parseParentReference, scanAntigravity } from '../src/collectors/antigravity';
import { FileState } from '../src/collectors/lines';
import { SqliteSession } from '../src/collectors/sqlite';
import { loadNodeSqlite } from '../src/db';
import { refreshUsageV4 } from '../src/ingest';
import { insertRecordRow, SqliteUsageStore } from '../src/sqliteStore';
import { UsageRecord } from '../src/types';
import { temporaryDirectory } from './temp';
import { UsageStore } from '../src/store';
import { refreshUsage } from '../src/scan';

function writeDb(file: string, ...statements: string[]): void {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(file);
  try { db.exec(statements.join(';\n')); } finally { db.close(); }
}

const varint = (n: number): number[] => { const out: number[] = []; while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); } out.push(n); return out; };
const field = (num: number, wire: number, payload: number[]) => [...varint(num * 8 + wire), ...payload];
const message = (num: number, data: number[]) => field(num, 2, [...varint(data.length), ...data]);
const counter = (num: number, value: number) => field(num, 0, varint(value));
const stepBytes = (tsSec: number, input = 100, output = 20) => Buffer.from([...message(1, counter(1, tsSec)), ...message(9, [...counter(1, 1318), ...counter(2, input), ...counter(3, output)])]);
const GOOD = stepBytes(Date.parse('2026-11-16T10:00:00Z') / 1000);
const BAD = Buffer.from([10, 255, 255, 255, 255, 255, 255, 255, 255, 255]);
const hex = (buffer: Buffer) => `X'${buffer.toString('hex')}'`;
const TABLE = 'CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)';
const insert = (idx: number, metadata: Buffer, type = 15) => `INSERT INTO steps VALUES (${idx}, ${type}, ${hex(metadata)})`;
const steps = (from: number, to: number, bad: Record<number, Buffer> = {}) => Array.from({ length: to - from + 1 }, (_, i) => insert(from + i, bad[from + i] ?? GOOD));

test('metadata-only renames, clears and late metadata survive unchanged logs, rebuild, import and archive recovery', async () => {
  const root = await temporaryDirectory('agy-rename-');
  const file = path.join(root, 'store', 'usage-v3.json');
  const transcript = path.join(root, 'brain', 'c1', '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(transcript, JSON.stringify({ created_at: '2026-11-16T10:00:00Z', step_index: 1, input_tokens: 100, output_tokens: 20, model: 'gemini-3.8-flash' }) + '\n');
  const meta = path.join(root, 'conversation_summaries.db');
  let store = await UsageStore.load(file);
  await refreshUsage(store, file, root);
  const totals = JSON.stringify(store.data.days);
  // Metadata can arrive after the transcript was already read and need not touch its mtime.
  writeDb(meta, 'CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT)',
    `INSERT INTO conversation_summaries VALUES ('c1', 'Zulu title', '["file:///work/zulu"]', '2026-11-16T10:00:00Z')`);
  await refreshUsage(store, file, root);
  assert.equal(store.data.sessions!['antigravity:c1'].title, 'Zulu title');
  const stale = path.join(root, 'old.json');
  await fs.copyFile(file, stale);
  for (const [title, project] of [['Alpha title', 'alpha'], ['Zulu title', 'zulu'], ['', '']] as const) {
    // Force distinct DB revisions even on filesystems with coarse timestamp resolution.
    await new Promise(resolve => setTimeout(resolve, 5));
    writeDb(meta, `UPDATE conversation_summaries SET title='${title}', workspace_uris='${project ? `["file:///work/${project}"]` : '[]'}'`);
    store = await UsageStore.load(file);
    await refreshUsage(store, file, root);
    const session = store.data.sessions!['antigravity:c1'];
    assert.equal(session.title, title || undefined);
    assert.equal(session.project, project || undefined);
    assert.equal(JSON.stringify(store.data.days), totals);
    await refreshUsage(store, file, root, true);
    await store.absorb(stale);
    assert.equal(store.data.sessions!['antigravity:c1'].title, title || undefined);
    assert.equal(store.data.sessions!['antigravity:c1'].project, project || undefined);
    await fs.rm(file);
    store = await UsageStore.recover(file, () => assert.fail('archive is healthy'));
    assert.equal(store.data.sessions!['antigravity:c1'].title, title || undefined);
    assert.equal(JSON.stringify(store.data.days), totals);
  }
  await fs.rm(transcript);
  await new Promise(resolve => setTimeout(resolve, 5));
  writeDb(meta, "UPDATE conversation_summaries SET title='Archive-only title'");
  await refreshUsage(store, file, root);
  assert.equal(store.data.sessions!['antigravity:c1'].title, 'Archive-only title');
  await fs.rm(meta);
  await refreshUsage(store, file, root);
  assert.equal(store.data.sessions!['antigravity:c1'].title, 'Archive-only title', 'missing metadata does not clear known titles');
});

async function layout() {
  const root = await temporaryDirectory('agy-db-');
  const conversations = path.join(root, 'conversations');
  await fs.mkdir(conversations);
  const scan = async (files: Record<string, FileState>, options: { strict?: boolean } = {}) => {
    const records: UsageRecord[] = [], problems: string[] = [];
    const changed = await scanAntigravity(path.join(root, 'brain'), path.join(root, 'conversation_summaries.db'), files, r => records.push(r), problems, conversations, options);
    return { records, problems, changed };
  };
  return { root, conversations, scan };
}

function countWorkers() {
  const workerThreads = require('node:worker_threads') as { Worker: typeof import('node:worker_threads').Worker };
  const RealWorker = workerThreads.Worker;
  const counter = { spawned: 0, stop: () => { workerThreads.Worker = RealWorker; } };
  workerThreads.Worker = class extends RealWorker { constructor(...args: ConstructorParameters<typeof RealWorker>) { counter.spawned++; super(...args); } };
  return counter;
}

test('an undecodable step is skipped with a persistent problem, the other steps are read and the cursor advances', async () => {
  const { conversations, scan } = await layout();
  const db = path.join(conversations, 'conv-bad.db');
  writeDb(db, TABLE, ...steps(1, 100, { 50: BAD }));
  const files: Record<string, FileState> = {};
  const first = await scan(files);
  assert.equal(first.records.length, 99);
  assert.ok(!first.records.some(r => r.id === 'antigravity:conv-bad:50'));
  assert.equal(files[db].dbCursor, 100);
  assert.equal(files[db].skipped?.count, 1);
  assert.equal(files[db].skipped?.samples[0].offset, 50);
  assert.deepEqual(first.problems, [`Antigravity: 1 unreadable step skipped in ${db} (step 50: ${files[db].skipped!.samples[0].reason}); later usage is still collected.`]);
  assert.match(files[db].skipped!.samples[0].reason, /protobuf/i);

  const workers = countWorkers();
  try {
    const again = await scan(files);
    assert.deepEqual(again.problems, first.problems);
    assert.deepEqual(again.records, []);
    assert.equal(again.changed, 0);
    assert.equal(workers.spawned, 0);
  } finally { workers.stop(); }
});

test('a step with an out-of-range timestamp is skipped like any undecodable step', async () => {
  const { conversations, scan } = await layout();
  const db = path.join(conversations, 'conv-time.db');
  writeDb(db, TABLE, insert(1, GOOD), insert(2, stepBytes(253402300800)), insert(3, stepBytes(Number.MAX_SAFE_INTEGER)), insert(4, GOOD));
  const files: Record<string, FileState> = {};
  const { records, problems } = await scan(files);
  assert.deepEqual(records.map(r => r.id), ['antigravity:conv-time:1', 'antigravity:conv-time:4']);
  assert.equal(files[db].skipped?.count, 2);
  assert.match(problems[0], /2 unreadable steps skipped in .* \(first at step 2: .*timestamp.*\)/);
});

test('an incremental pass keeps older skipped steps; a full pass recounts them', async () => {
  const { conversations, scan } = await layout();
  const db = path.join(conversations, 'conv-long.db');
  writeDb(db, TABLE, ...steps(1, 400, { 5: BAD }));
  const files: Record<string, FileState> = {};
  await scan(files);
  assert.equal(files[db].skipped?.count, 1);

  writeDb(db, ...steps(401, 420, { 410: BAD }));
  const incremental = await scan(files);
  assert.deepEqual(incremental.records.map(r => r.id).slice(-1), ['antigravity:conv-long:420']);
  assert.ok(incremental.records.length < 276);
  assert.deepEqual(files[db].skipped?.samples.map(s => s.offset), [5, 410]);
  assert.equal(files[db].skipped?.count, 2);
  assert.equal(files[db].dbCursor, 420);

  writeDb(db, `UPDATE steps SET metadata = ${hex(GOOD)} WHERE idx = 5`);
  files[db].lastFullScan = Date.now() - 3 * 3600_000;
  const full = await scan(files);
  assert.equal(full.records.length, 419);
  assert.deepEqual(files[db].skipped?.samples.map(s => s.offset), [410]);
  assert.equal(files[db].skipped?.count, 1);
});

test('strict reads still fail on an undecodable step and store nothing', async () => {
  const { conversations, scan } = await layout();
  const db = path.join(conversations, 'conv-strict.db');
  writeDb(db, TABLE, ...steps(1, 10, { 5: BAD }));
  const files: Record<string, FileState> = {};
  const { records, problems } = await scan(files, { strict: true });
  assert.deepEqual(records, []);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^cannot read Antigravity conversation DB .*conv-strict\.db: /);
  assert.deepEqual(files, {});
});

test('a scan pass uses one worker for all databases and pages, and none when nothing changed', async () => {
  const { root, conversations, scan } = await layout();
  for (const name of ['conv-a', 'conv-b', 'conv-c']) writeDb(path.join(conversations, `${name}.db`), TABLE, ...steps(1, 300));
  writeDb(path.join(root, 'conversation_summaries.db'), 'CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT)', "INSERT INTO conversation_summaries VALUES ('conv-a', 'A title', '[\"file:///work/app\"]', '2026-11-01T00:00:00Z')");
  const workers = countWorkers();
  try {
    const files: Record<string, FileState> = {};
    const cold = await scan(files);
    assert.equal(cold.records.length, 900);
    assert.deepEqual(cold.problems, []);
    assert.equal(workers.spawned, 1);
    assert.equal(cold.records.find(r => r.session === 'conv-a')?.title, 'A title');
    assert.equal(cold.records.find(r => r.session === 'conv-a')?.project, 'app');

    const idle = await scan(files);
    assert.deepEqual(idle.records, []);
    assert.equal(workers.spawned, 1);
  } finally { workers.stop(); }
});

test('the database full pass interval carries a fixed per-file jitter of 0 to 20 percent', () => {
  const tenMinutes = 10 * 60_000;
  const intervals = Array.from({ length: 150 }, (_, i) => fullPassInterval(`/conversations/conv-${i}.db`));
  for (const interval of intervals) assert.ok(interval >= tenMinutes && interval < tenMinutes * 1.2, String(interval));
  assert.equal(fullPassInterval('/conversations/conv-7.db'), intervals[7]);
  assert.ok(Math.max(...intervals) - Math.min(...intervals) > tenMinutes * 0.15);
  assert.ok(new Set(intervals).size > 100);
});

test('databases that were read together do not all take their full pass in the same poll', async () => {
  const { conversations, scan } = await layout();
  const names = Array.from({ length: 200 }, (_, i) => `conv-${i}`);
  const early = names.find(name => fullPassInterval(path.join(conversations, `${name}.db`)) < 10.3 * 60_000)!;
  const late = names.find(name => fullPassInterval(path.join(conversations, `${name}.db`)) > 11.7 * 60_000)!;
  for (const name of [early, late]) writeDb(path.join(conversations, `${name}.db`), TABLE, ...steps(1, 3));
  const files: Record<string, FileState> = {};
  await scan(files);
  // C4: untouched DB stays settled for the same revision key.
  for (const state of Object.values(files)) state.lastFullScan = Date.now() - 10.5 * 60_000;
  const settled = await scan(files);
  assert.deepEqual(settled.records, []);
  // Once the DB revision changes, only the file past its jittered interval takes a full pass.
  for (const name of [early, late]) writeDb(path.join(conversations, `${name}.db`), insert(4, GOOD));
  const next = await scan(files);
  assert.ok(new Set(next.records.map(r => r.session)).has(early));
});

test('conversation metadata is queried once per file revision, and empty titles or projects become undefined', async () => {
  const root = await temporaryDirectory('agy-meta-');
  const file = path.join(root, 'conversation_summaries.db');
  const insertRow = (id: string, title: string, uris: string, modified: string) => `INSERT INTO conversation_summaries VALUES ('${id}', '${title}', '${uris}', '${modified}')`;
  writeDb(file, 'CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT)',
    insertRow('c1', 'First title', '["file:///work/proj"]', '2026-11-01T00:00:00Z'),
    insertRow('c2', '', '["file:///"]', ''),
    insertRow('c3', '   ', '[]', ''));
  const workers = countWorkers();
  try {
    const first = await loadConversationMetadata(file);
    assert.equal(workers.spawned, 1);
    assert.deepEqual(first.get('c1'), { title: 'First title', project: 'proj', lastModifiedMs: Date.parse('2026-11-01T00:00:00Z') });
    assert.deepEqual(first.get('c2'), { title: undefined, project: undefined, lastModifiedMs: 0 });
    assert.deepEqual(first.get('c3'), { title: undefined, project: undefined, lastModifiedMs: 0 });

    assert.equal(await loadConversationMetadata(file), first);
    assert.equal(workers.spawned, 1);

    await new Promise(resolve => setTimeout(resolve, 25));
    writeDb(file, "UPDATE conversation_summaries SET title = 'Renamed' WHERE conversation_id = 'c1'");
    const changed = await loadConversationMetadata(file);
    assert.notEqual(changed, first);
    assert.equal(changed.get('c1')?.title, 'Renamed');
    assert.equal(workers.spawned, 2);
  } finally { workers.stop(); }
  assert.equal((await loadConversationMetadata(path.join(root, 'missing.db'))).size, 0);
});

test('a SQLite session keeps one worker across queries, survives a failed query and refuses work once closed', async () => {
  const root = await temporaryDirectory('agy-session-');
  const good = path.join(root, 'good.db');
  const bad = path.join(root, 'bad.db');
  writeDb(good, TABLE, ...steps(1, 3));
  await fs.writeFile(bad, 'not a database, just text');
  const workers = countWorkers();
  const session = new SqliteSession();
  try {
    assert.equal((await session.rows(good, 'SELECT idx FROM steps')).length, 3);
    await assert.rejects(session.rows(bad, 'SELECT idx FROM steps'));
    assert.equal((await session.rows(good, 'SELECT idx FROM steps WHERE idx > 1')).length, 2);
    const [left, right] = await Promise.all([session.rows(good, 'SELECT count(*) AS n FROM steps'), session.rows(good, 'SELECT max(idx) AS n FROM steps')]);
    assert.deepEqual([left[0].n, right[0].n], [3, 3]);
    assert.equal(workers.spawned, 1);
  } finally {
    await session.close();
    workers.stop();
  }
  await assert.rejects(session.rows(good, 'SELECT 1'), /closed/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(new SqliteSession(aborted.signal).rows(good, 'SELECT 1'));
});

test('symlinked conversation databases are read once under their real name, links to nowhere are ignored', { skip: process.platform === 'win32' }, async () => {
  const { root, conversations, scan } = await layout();
  const elsewhere = path.join(root, 'elsewhere');
  await fs.mkdir(elsewhere);
  writeDb(path.join(conversations, 'conv-real.db'), TABLE, ...steps(1, 2));
  writeDb(path.join(elsewhere, 'conv-moved.db'), TABLE, ...steps(1, 3));
  await fs.symlink(path.join(elsewhere, 'conv-moved.db'), path.join(conversations, 'conv-moved.db'));
  await fs.symlink(path.join(conversations, 'conv-real.db'), path.join(conversations, 'aaa-alias.db'));
  await fs.symlink(path.join(root, 'nowhere.db'), path.join(conversations, 'conv-dangling.db'));
  const files: Record<string, FileState> = {};
  const { records, problems } = await scan(files);
  assert.deepEqual(problems, []);
  assert.deepEqual([...new Set(records.map(r => r.session))].sort(), ['conv-moved', 'conv-real']);
  assert.equal(records.length, 5);
  assert.deepEqual(Object.keys(files).sort(), [path.join(conversations, 'conv-moved.db'), path.join(conversations, 'conv-real.db')]);
});

test('C6: skipped-step counts stay exact for 3, 5, 6, 8 and 20 bad steps across incremental passes', async () => {
  for (const n of [3, 5, 6, 8, 20]) {
    const { conversations, scan } = await layout();
    const db = path.join(conversations, `conv-c6-${n}.db`);
    const bad: Record<number, Buffer> = {};
    for (let i = 1; i <= n; i++) bad[i] = BAD;
    writeDb(db, TABLE, ...steps(1, n + 2, bad));
    const files: Record<string, FileState> = {};
    const first = await scan(files);
    assert.equal(files[db].skipped?.count, n, `first pass with ${n} bad steps`);
    assert.equal(first.problems.length, 1);

    // A stored count above the 5-sample cap must force a full pass instead of inflating incrementally.
    writeDb(db, insert(n + 3, BAD));
    await scan(files);
    assert.equal(files[db].skipped?.count, n + 1, `incremental pass with ${n} bad steps`);
    assert.equal(files[db].skipped?.samples.length, Math.min(n + 1, 5));
  }
});

test('C6: a windowStart below zero recounts exactly instead of trusting older samples', async () => {
  const { conversations, scan } = await layout();
  const db = path.join(conversations, 'conv-c6-window.db');
  writeDb(db, TABLE, ...steps(1, 100, { 5: BAD }));
  const files: Record<string, FileState> = {};
  await scan(files);
  assert.equal(files[db].skipped?.count, 1);
  // Append a bad step; the cursor (100) is still inside the 256-step incremental window.
  writeDb(db, insert(101, BAD));
  await scan(files);
  assert.equal(files[db].skipped?.count, 2);
  assert.deepEqual(files[db].skipped?.samples.map(s => s.offset), [5, 101]);
});

const stringField = (num: number, text: string) => message(num, [...Buffer.from(text, 'utf8')]);
const parentRefBytes = (parentCid: string, forkStep?: number | bigint) => {
  const stepPart = forkStep === undefined
    ? []
    : typeof forkStep === 'bigint'
      ? field(2, 0, (() => {
          const out: number[] = [];
          let v = forkStep;
          while (v >= 128n) { out.push(Number((v & 127n) | 128n)); v >>= 7n; }
          out.push(Number(v));
          return out;
        })())
      : counter(2, forkStep);
  return Buffer.from([...stringField(1, 'traj-parent'), ...stepPart, ...counter(3, 4), ...counter(5, 2), ...stringField(6, parentCid)]);
};

test('forked Antigravity DBs skip inherited parent steps and tolerate self-references and uint64(-1) sentinels', async () => {
  const sentinelRef = parentRefBytes('conv-self-sentinel', 0xffffffffffffffffn);
  assert.deepEqual(parseParentReference(sentinelRef), { parentConversationId: 'conv-self-sentinel', forkStep: undefined });

  const { root, conversations, scan } = await layout();
  const parentRefsTable = 'CREATE TABLE parent_references(idx INTEGER PRIMARY KEY, data BLOB)';

  // Forked child: inherits steps 0..3 from conv-parent, adds steps 4..5.
  writeDb(
    path.join(conversations, 'conv-fork.db'),
    TABLE,
    parentRefsTable,
    `INSERT INTO parent_references VALUES (0, ${hex(parentRefBytes('conv-parent', 3))})`,
    ...steps(1, 5),
  );
  // Self-referencing DB with a step index: must keep all steps.
  writeDb(
    path.join(conversations, 'conv-self.db'),
    TABLE,
    parentRefsTable,
    `INSERT INTO parent_references VALUES (0, ${hex(parentRefBytes('conv-self', 2))})`,
    ...steps(1, 3),
  );
  // Self-referencing DB with a 10-byte uint64(-1) sentinel: must not fail and must keep all steps.
  writeDb(
    path.join(conversations, 'conv-self-sentinel.db'),
    TABLE,
    parentRefsTable,
    `INSERT INTO parent_references VALUES (0, ${hex(sentinelRef)})`,
    ...steps(1, 2),
  );

  const files: Record<string, FileState> = {};
  const { records, problems } = await scan(files);
  assert.deepEqual(problems, []);
  assert.deepEqual(records.filter(r => r.session === 'conv-fork').map(r => r.id), ['antigravity:conv-fork:4', 'antigravity:conv-fork:5']);
  assert.deepEqual(records.filter(r => r.session === 'conv-self').map(r => r.id), ['antigravity:conv-self:1', 'antigravity:conv-self:2', 'antigravity:conv-self:3']);
  assert.deepEqual(records.filter(r => r.session === 'conv-self-sentinel').map(r => r.id), ['antigravity:conv-self-sentinel:1', 'antigravity:conv-self-sentinel:2']);

  // Existing SQLite store rows from an earlier parser version are pruned when the forked DB is rescanned.
  const storePath = path.join(root, 'store', 'usage.db');
  const store = await SqliteUsageStore.open(storePath);
  try {
    const stale: UsageRecord = {
      id: 'antigravity:conv-fork:2',
      source: 'antigravity',
      day: '2026-11-16',
      model: 'unknown-model',
      session: 'conv-fork',
      ts: Date.parse('2026-11-16T10:00:00Z'),
      tokens: { input: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 20 },
      evidence: { kind: 'database', revision: 1, parserVersion: 3, rawModel: 'enum:1532' },
    };
    const parentRec: UsageRecord = { ...stale, id: 'antigravity:conv-parent:2', session: 'conv-parent', model: 'gemini-4-neon-high' };
    insertRecordRow(store.handle.db, stale);
    insertRecordRow(store.handle.db, parentRec);
    await refreshUsageV4(store.handle, root, false, { source: 'antigravity' });
    const ids = store.handle.db.prepare('SELECT id FROM records ORDER BY id').all().map(r => String(r.id));
    assert.ok(!ids.includes('antigravity:conv-fork:2'), 'inherited fork step should be pruned');
    assert.ok(ids.includes('antigravity:conv-parent:2'), 'parent step must stay');
    assert.ok(ids.includes('antigravity:conv-fork:4'), 'post-fork step must be kept');
    assert.ok(ids.includes('antigravity:conv-fork:5'), 'post-fork step must be kept');
  } finally {
    store.close();
  }
});
