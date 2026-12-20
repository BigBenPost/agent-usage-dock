import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { normalizeConfig } from '../src/configValues';
import { SqliteUsageStore } from '../src/sqliteStore';
import {
  computeWorkerHeapMb,
  manualRetryHeapMb,
  MIN_WORKER_HEAP_MB,
  MAX_WORKER_HEAP_MB,
  OOM_HELD_MESSAGE,
  projectFiles,
  UsageRuntime,
} from '../src/usageRuntime';
import { temporaryDirectory } from './temp';

const workerPath = path.join(__dirname, '..', 'src', 'usageWorker.js');

class FakeWorker extends EventEmitter {
  public posted: any[] = [];
  public terminated = false;
  private keepAlive?: NodeJS.Timeout;
  constructor(public readonly limits: { maxOldGenerationSizeMb: number }) { super(); }
  ref(): void {
    if (!this.keepAlive && !this.terminated) this.keepAlive = setInterval(() => {}, 1000);
  }
  unref(): void {
    if (this.keepAlive) { clearInterval(this.keepAlive); this.keepAlive = undefined; }
  }
  override emit(event: string | symbol, ...args: any[]): boolean {
    if (event === 'error' || event === 'exit') this.unref();
    return super.emit(event, ...args);
  }
  postMessage(msg: any): void { this.posted.push(msg); }
  terminate(): Promise<number> {
    this.terminated = true;
    this.unref();
    this.emit('exit', 1);
    return Promise.resolve(1);
  }
}

test('A20: dynamic resourceLimits floor/clamp, OOM backoff, held state, manual 1.5x retry, and reset', async () => {
  assert.equal(computeWorkerHeapMb(0), MIN_WORKER_HEAP_MB);
  assert.equal(computeWorkerHeapMb(30_000), MIN_WORKER_HEAP_MB);
  assert.ok(computeWorkerHeapMb(2_000_000) > MIN_WORKER_HEAP_MB);
  assert.equal(computeWorkerHeapMb(10_000_000), MAX_WORKER_HEAP_MB);
  assert.ok(manualRetryHeapMb(1536) >= 1536);

  let clock = 1_000_000;
  const spawned: FakeWorker[] = [];
  let hintSaved = 0;
  const rt = new UsageRuntime({
    now: () => clock,
    stallTimeoutMs: 0,
    onRecordsHint: (n) => { hintSaved = n; },
    createWorker: (_path, limits) => {
      const w = new FakeWorker(limits);
      spawned.push(w);
      return w as unknown as Worker;
    },
  });

  // 1st OOM -> backoff
  const p1 = rt.load();
  const oomErr = Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });
  spawned[0].emit('error', oomErr);
  await assert.rejects(p1, /out of memory/i);
  assert.equal(rt.containmentState.state, 'backoff');
  assert.equal(rt.containmentState.oomCount, 1);

  // Automatic poll rejected inside backoff window without spawning worker
  await assert.rejects(() => rt.refresh(normalizeConfig({})), /paused after out-of-memory/);
  assert.equal(spawned.length, 1);

  // Advance past backoff window -> 2nd OOM
  clock += 300_000;
  const p2 = rt.load();
  spawned[1].emit('error', oomErr);
  await assert.rejects(p2, /out of memory/i);
  assert.equal(rt.containmentState.state, 'backoff');
  assert.equal(rt.containmentState.oomCount, 2);

  // 3rd consecutive OOM -> held
  clock += 600_000;
  const p3 = rt.load();
  spawned[2].emit('error', oomErr);
  await assert.rejects(p3, new RegExp(OOM_HELD_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(rt.containmentState.state, 'held');

  // Auto poll stays blocked in held
  await assert.rejects(() => rt.refresh(normalizeConfig({})), /Refresh Now retries once/);
  assert.equal(spawned.length, 3);

  // Manual retry spawns with 1.5x limit (capped at 40% totalmem) and success resets state + updates recordsHint
  const pManual = rt.refresh(normalizeConfig({}), false, false, { manual: true });
  assert.equal(spawned.length, 4);
  assert.equal(spawned[3].limits.maxOldGenerationSizeMb, manualRetryHeapMb(MIN_WORKER_HEAP_MB));
  const reqId = spawned[3].posted[0].id;
  spawned[3].emit('message', { id: reqId, reply: { unchanged: true, recordCount: 42_000 } });
  const reply = await pManual;
  assert.equal(reply.unchanged, true);
  assert.equal(rt.containmentState.state, 'ok');
  assert.equal(rt.containmentState.oomCount, 0);
  assert.equal(hintSaved, 42_000);
  rt.dispose();
});

