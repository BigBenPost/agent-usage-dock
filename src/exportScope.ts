import type { LegacyBaseline } from './reconcile';
import { TOKEN_KEYS, type DayRecord, type SessionRecord, type TokenBucket } from './types';
import { compareCodeUnits, isDay, isObject } from './validation';

/** Explicit UTC date filter for partial exports (monthly or inclusive date range). */
export type ExportScope =
  | { kind: 'month'; months: string[] }
  | { kind: 'range'; from?: string; to?: string };

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export const isMonth = (value: unknown): value is string => typeof value === 'string' && MONTH_RE.test(value);

/** Validates and normalizes an `ExportScope` (deduplicates/sorts months; strips empty range bounds). */
export function normalizeExportScope(scope: ExportScope): ExportScope {
  if (!isObject(scope)) throw new Error('Invalid export scope');
  if (scope.kind === 'month') {
    if (!Array.isArray(scope.months) || scope.months.length === 0) {
      throw new Error('Invalid export scope: at least one YYYY-MM month is required');
    }
    const clean: string[] = [];
    for (const raw of scope.months) {
      if (!isMonth(raw)) throw new Error(`Invalid export month: ${String(raw)} (expected YYYY-MM)`);
      clean.push(raw);
    }
    return { kind: 'month', months: [...new Set(clean)].sort(compareCodeUnits) };
  }
  if (scope.kind === 'range') {
    const from = scope.from === undefined || scope.from === '' ? undefined : scope.from;
    const to = scope.to === undefined || scope.to === '' ? undefined : scope.to;
    if (from === undefined && to === undefined) {
      throw new Error('Invalid date range: specify a start date, an end date, or both');
    }
    if (from !== undefined && !isDay(from)) {
      throw new Error(`Invalid start date: ${String(from)} (expected YYYY-MM-DD)`);
    }
    if (to !== undefined && !isDay(to)) {
      throw new Error(`Invalid end date: ${String(to)} (expected YYYY-MM-DD)`);
    }
    if (from !== undefined && to !== undefined && from > to) {
      throw new Error(`Invalid date range: start date ${from} is after end date ${to}`);
    }
    return {
      kind: 'range',
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    };
  }
  throw new Error(`Unsupported export scope kind: ${String((scope as { kind?: unknown }).kind)}`);
}

/** Strict runtime validator for persisted `meta.export_scope` values. */
export function isExportScope(value: unknown): value is ExportScope {
  if (!isObject(value)) return false;
  if (value.kind === 'month') {
    return Array.isArray(value.months)
      && value.months.length > 0
      && value.months.every(m => isMonth(m));
  }
  if (value.kind === 'range') {
    const hasFrom = value.from !== undefined;
    const hasTo = value.to !== undefined;
    if (!hasFrom && !hasTo) return false;
    if (hasFrom && (typeof value.from !== 'string' || !isDay(value.from))) return false;
    if (hasTo && (typeof value.to !== 'string' || !isDay(value.to))) return false;
    if (hasFrom && hasTo && (value.from as string) > (value.to as string)) return false;
    return true;
  }
  return false;
}

/** Builds a fast predicate matching UTC `YYYY-MM-DD` day strings against an `ExportScope`. */
export function createDayMatcher(scope?: ExportScope): (day: string) => boolean {
  if (!scope) return () => true;
  const normalized = normalizeExportScope(scope);
  if (normalized.kind === 'month') {
    const months = new Set(normalized.months);
    return (day: string) => months.has(day.slice(0, 7));
  }
  const { from, to } = normalized;
  return (day: string) => (from === undefined || day >= from) && (to === undefined || day <= to);
}

export function matchesExportScope(day: string, scope?: ExportScope): boolean {
  return createDayMatcher(scope)(day);
}

function monthIndex(ym: string): number {
  return Number(ym.slice(0, 4)) * 12 + (Number(ym.slice(5, 7)) - 1);
}

function isContiguousMonths(months: readonly string[]): boolean {
  for (let i = 1; i < months.length; i++) {
    if (monthIndex(months[i]) !== monthIndex(months[i - 1]) + 1) return false;
  }
  return true;
}

