import { randomUUID } from 'crypto';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import {
  APP_ID,
  APP_VERSION,
  BUSY_TIMEOUT_MS,
  CorruptDatabaseError,
  CREATE_RECORDS_TABLE_SQL,
  CutoverPendingError,
  DbHandle,
  ensureDeviceId,
  ensurePrivateDbFile,
  internRecord,
  isCompatibleSchemaVersion,
  isDeviceId,
  isPhysicalCorruptError,
  iterateRowsAsArrays,
  loadNodeSqlite,
  loadStoreData,
  MIN_COMPATIBLE_SCHEMA_VERSION,
  openDatabase,
  PAGE_SIZE,
  parseStoreMeta,
  readJournalHeaderBytes,
  readMetaMap,
  RECORD_COLUMNS,
  RECORD_SELECT_COLS,
  recordToRowParams,
  rowObjectToRecord,
  rowValuesToRecord,
  SCHEMA_VERSION,
  setMeta,
  sqliteOpenPath,
  sourcePrefixBounds,
  StoreChangedError,
  StringInterner,
  withReadSnapshot,
  type LoadedStore,
  type StoreMeta,
} from './db';
import { codexAliases } from './collectors/codex';
import { cursorDailyRecords, CursorMatcher, isCursorDailyId, orderCursorIncoming, shiftDay } from './cursorLedger';
import {
  addAccounting,
  aggregate,
  canonicalRecords,
  canonicalSourceRecords,
  consume,
  mergeLegacy,
  preferredMetadata,
  preferredRecord,
  pruneCoveredLegacy,
  sameAccounting,
  sameRecord,
  usageRecordProblem,
} from './reconcile';
import { parseStoreData, type ImportedDeviceRecord, type StoreData } from './store';
import { compareCodeUnits, isDay, isLegacy } from './validation';
import { isExportScope, type ExportScope } from './exportScope';
import { safeModel, type FileState } from './collectors/lines';
import { emptyBucket, TOKEN_KEYS, type DayRecord, type SessionRecord, type Source, type TokenBucket, type UsageRecord } from './types';
import { accountingKey } from './projection';
import { privateDirectory } from './privateFiles';

const EXPECTED_TABLES: Record<string, readonly string[]> = {
  records: RECORD_COLUMNS,
  files: ['path', 'seq', 'state'],
  meta: ['key', 'value'],
};

const UPSERT_RECORD_SQL = `INSERT INTO records(${RECORD_SELECT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  source = excluded.source, day = excluded.day, model = excluded.model, provider = excluded.provider,
  session = excluded.session, title = excluded.title, project = excluded.project, ts = excluded.ts,
  requests = excluded.requests, input = excluded.input, cache_read = excluded.cache_read,
  cache_write = excluded.cache_write, cache_write_1h = excluded.cache_write_1h, output = excluded.output,
  evidence = excluded.evidence`;

const UPDATE_RECORD_SQL = `UPDATE records SET
  source = ?, day = ?, model = ?, provider = ?, session = ?, title = ?, project = ?, ts = ?,
  requests = ?, input = ?, cache_read = ?, cache_write = ?, cache_write_1h = ?, output = ?, evidence = ?
WHERE id = ?`;

/** Initializes a brand-new working normalized v5 (`1_006_000`) database schema. Must run before WAL and before any rows exist. */
export function initWorkingSchema(db: DatabaseSyncType, options: { epoch?: string; migration?: StoreMeta['migration']; migratedFrom?: string } = {}): void {
  const existingTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  if (existingTables.length === 0) {
    db.exec(`PRAGMA page_size = ${PAGE_SIZE}`);
  }
  db.exec(`PRAGMA application_id = ${APP_ID}`);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  db.exec(CREATE_RECORDS_TABLE_SQL);
  db.exec('CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL) WITHOUT ROWID');
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
  setMeta(db, 'role', 'working');
  setMeta(db, 'app_version', APP_VERSION);
  setMeta(db, 'epoch', options.epoch ?? randomUUID());
  setMeta(db, 'records_rev', 0);
  setMeta(db, 'snapshot_rev', -1);
  setMeta(db, 'files_seq', 0);
  if (options.migration) setMeta(db, 'migration', options.migration);
  if (options.migratedFrom) setMeta(db, 'migratedFrom', options.migratedFrom);
  setMeta(db, 'last_writer', { host: os.hostname(), pid: process.pid, at: new Date().toISOString() });
  ensureDeviceId(db);
}

export type ValidationResult =
  | { valid: true; meta: StoreMeta; recordCount: number; dayCount: number; sessionCount: number; fileCount: number }
  | { valid: false; reason: string; physical?: boolean };

export type ValidatedStoreData =
  | { valid: true; meta: StoreMeta; recordCount: number; data: StoreData }
  | { valid: false; reason: string; physical?: boolean };

type StoreStmtCache = {
  prepare: DatabaseSyncType['prepare'];
  selectRecord: ReturnType<DatabaseSyncType['prepare']>;
  upsertRecord: ReturnType<DatabaseSyncType['prepare']>;
  deleteRecord: ReturnType<DatabaseSyncType['prepare']>;
  updateRecord: ReturnType<DatabaseSyncType['prepare']>;
  hasCodexCount: ReturnType<DatabaseSyncType['prepare']>;
  selectFile: ReturnType<DatabaseSyncType['prepare']>;
  updateFile: ReturnType<DatabaseSyncType['prepare']>;
  insertFile: ReturnType<DatabaseSyncType['prepare']>;
  deleteFile: ReturnType<DatabaseSyncType['prepare']>;
  selectFilesSeq: ReturnType<DatabaseSyncType['prepare']>;
};
const storeStmtCache = new WeakMap<DatabaseSyncType, StoreStmtCache>();

