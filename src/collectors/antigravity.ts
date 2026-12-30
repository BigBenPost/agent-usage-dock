import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { ANTIGRAVITY_BRAIN_ROOT, ANTIGRAVITY_CONVERSATIONS_ROOT, ANTIGRAVITY_DB_PATH } from '../paths';
import { isUsageRecord } from '../reconcile';
import { SOURCE_LABELS, UsageRecord } from '../types';
import { dayOfMs, describe, entryKind, FileState, isCallbackError, isGone, LineScanOptions, markCallbackError, MAX_SKIPPED_SAMPLES, num, readNewLines, realFirst, safeModel, skippedProblem, skippedSamples, timestampMs, utcDay } from './lines';
import { SqliteSession } from './sqlite';
import { isStoreAccessError } from '../db';
import { isCount } from '../validation';

export interface AntigravityMeta {
  title?: string;
  project?: string;
  lastModifiedMs: number;
}

const PARSER_VERSION = 4;
const FULL_PASS_MS = 10 * 60_000;
const FULL_PASS_JITTER = 0.2;

/**
 * How long a conversation database goes between full passes. Each file gets a fixed extra 0 to 20 percent, derived from its
 * path, so databases that were first read together do not all expire in the same poll.
 */
export function fullPassInterval(file: string): number {
  const fraction = createHash('sha1').update(file).digest().readUInt32BE(0) / 2 ** 32;
  return FULL_PASS_MS * (1 + FULL_PASS_JITTER * fraction);
}

const metadataCache = new Map<string, { key: string; time: number; map: Map<string, AntigravityMeta> }>();
const nonEmpty = (value: unknown): string | undefined => {
  const text = String(value ?? '');
  return text.trim() ? text : undefined;
};

/**
 * Loads conversation metadata (title, project directory, last modified time) from Google Antigravity's
 * conversation_summaries.db via `node:sqlite`. The result is kept in
 * memory per file revision, so an unchanged database is not queried again. Treat the returned map as read-only.
 */
export async function loadConversationMetadata(dbPath = ANTIGRAVITY_DB_PATH, session?: SqliteSession): Promise<Map<string, AntigravityMeta>> {
  try {
    const revision = await databaseRevision(dbPath).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
    if (!revision) return new Map();
    const cached = metadataCache.get(dbPath);
    if (cached?.key === revision.key) return cached.map;
    const sql = 'SELECT conversation_id, title, workspace_uris, last_modified_time FROM conversation_summaries';
    let rows;
    if (session) rows = await session.rows(dbPath, sql);
    else {
      const own = new SqliteSession();
      try { rows = await own.rows(dbPath, sql); } finally { await own.close(); }
    }
    const map = new Map<string, AntigravityMeta>();
    for (const row of rows) {
      const id = String(row.conversation_id), uris = String(row.workspace_uris ?? '[]'), lastMod = String(row.last_modified_time ?? '');
      let project: string | undefined;
      try {
        const parsed = JSON.parse(uris);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const rawUri = String(parsed[0]).replace(/^file:\/\//, '');
          let decoded = rawUri;
          try { decoded = decodeURIComponent(rawUri); } catch { /* keep raw if malformed percent escape */ }
          project = nonEmpty(path.basename(decoded));
        }
      } catch {
        // invalid JSON in workspace_uris
      }
      map.set(id, { title: nonEmpty(row.title), project, lastModifiedMs: Date.parse(lastMod) || 0 });
    }
    metadataCache.set(dbPath, { key: revision.key, time: revision.time, map });
    return map;
  } catch {
    throw new Error('Cannot read conversation metadata: ' + dbPath);
  }
}

/**
 * Normalizes an Antigravity model name to a clean identifier matching pricing patterns.
 */
