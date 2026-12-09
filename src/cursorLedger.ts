import { createHash } from 'crypto';
import { safeModel } from './collectors/lines';
import { TOKEN_KEYS, type TokenBucket, type UsageRecord } from './types';
import { compareCodeUnits, isCount, isDay, isObject, isTime } from './validation';

/** 1970-01-01 to 9999-12-31, the instants that have a four-digit year and so a valid accounting day. */
const MAX_TIME_MS = 253402300799999;

export const CURSOR_DAILY_PREFIX = 'cursor:daily:';
export const isCursorDailyId = (id: string): boolean => id.startsWith(CURSOR_DAILY_PREFIX);

export function shiftDay(day: string, deltaDays: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

export interface ParsedCursorLedger {
  events: UsageRecord[];
  daily: Record<string, Record<string, TokenBucket>>;
  account?: string;
  lastFetchAt?: number;
}

/**
 * The usage ledger of the cursor-usage-monitor extension (`~/.cursor-usage-monitor/usage.json`): version 1, one tuple per request,
 * `[time, model, input, output, cache read, cache write, cents charged, cents of list value, conversation]`. Cursor keeps no usage on
 * this machine, so that extension's ledger is where it can be had. What Cursor charged is not carried over: the page prices tokens at
 * list rates in every tool, and a plan's included usage would make Cursor the one tool priced another way.
 */
export const isCursorLedger = (value: unknown): value is { version: 1; events: unknown[] } =>
  isObject(value) && value.version === 1 && Array.isArray(value.events) && value.days === undefined && value.records === undefined;

/** What is wrong with one event, or undefined when it can be read as a request. */
function problemWith(event: unknown): string | undefined {
  if (!Array.isArray(event) || event.length < 8) return 'is not a usage event';
  const [time, model, ...counts] = event;
  if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0 || time > MAX_TIME_MS) return 'has no valid time';
  if (typeof model !== 'string' || model === '') return 'has no model';
  if (!counts.slice(0, 4).every(isCount)) return 'has token counts that are not whole numbers from 0';
  return undefined;
}

/**
 * The events as requests of Cursor. A request's id is made of its time and a digest of its model and token counts, and a counter for
 * identical ones, so reading the ledger again, or a later version of it, finds the same requests whatever their place in the file.
 * A conversation id that cannot name a session (anything but letters, digits, `_` and `-`) leaves the request without one.
 * The model keeps the name Cursor wrote. Throws, naming the event, when one cannot be read.
 */
export function cursorRecords(ledger: { events: unknown[] }): UsageRecord[] {
  const taken = new Map<string, number>();
  return ledger.events.map((event, index): UsageRecord => {
    const problem = problemWith(event);
    if (problem) throw new Error(`event ${index + 1} ${problem}`);
    const [time, model, input, output, cacheRead, cacheWrite, , , conversation] = event as [number, string, number, number, number, number, unknown, unknown, unknown];
    const digest = createHash('sha256').update([model, input, output, cacheRead, cacheWrite].join('|')).digest('hex').slice(0, 10);
    const base = `cursor:${time}:${digest}`;
    const again = taken.get(base) ?? 0;
    taken.set(base, again + 1);
    const session = typeof conversation === 'string' && /^[\w-]{1,100}$/.test(conversation) ? conversation : undefined;
    return {
      id: again ? `${base}:${again}` : base,
      source: 'cursor',
      day: new Date(time).toISOString().slice(0, 10),
      model,
      tokens: { input, cacheRead, cacheWrite, cacheWrite1h: 0, output },
      ...(session ? { session } : {}),
      ts: time,
    };
  });
}

function addDailyBucket(target: TokenBucket, add: TokenBucket): void {
  const keys = ['requests', ...TOKEN_KEYS] as const;
  for (const k of keys) {
    if (add[k] > Number.MAX_SAFE_INTEGER - target[k]) throw new Error('daily bucket exceeds safe integer range');
  }
  for (const k of keys) target[k] += add[k];
}

/**
 * Parses and strictly validates a cursor-usage-monitor ledger (`version: 1`): raw events, folded daily buckets,
 * optional account hash, and monitor `meta.lastFetchAt`.
 */