test('H1: progress-based stall watchdog re-arms deterministically on progress and terminates on silence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const spawned: FakeWorker[] = [];
  const rt = new UsageRuntime({
    stallTimeoutMs: 120,
    createWorker: (_path, limits) => {
      const w = new FakeWorker(limits);
      spawned.push(w);
      return w as unknown as Worker;
    },
  });
  try {
    const progressSeen: number[] = [];
    const p = rt.refresh(normalizeConfig({}), false, false, {
      onProgress: prog => { progressSeen.push(prog.rows); },
    });
    const id = spawned[0].posted[0].id;

    t.mock.timers.tick(80);
    assert.equal(spawned[0].terminated, false);
    spawned[0].emit('message', { id, progress: { bytes: 100, rows: 1, phase: 'scan', source: 'claude' } });

    t.mock.timers.tick(80);
    assert.equal(spawned[0].terminated, false, 'worker should remain alive after 160ms total because progress re-armed timer');
    spawned[0].emit('message', { id, progress: { bytes: 200, rows: 2, phase: 'scan', source: 'claude' } });

    t.mock.timers.tick(80);
    assert.equal(spawned[0].terminated, false, 'worker should remain alive after 240ms total while progress continues');
    assert.deepEqual(progressSeen, [1, 2]);

    // Silence exceeds 120ms -> stall fires deterministically.
    t.mock.timers.tick(50);
    await assert.rejects(p, /stalled with no progress/);
    assert.equal(spawned[0].terminated, true);
    assert.equal(rt.containmentState.stallCount, 1);
  } finally {
    rt.dispose();
    t.mock.timers.reset();
  }
});

test('H1: worker-level watchdog keeps queued requests alive while the active head emits progress', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const spawned: FakeWorker[] = [];
  const rt = new UsageRuntime({
    stallTimeoutMs: 120,
    createWorker: (_path, limits) => {
      const w = new FakeWorker(limits);
      spawned.push(w);
      return w as unknown as Worker;
    },
  });
  try {
    const p1 = rt.refresh(normalizeConfig({}), false, false, { manual: true });
    const p2 = rt.exportBackup('backup.db.gz');
    const id1 = spawned[0].posted[0].id;
    const id2 = spawned[0].posted[1].id;

    // Progress on request 1 keeps the worker alive far past 120ms even though request 2 has not started.
    for (let i = 1; i <= 3; i++) {
      t.mock.timers.tick(80);
      assert.equal(spawned[0].terminated, false);
      spawned[0].emit('message', { id: id1, progress: { bytes: i * 100, rows: i, phase: 'scan', source: 'claude' } });
    }
    t.mock.timers.tick(80);
    assert.equal(spawned[0].terminated, false);

    // Reply for request 1 resolves p1 and resets the worker-level stall timer for queued request 2.
    spawned[0].emit('message', { id: id1, reply: { unchanged: true, recordCount: 10 } });
    const r1 = await p1;
    assert.equal(r1.unchanged, true);

    t.mock.timers.tick(80);
    assert.equal(spawned[0].terminated, false);
    spawned[0].emit('message', { id: id2, progress: { bytes: 0, rows: 0, phase: 'snapshot' } });
    t.mock.timers.tick(80);
    assert.equal(spawned[0].terminated, false);
    spawned[0].emit('message', {
      id: id2,
      reply: { unchanged: true, exportBackup: { path: 'backup.db.gz', recordCount: 10 }, recordCount: 10 },
    });
    const r2 = await p2;
    assert.equal(r2.exportBackup?.recordCount, 10);
    assert.equal(rt.containmentState.stallCount, 0);
  } finally {
    rt.dispose();
    t.mock.timers.reset();
  }
});

test('H1: stall sets stallBackoffUntil, rejects secondary queued requests, and resetBackoff clears pause', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 5_000_000;
  const spawned: FakeWorker[] = [];
  const rt = new UsageRuntime({
    now: () => clock,
    stallTimeoutMs: 120,
    createWorker: (_path, limits) => {
      const w = new FakeWorker(limits);
      spawned.push(w);
      return w as unknown as Worker;
    },
  });
  try {
    const p1 = rt.load();
    const p2 = rt.refresh(normalizeConfig({}));
    assert.equal(spawned.length, 1);

    t.mock.timers.tick(130);
    await assert.rejects(p1, /stalled with no progress/);
    await assert.rejects(p2, /restarted after stall/);
    assert.equal(spawned[0].terminated, true);
    assert.equal(rt.containmentState.stallCount, 1);
    assert.equal(rt.containmentState.stallBackoffUntil, clock + 30_000);

    // Automatic poll is blocked during stall backoff without spawning a new worker.
    await assert.rejects(() => rt.refresh(normalizeConfig({})), /paused after stall/);
    assert.equal(spawned.length, 1);

    // resetBackoff() immediately clears stallBackoffUntil and stallCount.
    rt.resetBackoff();
    assert.equal(rt.containmentState.stallCount, 0);
    assert.equal(rt.containmentState.stallBackoffUntil, 0);
    const pAfterReset = rt.refresh(normalizeConfig({}));
    assert.equal(spawned.length, 2);
    const idAfter = spawned[1].posted[0].id;
    spawned[1].emit('message', { id: idAfter, reply: { unchanged: true, recordCount: 5 } });
    const reply = await pAfterReset;
    assert.equal(reply.unchanged, true);

    // Stall again and verify backoff expires naturally when the clock advances past stallBackoffUntil.
    const pStall2 = rt.load();
    t.mock.timers.tick(130);
    await assert.rejects(pStall2, /stalled with no progress/);
    assert.equal(rt.containmentState.stallCount, 1);
    await assert.rejects(() => rt.refresh(normalizeConfig({})), /paused after stall/);
    clock += 30_000;
    const pAfterClock = rt.refresh(normalizeConfig({}));
    assert.equal(spawned.length, 3);
    spawned[2].emit('message', { id: spawned[2].posted[0].id, reply: { unchanged: true, recordCount: 5 } });
    await pAfterClock;
    assert.equal(rt.containmentState.stallCount, 0);
    assert.equal(rt.containmentState.stallBackoffUntil, 0);
  } finally {
    rt.dispose();
    t.mock.timers.reset();
  }
});