function storeStmts(db: DatabaseSyncType): StoreStmtCache {
  let cached = storeStmtCache.get(db);
  if (!cached || cached.prepare !== db.prepare) {
    cached = {
      prepare: db.prepare,
      selectRecord: db.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records WHERE id = ?`),
      upsertRecord: db.prepare(UPSERT_RECORD_SQL),
      deleteRecord: db.prepare('DELETE FROM records WHERE id = ?'),
      updateRecord: db.prepare(UPDATE_RECORD_SQL),
      hasCodexCount: db.prepare("SELECT 1 AS hit FROM records WHERE id >= 'codex:count:' AND id < 'codex:count;' LIMIT 1"),
      selectFile: db.prepare('SELECT seq, state FROM files WHERE path = ?'),
      updateFile: db.prepare('UPDATE files SET state = ? WHERE path = ?'),
      insertFile: db.prepare('INSERT INTO files(path, seq, state) VALUES (?, ?, ?)'),
      deleteFile: db.prepare('DELETE FROM files WHERE path = ?'),
      selectFilesSeq: db.prepare("SELECT value FROM meta WHERE key = 'files_seq'"),
    };
    storeStmtCache.set(db, cached);
  }
  return cached;
}

/** Inserts or replaces one normalized usage record row directly (useful in migrations and tests). */
export function insertRecordRow(db: DatabaseSyncType, rec: UsageRecord): void {
  storeStmts(db).upsertRecord.run(...recordToRowParams(rec));
}

export function deleteRecordRow(db: DatabaseSyncType, id: string): void {
  storeStmts(db).deleteRecord.run(id);
}

export function updateRecordRow(db: DatabaseSyncType, rec: UsageRecord): void {
  const params = recordToRowParams(rec);
  storeStmts(db).updateRecord.run(...params.slice(1), params[0]);
}

export function hasCodexCountRows(db: DatabaseSyncType): boolean {
  return storeStmts(db).hasCodexCount.get() !== undefined;
}

/** Checks DSH call identity conflicts via the PK range and returns any non-self alias IDs to exclude. */
function scanDshAliases(db: DatabaseSyncType): { ok: true; excluded: Set<string> } | { ok: false; reason: string } {
  const [lo, hi] = sourcePrefixBounds('dsh');
  const excluded = new Set<string>();
  let dshSession: string | undefined;
  let dshAliases = new Map<string, string>();
  const stmt = db.prepare('SELECT id, session, evidence FROM records WHERE id >= ? AND id < ? AND evidence IS NOT NULL ORDER BY id');
  for (const row of stmt.iterate(lo, hi)) {
    const id = String(row.id);
    if (typeof row.evidence !== 'string') return { ok: false, reason: `record ${id}: evidence is not text` };
    let evidence: UsageRecord['evidence'];
    try { evidence = JSON.parse(row.evidence) as UsageRecord['evidence']; }
    catch { return { ok: false, reason: `record ${id}: contains invalid evidence JSON` }; }
    const call = evidence?.dshCall;
    if (!call || !Array.isArray(call.sequences)) continue;
    const session = typeof row.session === 'string' ? row.session : undefined;
    if (session !== dshSession) {
      dshSession = session;
      dshAliases = new Map();
    }
    for (const seq of call.sequences) {
      const aliasId = 'dsh:' + session + ':' + seq;
      const prior = dshAliases.get(aliasId);
      if (prior && prior !== id) {
        return { ok: false, reason: `Conflicting DSH call identity evidence: ${prior}, ${id}` };
      }
      dshAliases.set(aliasId, id);
      if (aliasId !== id) excluded.add(aliasId);
    }
  }
  return { ok: true, excluded };
}

type HeaderValidation = { valid: true; meta: StoreMeta } | { valid: false; reason: string; physical?: boolean };

function validateHeaderAndMeta(db: DatabaseSyncType): HeaderValidation {
  const appId = Number((db.prepare('PRAGMA application_id').get() as { application_id?: unknown } | undefined)?.application_id ?? 0);
  if (appId !== APP_ID) return { valid: false, reason: `unexpected application_id (${appId})` };
  const userVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
  if (!isCompatibleSchemaVersion(userVersion)) return { valid: false, reason: `unexpected user_version (${userVersion}, expected ${MIN_COMPATIBLE_SCHEMA_VERSION}..${SCHEMA_VERSION})` };

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
    .map(r => String(r.name)).sort();
  const expectedNames = Object.keys(EXPECTED_TABLES).sort();
  if (tables.length !== expectedNames.length || tables.some((name, i) => name !== expectedNames[i])) {
    return { valid: false, reason: `unexpected table set: ${tables.join(', ')}` };
  }
  for (const [table, expectedCols] of Object.entries(EXPECTED_TABLES)) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => String(r.name));
    if (cols.length !== expectedCols.length || cols.some((col, i) => col !== expectedCols[i])) {
      return { valid: false, reason: `unexpected columns on table ${table}: ${cols.join(', ')}` };
    }
  }

  const qc = db.prepare('PRAGMA quick_check').all();
  if (qc.length !== 1 || String(Object.values(qc[0])[0]) !== 'ok') {
    return { valid: false, reason: `quick_check failed: ${JSON.stringify(qc.slice(0, 3))}`, physical: true };
  }

  const metaMap = readMetaMap(db);
  const rawRole = metaMap.get('role');
  let role: unknown;
  try { role = rawRole !== undefined ? JSON.parse(rawRole) : undefined; } catch { role = rawRole; }
  if (role !== 'working') return { valid: false, reason: `invalid meta.role (${String(role)})` };

  const rawEpoch = metaMap.get('epoch');
  if (rawEpoch === undefined) return { valid: false, reason: 'missing meta.epoch' };
  try { if (typeof JSON.parse(rawEpoch) !== 'string' || !JSON.parse(rawEpoch)) return { valid: false, reason: 'invalid meta.epoch' }; }
  catch { return { valid: false, reason: 'invalid meta.epoch JSON' }; }

  const rawRev = metaMap.get('records_rev');
  if (rawRev !== undefined) {
    try {
      const rev = JSON.parse(rawRev);
      if (!Number.isSafeInteger(rev) || rev < 0) return { valid: false, reason: 'invalid meta.records_rev' };
    } catch { return { valid: false, reason: 'invalid meta.records_rev JSON' }; }
  }
  const rawLegacy = metaMap.get('legacy');
  if (rawLegacy !== undefined) {
    try { if (!isLegacy(JSON.parse(rawLegacy))) return { valid: false, reason: 'invalid meta.legacy' }; }
    catch { return { valid: false, reason: 'invalid meta.legacy JSON' }; }
  }
  const rawHidden = metaMap.get('hiddenSessions');
  if (rawHidden !== undefined) {
    try {
      const hidden = JSON.parse(rawHidden);
      if (!Array.isArray(hidden) || !hidden.every(x => typeof x === 'string')) return { valid: false, reason: 'invalid meta.hiddenSessions' };
    } catch { return { valid: false, reason: 'invalid meta.hiddenSessions JSON' }; }
  }
  const rawFirstDay = metaMap.get('firstDay');
  if (rawFirstDay !== undefined) {
    try {
      const fd = JSON.parse(rawFirstDay);
      if (typeof fd !== 'string' || !isDay(fd)) return { valid: false, reason: 'invalid meta.firstDay' };
    } catch { return { valid: false, reason: 'invalid meta.firstDay JSON' }; }
  }
  const rawExportScope = metaMap.get('export_scope');
  if (rawExportScope !== undefined) {
    try {
      if (!isExportScope(JSON.parse(rawExportScope))) return { valid: false, reason: 'invalid meta.export_scope' };
    } catch { return { valid: false, reason: 'invalid meta.export_scope JSON' }; }
  }
  return { valid: true, meta: parseStoreMeta(metaMap) };
}

/**
 * Streaming §4.7.1 validation: schema identity, exact columns, quick_check, meta validators,
 * streaming JSON & D9 ID validation across all rows, files.seq uniqueness, and scoped
 * `codex:` / `dsh:` checks. Never holds the full record set in memory.
 */
export function validateStore(db: DatabaseSyncType): ValidationResult {
  try {
    return withReadSnapshot(db, () => {
      const header = validateHeaderAndMeta(db);
      if (!header.valid) return header;
      const meta = header.meta;

      const dshCheck = scanDshAliases(db);
      if (!dshCheck.ok) return { valid: false, reason: dshCheck.reason };

      const days = new Set<string>();
      const sessionKeys = new Set<string>();
      const buckets = new Map<string, TokenBucket>();
      let recordCount = 0;
      // Sequential rowid scan avoids random PK bookmark lookups or temp B-tree sorting on 300k+ rows.
      const recStmt = db.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records`);
      for (const vals of iterateRowsAsArrays(recStmt)) {
        const id = typeof vals[0] === 'string' ? vals[0] : String(vals[0] ?? '');
        const decoded = rowValuesToRecord(vals);
        if (!decoded.ok) return { valid: false, reason: `record ${id} ${decoded.reason}` };
        const rec = decoded.record;
        const problem = usageRecordProblem(rec, id);
        if (problem) return { valid: false, reason: `record ${id}: ${problem}` };
        const bucketKey = `${rec.day}\0${rec.source}\0${accountingKey(rec)}`;
        let bucket = buckets.get(bucketKey);
        if (!bucket) { bucket = emptyBucket(); buckets.set(bucketKey, bucket); }
        const requests = rec.requests ?? 1;
        if (bucket.requests > Number.MAX_SAFE_INTEGER - requests) return { valid: false, reason: `record ${id}: accounting total exceeds safe integer range` };
        bucket.requests += requests;
        for (const key of TOKEN_KEYS) {
          if (bucket[key] > Number.MAX_SAFE_INTEGER - rec.tokens[key]) return { valid: false, reason: `record ${id}: accounting total exceeds safe integer range` };
          bucket[key] += rec.tokens[key];
        }
        days.add(rec.day);
        if (rec.session !== undefined && rec.session !== '') sessionKeys.add(`${rec.source}:${rec.session}`);
        recordCount++;
      }

      const seenSeq = new Set<number>();
      let fileCount = 0;
      for (const row of db.prepare('SELECT path, seq, state FROM files ORDER BY seq').iterate()) {
        const filePath = String(row.path);
        const seq = Number(row.seq);
        if (!Number.isSafeInteger(seq) || seenSeq.has(seq)) return { valid: false, reason: `duplicate or invalid files.seq for ${filePath}` };
        seenSeq.add(seq);
        let state: unknown;
        try { state = JSON.parse(String(row.state)); }
        catch { return { valid: false, reason: `file state for ${filePath} contains invalid JSON` }; }
        if (!state || typeof state !== 'object' || Array.isArray(state)) {
          return { valid: false, reason: `file state for ${filePath} is not an object` };
        }
        fileCount++;
      }

      const legacy = meta.legacy;
      if (legacy) for (const day of Object.keys(legacy.days)) days.add(day);
      const hidden = new Set(meta.hiddenSessions ?? []);
      for (const key of hidden) sessionKeys.delete(key);
      if (legacy?.sessions) for (const key of Object.keys(legacy.sessions)) if (!hidden.has(key)) sessionKeys.add(key);

      return { valid: true, meta, recordCount, dayCount: days.size, sessionCount: sessionKeys.size, fileCount };
    });
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
      ...(isPhysicalCorruptError(err) ? { physical: true } : {}),
    };
  }
}