export function parseCursorLedger(value: unknown): ParsedCursorLedger {
  if (!isCursorLedger(value)) throw new Error('not a version 1 Cursor usage ledger');
  const raw = value as Record<string, unknown>;
  const events = cursorRecords(value);
  const daily: Record<string, Record<string, TokenBucket>> = {};
  if (raw.daily !== undefined) {
    if (!isObject(raw.daily)) throw new Error('daily is not an object');
    for (const [day, models] of Object.entries(raw.daily)) {
      if (!isDay(day)) throw new Error('daily contains an invalid day');
      if (!isObject(models)) throw new Error(`daily entry for ${day} is not an object`);
      const byModel: Record<string, TokenBucket> = {};
      for (const [rawModel, bucket] of Object.entries(models)) {
        if (typeof rawModel !== 'string' || rawModel === '') throw new Error(`daily entry for ${day} has no model`);
        if (!isObject(bucket)) throw new Error(`daily entry for ${day} has malformed model bucket`);
        const { requests, input, output, cacheRead, cacheWrite } = bucket;
        if (!isCount(requests) || requests < 1) throw new Error(`daily entry for ${day} has invalid request count`);
        if (![input, output, cacheRead, cacheWrite].every(isCount)) throw new Error(`daily entry for ${day} has invalid token counts`);
        const model = safeModel(rawModel);
        const parsedBucket: TokenBucket = { requests, input: input as number, cacheRead: cacheRead as number, cacheWrite: cacheWrite as number, cacheWrite1h: 0, output: output as number };
        if (byModel[model]) addDailyBucket(byModel[model], parsedBucket);
        else byModel[model] = parsedBucket;
      }
      if (Object.keys(byModel).length) daily[day] = byModel;
    }
  }
  const account = typeof raw.account === 'string' && raw.account.length > 0 && raw.account.length <= 256 ? raw.account : undefined;
  const lastFetchAt = isObject(raw.meta) && isTime(raw.meta.lastFetchAt) ? raw.meta.lastFetchAt : undefined;
  return { events, daily, ...(account !== undefined ? { account } : {}), ...(lastFetchAt !== undefined ? { lastFetchAt } : {}) };
}

/**
 * Converts monitor folded `daily` buckets into Cursor UsageRecords while guarding against UTC/local double-counting:
 * a day is imported only when dock holds zero event-level Cursor records on that day and, if events are present,
 * strictly before `earliestEventUtcDay - 1 day` (or, when events are empty, with zero held event-level Cursor records
 * on `day - 1`, `day`, and `day + 1`).
 */
export function cursorDailyRecords(
  daily: Record<string, Record<string, TokenBucket>>,
  incomingEvents: readonly UsageRecord[],
  heldRecords: Record<string, UsageRecord> = {},
): UsageRecord[] {
  const heldEventDays = new Set<string>();
  for (const rec of Object.values(heldRecords)) {
    if (rec.source === 'cursor' && !isCursorDailyId(rec.id)) heldEventDays.add(rec.day);
  }
  let earliestEventUtcDay: string | undefined;
  for (const rec of incomingEvents) {
    if (rec.source === 'cursor' && !isCursorDailyId(rec.id)) {
      if (earliestEventUtcDay === undefined || rec.day < earliestEventUtcDay) earliestEventUtcDay = rec.day;
    }
  }
  const cutoffDay = earliestEventUtcDay ? shiftDay(earliestEventUtcDay, -1) : undefined;
  const out: UsageRecord[] = [];
  for (const day of Object.keys(daily).sort(compareCodeUnits)) {
    if (heldEventDays.has(day)) continue;
    if (cutoffDay !== undefined) {
      if (!(day < cutoffDay)) continue;
    } else if (heldEventDays.has(shiftDay(day, -1)) || heldEventDays.has(shiftDay(day, 1))) {
      continue;
    }
    const byModel = daily[day];
    for (const model of Object.keys(byModel).sort(compareCodeUnits)) {
      const bucket = byModel[model];
      out.push({
        id: `${CURSOR_DAILY_PREFIX}${day}:${model}`,
        source: 'cursor',
        day,
        model,
        requests: bucket.requests,
        tokens: {
          input: bucket.input,
          cacheRead: bucket.cacheRead,
          cacheWrite: bucket.cacheWrite,
          cacheWrite1h: 0,
          output: bucket.output,
        },
      });
    }
  }
  return out;
}

const CURSOR_ID = /^(cursor:\d+:[0-9a-f]{10})(?::\d+)?$/;

/** One-to-one matching within an import: a held request may satisfy at most one incoming request. */
export class CursorMatcher {
  private readonly used = new Set<string>();
  private readonly groups = new Map<string, string[]>();
  constructor(private readonly held: Record<string, UsageRecord>) {
    for (const id of Object.keys(held)) {
      const base = CURSOR_ID.exec(id)?.[1];
      if (base) {
        let group = this.groups.get(base);
        if (!group) this.groups.set(base, group = []);
        group.push(id);
      }
    }
  }

  slot(rec: UsageRecord): string {
    const base = CURSOR_ID.exec(rec.id)?.[1];
    if (!base) return rec.id;
    const group = this.groups.get(base) ?? [];
    const slots = group.filter(id => !this.used.has(id));
    let id = slots.find(id => this.held[id].session === rec.session)
      ?? slots.find(id => !this.held[id].session || !rec.session);
    if (!id) {
      let n = 0;
      id = base;
      while (this.held[id] || this.used.has(id)) id = `${base}:${++n}`;
      group.push(id);
      this.groups.set(base, group);
    }
    this.used.add(id);
    return id;
  }
}
