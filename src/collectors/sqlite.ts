import { Worker } from 'worker_threads';

const QUERY_TIMEOUT_MS = 15_000;
const STREAM_BATCH_ROWS = 200;

type Rows = Record<string, unknown>[];

const WORKER_SOURCE = `
  const { parentPort } = require('worker_threads');
  const { DatabaseSync } = require('node:sqlite');
  const { toNamespacedPath } = require('node:path');
  const waiting = new Map();
  parentPort.on('message', async ({ id, file, sql, kind }) => {
    if (kind === 'ack') { const resume = waiting.get(id); if (resume) { waiting.delete(id); resume(); } return; }
    const reply = message => parentPort.postMessage({ id, ...message });
    try {
      const db = new DatabaseSync(process.platform === 'win32' ? toNamespacedPath(file) : file, { readOnly: true, timeout: 2000 });
      try {
        const stmt = db.prepare(sql);
        if (kind === 'stream') {
          let batch = [];
          for (const row of stmt.iterate()) {
            batch.push(row);
            if (batch.length >= ${STREAM_BATCH_ROWS}) {
              reply({ rows: batch, done: false });
              batch = [];
              await new Promise(resolve => waiting.set(id, resolve));
            }
          }
          reply({ rows: batch, done: true });
        } else {
          reply({ rows: stmt.all() });
        }
      } finally { db.close(); }
    } catch (e) { reply({ error: e.message, done: true }); }
  });
`;

interface PendingQuery {
  resolve: (rows: Rows) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingStream {
  onRows: (rows: Rows) => Promise<void> | void;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * SQLite work stays outside the extension host. A session owns one worker thread for a whole scan pass, started with the
 * first query. Every query has its own time limit; a query that overruns it, or a worker that dies, fails the pending
 * queries and the next query starts a fresh worker. Close the session when the pass ends.
 */
export class SqliteSession {
  private worker?: Worker;
  private readonly pending = new Map<number, PendingQuery>();
  private readonly streams = new Map<number, PendingStream>();
  private readonly terminating = new Set<Promise<unknown>>();
  private lastId = 0;
  private closed = false;
  private readonly abort = (): void => { void this.close(); };

  constructor(private readonly signal?: AbortSignal) {
    signal?.addEventListener('abort', this.abort, { once: true });
  }

  rows(file: string, sql: string): Promise<Rows> {
    if (this.signal?.aborted) return Promise.reject(this.signal.reason ?? new Error('SQLite query cancelled'));
    if (this.closed) return Promise.reject(new Error('SQLite session is closed'));
    const worker = this.worker ??= this.start();
    worker.ref();
    return new Promise((resolve, reject) => {
      const id = ++this.lastId;
      const timer = setTimeout(() => { void this.fail(new Error('SQLite query timed out')); }, QUERY_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, file, sql });
    });
  }

  /**
   * Runs one query and hands its rows over in batches while the worker keeps the statement open. The next batch is
   * requested only after `onRows` has finished, so a large unindexed scan never buffers all of its rows in memory.
   */
  stream(file: string, sql: string, onRows: (rows: Rows) => Promise<void> | void): Promise<void> {
    if (this.signal?.aborted) return Promise.reject(this.signal.reason ?? new Error('SQLite query cancelled'));
    if (this.closed) return Promise.reject(new Error('SQLite session is closed'));
    const worker = this.worker ??= this.start();
    worker.ref();
    return new Promise((resolve, reject) => {
      const id = ++this.lastId;
      const timer = setTimeout(() => { void this.fail(new Error('SQLite query timed out')); }, QUERY_TIMEOUT_MS);
      this.streams.set(id, { onRows, resolve, reject, timer });
      worker.postMessage({ id, file, sql, kind: 'stream' });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.signal?.removeEventListener('abort', this.abort);
    await this.fail(new Error('SQLite session is closed'));
    while (this.terminating.size > 0) {
      await Promise.allSettled([...this.terminating]);
    }
  }

  private start(): Worker {
    const worker = new Worker(WORKER_SOURCE, { eval: true });
    worker.on('message', (message: { id: number; rows?: Rows; done?: boolean; error?: string }) => {
      if (this.streams.has(message.id)) { this.onStreamMessage(worker, message); return; }
      const query = this.pending.get(message.id);
      if (!query || this.worker !== worker) return;
      this.pending.delete(message.id);
      clearTimeout(query.timer);
      if (message.error !== undefined) query.reject(new Error(message.error));
      else query.resolve(message.rows ?? []);
      if (!this.pending.size && !this.streams.size) worker.unref();
    });
    worker.on('error', error => { if (this.worker === worker) void this.fail(error); });
    worker.on('exit', code => { if (this.worker === worker) void this.fail(new Error('SQLite worker exited: ' + code)); });
    return worker;
  }

  private onStreamMessage(worker: Worker, message: { id: number; rows?: Rows; done?: boolean; error?: string }): void {
    const entry = this.streams.get(message.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    if (message.error !== undefined) {
      this.streams.delete(message.id);
      entry.reject(new Error(message.error));
      if (!this.pending.size && !this.streams.size) worker.unref();
      return;
    }
    const rows = message.rows ?? [];
    Promise.resolve()
      .then(() => (rows.length ? entry.onRows(rows) : undefined))
      .then(() => {
        if (!this.streams.has(message.id)) return;
        if (message.done) {
          this.streams.delete(message.id);
          entry.resolve();
          if (!this.pending.size && !this.streams.size) worker.unref();
          return;
        }
        entry.timer = setTimeout(() => { void this.fail(new Error('SQLite query timed out')); }, QUERY_TIMEOUT_MS);
        worker.postMessage({ id: message.id, kind: 'ack' });
      })
      .catch(err => {
        // A consumer error (e.g. a StoreBusy from the spill hook) aborts the whole session: the worker may be
        // waiting for this batch's acknowledgement and cannot be reused safely.
        if (this.streams.has(message.id)) void this.fail(err instanceof Error ? err : new Error(String(err)));
      });
  }

  private async fail(error: Error): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    for (const query of this.pending.values()) {
      clearTimeout(query.timer);
      query.reject(error);
    }
    this.pending.clear();
    for (const entry of this.streams.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.streams.clear();
    if (worker) {
      const done = worker.terminate().then(() => undefined, () => undefined).finally(() => {
        this.terminating.delete(done);
      });
      this.terminating.add(done);
      await done;
    }
  }
}

export async function sqliteRows(file: string, sql: string): Promise<Rows> {
  const session = new SqliteSession();
  try {
    return await session.rows(file, sql);
  } finally {
    await session.close();
  }
}
