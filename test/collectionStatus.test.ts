import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';
import { normalizeConfig } from '../src/configValues';
import { renderBody } from '../src/panelHtml';
import { Pricing } from '../src/pricing';
import { summarize, type Summary } from '../src/summary';

const NOW = Date.parse('2026-10-21T12:00:00Z');
const cfg = normalizeConfig({});
const attemptedAt = new Date(NOW).toISOString();

type Health = NonNullable<Summary['sourceHealth']>;

function withHealth(sourceHealth: Health, problems: string[] = []): Summary {
  return summarize({ days: {}, health: { root: '/store', attemptedAt, succeededAt: attemptedAt, problems }, sourceHealth }, new Pricing(), NOW);
}

const ok = (root: string): Health[keyof Health] => ({ root, status: 'ok', attemptedAt, succeededAt: attemptedAt, problems: [] });
const absent = (root: string): Health[keyof Health] => ({ root, status: 'not-found', attemptedAt, problems: [] });

const header = (summary: Summary) => {
  const { document } = parseHTML(renderBody(summary, cfg));
  return { document, summary: document.querySelector('[data-key="collection-status"] > summary')! };
};

test('the collapsed header names every tool with its state, the ones that are not installed included', () => {
  const { summary } = header(withHealth({ antigravity: absent('/home/me/.gemini/antigravity'), dsh: absent('/home/me/.dsh'), claude: ok('/home/me/.claude'), codex: ok('/home/me/.codex') }));
  const chips = [...summary.querySelectorAll('.health-chip')];
  assert.deepEqual(chips.map((chip) => chip.textContent), ['AntigravityNot installed', 'DSHNot installed', 'Claude CodeReady', 'CodexReady', 'OpenCodeNot scanned', 'CursorNo data']);
  assert.deepEqual(chips.map((chip) => chip.getAttribute('class')!.replace('health-chip ', '')), ['absent', 'absent', 'ready', 'ready', 'pending', 'absent']);
  assert.doesNotMatch(summary.textContent!, /Needs attention/, 'a tool that is not installed is not an issue');
  assert.doesNotMatch(summary.textContent!, /Not found/);
});

test('every state has its own wording: Ready, Incomplete, Disabled, Not installed, and Not scanned before the first scan', () => {
  const { summary } = header(withHealth({
    antigravity: ok('/a'),
    dsh: { root: '/d', status: 'incomplete', attemptedAt, problems: ['could not read'] },
    claude: { root: '/c', status: 'disabled', attemptedAt, problems: [] },
  }));
  assert.deepEqual([...summary.querySelectorAll('.health-chip')].map((chip) => chip.textContent), ['AntigravityReady', 'DSHIncomplete', 'Claude CodeDisabled', 'CodexNot scanned', 'OpenCodeNot scanned', 'CursorNo data']);
  assert.match(summary.querySelector('.health-flag')!.textContent!, /^Needs attention · 1 issue$/);
});

test('before the first scan the four tools that are scanned are listed as not scanned', () => {
  const { summary } = header(withHealth({}));
  assert.deepEqual([...summary.querySelectorAll('.health-chip em')].map((e) => e.textContent), ['Not scanned', 'Not scanned', 'Not scanned', 'Not scanned', 'Not scanned', 'No data']);
});

test('Cursor keeps nothing on this machine, so it is never scanned: it has records that were brought in, or it has none', () => {
  const none = header(withHealth({}));
  assert.match(none.document.querySelectorAll('.source-health')[5].textContent!, /CursorNo dataCursor keeps no usage on this machine, so its records come from a ledger that is brought in\./);
  assert.equal(none.document.querySelectorAll('.source-health')[5].querySelector('.health-facts'), null, 'no last success and no folder to name');
  const bucket = { requests: 1, input: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 1 };
  const brought = parseHTML(renderBody(summarize({ days: { '2026-09-02': { cursor: { 'composer-2.5': bucket } } }, health: { root: '/store', attemptedAt, succeededAt: attemptedAt, problems: [] } }, new Pricing(), NOW), cfg)).document;
  assert.deepEqual([...brought.querySelectorAll('.health-chip')].slice(-1).map((chip) => [chip.textContent, chip.getAttribute('class')]), [['CursorImported', 'health-chip ready']], 'the records may be in another month than the one on show');
  assert.match(brought.querySelectorAll('.source-health')[5].querySelector('.health-badge')!.getAttribute('class')!, /ready/);
  assert.doesNotMatch(brought.querySelector('[data-key="collection-status"] > summary')!.textContent!, /Needs attention/);
});