export function normalizeAntigravityModel(raw: string): string {
  const lower = raw.toLowerCase().trim();
  if (lower === 'unknown-model') return 'unknown-model';
  const clean = lower.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, '-');
  const model = /^(sonnet|opus|haiku)-/.test(clean) ? 'claude-' + clean : clean;
  return safeModel(model);

}

/**
 * Maps Antigravity's protobuf model enum to model name.
 */
export function modelFromEnum(id: number): string {
  switch (id) {
    case 1026:
      return 'claude-opus-4.6';
    case 1035:
      return 'claude-sonnet-4.6';
    case 1318:
    case 1319:
      return 'gemini-3.8-flash';
    case 1400:
      return 'claude-opus-5-5-low';
    case 1401:
      return 'claude-opus-5-5-medium';
    case 1402:
      return 'claude-opus-5-5-high';
    case 1403:
      return 'claude-sonnet-5-5-low';
    case 1404:
      return 'claude-sonnet-5-5-medium';
    case 1437:
      return 'gemini-4-carbon-medium';
    case 1438:
      return 'gemini-4-carbon-low';
    case 1525:
      return 'gemini-4-hydrogen';
    case 1526:
      return 'gemini-4-hydrogen-medium';
    case 1528:
      return 'gemini-4-hydrogen-xhigh';
    case 1530:
      return 'gemini-4-hydrogen-tiered-high';
    case 1532:
      return 'gemini-4-neon-high';
    case 1533:
      return 'gemini-4-neon-medium';
    case 1534:
      return 'gemini-4-neon-low';
    case 1535:
      return 'gemini-4-neon-xhigh';
    case 1556:
      return 'gemini-helium-high';
    case 1557:
      return 'gemini-helium-medium';
    case 1558:
      return 'gemini-helium-low';
    case 1559:
      return 'gemini-helium-xhigh';
    default:
      return 'unknown-model';
  }
}

/**
 * Decodes a `parent_references.data` protobuf payload, tolerating 64-bit sentinel varints
 * such as uint64(-1) that Antigravity writes when a reference carries no fork step index.
 */
export function parseParentReference(buf: Uint8Array): { parentConversationId?: string; forkStep?: number } {
  let pos = 0;
  let parentConversationId: string | undefined;
  let forkStep: number | undefined;
  const varintBig = (): bigint | undefined => {
    let n = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (pos >= buf.length) return undefined;
      const byte = buf[pos++];
      n |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return n;
      shift += 7n;
    }
    return undefined;
  };
  while (pos < buf.length) {
    const key = varintBig();
    if (key === undefined) return {};
    const fieldNum = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (fieldNum < 1) return {};
    if (wire === 0) {
      const value = varintBig();
      if (value === undefined) return {};
      if (fieldNum === 2 && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        forkStep = Number(value);
      }
    } else if (wire === 2) {
      const length = varintBig();
      if (length === undefined || length > BigInt(buf.length - pos)) return {};
      const len = Number(length);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (fieldNum === 6) {
        const decoded = Buffer.from(slice).toString('utf8').trim();
        if (decoded) parentConversationId = decoded;
      }
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
      if (pos > buf.length) return {};
    } else {
      return {};
    }
  }
  return { parentConversationId, forkStep };
}

async function readConversationForkCutoff(dbPath: string, cid: string, session: SqliteSession): Promise<number> {
  const hasTable = await session.rows(dbPath, "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'parent_references'");
  if (!hasTable.length) return -1;
  const rows = await session.rows(dbPath, 'SELECT hex(data) AS data FROM parent_references');
  let cutoff = -1;
  for (const row of rows) {
    const hex = typeof row.data === 'string' ? row.data : '';
    if (!hex) continue;
    const { parentConversationId, forkStep } = parseParentReference(Buffer.from(hex, 'hex'));
    if (parentConversationId && parentConversationId !== cid && forkStep !== undefined && forkStep > cutoff) {
      cutoff = forkStep;
    }
  }
  return cutoff;
}

