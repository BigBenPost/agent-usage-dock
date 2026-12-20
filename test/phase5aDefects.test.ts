import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { DshParser } from '../src/collectors/dshParser';
import { readNewLines, timestampMs } from '../src/collectors/lines';
import { sharedDir } from '../src/paths';
import { tierOf } from '../src/projection';
import { activeSessionKeys } from '../src/sessionActivity';
import { parseStoreData } from '../src/store';
import { snapshotToConfig } from '../src/offlineSnapshot';
import { summarize } from '../src/summary';
import { Pricing } from '../src/pricing';
import { temporaryDirectory } from './temp';

test('S9: v1 baseline before uses provided source mtimeMs instead of Date.now()', () => {
  const mtime = Date.parse('2025-05-01T00:00:00Z');
  const parsed = parseStoreData(JSON.stringify({ version: 1, days: { '2025-04-30': {} } }), 'usage.json', mtime);
  assert.equal(parsed.legacy?.before, mtime);
});

test('S11: sharedDir rejects relative AGENT_USAGE_DOCK_HOME and legacy AGY_TOKEN_TRACKER_HOME', () => {
  const savedDock = process.env.AGENT_USAGE_DOCK_HOME;
  const savedLegacy = process.env.AGY_TOKEN_TRACKER_HOME;
  try {
    process.env.AGENT_USAGE_DOCK_HOME = 'relative/dock';
    assert.throws(() => sharedDir(), /AGENT_USAGE_DOCK_HOME.*absolute/);
    delete process.env.AGENT_USAGE_DOCK_HOME;
    process.env.AGY_TOKEN_TRACKER_HOME = 'relative/dir';
    assert.throws(() => sharedDir(), /AGY_TOKEN_TRACKER_HOME.*absolute/);
  } finally {
    if (savedDock === undefined) delete process.env.AGENT_USAGE_DOCK_HOME;
    else process.env.AGENT_USAGE_DOCK_HOME = savedDock;
    if (savedLegacy === undefined) delete process.env.AGY_TOKEN_TRACKER_HOME;
    else process.env.AGY_TOKEN_TRACKER_HOME = savedLegacy;
  }
});

test('R3: snapshotToConfig preserves cursorSyncIntervalHours', () => {
  const cfg = snapshotToConfig({
    schemaVersion: 1,
    pluginVersion: '1.5.0',
    exportedAt: '2026-12-01T00:00:00Z',
    now: 0,
    config: {
      rates: {}, correctionFactor: 1, budgetMode: 'tokens', budgetLimit: 0, tokenBudgetLimit: 0,
      warningThreshold: 0.75, criticalThreshold: 0.9, timeZone: 'UTC', dashboardTheme: 'dark',
      cursorSyncIntervalHours: 6,
    },
    data: { days: {}, sessions: {}, active: [] },
    sessionInfos: {},
  });
  assert.equal(cfg.cursorSyncIntervalHours, 6);
});

test('R4: activeSessionKeys rejects NaN and far-future mtimeMs', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const active = activeSessionKeys({
    '/a.jsonl': { mtimeMs: now - 1000, source: 'claude', session: 'live' },
    '/b.jsonl': { mtimeMs: NaN, source: 'claude', session: 'nan' },
    '/c.jsonl': { mtimeMs: now + 3_600_000, source: 'claude', session: 'future' },
  }, now);
  assert.deepEqual([...active], ['claude:live']);
});

test('R5: tierOf(NaN) defaults conservatively to peak', () => {
  assert.equal(tierOf(NaN), 'peak');
  assert.equal(tierOf(Infinity), 'peak');
});

test('R8: session row orders models by cost descending to match popup costliest dot', () => {
  const pricing = new Pricing();
  const s = summarize({
    days: {},
    sessions: {
      'antigravity:s1': {
        source: 'antigravity', id: 's1', first: 1, last: 2,
        days: {
          '2026-12-01': {
            // Alphabetically 'gemini-1.5-flash' comes before 'gemini-4-carbon', but carbon is far costlier.
            'gemini-1.5-flash': { requests: 1, input: 1000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 100 },
            'gemini-4-carbon': { requests: 1, input: 1_000_000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 500_000 },
          },
        },
      },
    },
  }, pricing, Date.parse('2026-12-01T12:00:00Z'));
  assert.equal(s.sessions[0].models[0], 'gemini-4-carbon');
});

test('C2: DSH parser retains complete calls before torn tail and resets badEnvelope on seed boundary', () => {
  const header = { type: 'session', version: 4, id: 's-torn', createdAt: 1000, isSeeded: true };
  const p = new DshParser(1);
  p.line(JSON.stringify(header));
  p.line('{bad-before-seed');
  p.line(JSON.stringify({ type: 'session/end-seed', seq: 0, time: 1001, data: { inherited: true } }));
  p.line(JSON.stringify({
    type: 'assistant/message', seq: 1, time: 1002,
    data: { turn: 0, step: 0, usage: { inputTokens: 10, outputTokens: 5 }, message: { source: { provider: 'deepseek', model: 'deepseek-flash' } } },
  }));
  p.line('{torn-tail');
  const res = p.finish();
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0].tokens.input, 10);
  assert.ok(res.problems.some(x => /Incomplete DSH/.test(x)));
});

test('C5 & C8: readNewLines skips full rescan after touch with same digest; timestampMs requires explicit offset', async () => {
  assert.equal(timestampMs('2026-12-01T10:00:00'), undefined);
  assert.ok(Number.isFinite(timestampMs('2026-12-01T10:00:00Z')));
  assert.ok(Number.isFinite(timestampMs('2026-12-01T18:00:00+08:00')));

  const dir = await temporaryDirectory('c5-touch-');
  const file = path.join(dir, 'log.jsonl');
  await fs.writeFile(file, '{"a":1}\n');
  let lines = 0;
  const s1 = await readNewLines(file, undefined, () => { lines++; });
  assert.equal(lines, 1);
  const future = new Date(Date.now() + 60_000);
  await fs.utimes(file, future, future);
  lines = 0;
  const s2 = await readNewLines(file, s1, () => { lines++; });
  assert.equal(lines, 0);
  assert.equal(s2, s1);
});