test('a source that is not installed has a card that says where it looked, with no last success to report', () => {
  const { document } = header(withHealth({ antigravity: ok('/a'), dsh: absent('/home/me/.dsh'), claude: ok('/c'), codex: ok('/x') }));
  const cards = [...document.querySelectorAll('.source-health')];
  assert.equal(cards.length, 6);
  assert.match(cards[1].textContent!, /DSHNot installedNo data folder at \/home\/me\/\.dsh\. DSH is not installed on this machine, or has not run here\./);
  assert.equal(cards[1].querySelector('.health-facts'), null);
  assert.equal(cards[1].querySelector('.diagnostic'), null);
  assert.match(cards[0].querySelector('.health-facts')!.textContent!, /Last success/);
});

test('the folder named on a card for an absent source is text, never markup', () => {
  const { document } = header(withHealth({ antigravity: absent('<b onclick="x">/nowhere</b>') }));
  const note = document.querySelector('.source-health .health-note')!;
  assert.equal(note.querySelector('b'), null);
  assert.match(note.textContent!, /<b onclick="x">\/nowhere<\/b>/);
});

test('trouble still comes first in the header, ahead of the four states, with the number of issues', () => {
  const { summary } = header(withHealth({ antigravity: absent('/a'), claude: { root: '/c', status: 'incomplete', attemptedAt, problems: ['one', 'two'] } }, ['three']));
  assert.match(summary.querySelector('.health-summary')!.firstElementChild!.textContent!, /^Needs attention · 3 issues$/);
});

