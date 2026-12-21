import { timestampMs } from './collectors/lines';
import { cursorRecordFromEvent } from './cursorLedger';
import type { UsageRecord } from './types';
import { isDay, safeKey } from './validation';

export const CURSOR_CSV_REQUIRED_COLUMNS = [
  'Date',
  'Model',
  'Input (w/o Cache Write)',
  'Cache Read',
  'Output Tokens',
] as const;

const CACHE_WRITE_COLUMN = 'Input (w/ Cache Write)';
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/** Reads only the first non-empty CSV record so non-CSV files are rejected without scanning the whole input. */
function parseFirstCsvRow(input: string): string[] | undefined {
  const text = stripBom(input);
  let i = 0;
  while (i < text.length && (text[i] === '\r' || text[i] === '\n')) i++;
  if (i >= text.length) return undefined;

  const row: string[] = [];
  let field = '';
  let inQuotes = false;
  let justClosedQuote = false;
  let fieldStarted = false;

  for (; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (justClosedQuote && ch !== ',' && ch !== '\r' && ch !== '\n') {
      return undefined;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
      justClosedQuote = false;
    } else if (ch === '\r' || ch === '\n') {
      row.push(field);
      return row;
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (inQuotes) return undefined;
  row.push(field);
  return row;
}

function parseCsvRows(input: string): { rowNumber: number; fields: string[] }[] {
  const text = stripBom(input);
  const rows: { rowNumber: number; fields: string[] }[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let justClosedQuote = false;
  let fieldStarted = false;
  let rowNumber = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (justClosedQuote && ch !== ',' && ch !== '\r' && ch !== '\n') {
      throw new Error(`unexpected character after closing quote at row ${rowNumber}`);
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
      justClosedQuote = false;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (!(row.length === 1 && row[0] === '' && !fieldStarted)) {
        rows.push({ rowNumber, fields: row });
      }
      row = [];
      field = '';
      fieldStarted = false;
      justClosedQuote = false;
      rowNumber++;
    } else {
      field += ch;
      fieldStarted = true;
    }
  }

  if (inQuotes) {
    throw new Error(`unterminated quoted field at row ${rowNumber}`);
  }
  if (fieldStarted || row.length > 0) {
    row.push(field);
    rows.push({ rowNumber, fields: row });
  }
  return rows;
}

function parseDateMs(raw: string, rowNumber: number): number {
  const value = raw.trim();
  if (!ISO_TIMESTAMP.test(value) || !isDay(value.slice(0, 10))) {
    throw new Error(`row ${rowNumber} has an invalid Date`);
  }
  const time = timestampMs(value);
  if (time === undefined || !Number.isSafeInteger(time)) {
    throw new Error(`row ${rowNumber} has an invalid Date`);
  }
  return time;
}

function parseTokenCount(raw: string, column: string, rowNumber: number): number {
  const value = raw.trim();
  if (value === '') return 0;
  if (!/^\d+$/.test(value)) {
    throw new Error(`row ${rowNumber} has an invalid ${column} count`);
  }
  const count = Number(value);
  if (!Number.isSafeInteger(count)) {
    throw new Error(`row ${rowNumber} has an invalid ${column} count`);
  }
  return count;
}

/** True when the first CSV record contains every required Cursor usage-export header column. */
export function isCursorCsvHeader(text: string): boolean {
  const header = parseFirstCsvRow(text);
  if (!header) return false;
  const cols = new Set(header);
  return CURSOR_CSV_REQUIRED_COLUMNS.every(col => cols.has(col));
}

/**
 * Parses a Cursor dashboard usage-export CSV into Cursor UsageRecords sharing the exact id scheme of `cursorRecords`.
 * Ignores user email, Cursor's charged `Cost`, `Kind`, and any extra columns; empty token cells count as zero-token requests.
 */
export function cursorCsvRecords(text: string): UsageRecord[] {
  const rows = parseCsvRows(text);
  const headerRow = rows[0];
  if (!headerRow) {
    throw new Error(`missing required columns: ${CURSOR_CSV_REQUIRED_COLUMNS.join(', ')}`);
  }

  const colIndex = new Map<string, number>();
  headerRow.fields.forEach((name, idx) => {
    if (!colIndex.has(name)) colIndex.set(name, idx);
  });

  const missing = CURSOR_CSV_REQUIRED_COLUMNS.filter(col => !colIndex.has(col));
  if (missing.length) {
    throw new Error(`missing required ${missing.length === 1 ? 'column' : 'columns'}: ${missing.join(', ')}`);
  }

  const dateIdx = colIndex.get('Date')!;
  const modelIdx = colIndex.get('Model')!;
  const inputIdx = colIndex.get('Input (w/o Cache Write)')!;
  const cacheReadIdx = colIndex.get('Cache Read')!;
  const outputIdx = colIndex.get('Output Tokens')!;
  const cacheWriteIdx = colIndex.get(CACHE_WRITE_COLUMN);
  const headerWidth = headerRow.fields.length;

  const taken = new Map<string, number>();
  const records: UsageRecord[] = [];

  for (let i = 1; i < rows.length; i++) {
    const { rowNumber, fields } = rows[i];
    if (fields.length < headerWidth) {
      throw new Error(`row ${rowNumber} has fewer columns than the header`);
    }
    const time = parseDateMs(fields[dateIdx], rowNumber);
    const model = fields[modelIdx];
    if (!model || !model.trim()) {
      throw new Error(`row ${rowNumber} has no Model`);
    }
    if (!safeKey(model) || /[\r\n\0]/.test(model)) {
      throw new Error(`row ${rowNumber} has an invalid Model`);
    }
    const input = parseTokenCount(fields[inputIdx], 'Input (w/o Cache Write)', rowNumber);
    const cacheWrite = cacheWriteIdx === undefined ? 0 : parseTokenCount(fields[cacheWriteIdx], CACHE_WRITE_COLUMN, rowNumber);
    const cacheRead = parseTokenCount(fields[cacheReadIdx], 'Cache Read', rowNumber);
    const output = parseTokenCount(fields[outputIdx], 'Output Tokens', rowNumber);

    records.push(cursorRecordFromEvent(taken, time, model, input, output, cacheRead, cacheWrite));
  }

  return records;
}