/**
 * Decodes protobuf wire fields from a byte buffer.
 */
export function decodeProtoFields(buf: Uint8Array): { fieldNum: number; val: unknown }[] {
  let pos = 0;
  const fields: { fieldNum: number; val: unknown }[] = [];
  const varint = (): number => {
    let n = 0, scale = 1;
    for (let i = 0; i < 8; i++) {
      if (pos >= buf.length) throw new Error('Truncated protobuf varint');
      const byte = buf[pos++]; n += (byte & 127) * scale;
      if (!Number.isSafeInteger(n)) throw new Error('Protobuf integer exceeds safe range');
      if (!(byte & 128)) return n;
      scale *= 128;
    }
    throw new Error('Invalid protobuf varint');
  };
  while (pos < buf.length) {
    const key = varint(), fieldNum = Math.floor(key / 8), wire = key % 8;
    if (fieldNum < 1) throw new Error('Invalid protobuf field');
    if (wire === 0) fields.push({ fieldNum, val: varint() });
    else if (wire === 2) {
      const length = varint();
      if (length > buf.length - pos) throw new Error('Truncated protobuf field');
      fields.push({ fieldNum, val: buf.subarray(pos, pos + length) }); pos += length;
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
      if (pos > buf.length) throw new Error('Truncated protobuf fixed field');
    } else throw new Error('Unsupported protobuf wire type');
  }
  return fields;

}

/**
 * Parses one JSON line from transcript.jsonl.
 * Returns a UsageRecord if the step contains token counts.
 */
export function parseAntigravityLine(
  line: string,
  conversationId: string,
  meta?: AntigravityMeta,
  detectedModel?: string,
): UsageRecord | undefined {
  if (!line.includes('"input_tokens"') && !line.includes('"output_tokens"') && !line.includes('"cache_read_tokens"')) {
    return undefined;
  }
  let entry: any;
  try {
    entry = JSON.parse(line);
  } catch {
    throw new Error('Malformed Antigravity usage line');
  }
  if (!entry || typeof entry !== 'object') return undefined;
  const counts = [entry.input_tokens, entry.output_tokens, entry.cache_read_tokens].filter(value => value != null);
  if (!counts.length) return undefined;
  if (!counts.every(isCount)) throw new Error('Invalid Antigravity token count');
  const inTok = num(entry.input_tokens);
  const outTok = num(entry.output_tokens);
  const cacheReadTok = num(entry.cache_read_tokens);
  const day = utcDay(entry.created_at);
  if (!day || !isCount(entry.step_index)) throw new Error('Missing Antigravity usage timestamp or step index');
  const stepIndex = String(entry.step_index);
  const id = `antigravity:${conversationId}:${stepIndex}`;
  const model = normalizeAntigravityModel(typeof entry.model === 'string' ? entry.model : detectedModel ?? 'unknown-model');

  return {
    id,
    evidence: { kind: 'transcript', revision: 0, parserVersion: PARSER_VERSION, rawModel: typeof entry.model === 'string' ? entry.model : detectedModel },
    source: 'antigravity',
    day,
    model,
    tokens: {
      input: inTok,
      cacheRead: cacheReadTok,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: outTok,
    },
    session: conversationId,
    title: meta?.title,
    project: meta?.project,
    ts: timestampMs(entry.created_at),
  };
}

/**
 * Parses protobuf metadata from a conversation DB step record.
 */