/** Human-readable scope description for notifications, CLI output, and restore-rejection errors. */
export function formatExportScope(scope: ExportScope): string {
  const normalized = normalizeExportScope(scope);
  if (normalized.kind === 'month') {
    const { months } = normalized;
    if (months.length <= 3) return months.join(', ');
    if (isContiguousMonths(months)) return `${months[0]}..${months[months.length - 1]}`;
    return `${months[0]}..${months[months.length - 1]} (${months.length} months)`;
  }
  const { from, to } = normalized;
  if (from && to) return from === to ? from : `${from}..${to}`;
  return from ? `from ${from}` : `through ${to}`;
}

/** Filename-safe scope tag (`[0-9a-z_-]+`) for default backup and CSV filenames. */
export function exportScopeFileTag(scope: ExportScope): string {
  const normalized = normalizeExportScope(scope);
  if (normalized.kind === 'month') {
    const { months } = normalized;
    if (months.length === 1) return months[0];
    if (months.length <= 3) return months.join('_');
    if (isContiguousMonths(months)) return `${months[0]}_to_${months[months.length - 1]}`;
    return `${months[0]}_to_${months[months.length - 1]}_${months.length}m`;
  }
  const { from, to } = normalized;
  if (from && to) return from === to ? from : `${from}_to_${to}`;
  return from ? `from_${from}` : `to_${to}`;
}

const hasUsageBucket = (bucket: TokenBucket): boolean =>
  bucket.requests > 0 || TOKEN_KEYS.some(k => bucket[k] > 0);

const hasUsageDay = (record: DayRecord): boolean =>
  Object.values(record).some(byModel => Object.values(byModel ?? {}).some(hasUsageBucket));

/** Recorded UTC months (`YYYY-MM`) with usage in `days`, newest first. */
export function availableMonthsFromDays(days: Record<string, DayRecord>): string[] {
  const months = new Set<string>();
  for (const [day, record] of Object.entries(days)) {
    if (isDay(day) && hasUsageDay(record)) months.add(day.slice(0, 7));
  }
  return [...months].sort((a, b) => compareCodeUnits(b, a));
}

/** Recorded UTC days (`YYYY-MM-DD`) with usage in `days`, oldest first. */
export function availableDaysFromDays(days: Record<string, DayRecord>): string[] {
  return Object.entries(days)
    .filter(([day, record]) => isDay(day) && hasUsageDay(record))
    .map(([day]) => day)
    .sort(compareCodeUnits);
}

/** Returns a filtered copy of `days` matching `scope` (or `days` unchanged when `scope` is omitted). */
export function filterDaysByScope(days: Record<string, DayRecord>, scope?: ExportScope): Record<string, DayRecord> {
  if (!scope) return days;
  const matches = createDayMatcher(scope);
  const out: Record<string, DayRecord> = {};
  for (const [day, record] of Object.entries(days)) {
    if (matches(day)) out[day] = record;
  }
  return out;
}

/** Filters a legacy pre-record baseline to `scope`, returning `undefined` when nothing remains. */
export function filterLegacyByScope(legacy: LegacyBaseline | undefined, scope?: ExportScope): LegacyBaseline | undefined {
  if (!legacy || !scope) return legacy;
  const matches = createDayMatcher(scope);
  const days: Record<string, DayRecord> = {};
  for (const [day, record] of Object.entries(legacy.days)) {
    if (matches(day)) days[day] = record;
  }
  let sessions: Record<string, SessionRecord> | undefined;
  if (legacy.sessions) {
    const kept: Record<string, SessionRecord> = {};
    for (const [key, session] of Object.entries(legacy.sessions)) {
      const sessionDays: Record<string, SessionRecord['days'][string]> = {};
      for (const [day, byModel] of Object.entries(session.days)) {
        if (matches(day)) sessionDays[day] = byModel;
      }
      if (Object.keys(sessionDays).length > 0) {
        kept[key] = { ...session, days: sessionDays };
      }
    }
    if (Object.keys(kept).length > 0) sessions = kept;
  }
  if (Object.keys(days).length === 0 && !sessions) return undefined;
  return {
    days,
    before: legacy.before,
    ...(sessions ? { sessions } : {}),
  };
}