/** Single-pass validation + interned `StoreData` load inside one consistent read snapshot. */
export function loadValidatedStore(db: DatabaseSyncType): ValidatedStoreData {
  try {
    return withReadSnapshot(db, () => {
      const header = validateHeaderAndMeta(db);
      if (!header.valid) return header;
      const meta = header.meta;

      const dshCheck = scanDshAliases(db);
      if (!dshCheck.ok) return { valid: false, reason: dshCheck.reason };

      const interner = new StringInterner();
      const records: Record<string, UsageRecord> = {};
      const buckets = new Map<string, TokenBucket>();
      let recordCount = 0;
      const recStmt = db.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records`);
      for (const vals of iterateRowsAsArrays(recStmt)) {
        const id = typeof vals[0] === 'string' ? vals[0] : String(vals[0] ?? '');
        const decoded = rowValuesToRecord(vals);
        if (!decoded.ok) return { valid: false, reason: `record ${id} ${decoded.reason}` };
        const rec = decoded.record;
        const problem = usageRecordProblem(rec, id);
        if (problem) return { valid: false, reason: `record ${id}: ${problem}` };
        const bucketKey = `${rec.day}\0${rec.source}\0${accountingKey(rec)}`;
        let bucket = buckets.get(bucketKey);
        if (!bucket) { bucket = emptyBucket(); buckets.set(bucketKey, bucket); }
        const requests = rec.requests ?? 1;
        if (bucket.requests > Number.MAX_SAFE_INTEGER - requests) return { valid: false, reason: `record ${id}: accounting total exceeds safe integer range` };
        bucket.requests += requests;
        for (const key of TOKEN_KEYS) {
          if (bucket[key] > Number.MAX_SAFE_INTEGER - rec.tokens[key]) return { valid: false, reason: `record ${id}: accounting total exceeds safe integer range` };
          bucket[key] += rec.tokens[key];
        }
        records[rec.id] = internRecord(rec, interner);
        recordCount++;
      }

      const seenSeq = new Set<number>();
      const files: Record<string, FileState> = {};
      for (const row of db.prepare('SELECT path, seq, state FROM files ORDER BY seq').iterate()) {
        const filePath = String(row.path);
        const seq = Number(row.seq);
        if (!Number.isSafeInteger(seq) || seenSeq.has(seq)) return { valid: false, reason: `duplicate or invalid files.seq for ${filePath}` };
        seenSeq.add(seq);
        let state: unknown;
        try { state = JSON.parse(String(row.state)); }
        catch { return { valid: false, reason: `file state for ${filePath} contains invalid JSON` }; }
        if (!state || typeof state !== 'object' || Array.isArray(state)) {
          return { valid: false, reason: `file state for ${filePath} is not an object` };
        }
        files[filePath] = state as FileState;
      }

      const codexProblems: string[] = [];
      const canonical = canonicalRecords(records, codexProblems);
      const totals = aggregate(canonical, meta.legacy, meta.hiddenSessions, true);
      const firstDay = totals.firstDay ?? meta.firstDay;
      const data: StoreData = {
        version: 3,
        records: canonical,
        days: totals.days,
        sessions: totals.sessions,
        files,
        ...(meta.legacy ? { legacy: meta.legacy } : {}),
        ...(meta.hiddenSessions ? { hiddenSessions: meta.hiddenSessions } : {}),
        ...(meta.health ? { health: meta.health } : {}),
        ...(meta.sourceHealth ? { sourceHealth: meta.sourceHealth } : {}),
        ...(meta.cursorSync ? { cursorSync: meta.cursorSync } : {}),
        ...(codexProblems.length ? { codexProblems } : {}),
        ...(firstDay ? { firstDay } : {}),
        ...(meta.deviceId ? { deviceId: meta.deviceId } : {}),
        ...(meta.importedDevices ? { importedDevices: meta.importedDevices } : {}),
      };
      return { valid: true, meta, recordCount, data };
    });
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
      ...(isPhysicalCorruptError(err) ? { physical: true } : {}),
    };
  }
}

const SUMMARY_COUNTERS = ['requests', ...TOKEN_KEYS] as const;

function sortDaysDeterministic(days: Record<string, DayRecord>): Record<string, DayRecord> {
  const out: Record<string, DayRecord> = {};
  for (const day of Object.keys(days).sort(compareCodeUnits)) {
    const srcMap = days[day];
    const sortedSrc: DayRecord = {};
    for (const src of Object.keys(srcMap).sort(compareCodeUnits) as Source[]) {
      const models = srcMap[src];
      if (!models) continue;
      const sortedModels: Record<string, TokenBucket> = {};
      for (const m of Object.keys(models).sort(compareCodeUnits)) sortedModels[m] = models[m];
      sortedSrc[src] = sortedModels;
    }
    out[day] = sortedSrc;
  }
  return out;
}

function sortSessionsDeterministic(sessions: Record<string, SessionRecord>): Record<string, SessionRecord> {
  const out: Record<string, SessionRecord> = {};
  for (const key of Object.keys(sessions).sort(compareCodeUnits)) {
    const s = sessions[key];
    const sortedDays: Record<string, Record<string, TokenBucket>> = {};
    for (const d of Object.keys(s.days).sort(compareCodeUnits)) {
      const models = s.days[d];
      const sortedModels: Record<string, TokenBucket> = {};
      for (const m of Object.keys(models).sort(compareCodeUnits)) sortedModels[m] = models[m];
      sortedDays[d] = sortedModels;
    }
    out[key] = { ...s, days: sortedDays };
  }
  return out;
}

function streamSummarySnapshot(
  db: DatabaseSyncType,
  meta: StoreMeta,
  validate: boolean,
): ValidatedStoreData {
  const dshCheck = scanDshAliases(db);
  if (!dshCheck.ok) return { valid: false, reason: dshCheck.reason };
  const excluded = dshCheck.excluded;
  const codexProblems: string[] = [];
  if (hasCodexCountRows(db)) {
    const codexRows = loadSourceRecords(db, 'codex');
    const codex = codexAliases(codexRows, codexProblems);
    for (const aliasId of codex.aliases) excluded.add(aliasId);
  }

  const days: Record<string, DayRecord> = {};
  const sessions: Record<string, SessionRecord> = {};
  const hiddenSessions = new Set(meta.hiddenSessions ?? []);
  const labelledAt = new Map<string, { titleTs: number; titleId: string; projectTs: number; projectId: string }>();
  const metadata = new Map<string, UsageRecord>();
  const overflowBuckets = validate ? new Map<string, TokenBucket>() : undefined;
  let recordCount = 0;

  const recStmt = db.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records`);
  for (const vals of iterateRowsAsArrays(recStmt)) {
    const id = typeof vals[0] === 'string' ? vals[0] : String(vals[0] ?? '');
    const decoded = rowValuesToRecord(vals);
    if (!decoded.ok) return { valid: false, reason: `record ${id} ${decoded.reason}` };
    const rec = decoded.record;
    if (validate) {
      const problem = usageRecordProblem(rec, id);
      if (problem) return { valid: false, reason: `record ${id}: ${problem}` };
    }
    const key = accountingKey(rec);
    const requests = rec.requests ?? 1;
    if (overflowBuckets) {
      const bucketKey = `${rec.day}\0${rec.source}\0${key}`;
      let ob = overflowBuckets.get(bucketKey);
      if (!ob) { ob = emptyBucket(); overflowBuckets.set(bucketKey, ob); }
      if (ob.requests > Number.MAX_SAFE_INTEGER - requests) return { valid: false, reason: `record ${id}: accounting total exceeds safe integer range` };
      ob.requests += requests;
      for (const k of TOKEN_KEYS) {
        if (ob[k] > Number.MAX_SAFE_INTEGER - rec.tokens[k]) return { valid: false, reason: `record ${id}: accounting total exceeds safe integer range` };
        ob[k] += rec.tokens[k];
      }
    }
    recordCount++;
    if (excluded.has(rec.id)) continue;

    const bucket = (((days[rec.day] ??= {})[rec.source] ??= {})[key] ??= emptyBucket());
    addAccounting(bucket, { requests, ...rec.tokens });

    const ts = rec.ts ?? Date.parse(`${rec.day}T00:00:00Z`);
    const sessionKey = `${rec.source}:${rec.session}`;
    if (rec.source === 'antigravity' && rec.evidence?.antigravityMetadataAt !== undefined) {
      const prior = metadata.get(sessionKey);
      metadata.set(sessionKey, prior ? preferredMetadata(prior, rec)! : rec);
    }
    if (!rec.session || hiddenSessions.has(sessionKey)) continue;
    const s = (sessions[sessionKey] ??= { source: rec.source, id: rec.session, first: ts, last: ts, days: {} });
    s.first = Math.min(s.first, ts);
    s.last = Math.max(s.last, ts);
    let at = labelledAt.get(sessionKey);
    if (!at) {
      at = { titleTs: -Infinity, titleId: '', projectTs: -Infinity, projectId: '' };
      labelledAt.set(sessionKey, at);
    }
    if (rec.title && (ts > at.titleTs || (ts === at.titleTs && compareCodeUnits(rec.id, at.titleId) > 0))) {
      s.title = rec.title;
      at.titleTs = ts;
      at.titleId = rec.id;
    }
    if (rec.project && (ts > at.projectTs || (ts === at.projectTs && compareCodeUnits(rec.id, at.projectId) > 0))) {
      s.project = rec.project;
      at.projectTs = ts;
      at.projectId = rec.id;
    }
    const sb = ((s.days[rec.day] ??= {})[key] ??= emptyBucket());
    addAccounting(sb, { requests, ...rec.tokens });
  }

  if (meta.legacy) {
    const remaining: Record<string, DayRecord> = JSON.parse(JSON.stringify(meta.legacy.days ?? {}));
    const remainingSessions: Record<string, SessionRecord> = structuredClone(meta.legacy.sessions ?? {});
    let maxCutoff = meta.legacy.before;
    for (const s of Object.values(remainingSessions)) {
      if (s.last > maxCutoff) maxCutoff = s.last;
    }
    const legacyStmt = db.prepare(
      `SELECT ${RECORD_SELECT_COLS} FROM records WHERE COALESCE(ts, CAST(unixepoch(day || 'T00:00:00Z') AS INTEGER) * 1000) <= ? ORDER BY id`,
    );
    for (const vals of iterateRowsAsArrays(legacyStmt, maxCutoff)) {
      const decoded = rowValuesToRecord(vals);
      if (!decoded.ok) return { valid: false, reason: `record ${String(vals[0])} ${decoded.reason}` };
      const rec = decoded.record;
      if (excluded.has(rec.id)) continue;
      const ts = rec.ts ?? Date.parse(`${rec.day}T00:00:00Z`);
      if (ts <= meta.legacy.before) consume(remaining[rec.day]?.[rec.source] ?? {}, rec);
      if (rec.session) {
        const older = remainingSessions[`${rec.source}:${rec.session}`];
        if (older && ts <= older.last) consume(older.days[rec.day] ?? {}, rec);
      }
    }
    for (const [day, sources] of Object.entries(remaining)) {
      for (const [source, models] of Object.entries(sources)) {
        for (const [model, value] of Object.entries(models ?? {})) {
          const bucket = (((days[day] ??= {})[source as Source] ??= {})[model] ??= emptyBucket());
          addAccounting(bucket, value);
        }
      }
    }
    for (const key of Object.keys(remainingSessions).sort(compareCodeUnits)) {
      const old = remainingSessions[key];
      if (hiddenSessions.has(key)) continue;
      const left = Object.entries(old.days).flatMap(([day, models]) =>
        Object.entries(models)
          .filter(([, value]) => SUMMARY_COUNTERS.some(k => value[k] > 0))
          .map(([model, value]) => ({ day, model, value })),
      );
      if (!left.length) continue;
      const s = (sessions[key] ??= { source: old.source, id: old.id, first: old.first, last: old.last, days: {} });
      s.first = Math.min(s.first, old.first);
      s.last = Math.max(s.last, old.last);
      if (old.title && !s.title) s.title = old.title;
      if (old.project && !s.project) s.project = old.project;
      for (const { day, model, value } of left) {
        const sb = ((s.days[day] ??= {})[model] ??= emptyBucket());
        addAccounting(sb, value);
      }
    }
  }

  for (const [key, rec] of metadata) {
    const session = sessions[key];
    if (!session) continue;
    if (rec.title !== undefined) session.title = rec.title; else delete session.title;
    if (rec.project !== undefined) session.project = rec.project; else delete session.project;
  }

  const seenSeq = validate ? new Set<number>() : undefined;
  const files: Record<string, FileState> = {};
  for (const row of db.prepare('SELECT path, seq, state FROM files ORDER BY seq').iterate()) {
    const filePath = String(row.path);
    if (seenSeq) {
      const seq = Number(row.seq);
      if (!Number.isSafeInteger(seq) || seenSeq.has(seq)) return { valid: false, reason: `duplicate or invalid files.seq for ${filePath}` };
      seenSeq.add(seq);
    }
    let state: unknown;
    try { state = JSON.parse(String(row.state)); }
    catch { return { valid: false, reason: `file state for ${filePath} contains invalid JSON` }; }
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      return { valid: false, reason: `file state for ${filePath} is not an object` };
    }
    files[filePath] = state as FileState;
  }

  const sortedDays = sortDaysDeterministic(days);
  const sortedSessions = sortSessionsDeterministic(sessions);
  const firstDay = Object.keys(sortedDays)[0] ?? meta.firstDay;
  const data: StoreData = {
    version: 3,
    records: {},
    days: sortedDays,
    sessions: sortedSessions,
    files,
    ...(meta.legacy ? { legacy: meta.legacy } : {}),
    ...(meta.hiddenSessions ? { hiddenSessions: meta.hiddenSessions } : {}),
    ...(meta.health ? { health: meta.health } : {}),
    ...(meta.sourceHealth ? { sourceHealth: meta.sourceHealth } : {}),
    ...(meta.cursorSync ? { cursorSync: meta.cursorSync } : {}),
    ...(codexProblems.length ? { codexProblems } : {}),
    ...(firstDay ? { firstDay } : {}),
    ...(meta.deviceId ? { deviceId: meta.deviceId } : {}),
    ...(meta.importedDevices ? { importedDevices: meta.importedDevices } : {}),
  };
  return { valid: true, meta, recordCount, data };
}

/**
 * Single-pass streaming summary projection: computes `days`, `sessions`, `files`, and `meta`
 * without retaining raw `UsageRecord` objects in V8 heap.
 */
export function loadSummaryFromDb(db: DatabaseSyncType): LoadedStore {
  return withReadSnapshot(db, () => {
    const meta = parseStoreMeta(readMetaMap(db));
    const res = streamSummarySnapshot(db, meta, false);
    if (!res.valid) throw new Error(res.reason);
    return { data: res.data, meta: res.meta, recordCount: res.recordCount };
  });
}

/** Single-pass streaming validation + summary projection inside one consistent read snapshot. */
export function loadValidatedSummary(db: DatabaseSyncType): ValidatedStoreData {
  try {
    return withReadSnapshot(db, () => {
      const header = validateHeaderAndMeta(db);
      if (!header.valid) return header;
      return streamSummarySnapshot(db, header.meta, true);
    });
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
      ...(isPhysicalCorruptError(err) ? { physical: true } : {}),
    };
  }
}