export function parseDbStepMetadata(
  metaBuf: Uint8Array,
  cid: string,
  idx: number,
  meta?: AntigravityMeta,
): UsageRecord | undefined {
  const top = decodeProtoFields(metaBuf);
  const f1 = top.find((f) => f.fieldNum === 1);
  const f9 = top.find((f) => f.fieldNum === 9);
  if (!f9 || !(f9.val instanceof Uint8Array)) return undefined;

  const f9Fields = decodeProtoFields(f9.val);
  const counts = [2, 3, 5].map(field => f9Fields.find(f => f.fieldNum === field)?.val);
  if (counts.every(value => value === undefined)) return undefined;
  if (counts.some(value => value !== undefined && !isCount(value))) throw new Error('Invalid Antigravity database token count');
  const [inTok, outTok, cacheTok] = counts.map(num);

  const tsSec = f1?.val instanceof Uint8Array ? decodeProtoFields(f1.val).find((f) => f.fieldNum === 1)?.val : undefined;
  if (!tsSec || typeof tsSec !== 'number') {
    if ([inTok, outTok, cacheTok].every(count => count === 0)) return undefined;
    throw new Error('Antigravity database step has token counts but no time');
  }

  const modelEnum = Number(f9Fields.find((f) => f.fieldNum === 1)?.val || 0);
  let model = modelFromEnum(modelEnum);

  const tsMs = tsSec * 1000;
  const day = dayOfMs(tsMs);
  if (!day) throw new Error('Antigravity database step has an out-of-range timestamp');

  return {
    id: `antigravity:${cid}:${idx}`,
    evidence: { kind: 'database', revision: 0, parserVersion: PARSER_VERSION, rawModel: `enum:${modelEnum}` },
    source: 'antigravity',
    day,
    model,
    tokens: {
      input: inTok,
      cacheRead: cacheTok,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: outTok,
    },
    session: cid,
    title: meta?.title,
    project: meta?.project,
    ts: tsMs,
  };
}

/**
 * Lists all transcript.jsonl files under the Antigravity brain directory. A conversation folder may be a symlink; one that
 * points nowhere counts as gone, and any other failure is added to `problems`.
 */
export async function listAntigravityTranscripts(brainRoot = ANTIGRAVITY_BRAIN_ROOT, problems: string[] = []): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(brainRoot, { withFileTypes: true });
  } catch (err) {
    if (!isGone(err)) problems.push(`cannot list ${brainRoot}: ${describe(err)}`);
    return out;
  }
  const listed = new Set<string>();
  const brain = await fs.realpath(brainRoot).catch(() => brainRoot);
  for (const entry of realFirst(entries)) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const transcriptPath = path.join(brainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (!(await fs.stat(transcriptPath)).isFile()) continue;
      const real = entry.isSymbolicLink() ? await fs.realpath(transcriptPath) : path.join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (listed.has(real)) continue;
      listed.add(real);
      out.push(transcriptPath);
    } catch (err) {
      // ENOTDIR: the entry is a link to a plain file, not a conversation folder.
      if (!isGone(err) && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') problems.push(`cannot read ${transcriptPath}: ${describe(err)}`);
    }
  }
  return out;
}

/**
 * Lists all SQLite conversation database files under the conversations directory, following symlinked files.
 */
export async function listAntigravityConversationDbs(conversationsRoot = ANTIGRAVITY_CONVERSATIONS_ROOT, problems: string[] = []): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(conversationsRoot, { withFileTypes: true });
  } catch (err) {
    if (!isGone(err)) problems.push(`cannot list ${conversationsRoot}: ${describe(err)}`);
    return out;
  }
  const listed = new Set<string>();
  const root = await fs.realpath(conversationsRoot).catch(() => conversationsRoot);
  for (const e of realFirst(entries)) {
    if (!e.name.endsWith('.db') || e.name.includes('-wal') || e.name.includes('-shm')) continue;
    if (await entryKind(conversationsRoot, e, problems) !== 'file') continue;
    const real = e.isSymbolicLink() ? await fs.realpath(path.join(conversationsRoot, e.name)).catch(() => undefined) : path.join(root, e.name);
    if (!real || listed.has(real)) continue;
    listed.add(real);
    out.push(path.join(conversationsRoot, e.name));
  }
  return out;
}

interface IdentityIndex {
  byPath: Map<string, [string, FileState]>;
  byIdentity: Map<string, [string, FileState]>;
}