test('Cursor follower states render disabled, Following, No ledger yet, and Incomplete cleanly, omitting interactive buttons offline', () => {
  const bucket = { requests: 2, input: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 20 };
  const ledger = '/home/me/.cursor-usage-monitor/usage.json';

  // Disabled without data + updatesAvailable
  const sDisabled = summarize({
    days: {},
    health: { root: '/store', attemptedAt, succeededAt: attemptedAt, problems: [] },
    sourceHealth: { cursor: { root: ledger, status: 'disabled', attemptedAt, problems: [] } },
    cursorSync: { updatesAvailable: true },
  }, new Pricing(), NOW);
  const docDisabled = parseHTML(renderBody(sDisabled, cfg)).document;
  const chipDisabled = [...docDisabled.querySelectorAll('.health-chip')].at(-1)!;
  assert.equal(chipDisabled.textContent, 'CursorSync off');
  assert.equal(chipDisabled.getAttribute('class'), 'health-chip absent');
  assert.doesNotMatch(docDisabled.querySelector('[data-key="collection-status"] > summary')!.textContent!, /Needs attention/);
  const cardDisabled = docDisabled.querySelectorAll('.source-health')[5];
  assert.match(cardDisabled.textContent!, /Newer usage is available in Cursor Usage Monitor/);
  assert.ok(cardDisabled.querySelector('[data-action="sync-cursor"]'));
  assert.ok(cardDisabled.querySelector('[data-action="enable-cursor-sync"]'));

  // Disabled with recorded Cursor data shows Imported (ready)
  const sDisabledRecorded = summarize({
    days: { '2026-10-20': { cursor: { 'composer-2.5': bucket } } },
    health: { root: '/store', attemptedAt, succeededAt: attemptedAt, problems: [] },
    sourceHealth: { cursor: { root: ledger, status: 'disabled', attemptedAt, problems: [] } },
    cursorSync: { updatesAvailable: false },
  }, new Pricing(), NOW);
  const docDisabledRec = parseHTML(renderBody(sDisabledRecorded, cfg)).document;
  const chipRec = [...docDisabledRec.querySelectorAll('.health-chip')].at(-1)!;
  assert.equal(chipRec.textContent, 'CursorImported');
  assert.equal(chipRec.getAttribute('class'), 'health-chip ready');

  // Following (ok) with monitorLastFetchAt, lastSyncedAt, cadence, accountChangedAt
  const sOk = summarize({
    days: { '2026-10-20': { cursor: { 'composer-2.5': bucket } } },
    health: { root: '/store', attemptedAt, succeededAt: attemptedAt, problems: [] },
    sourceHealth: { cursor: { root: ledger, status: 'ok', attemptedAt, succeededAt: attemptedAt, problems: [] } },
    cursorSync: {
      lastSyncedAt: attemptedAt,
      monitorLastFetchAt: NOW - 60_000,
      account: 'acct-2',
      previousAccount: 'acct-1',
      accountChangedAt: attemptedAt,
    },
  }, new Pricing(), NOW);
  const docOk = parseHTML(renderBody(sOk, normalizeConfig({ cursorSyncEnabled: true, cursorSyncIntervalHours: 24 }))).document;
  assert.equal([...docOk.querySelectorAll('.health-chip')].at(-1)!.textContent, 'CursorFollowing');
  const cardOk = docOk.querySelectorAll('.source-health')[5];
  assert.match(cardOk.textContent!, /Following Cursor Usage Monitor/);
  assert.match(cardOk.textContent!, /Monitor last fetch/);
  assert.match(cardOk.textContent!, /Every 24h/);
  assert.match(cardOk.textContent!, /Cursor account changed/);
  assert.equal(cardOk.querySelector('details code')?.textContent, ledger);
  assert.ok(cardOk.querySelector('[data-action="sync-cursor"]'));

  // Cadence 0h renders "On every refresh" and offline mode omits interactive buttons
  const docOffline = parseHTML(renderBody(sOk, normalizeConfig({ cursorSyncEnabled: true, cursorSyncIntervalHours: 0 }), undefined, { offline: { exportedAt: attemptedAt } })).document;
  assert.match(docOffline.querySelectorAll('.source-health')[5].textContent!, /On every refresh/);
  assert.equal(docOffline.querySelector('[data-action="sync-cursor"]'), null);
  assert.equal(docOffline.querySelector('[data-action="enable-cursor-sync"]'), null);

  // not-found renders No ledger yet (absent, never Needs attention)
  const sNotFound = summarize({
    days: {},
    health: { root: '/store', attemptedAt, succeededAt: attemptedAt, problems: [] },
    sourceHealth: { cursor: { root: ledger, status: 'not-found', attemptedAt, problems: [] } },
  }, new Pricing(), NOW);
  const htmlNotFound = renderBody(sNotFound, cfg);
  const docNotFound = parseHTML(htmlNotFound).document;
  assert.equal([...docNotFound.querySelectorAll('.health-chip')].at(-1)!.textContent, 'CursorNo ledger yet');
  assert.equal([...docNotFound.querySelectorAll('.health-chip')].at(-1)!.getAttribute('class'), 'health-chip absent');
  assert.doesNotMatch(htmlNotFound, /Needs attention|Incomplete scan/);
  assert.match(docNotFound.querySelectorAll('.source-health')[5].textContent!, new RegExp(ledger.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // incomplete raises Needs attention AND top Incomplete scan banner even when health.problems is empty
  const sIncomplete = summarize({
    days: {},
    health: { root: '/store', attemptedAt, succeededAt: attemptedAt, problems: [] },
    sourceHealth: { cursor: { root: ledger, status: 'incomplete', attemptedAt, problems: ['Cursor ledger is not valid JSON'] } },
  }, new Pricing(), NOW);
  const docIncomplete = parseHTML(renderBody(sIncomplete, cfg)).document;
  assert.equal([...docIncomplete.querySelectorAll('.health-chip')].at(-1)!.textContent, 'CursorIncomplete');
  assert.match(docIncomplete.querySelector('.banner.warn')!.textContent!, /Incomplete scan/);
  assert.match(docIncomplete.querySelector('.health-flag')!.textContent!, /Needs attention · 1 issue/);
  assert.match(docIncomplete.querySelectorAll('.source-health')[5].textContent!, /Cursor ledger is not valid JSON/);
});