test('A28: projectFiles drops non-UI fields and real usageWorker unchanged reply stays <= 2 KB', { timeout: 60_000 }, async () => {
  const projected = projectFiles({
    '/a/b.jsonl': {
      size: 99999,
      offset: 99999,
      mtimeMs: 1733050000,
      prefixDigest: 'abc'.repeat(20),
      skipped: { count: 2, samples: [{ offset: 1, reason: 'bad' }] },
      problems: ['big problem'],
      session: 's1',
      source: 'claude',
    } as any,
  });
  assert.deepEqual(projected['/a/b.jsonl'], { mtimeMs: 1733050000, session: 's1', source: 'claude' });

  const dir = await temporaryDirectory('a28-real-worker-');
  const dbFile = path.join(dir, 'usage.db');
  const store = await SqliteUsageStore.open(dbFile);
  try {
    await store.handle.withWriteTransaction(db => {
      db.prepare("INSERT INTO meta(key, value) VALUES ('migration', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ state: 'done', startedAt: new Date().toISOString() }));
    });
  } finally {
    store.close();
  }

  const savedHome = process.env.AGENT_USAGE_DOCK_HOME;
  process.env.AGENT_USAGE_DOCK_HOME = dir;
  const rt = new UsageRuntime({ workerPath });
  try {
    const cfg = normalizeConfig({
      antigravityEnabled: false,
      dshEnabled: false,
      claudeEnabled: false,
      codexEnabled: false,
      opencodeEnabled: false,
      cursorSyncEnabled: false,
    });
    await rt.load();
    await rt.refresh(cfg);
    const second = await rt.refresh(cfg);
    assert.equal(second.unchanged, true);
    assert.equal('data' in second, false);
    const wireBytes = Buffer.byteLength(JSON.stringify(second), 'utf8');
    assert.ok(wireBytes <= 2048, `real unchanged reply was ${wireBytes} bytes (expected <= 2048)`);
  } finally {
    rt.dispose();
    if (savedHome === undefined) delete process.env.AGENT_USAGE_DOCK_HOME; else process.env.AGENT_USAGE_DOCK_HOME = savedHome;
  }
});

test('manual initial load is allowed after held OOM and spawns at the 1.5x retry heap', async () => {
  let clock = 1_000_000;
  const spawned: FakeWorker[] = [];
  const rt = new UsageRuntime({
    now: () => clock,
    stallTimeoutMs: 0,
    createWorker: (_path, limits) => {
      const w = new FakeWorker(limits);
      spawned.push(w);
      return w as unknown as Worker;
    },
  });
  const oomErr = Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });
  for (let i = 0; i < 3; i++) {
    const p = rt.load();
    spawned[i].emit('error', oomErr);
    await assert.rejects(p, /out of memory|Refresh Now retries once/i);
    clock += 3_600_000;
  }
  assert.equal(rt.containmentState.state, 'held');
  await assert.rejects(() => rt.load(), /Refresh Now retries once/);
  assert.equal(spawned.length, 3);

  const manual = rt.load({ manual: true });
  assert.equal(spawned.length, 4);
  assert.equal(spawned[3].limits.maxOldGenerationSizeMb, manualRetryHeapMb(MIN_WORKER_HEAP_MB));
  const reqId = spawned[3].posted[0].id;
  spawned[3].emit('message', { id: reqId, reply: { data: { days: {}, sessions: {}, files: {}, legacyHistory: false }, recordCount: 1 } });
  const reply = await manual;
  assert.ok('data' in reply);
  assert.equal(rt.containmentState.state, 'ok');
  rt.dispose();
});