function buildIdentityIndex(known: Record<string, FileState>): IdentityIndex {
  const byPath = new Map<string, [string, FileState]>();
  const byIdentity = new Map<string, [string, FileState]>();
  for (const [name, state] of Object.entries(known)) {
    if (!byPath.has(name)) byPath.set(name, [name, state]);
    if (state.identity && !byIdentity.has(state.identity)) byIdentity.set(state.identity, [name, state]);
  }
  return { byPath, byIdentity };
}

/** A moved log keeps its stored session; a symlink's spelling is never its initial identity. */
async function conversationIdentity(file: string, index: IdentityIndex, database: boolean): Promise<string> {
  const stat = await fs.stat(file, { bigint: true });
  const identity = stat.ino === 0n ? undefined : `${stat.dev}:${stat.ino}`;
  const prior = index.byPath.get(file) ?? (identity ? index.byIdentity.get(identity) : undefined);
  if (prior?.[1].session) return prior[1].session;
  const real = await fs.realpath(file);
  const original = prior?.[0] ?? real;
  return database ? path.basename(original, '.db') : path.basename(path.dirname(path.dirname(path.dirname(original))));
}

export interface ConversationDbRead {
  records: UsageRecord[];
  /** Steps that could not be decoded; `offset` is the step index. */
  skipped: { offset: number; reason: string }[];
  /** Highest step index that produced a record or was skipped, or `after` when there was none. */
  last: number;
  /** Highest step index inherited from another parent conversation when this DB is a fork. */
  inheritedThrough?: number;
}

/**
 * Reads usage records from a conversation SQLite database. Outside strict mode a step that cannot be decoded is skipped and
 * listed in the result; in strict mode it fails the read.
 */