/** Rejects raw WAL main DB files imported without their adjacent `-wal` file. */
export async function assertPortableDbHeader(file: string): Promise<void> {
  const header = await readJournalHeaderBytes(file);
  if (!header) throw new Error(`${file}: not a valid SQLite database file`);
  if (header[0] === 2 || header[1] === 2) {
    throw new Error(`${file}: raw WAL-mode database cannot be imported without its -wal file; use a .db.gz backup or "cli.js export" instead`);
  }
}

export function loadSourceRecords(db: DatabaseSyncType, source: Source, interner?: StringInterner): Record<string, UsageRecord> {
  const [lo, hi] = sourcePrefixBounds(source);
  const out: Record<string, UsageRecord> = {};
  const stmt = db.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records WHERE id >= ? AND id < ?`);
  for (const vals of iterateRowsAsArrays(stmt, lo, hi)) {
    const decoded = rowValuesToRecord(vals);
    if (!decoded.ok) throw new Error(`record ${String(vals[0])} ${decoded.reason}`);
    const rec = decoded.record;
    out[rec.id] = interner ? internRecord(rec, interner) : rec;
  }
  return out;
}

export function lastKnownCursorMsFromDb(db: DatabaseSyncType): number {
  const [lo, hi] = sourcePrefixBounds('cursor');
  let latest = 0;
  const metaMap = readMetaMap(db);
  const meta = parseStoreMeta(metaMap);
  const syncedMs = Date.parse(meta.cursorSync?.lastSyncedAt ?? '');
  if (Number.isFinite(syncedMs)) latest = Math.max(latest, syncedMs);
  const row = db.prepare('SELECT MAX(ts) AS ts FROM records WHERE id >= ? AND id < ?').get(lo, hi) as { ts?: unknown } | undefined;
  const maxTs = Number(row?.ts ?? 0);
  if (Number.isFinite(maxTs)) latest = Math.max(latest, maxTs);
  return latest;
}

export function upsertRecordRow(db: DatabaseSyncType, rec: UsageRecord): { changed: boolean; accountingChanged: boolean; stored: UsageRecord } {
  const stmts = storeStmts(db);
  const existingRow = stmts.selectRecord.get(rec.id) as Record<string, unknown> | undefined;
  let prior: UsageRecord | undefined;
  if (existingRow) {
    const decoded = rowObjectToRecord(existingRow);
    if (!decoded.ok) throw new Error(`record ${rec.id} ${decoded.reason}`);
    prior = decoded.record;
  }
  const next = prior ? preferredRecord(prior, rec) : rec;
  if (prior && sameRecord(prior, next)) {
    return { changed: false, accountingChanged: false, stored: prior };
  }
  const accountingChanged = !prior || !sameAccounting(prior, next);
  stmts.upsertRecord.run(...recordToRowParams(next));
  return { changed: true, accountingChanged, stored: next };
}

export function upsertFileState(db: DatabaseSyncType, filePath: string, state: FileState): boolean {
  const stmts = storeStmts(db);
  const stateJson = JSON.stringify(state);
  const existing = stmts.selectFile.get(filePath) as { seq?: unknown; state?: unknown } | undefined;
  if (existing) {
    if (String(existing.state) === stateJson) return false;
    stmts.updateFile.run(stateJson, filePath);
    return true;
  }
  const seqRow = stmts.selectFilesSeq.get() as { value?: unknown } | undefined;
  let seq = 0;
  try { seq = Number(seqRow?.value !== undefined ? JSON.parse(String(seqRow.value)) : 0); } catch { seq = 0; }
  if (!Number.isSafeInteger(seq) || seq < 0) seq = 0;
  stmts.insertFile.run(filePath, seq, stateJson);
  setMeta(db, 'files_seq', seq + 1);
  return true;
}

export function deleteFileState(db: DatabaseSyncType, filePath: string): boolean {
  const res = storeStmts(db).deleteFile.run(filePath);
  return Number(res.changes) > 0;
}

export function readFilesMap(db: DatabaseSyncType): Record<string, FileState> {
  const files: Record<string, FileState> = {};
  for (const row of db.prepare('SELECT path, state FROM files ORDER BY seq').iterate()) {
    files[String(row.path)] = JSON.parse(String(row.state)) as FileState;
  }
  return files;
}

export function readMetaEpochAndRev(db: DatabaseSyncType): { epoch: string; recordsRev: number; snapshotRev: number; migrationState?: 'pending' | 'done' } {
  const metaMap = readMetaMap(db);
  const meta = parseStoreMeta(metaMap);
  return {
    epoch: meta.epoch,
    recordsRev: meta.recordsRev,
    snapshotRev: meta.snapshotRev,
    migrationState: meta.migration?.state,
  };
}

export function bumpRecordsRev(db: DatabaseSyncType): number {
  const { recordsRev } = readMetaEpochAndRev(db);
  const next = recordsRev + 1;
  setMeta(db, 'records_rev', next);
  return next;
}

export function writeLastWriter(db: DatabaseSyncType): void {
  setMeta(db, 'last_writer', { host: os.hostname(), pid: process.pid, at: new Date().toISOString() });
  ensureDeviceId(db);
}

export function normalizeUsageRecord(rec: UsageRecord): UsageRecord {
  return rec && typeof rec === 'object' && safeModel(rec.model) !== rec.model ? { ...rec, model: safeModel(rec.model) } : rec;
}

export type DeviceIdStrategy = 'preserve-local' | 'prefer-source';
export type ImportedDevicesStrategy = 'replace-from-source' | 'preserve-local';

export const MAX_DECOMPRESSED_BACKUP_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const MAX_JSON_IMPORT_BYTES = 128 * 1024 * 1024; // 128 MiB

export function createByteLimitTransform(maxBytes: number, label: string): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
      const len = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
      seen += len;
      if (seen > maxBytes) {
        callback(new Error(`${label}: decompressed backup exceeds safety limit of ${maxBytes} bytes`));
        return;
      }
      callback(null, chunk);
    },
  });
}

export async function gunzipToFile(
  sourceGzFile: string,
  destFile: string,
  options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const limit = options.maxBytes ?? MAX_DECOMPRESSED_BACKUP_BYTES;
  await pipeline(
    createReadStream(sourceGzFile),
    createGunzip(),
    createByteLimitTransform(limit, sourceGzFile),
    createWriteStream(destFile, { flags: 'wx', mode: 0o600 }),
    ...(options.signal ? [{ signal: options.signal }] : []),
  );
}

/**
 * Replaces the full contents of a working v4 database inside the caller's write transaction,
 * preserving `files` insertion order via monotonic `seq`, setting a fresh `epoch`, and advancing `records_rev`.
 */
export function replaceDatabaseContents(
  db: DatabaseSyncType,
  data: StoreData,
  options: {
    epoch?: string;
    recordsRev: number;
    snapshotRev?: number;
    migration?: StoreMeta['migration'];
    migratedFrom?: string;
    deviceIdStrategy?: DeviceIdStrategy;
    importedDevicesStrategy?: ImportedDevicesStrategy;
  },
): void {
  const priorMeta = parseStoreMeta(readMetaMap(db));
  db.exec('DELETE FROM records');
  db.exec('DELETE FROM files');
  db.exec('DELETE FROM meta');

  const insRec = db.prepare(`INSERT INTO records(${RECORD_SELECT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const sortedIds = Object.keys(data.records).sort(compareCodeUnits);
  for (const id of sortedIds) {
    insRec.run(...recordToRowParams(data.records[id]));
  }

  const insFile = db.prepare('INSERT INTO files(path, seq, state) VALUES (?, ?, ?)');
  let seq = 0;
  for (const [filePath, state] of Object.entries(data.files ?? {})) {
    insFile.run(filePath, seq++, JSON.stringify(state));
  }

  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  setMeta(db, 'role', 'working');
  setMeta(db, 'app_version', APP_VERSION);
  setMeta(db, 'epoch', options.epoch ?? randomUUID());
  setMeta(db, 'records_rev', options.recordsRev);
  setMeta(db, 'snapshot_rev', options.snapshotRev ?? -1);
  setMeta(db, 'files_seq', seq);
  if (data.legacy) setMeta(db, 'legacy', data.legacy);
  if (data.hiddenSessions?.length) setMeta(db, 'hiddenSessions', data.hiddenSessions);
  if (data.firstDay) setMeta(db, 'firstDay', data.firstDay);
  if (data.health) setMeta(db, 'health', data.health);
  if (data.sourceHealth) setMeta(db, 'sourceHealth', data.sourceHealth);
  if (data.cursorSync) setMeta(db, 'cursorSync', data.cursorSync);
  if (options.migration) setMeta(db, 'migration', options.migration);
  if (options.migratedFrom) setMeta(db, 'migratedFrom', options.migratedFrom);

  const deviceIdStrategy = options.deviceIdStrategy ?? 'preserve-local';
  const localDeviceId = deviceIdStrategy === 'prefer-source' && isDeviceId(data.deviceId)
    ? data.deviceId
    : (isDeviceId(priorMeta.deviceId) ? priorMeta.deviceId : ensureDeviceId(db));
  setMeta(db, 'device_id', localDeviceId);

  const importedDevicesStrategy = options.importedDevicesStrategy ?? 'preserve-local';
  const rawImported = importedDevicesStrategy === 'replace-from-source'
    ? data.importedDevices
    : (priorMeta.importedDevices ?? data.importedDevices);
  if (rawImported) {
    const filtered: Record<string, ImportedDeviceRecord> = {};
    for (const [id, rec] of Object.entries(rawImported)) {
      if (id !== localDeviceId) filtered[id] = rec;
    }
    if (Object.keys(filtered).length > 0) {
      setMeta(db, 'imported_devices', filtered);
    }
  }
  writeLastWriter(db);
}

/** A loaded import candidate plus the device identity and optional partial scope of a v4 backup. */
export interface ImportCandidate {
  data: StoreData;
  sourceDeviceId?: string;
  exportScope?: ExportScope;
}

async function isGzipMagic(file: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, 'r');
    const buf = Buffer.alloc(2);
    const { bytesRead } = await handle.read(buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface LoadImportOptions {
  signal?: AbortSignal;
  maxDecompressedBytes?: number;
  maxJsonBytes?: number;
}

/** Loads an external import candidate (v1–v3 JSON, Cursor ledger/CSV, or v4 portable `.db` / `.db.gz`). */
export async function loadImportCandidate(
  file: string,
  tempDir: string,
  options: LoadImportOptions = {},
): Promise<ImportCandidate | undefined> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (!stat.isFile()) {
    throw new Error(`${file}: import source must be a regular file`);
  }

  if (file.endsWith('.db.gz') || file.endsWith('.gz') || await isGzipMagic(file)) {
    await privateDirectory(tempDir);
    const unzipped = path.join(tempDir, `import-${process.pid}-${randomUUID()}.db`);
    try {
      await gunzipToFile(file, unzipped, {
        maxBytes: options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BACKUP_BYTES,
        signal: options.signal,
      });
      await assertPortableDbHeader(unzipped);
      const { DatabaseSync } = loadNodeSqlite();
      const db = new DatabaseSync(sqliteOpenPath(unzipped), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
      try {
        const res = loadValidatedStore(db);
        if (!res.valid) throw new Error(`${file}: invalid backup database (${res.reason})`);
        return {
          data: res.data,
          ...(res.meta.deviceId ? { sourceDeviceId: res.meta.deviceId } : {}),
          ...(res.meta.exportScope ? { exportScope: res.meta.exportScope } : {}),
        };
      } finally { db.close(); }
    } finally {
      await fs.rm(unzipped, { force: true }).catch(() => undefined);
    }
  }

  if (file.endsWith('.db')) {
    await assertPortableDbHeader(file);
    const { DatabaseSync } = loadNodeSqlite();
    const db = new DatabaseSync(sqliteOpenPath(file), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    try {
      const res = loadValidatedStore(db);
      if (!res.valid) throw new Error(`${file}: invalid SQLite database (${res.reason})`);
      return {
        data: res.data,
        ...(res.meta.deviceId ? { sourceDeviceId: res.meta.deviceId } : {}),
        ...(res.meta.exportScope ? { exportScope: res.meta.exportScope } : {}),
      };
    } finally { db.close(); }
  }

  const maxJsonBytes = options.maxJsonBytes ?? MAX_JSON_IMPORT_BYTES;
  if (stat.size > maxJsonBytes) {
    throw new Error(`${file}: ${/\.csv$/i.test(file) ? 'CSV' : 'JSON'} import exceeds safety limit of ${maxJsonBytes} bytes`);
  }
  const text = await fs.readFile(file, 'utf8');
  return { data: parseStoreData(text, file) };
}

/** Merges imported records into the live DB inside the caller's write transaction (S13: before/after counts inside txn). */
export function absorbStoreDataIntoDb(
  db: DatabaseSyncType,
  other: StoreData,
  sourceDeviceId?: string,
): { beforeRecords: number; afterRecords: number; added: number; sourceDeviceId?: string; sameDevice: boolean } {
  const beforeRecords = Number((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n?: unknown } | undefined)?.n ?? 0);
  const meta = parseStoreMeta(readMetaMap(db));

  const heldCursor = loadSourceRecords(db, 'cursor');
  const heldCursorEventDays = new Set<string>();
  for (const rec of Object.values(heldCursor)) {
    if (!isCursorDailyId(rec.id)) heldCursorEventDays.add(rec.day);
  }
  const incomingValues = Object.values(other.records ?? {});
  let earliestOtherCursorEventDay: string | undefined;
  for (const rec of incomingValues) {
    if (rec.source === 'cursor' && !isCursorDailyId(rec.id)) {
      if (earliestOtherCursorEventDay === undefined || rec.day < earliestOtherCursorEventDay) earliestOtherCursorEventDay = rec.day;
    }
  }
  const cursorDailyCutoff = earliestOtherCursorEventDay ? shiftDay(earliestOtherCursorEventDay, -1) : undefined;
  const cursorMatcher = new CursorMatcher(heldCursor);

  let accountingChanged = false;
  let antigravityChanged = false;
  for (const rec of orderCursorIncoming(incomingValues)) {
    if (rec.source === 'cursor' && isCursorDailyId(rec.id)) {
      if (heldCursorEventDays.has(rec.day) || heldCursorEventDays.has(shiftDay(rec.day, -1)) || heldCursorEventDays.has(shiftDay(rec.day, 1))) continue;
      if (cursorDailyCutoff !== undefined && !(rec.day < cursorDailyCutoff)) continue;
    }
    const id = rec.source === 'cursor' ? cursorMatcher.slot(rec) : rec.id;
    const placed = id === rec.id ? rec : { ...rec, id };
    const res = upsertRecordRow(db, placed);
    if (res.changed && placed.source === 'antigravity') antigravityChanged = true;
    if (res.accountingChanged) accountingChanged = true;
    if (placed.source === 'cursor') heldCursor[id] = placed;
  }
  if (antigravityChanged) setMeta(db, 'antigravity_meta_applied_at', undefined);

  // Reconcile codex & dsh scoped over PK ranges
  for (const src of ['dsh', 'codex'] as const) {
    if (src === 'codex' && !hasCodexCountRows(db)) continue;
    const srcRecords = loadSourceRecords(db, src);
    const reconciled = canonicalSourceRecords(src, srcRecords);
    for (const delId of reconciled.removedIds) {
      deleteRecordRow(db, delId);
      accountingChanged = true;
    }
    for (const updId of reconciled.updatedIds) {
      updateRecordRow(db, reconciled.kept[updId]);
      accountingChanged = true;
    }
  }

  if (meta.legacy || other.legacy) {
    const allRecords: Record<string, UsageRecord> = {};
    for (const vals of iterateRowsAsArrays(db.prepare(`SELECT ${RECORD_SELECT_COLS} FROM records`))) {
      const decoded = rowValuesToRecord(vals);
      if (!decoded.ok) throw new Error(`record ${String(vals[0])} ${decoded.reason}`);
      allRecords[decoded.record.id] = decoded.record;
    }
    const mergedLegacy = mergeLegacy(pruneCoveredLegacy(meta.legacy, allRecords), pruneCoveredLegacy(other.legacy, allRecords));
    if (JSON.stringify(mergedLegacy) !== JSON.stringify(meta.legacy)) {
      setMeta(db, 'legacy', mergedLegacy);
      accountingChanged = true;
    }
  }
  const hidden = [...new Set([...(meta.hiddenSessions ?? []), ...(other.hiddenSessions ?? [])])];
  if (hidden.length !== (meta.hiddenSessions?.length ?? 0)) {
    setMeta(db, 'hiddenSessions', hidden);
    accountingChanged = true;
  }
  if (accountingChanged) bumpRecordsRev(db);
  writeLastWriter(db);

  const afterRecords = Number((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n?: unknown } | undefined)?.n ?? 0);
  const added = Math.max(0, afterRecords - beforeRecords);
  const sameDevice = sourceDeviceId !== undefined && sourceDeviceId === meta.deviceId;
  if (sourceDeviceId && !sameDevice) {
    const prior = meta.importedDevices?.[sourceDeviceId];
    setMeta(db, 'imported_devices', {
      ...(meta.importedDevices ?? {}),
      [sourceDeviceId]: {
        lastImportedAt: new Date().toISOString(),
        recordsAdded: added,
        totalImported: (prior?.totalImported ?? 0) + added,
      },
    });
  }
  return { beforeRecords, afterRecords, added, ...(sourceDeviceId ? { sourceDeviceId } : {}), sameDevice };
}

export type ResidentMode = 'full' | 'summary' | 'none';

/**
 * Single-DB SQLite (WAL) working store (`usage.db`).
 * Supports `'full'` (all records in memory, for tests/export), `'summary'` (projected days/sessions only,
 * zero raw records in V8 heap, for the editor worker), and `'none'` (metadata only, for CLI flush/restore).
 */
export class SqliteUsageStore {
  public data: StoreData;
  public meta: StoreMeta;
  public recordCount: number;
  private rejectedRecords: { id: string; reason: string }[] = [];

  private constructor(
    public readonly handle: DbHandle,
    loaded: { data: StoreData; meta: StoreMeta; recordCount: number },
    public readonly residentMode: ResidentMode,
  ) {
    this.data = loaded.data;
    this.meta = loaded.meta;
    this.recordCount = loaded.recordCount;
  }

  get file(): string { return this.handle.file; }
  get rejected(): readonly { id: string; reason: string }[] { return this.rejectedRecords; }
  get locationWarnings(): readonly string[] { return this.handle.locationWarnings; }

  static async open(file: string, options: { surface?: 'editor' | 'cli'; readOnly?: boolean; allowEmpty?: boolean; resident?: boolean | 'summary' } = {}): Promise<SqliteUsageStore> {
    const residentMode: ResidentMode = options.resident === 'summary' ? 'summary' : options.resident === false ? 'none' : 'full';
    if (!options.readOnly && options.allowEmpty) {
      await ensurePrivateDbFile(file);
    }
    const opened = await openDatabase(file, {
      surface: options.surface ?? 'cli',
      readOnly: options.readOnly,
      createIfMissing: !options.readOnly && options.allowEmpty !== false,
      allowUninitialized: false,
    });
    const handle = new DbHandle(opened);
    try {
      if (!options.readOnly) {
        const tables = handle.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
        if (tables.length === 0) {
          await handle.withWriteTransaction(db => {
            const liveTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
            if (liveTables.length === 0) {
              initWorkingSchema(db);
            } else {
              ensureDeviceId(db);
            }
          });
        } else if (!parseStoreMeta(readMetaMap(handle.db)).deviceId) {
          await handle.withWriteTransaction(db => { ensureDeviceId(db); });
        }
      }
      if (residentMode === 'none') {
        const verdict = validateStore(handle.db);
        if (!verdict.valid) throw new CorruptDatabaseError(file, verdict.reason, Boolean(verdict.physical));
        const meta = parseStoreMeta(readMetaMap(handle.db));
        const data: StoreData = { version: 3, records: {}, days: {}, sessions: {}, files: {} };
        return new SqliteUsageStore(handle, { data, meta, recordCount: verdict.recordCount }, 'none');
      }
      if (residentMode === 'summary') {
        const loaded = loadValidatedSummary(handle.db);
        if (!loaded.valid) throw new CorruptDatabaseError(file, loaded.reason, Boolean(loaded.physical));
        return new SqliteUsageStore(handle, loaded, 'summary');
      }
      const loaded = loadValidatedStore(handle.db);
      if (!loaded.valid) throw new CorruptDatabaseError(file, loaded.reason, Boolean(loaded.physical));
      return new SqliteUsageStore(handle, loaded, 'full');
    } catch (err) {
      handle.close();
      throw err;
    }
  }

  reload(): void {
    if (this.residentMode === 'none') {
      const { meta, recordCount } = withReadSnapshot(this.handle.db, () => ({
        meta: parseStoreMeta(readMetaMap(this.handle.db)),
        recordCount: Number((this.handle.db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n?: unknown } | undefined)?.n ?? 0),
      }));
      this.meta = meta;
      this.recordCount = recordCount;
      return;
    }
    const loaded = this.residentMode === 'summary' ? loadSummaryFromDb(this.handle.db) : loadStoreData(this.handle.db);
    this.data = loaded.data;
    this.meta = loaded.meta;
    this.recordCount = loaded.recordCount;
  }

  close(): void {
    this.handle.close();
  }

  assertNotCutoverPending(): void {
    if (this.meta.migration?.state === 'pending') {
      throw new CutoverPendingError(this.file);
    }
  }

  async addRecordsBatch(records: Iterable<UsageRecord>, expectedEpoch?: string): Promise<number> {
    const rejected: { id: string; reason: string }[] = [];
    this.rejectedRecords = rejected;
    const valid: UsageRecord[] = [];
    for (const raw of records) {
      const rec = normalizeUsageRecord(raw);
      const problem = usageRecordProblem(rec, rec?.id);
      if (problem) rejected.push({ id: typeof rec?.id === 'string' ? rec.id : '', reason: problem });
      else valid.push(rec);
    }
    if (!valid.length) return 0;

    let changedCount = 0;
    let anyDbWrite = false;
    const trackFull = this.residentMode === 'full';
    const changedRecords = new Map<string, UsageRecord>();
    const removedIds: string[] = [];
    await this.handle.withWriteTransaction(db => {
      const state = readMetaEpochAndRev(db);
      if (state.migrationState === 'pending') throw new CutoverPendingError(this.file);
      if (expectedEpoch !== undefined && state.epoch !== expectedEpoch) {
        throw new StoreChangedError(this.file);
      }
      valid.sort((a, b) => compareCodeUnits(a.id, b.id));
      let accountingChanged = false;
      let antigravityChanged = false;
      let dshTouched = false;
      let codexTouched = false;
      for (const rec of valid) {
        const res = upsertRecordRow(db, rec);
        if (res.changed) {
          anyDbWrite = true;
          if (trackFull) changedRecords.set(rec.id, res.stored);
          if (rec.source === 'antigravity') antigravityChanged = true;
          else if (rec.source === 'dsh') dshTouched = true;
          else if (rec.source === 'codex') codexTouched = true;
          if (res.accountingChanged) { accountingChanged = true; changedCount++; }
        }
      }
      for (const src of ['dsh', 'codex'] as const) {
        if (src === 'dsh' && !dshTouched) continue;
        if (src === 'codex' && (!codexTouched || !hasCodexCountRows(db))) continue;
        const srcRows = loadSourceRecords(db, src);
        const reconciled = canonicalSourceRecords(src, srcRows);
        for (const delId of reconciled.removedIds) {
          deleteRecordRow(db, delId);
          accountingChanged = true;
          anyDbWrite = true;
          if (trackFull) { changedRecords.delete(delId); removedIds.push(delId); }
        }
        for (const updId of reconciled.updatedIds) {
          const updated = reconciled.kept[updId];
          updateRecordRow(db, updated);
          anyDbWrite = true;
          if (trackFull) changedRecords.set(updId, updated);
        }
      }
      if (antigravityChanged) setMeta(db, 'antigravity_meta_applied_at', undefined);
      if (accountingChanged) bumpRecordsRev(db);
      writeLastWriter(db);
    }, { onInvalidate: () => this.reload() });

    if (anyDbWrite) {
      if (this.residentMode === 'full') {
        const interner = new StringInterner();
        for (const delId of removedIds) delete this.data.records[delId];
        for (const [id, rec] of changedRecords) {
          this.data.records[id] = internRecord(structuredClone(rec), interner);
        }
        const codexProblems: string[] = [];
        this.data.records = canonicalRecords(this.data.records, codexProblems);
        const totals = aggregate(this.data.records, this.data.legacy, this.data.hiddenSessions, true);
        this.data.days = totals.days;
        this.data.sessions = totals.sessions;
        const firstDay = totals.firstDay ?? this.meta.firstDay;
        if (firstDay) this.data.firstDay = firstDay; else delete this.data.firstDay;
        if (codexProblems.length) this.data.codexProblems = codexProblems; else delete this.data.codexProblems;
        this.recordCount = Object.keys(this.data.records).length;
        this.meta = parseStoreMeta(readMetaMap(this.handle.db));
      } else {
        this.reload();
      }
    }
    return changedCount;
  }

  async absorb(
    file: string,
    options: { signal?: AbortSignal; onWaitProgress?: (elapsedMs: number) => void; maxDecompressedBytes?: number; maxJsonBytes?: number } = {},
  ): Promise<{ ok: false } | { ok: true; beforeRecords: number; afterRecords: number; added: number; sourceDeviceId?: string; sameDevice: boolean; exportScope?: ExportScope }> {
    options.signal?.throwIfAborted();
    const tempDir = path.join(path.dirname(this.file), 'backups', `.import-${process.pid}-${randomUUID()}`);
    let candidate: ImportCandidate | undefined;
    try {
      candidate = await loadImportCandidate(file, tempDir, {
        signal: options.signal,
        maxDecompressedBytes: options.maxDecompressedBytes,
        maxJsonBytes: options.maxJsonBytes,
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (!candidate) return { ok: false };
    options.signal?.throwIfAborted();

    const result = await this.handle.withWriteTransaction(db => {
      const state = readMetaEpochAndRev(db);
      if (state.migrationState === 'pending') throw new CutoverPendingError(this.file);
      return absorbStoreDataIntoDb(db, candidate!.data, candidate!.sourceDeviceId);
    }, {
      signal: options.signal,
      onWaitProgress: options.onWaitProgress,
      onInvalidate: () => this.reload(),
    });
    this.reload();
    return { ok: true, ...result, ...(candidate.exportScope ? { exportScope: candidate.exportScope } : {}) };
  }

  async pruneFiles(roots: readonly string[], exactFiles: readonly string[] = []): Promise<number> {
    const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const inside = roots.map(root => {
      const resolved = fold(path.resolve(root));
      return resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
    });
    const exact = new Set(exactFiles.map(f => fold(path.resolve(f))));
    const candidates = Object.keys(this.data.files).filter(key => {
      const fk = fold(path.resolve(key));
      return !exact.has(fk) && !inside.some(prefix => fk.startsWith(prefix));
    });
    const goneKeys: string[] = [];
    for (const key of candidates) {
      const gone = await fs.stat(key).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT' || err.code === 'ENOTDIR');
      if (gone) goneKeys.push(key);
    }
    if (!goneKeys.length) return 0;

    let removed = 0;
    await this.handle.withWriteTransaction(db => {
      for (const key of goneKeys) {
        if (deleteFileState(db, key)) removed++;
      }
      if (removed) writeLastWriter(db);
    }, { onInvalidate: () => this.reload() });
    if (removed) {
      for (const key of goneKeys) delete this.data.files[key];
    }
    return removed;
  }
}

export { cursorDailyRecords };