export async function readConversationDbRecords(
  dbPath: string,
  metaMap: Map<string, AntigravityMeta>,
  after = -1,
  options: { session?: SqliteSession; strict?: boolean; conversationId?: string } = {},
): Promise<ConversationDbRead> {
  const records: UsageRecord[] = [];
  const skipped: ConversationDbRead['skipped'] = [];
  const cid = options.conversationId ?? path.basename(await fs.realpath(dbPath), '.db');
  const meta = metaMap.get(cid);
  const own = options.session ? undefined : new SqliteSession();
  const session = options.session ?? own!;
  try {
    const revision = await databaseRevision(dbPath);
    const inheritedThrough = await readConversationForkCutoff(dbPath, cid, session);
    let cursor = Math.max(after, inheritedThrough);
    let last = cursor;
    for (;;) {
      const rows = await session.rows(dbPath, 'SELECT idx, hex(metadata) AS metadata FROM steps WHERE step_type = 15 AND idx > ' + cursor + ' ORDER BY idx LIMIT 256');
      for (const r of rows) {
        const idx = Number(r.idx);
        if (!Number.isSafeInteger(idx) || idx <= cursor) throw new Error('Invalid database step index');
        cursor = idx;
        try {
          const rec = parseDbStepMetadata(Buffer.from(String(r.metadata), 'hex'), cid, idx, meta);
          if (rec) {
            rec.evidence = { ...rec.evidence!, revision: revision.time };
            if (!isUsageRecord(rec, rec.id)) throw new Error('Invalid usage record');
            records.push(rec);
            last = idx;
          }
        } catch (err) {
          if (options.strict) throw err;
          skipped.push({ offset: idx, reason: (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim().slice(0, 160) || 'unreadable' });
          last = idx;
        }
      }
      if (rows.length < 256) break;
    }
    return inheritedThrough >= 0 ? { records, skipped, last, inheritedThrough } : { records, skipped, last };
  } finally {
    await own?.close();
  }
}

/**
 * Incrementally scans Antigravity transcripts and conversation DBs into file states, emitting records. Lines and steps that
 * cannot be read are skipped, recorded in the file's state and added to `problems` on every scan while the state carries them.
 */
export async function scanAntigravity(
  brainRoot: string,
  dbPath: string,
  files: Record<string, FileState>,
  emit: (rec: UsageRecord) => void,
  problems: string[] = [],
  conversationsRoot?: string,
  options: LineScanOptions & {
    identityFiles?: Record<string, FileState>;
    onMetadata?: (map: Map<string, AntigravityMeta>, updatedAt: number) => void;
    onForkCutoff?: (session: string, inheritedThrough: number) => void;
    onUnitComplete?: () => Promise<void> | void;
  } = {},
): Promise<number> {
  const resolvedConvRoot = conversationsRoot ?? path.join(path.dirname(brainRoot), 'conversations');
  const label = SOURCE_LABELS.antigravity;
  const listing = problems.length;
  const transcripts = await listAntigravityTranscripts(brainRoot, problems);
  const conversationDbs = await listAntigravityConversationDbs(resolvedConvRoot, problems);
  const identities = { ...options.identityFiles, ...files };
  const identityIndex = buildIdentityIndex(identities);
  const session = new SqliteSession(options.signal);
  try {
    const metaMap = await loadConversationMetadata(dbPath, session).catch(err => { problems.push(String(err)); return new Map<string, AntigravityMeta>(); });
    const metadata = metadataCache.get(dbPath);
    if (metadata?.map === metaMap) options.onMetadata?.(metaMap, metadata.time);
    let changed = 0;
    const live = new Set([...transcripts, ...conversationDbs]);
    // A folder that failed to list looks empty; its files are not gone, so their states stay.
    if (problems.length === listing) {
      for (const key of Object.keys(files)) if ((key.startsWith(brainRoot + path.sep) || key.startsWith(resolvedConvRoot + path.sep)) && !live.has(key)) { delete files[key]; changed++; }
    }

    // 1. Scan live/active transcript.jsonl files
    for (const file of transcripts) {
      options.signal?.throwIfAborted();
      try {
        const cid = await conversationIdentity(file, identityIndex, false);
        const meta = metaMap.get(cid);
        const state = await readNewLines(file, files[file], (line, s) => {
          if (line.includes('<USER_SETTINGS_CHANGE>') && line.includes('Model Selection')) {
            const match = /Model Selection\` from (?:None|.*?) to (.*?)\.\s+No need/i.exec(line)
              || /Model Selection\` from (?:None|.*?) to (.*?)\./i.exec(line);
            if (match) s.model = match[1].trim();
          }
          const rec = parseAntigravityLine(line, cid, meta, s.model);
          if (!rec) return;
          if (rec.model !== 'unknown-model') s.model = rec.model;
          rec.evidence = { ...rec.evidence!, revision: Math.max(s.mtimeMs, s.ctimeMs ?? 0) };
          if (!isUsageRecord(rec, rec.id)) throw new Error('Invalid usage record');
          emit(rec);
        }, options);
        state.session = cid;
        if (state !== files[file]) {
          files[file] = state;
          changed++;
        }
      } catch (err) {
        if (options.signal?.aborted || isStoreAccessError(err) || isCallbackError(err)) throw err;
        problems.push(`cannot read Antigravity transcript ${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
      const skipped = skippedProblem(label, file, files[file]?.skipped);
      if (skipped) problems.push(skipped);
      if (options.onUnitComplete) {
        try { await options.onUnitComplete(); }
        catch (err) { throw markCallbackError(err); }
      }
    }

    // 2. Scan historical and current conversation database files
    for (const dbFile of conversationDbs) {
      options.signal?.throwIfAborted();
      try {
        const st = await fs.stat(dbFile, { bigint: true });
        const dbIdentity = st.ino === 0n ? undefined : `${st.dev}:${st.ino}`;
        const cid = await conversationIdentity(dbFile, identityIndex, true);
        const revision = await databaseRevision(dbFile);
        const state = files[dbFile];
        const interval = fullPassInterval(dbFile);
        const sameIdent = !dbIdentity || !state?.identity || state.identity === dbIdentity;
        if (state && sameIdent && state.fingerprint === revision.key && (!options.strict || state.strictRead)) {
          const skipped = skippedProblem(label, dbFile, state.skipped, 'step');
          if (skipped) problems.push(skipped);
          continue; // Unchanged database file settled for this revision (C4)
        }

        // C6: a corrupt stored count above the sample cap must not be trusted for incremental arithmetic;
        // a full pass recounts the skipped steps exactly instead of inflating the count forever.
        const declaredSkipped = Number.isSafeInteger(state?.skipped?.count) ? state.skipped!.count! : 0;
        const full = options.strict || !sameIdent || !state?.fingerprint?.endsWith(`:${PARSER_VERSION}`) || !state.lastFullScan || Date.now() - state.lastFullScan > interval || declaredSkipped > MAX_SKIPPED_SAMPLES;
        const windowStart = full ? -1 : Math.max(-1, (state.dbCursor ?? 0) - 256);
        const { records, skipped, last, inheritedThrough } = await readConversationDbRecords(dbFile, metaMap, windowStart, { session, strict: options.strict, conversationId: cid });
        if (options.strict && (await databaseRevision(dbFile)).key !== revision.key) throw new Error('Conversation database changed during flush');
        if (inheritedThrough !== undefined) options.onForkCutoff?.(cid, inheritedThrough);
        for (const rec of records) emit(rec);
        const earlier = full ? [] : skippedSamples(state.skipped);
        const kept = earlier.filter(sample => sample.offset <= windowStart);
        const newUnique = skipped.filter(s => !kept.some(k => k.offset === s.offset));
        const priorTotal = windowStart < 0 ? 0 : declaredSkipped;
        const droppedEarlier = earlier.length - kept.length;
        const count = full || windowStart < 0 ? skipped.length : Math.max(kept.length + newUnique.length, priorTotal - droppedEarlier + newUnique.length);
        const next: FileState = {
          session: cid,
          ...(dbIdentity ? { identity: dbIdentity } : {}),
          size: Number(st.size),
          mtimeMs: revision.time,
          offset: Number(st.size),
          fingerprint: revision.key,
          strictRead: options.strict,
          dbCursor: full ? last : Math.max(state?.dbCursor ?? -1, last),
          lastFullScan: full ? Date.now() : state.lastFullScan,
        };
        if (count) next.skipped = { count, samples: [...kept, ...newUnique].slice(0, MAX_SKIPPED_SAMPLES) };
        files[dbFile] = next;
        changed++;
        const reported = skippedProblem(label, dbFile, next.skipped, 'step');
        if (reported) problems.push(reported);
      } catch (err) {
        if (options.signal?.aborted || isStoreAccessError(err) || isCallbackError(err)) throw err;
        problems.push(`cannot read Antigravity conversation DB ${dbFile}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (options.onUnitComplete) {
        try { await options.onUnitComplete(); }
        catch (err) { throw markCallbackError(err); }
      }
    }

    return changed;
  } finally {
    await session.close();
  }
}

async function databaseRevision(file: string): Promise<{ key: string; time: number }> {
  const db = await fs.stat(file, { bigint: true });
  const home = await fs.realpath(file).catch(() => file);
  const wal = await fs.stat(home + '-wal', { bigint: true }).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e; });
  return {
    key: [db.ino, db.size, db.mtimeMs, db.ctimeMs, wal?.ino, wal?.size, wal?.mtimeMs, wal?.ctimeMs, PARSER_VERSION].join(':'),
    time: Math.max(Number(db.mtimeMs), Number(db.ctimeMs), wal ? Number(wal.mtimeMs) : 0, wal ? Number(wal.ctimeMs) : 0),
  };
}
