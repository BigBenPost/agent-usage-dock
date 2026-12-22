import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { recordedDshSession, type RecordedDshSession } from './collectors/dsh';
import { archiveDir, backupDir } from './backup';
import { installCli } from './cliInstall';
import { Config, inheritedRates, ownRates, readConfig, SECTION, settingTarget } from './config';
import { SessionProvider, UsagePanel } from './panel';
import { buildOfflineSnapshot, ExportCancelledError, renderOfflineHtml } from './offlineExport';
import { renderSessionDetail, renderSessionError, renderSessionMissing } from './panelHtml';
import { dataPaths, dshHome, sharedCliFile, sharedDir, sharedStoreFile } from './paths';
import { publishPrivateFile } from './privateFiles';
import { Pricing, type Rate } from './pricing';
import { rateChoices, rateOverride } from './rateEdit';
import { UsageStatusBar } from './statusBar';
import { UsageRuntime, type UsageSnapshot } from './usageRuntime';
import { activeSessionKeys } from './sessionActivity';
import { buildSessionDetail, findSession } from './sessionDetail';
import { findSessionLog, readSessionInfo } from './sessionInfo';
import { monthLabel, pinnedMonth, summarize, Summary, toCsv } from './summary';
import {
  availableDaysFromDays,
  availableMonthsFromDays,
  exportScopeFileTag,
  filterDaysByScope,
  formatExportScope,
  normalizeExportScope,
  type ExportScope,
} from './exportScope';
import { isDisplayZone } from './timeZone';
import { TOKEN_KEYS, type DayRecord, type SessionRecord } from './types';
import { isDay } from './validation';

const RETRY = 'Retry';
const OPEN_DATA_FOLDER = 'Open Data Folder';
const SHOW_LOG = 'Show Log';
declare const __DOCK_BUNDLE_VERSION__: string | undefined;

const collectionConfigKey = (c: Config): string => JSON.stringify([
  c.antigravityEnabled, c.antigravityHome,
  c.dshEnabled, c.dshHome,
  c.claudeEnabled, c.claudeHome,
  c.codexEnabled, c.codexHome,
  c.opencodeEnabled, c.opencodeHome,
  c.cursorSyncEnabled, c.cursorSyncIntervalHours, c.cursorMonitorHome,
]);

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('agent-usage-dock');
  const statusBar = new UsageStatusBar();
  context.subscriptions.push(log, statusBar);

  let cfg: Config = readConfig();
  let pricing = new Pricing(cfg.rates, cfg.correctionFactor);
  const RECORDS_HINT_KEY = 'agyTokenTracker.recordsHint';
  const runtime = new UsageRuntime({
    recordsHint: Number(context.globalState?.get?.(RECORDS_HINT_KEY) ?? 0) || 0,
    onRecordsHint: (count) => { void context.globalState?.update?.(RECORDS_HINT_KEY, count); },
  });
  context.subscriptions.push(runtime);
  let store: { data: UsageSnapshot } | undefined;
  let summary: Summary | undefined;
  let viewMonth: string | undefined;
  let inFlight: Promise<void> | undefined;
  let rerun = false;
  let rerunForceCursor = false;
  let rerunManual = false;
  let timer: NodeJS.Timeout | undefined;
  let midnightTimer: NodeJS.Timeout | undefined;
  let armedSeconds: number | undefined;
  let loading: Promise<void> | undefined;
  let warning: Promise<void> | undefined;
  let loadFailure: string | undefined;
  let reportedFailure = '';
  let lastProblems = '';
  let lastDamageNoticeShown = '';
  const cancellation = new AbortController();
  context.subscriptions.push({ dispose: () => cancellation.abort() });

  const stamp = () => new Date().toISOString();
  /** Logs every notice, but shows the same warning toast only once (the worker drains its copy after one reply). */
  const showDamageNotice = (notice: string | undefined): void => {
    if (!notice) return;
    log.appendLine(`${stamp()} ${notice}`);
    if (notice === lastDamageNoticeShown) return;
    lastDamageNoticeShown = notice;
    void vscode.window.showWarningMessage(`agent-usage-dock: ${notice}`);
  };
  const activeKeys = (): Set<string> => activeSessionKeys(store?.data.files ?? {}, Date.now());
  const input = (data: UsageSnapshot) => ({
    ...data,
    active: activeKeys(),
    storage: {
      ledger: sharedStoreFile(),
      archive: archiveDir(sharedStoreFile()),
      ...(data.deviceId ? { deviceId: data.deviceId } : {}),
      ...(data.importedDevices ? { importedDevices: data.importedDevices } : {}),
    },
  });

  const dashboard = (): Summary | undefined => (store && summary && viewMonth ? summarize(input(store.data), pricing, Date.now(), viewMonth) : summary);

  const render = (): void => {
    if (!store) return;
    summary = summarize(input(store.data), pricing);
    viewMonth = pinnedMonth(viewMonth, summary.months, summary.month);
    statusBar.update(summary, cfg);
    const shown = dashboard();
    if (UsagePanel.isOpen && shown) UsagePanel.update(shown, cfg);
  };

  const loadStore = (manual = false): Promise<void> => (loading ??= (async () => {
    try {
      const opened = await runtime.load({ manual });
      if (opened.unchanged) throw new Error('Initial load did not return store snapshot');
      for (const aside of opened.recovered ?? []) {
        log.appendLine('Corrupt store preserved at ' + aside);
        void vscode.window.showWarningMessage('agent-usage-dock: damaged working store preserved; recovering from the archive.');
      }
      showDamageNotice(opened.damageNotice);
      store = { data: opened.data };
      loadFailure = undefined;
      if (reportedFailure) log.appendLine(`${stamp()} stored usage loaded after an earlier failure`);
      reportedFailure = '';
      render();
      // Stable copy of the CLI. Waiting for its lock must not hold the commands back.
      void installCli(path.join(context.extensionPath, 'dist', 'cli.js'), sharedCliFile()).catch((err) => {
        log.appendLine(`Could not install CLI: ${err}`);
      });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      loadFailure = text;
      if (text !== reportedFailure) {
        reportedFailure = text;
        log.appendLine(`${stamp()} could not load stored usage: ${err instanceof Error ? err.stack : text}`);
      }
      statusBar.showError('could not load stored usage');
    }
  })().finally(() => { loading = undefined; }));

  const ensureStore = async (manual = false): Promise<{ data: UsageSnapshot } | undefined> => {
    if (!store) await loadStore(manual);
    return store;
  };

  const unavailable = (): Promise<void> => {
    if (warning) return warning;
    const shown: Promise<void> = (async () => {
      const message = loadFailure
        ? `agent-usage-dock could not load its stored usage: ${loadFailure}`
        : 'agent-usage-dock is still loading its stored usage. Try again in a moment.';
      const choice = await vscode.window.showWarningMessage(message, RETRY, OPEN_DATA_FOLDER, SHOW_LOG);
      warning = undefined;
      if (choice === RETRY) {
        if (await ensureStore(true)) void poll();
        else await unavailable();
      } else if (choice === OPEN_DATA_FOLDER) {
        await vscode.env.openExternal(vscode.Uri.file(sharedDir()));
      } else if (choice === SHOW_LOG) {
        log.show(true);
      }
    })().finally(() => { if (warning === shown) warning = undefined; });
    return (warning = shown);
  };

  const runPoll = async (rebuild = false, forceCursorSync = false, manual = false): Promise<void> => {
    const current = await ensureStore(manual);
    if (!current) return;
    const started = Date.now();
    try {
      const reply = await runtime.refresh(cfg, rebuild, forceCursorSync, { manual });
      for (const aside of reply.recovered ?? []) {
        log.appendLine('Corrupt store preserved at ' + aside);
        void vscode.window.showWarningMessage('agent-usage-dock: damaged working store preserved; recovering from the archive.');
      }
      showDamageNotice(reply.damageNotice);
      if (reply.unchanged) {
        current.data = {
          ...current.data,
          ...(reply.health !== undefined ? { health: reply.health } : {}),
          ...(reply.sourceHealth !== undefined ? { sourceHealth: reply.sourceHealth } : {}),
          ...(reply.cursorSync !== undefined ? { cursorSync: reply.cursorSync } : {}),
        };
      } else {
        current.data = reply.data;
      }
      const { changed, files, problems, backup } = reply.result!;
      if (reply.pruneError) log.appendLine(`${stamp()} could not forget logs that are gone: ${reply.pruneError}`);
      if (backup) log.appendLine(`${stamp()} rebuild: history saved to ${backup}`);
      render();
      const unread = problems.join('\n');
      if (unread !== lastProblems) {
        lastProblems = unread;
        if (unread) log.appendLine(`${stamp()} unreadable logs:\n${unread}`);
      }
      if (changed) {
        log.appendLine(`${stamp()} ${changed} usage records added or updated from ${files} files in ${Date.now() - started} ms`);
      }
    } catch (err) {
      log.appendLine(`${stamp()} poll failed: ${err instanceof Error ? err.stack : String(err)}`);
      statusBar.showError(err instanceof Error ? err.message : String(err));
      return;
    }
  };

  const setTimeZone = (zone: unknown): void => {
    if (!isDisplayZone(zone)) return;
    const config = vscode.workspace.getConfiguration(SECTION);
    void Promise.resolve(config.update('timeZone', zone, settingTarget(config, 'timeZone'))).then(undefined, (err) =>
      log.appendLine(`${stamp()} could not save time zone: ${err instanceof Error ? err.message : String(err)}`),
    );
  };

  let cachedDsh: { id: string; session: RecordedDshSession } | undefined;
  const dshSession = async (current: { data: UsageSnapshot }, id: string) => {
    const session = await recordedDshSession(current.data.files, id, dshHome(cfg.dshHome), cachedDsh?.id === id ? cachedDsh.session : undefined, cancellation.signal);
    if (session) cachedDsh = { id, session };
    return session;
  };
  const sessionLog = (rec: SessionRecord) => findSessionLog(rec.source, rec.id, dataPaths(cfg.antigravityHome).brain, cfg, store?.data.files);

  const configureRates = async (): Promise<void> => {
    const shown = dashboard();
    if (!shown) return;
    const choices = rateChoices(shown.models, pricing);
    if (!choices.length) {
      void vscode.window.showInformationMessage('agent-usage-dock: no models recorded in the selected month.');
      return;
    }
    const choice = await vscode.window.showQuickPick(choices, { title: 'Configure Rates', placeHolder: 'Choose a model and provider route', matchOnDescription: true, matchOnDetail: true });
    if (!choice) return;
    const labels: Record<keyof Rate, string> = { input: 'Input', output: 'Output', cacheRead: 'Cache read', cacheWrite: 'Cache write', cacheWrite1h: 'Cache write (1h)' };
    const rateConfig = vscode.workspace.getConfiguration(SECTION);
    const existing = ownRates(rateConfig)[choice.key];
    const inheritedOverrides = inheritedRates(rateConfig, choice.key);
    const fallback = new Pricing(inheritedOverrides).rateFor(choice.model.model, choice.model.source, choice.provider);
    const inherited: Partial<Rate> = {};
    const answers: Partial<Record<keyof Rate, string>> = {};
    for (const key of TOKEN_KEYS) {
      if (fallback && !fallback.missing?.includes(key)) inherited[key] = key === 'cacheWrite1h' ? fallback.cacheWrite1h ?? fallback.cacheWrite : fallback[key];
      const value = await vscode.window.showInputBox({
        title: `${choice.label} · ${labels[key]}`,
        value: existing?.[key]?.toString() ?? '',
        prompt: `USD per million tokens. Blank follows ${inherited[key] ?? 'the inherited rate (currently unpriced)'}.`,
        ignoreFocusOut: true,
        validateInput: text => !text.trim() || (Number.isFinite(Number(text)) && Number(text) >= 0) ? undefined : 'Enter a non-negative rate or leave it blank',
      });
      if (value === undefined) return;
      answers[key] = value;
    }
    const config = vscode.workspace.getConfiguration(SECTION);
    const rates = { ...ownRates(config) };
    const override = rateOverride(answers, inherited);
    if (Object.keys(override).length) rates[choice.key] = override;
    else delete rates[choice.key];
    if (!existing && !Object.keys(override).length) return;
    await config.update('rates', rates, settingTarget(config, 'rates'));
  };

  const sessionProvider: SessionProvider = {
    detail: async (key) => {
      try {
        const current = store;
        const rec = findSession(current?.data.sessions, key);
        if (!current || !rec) return renderSessionMissing();
        const dsh = rec.source === 'dsh' ? await dshSession(current, rec.id) : undefined;
        const file = rec.source === 'dsh' ? dsh?.file : await sessionLog(rec);
        const info = dsh ? { ...dsh, file: path.dirname(dsh.file), folder: true }
          : file ? await readSessionInfo(rec.source, file, rec.id).catch(() => undefined) : undefined;
        return renderSessionDetail(buildSessionDetail(key, rec, pricing, viewMonth ?? summary?.month ?? '', info, activeKeys().has(key)), cfg.timeZone);
      } catch (err) {
        log.appendLine(`${stamp()} session details failed: ${err instanceof Error ? err.stack : String(err)}`);
        return renderSessionError();
      }
    },
    openLog: async (key) => {
      try {
        const current = store;
        const rec = findSession(current?.data.sessions, key);
        const file = !current ? undefined : rec?.source === 'dsh' ? (await dshSession(current, rec.id))?.file : rec && await sessionLog(rec);
        if (!file) {
          void vscode.window.showInformationMessage('agent-usage-dock: log file not found.');
          return;
        }
        if (rec?.source === 'dsh' || rec?.source === 'opencode') { await vscode.env.openExternal(vscode.Uri.file(path.dirname(file))); return; }
        await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true, viewColumn: vscode.ViewColumn.Beside });
      } catch (err) {
        void vscode.window.showWarningMessage(`agent-usage-dock: could not open log (${err instanceof Error ? err.message : String(err)}).`);
      }
    },
    setMonth: (requested) => {
      if (!summary) return;
      viewMonth = pinnedMonth(requested, summary.months, summary.month);
      render();
    },
    setTimeZone,
    configureRates,
    syncCursor: () => syncCursorNow(),
    enableCursorSync: () => enableCursorSync(),
  };

  /** One serialized store-mutating operation at a time. Concurrent refreshes or settings changes latch `rerun` and drain before releasing `inFlight`. */
  const serialize = (work: () => Promise<void>, initialManual = false): Promise<void> => {
    const task = (async () => {
      try {
        await work();
        while (rerun) {
          const forceCursor = rerunForceCursor;
          rerun = false;
          rerunForceCursor = false;
          const rerunAsManual = initialManual || rerunManual;
          rerunManual = false;
          await runPoll(false, forceCursor, rerunAsManual);
        }
      } finally {
        inFlight = undefined;
      }
    })();
    inFlight = task;
    return task;
  };
  const start = (rebuild = false, forceCursorSync = false, manual = false): Promise<void> =>
    serialize(() => runPoll(rebuild, forceCursorSync, manual), manual);
  const poll = (): Promise<void> => inFlight ?? start();
  const refreshNow = (): Promise<void> => {
    if (inFlight) { rerun = true; rerunManual = true; return inFlight.then(() => undefined); }
    return start(false, false, true);
  };
  const syncCursorNow = (): Promise<void> => {
    if (inFlight) {
      rerun = true;
      rerunForceCursor = true;
      rerunManual = true;
      return inFlight;
    }
    return start(false, true, true);
  };
  const enableCursorSync = async (): Promise<void> => {
    const wasEnabled = cfg.cursorSyncEnabled === true;
    const config = vscode.workspace.getConfiguration(SECTION);
    await config.update('cursorSyncEnabled', true, vscode.ConfigurationTarget.Global);
    if (wasEnabled) await syncCursorNow();
  };

  const schedule = (): void => {
    if (timer) clearInterval(timer);
    armedSeconds = cfg.pollIntervalSeconds;
    timer = setInterval(() => void poll(), armedSeconds * 1000);
  };

  // Re-render just after UTC midnight so "today" and month rollovers never go stale (R6).
  const scheduleMidnight = (): void => {
    if (midnightTimer) clearTimeout(midnightTimer);
    const delay = 86_400_000 - (Date.now() % 86_400_000) + 1000;
    midnightTimer = setTimeout(() => {
      render();
      scheduleMidnight();
    }, delay);
    midnightTimer.unref?.();
  };

  const setBudget = async (): Promise<void> => {
    const config = vscode.workspace.getConfiguration(SECTION);
    const money = cfg.budgetMode === 'cost';
    const current = money ? cfg.budgetLimit : cfg.tokenBudgetLimit ?? 0;
    const value = await vscode.window.showInputBox({
      title: money ? 'Set Monthly Estimated Cost Budget' : 'Set Monthly Token Budget',
      prompt: money ? 'Monthly estimated cost budget in dollars. 0 disables the budget.' : 'Monthly token budget in millions of tokens (e.g. 50 = 50M tokens). Enter 0 to turn off budget indicators.',
      value: current.toString(),
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? undefined : money ? 'Enter a non-negative dollar amount' : 'Enter a non-negative number in millions of tokens'),
    });
    if (value === undefined) return;
    const budget = Number(value);
    const key = money ? 'budgetLimit' : 'tokenBudgetLimit';
    await config.update(key, budget, settingTarget(config, key));
    void vscode.window.showInformationMessage(budget === 0 ? 'agent-usage-dock: budget indicators turned off.' : `agent-usage-dock: monthly budget set to ${budget}${money ? ' dollars' : 'M tokens'}.`);
  };

  const openPanel = () => {
    if (!UsagePanel.isOpen) viewMonth = undefined;
    const shown = dashboard();
    if (shown) UsagePanel.show(shown, cfg, sessionProvider, vscode.Uri.joinPath(context.extensionUri, 'media', 'gemini.svg'));
  };

  const pickExportScope = async (
    days: Record<string, DayRecord>,
    kind: 'backup' | 'csv',
  ): Promise<{ cancelled: true } | { cancelled: false; scope?: ExportScope }> => {
    const months = availableMonthsFromDays(days);
    if (months.length === 0) return { cancelled: false };
    const title = kind === 'backup' ? 'Export Backup: Scope' : 'Export CSV: Scope';
    const selected = viewMonth && months.includes(viewMonth) ? viewMonth : undefined;
    const preferred = selected ?? months[0];

    type ChoiceItem = vscode.QuickPickItem & { action: 'all' | 'single' | 'months' | 'range'; month?: string };
    const choices: ChoiceItem[] = [
      {
        label: kind === 'backup' ? 'All data (full backup)' : 'All data',
        description: kind === 'backup' ? 'All recorded months; can be used with restore' : 'All recorded months',
        action: 'all',
      },
      {
        label: selected ? `Selected month (${preferred})` : `Latest month (${preferred})`,
        description: `${monthLabel(preferred)} (UTC)`,
        action: 'single',
        month: preferred,
      },
    ];
    if (months.length > 1) {
      choices.push({
        label: 'Choose months…',
        description: `Pick one or more of ${months.length} recorded months (UTC)`,
        action: 'months',
      });
    }
    choices.push({
      label: 'Date range (UTC)…',
      description: 'Specify start and/or end date (YYYY-MM-DD)',
      action: 'range',
    });

    const picked = await vscode.window.showQuickPick(choices, { title, placeHolder: 'Choose what to export' });
    if (!picked) return { cancelled: true };
    if (picked.action === 'all') return { cancelled: false };
    if (picked.action === 'single' && picked.month) {
      return { cancelled: false, scope: normalizeExportScope({ kind: 'month', months: [picked.month] }) };
    }
    if (picked.action === 'months') {
      const monthItems = months.map(m => ({ label: m, description: `${monthLabel(m)} (UTC)`, picked: m === preferred }));
      const selectedMonths = await vscode.window.showQuickPick(monthItems, {
        title: `${title} — Choose Months (UTC)`,
        placeHolder: 'Select one or more UTC months',
        canPickMany: true,
      });
      const chosen = selectedMonths === undefined ? [] : Array.isArray(selectedMonths) ? selectedMonths : [selectedMonths];
      if (chosen.length === 0) return { cancelled: true };
      return { cancelled: false, scope: normalizeExportScope({ kind: 'month', months: chosen.map(item => item.label) }) };
    }

    const recordedDays = availableDaysFromDays(days);
    const monthDays = recordedDays.filter(day => day.startsWith(`${preferred}-`));
    const defaultFrom = monthDays[0] ?? recordedDays[0] ?? '';
    const defaultTo = monthDays[monthDays.length - 1] ?? recordedDays[recordedDays.length - 1] ?? '';

    const rawFrom = await vscode.window.showInputBox({
      title: `${title} — Start Date (UTC, 1/2)`,
      prompt: 'Start date in YYYY-MM-DD (UTC), or leave blank for no start bound.',
      value: defaultFrom,
      validateInput: (value) => {
        const trimmed = value.trim();
        return !trimmed || isDay(trimmed) ? undefined : 'Enter a valid UTC date as YYYY-MM-DD, or leave blank.';
      },
    });
    if (rawFrom === undefined) return { cancelled: true };
    const from = rawFrom.trim() || undefined;
    if (from !== undefined && !isDay(from)) {
      void vscode.window.showWarningMessage(`agent-usage-dock: invalid start date "${from}" (expected YYYY-MM-DD).`);
      return { cancelled: true };
    }

    const rawTo = await vscode.window.showInputBox({
      title: `${title} — End Date (UTC, 2/2)`,
      prompt: 'End date in YYYY-MM-DD (UTC), or leave blank for no end bound.',
      value: defaultTo,
      validateInput: (value) => {
        const trimmed = value.trim();
        if (!trimmed) return from ? undefined : 'Enter at least a start date or an end date.';
        if (!isDay(trimmed)) return 'Enter a valid UTC date as YYYY-MM-DD, or leave blank.';
        if (from && trimmed < from) return `End date must be on or after ${from}.`;
        return undefined;
      },
    });
    if (rawTo === undefined) return { cancelled: true };
    const to = rawTo.trim() || undefined;
    if (!from && !to) {
      void vscode.window.showWarningMessage('agent-usage-dock: enter at least a start date or an end date.');
      return { cancelled: true };
    }
    if (to !== undefined && !isDay(to)) {
      void vscode.window.showWarningMessage(`agent-usage-dock: invalid end date "${to}" (expected YYYY-MM-DD).`);
      return { cancelled: true };
    }
    if (from && to && from > to) {
      void vscode.window.showWarningMessage(`agent-usage-dock: start date ${from} is after end date ${to}.`);
      return { cancelled: true };
    }

    const scope = normalizeExportScope({ kind: 'range', ...(from ? { from } : {}), ...(to ? { to } : {}) });
    if (Object.keys(filterDaysByScope(days, scope)).length === 0) {
      void vscode.window.showInformationMessage(`agent-usage-dock: no usage recorded for ${formatExportScope(scope)}.`);
      return { cancelled: true };
    }
    return { cancelled: false, scope };
  };

  const exportCsv = async () => {
    const current = store;
    if (!current) return;
    const picked = await pickExportScope(current.data.days, 'csv');
    if (picked.cancelled) return;
    const fileName = picked.scope
      ? `agent-usage-dock-${exportScopeFileTag(picked.scope)}.csv`
      : 'agent-usage-dock.csv';
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), fileName)),
      filters: { CSV: ['csv'] },
    });
    if (uri) await vscode.workspace.fs.writeFile(uri, Buffer.from('\uFEFF' + toCsv(filterDaysByScope(current.data.days, picked.scope), pricing), 'utf8'));
  };

  const exportOfflineHtml = async () => {
    const current = store;
    if (!current) return;
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `agent-usage-dock-${today}.html`)),
      filters: { HTML: ['html'] },
      title: 'Export Offline HTML (contains session metadata and first prompt summaries — store privately)',
    });
    if (!uri) return;

    try {
      const html = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'agent-usage-dock: Exporting offline HTML', cancellable: true },
        async (progress, token) => {
          const controller = new AbortController();
          const abortAll = () => controller.abort();
          const sub = token.onCancellationRequested(abortAll);
          cancellation.signal.addEventListener('abort', abortAll);
          if (cancellation.signal.aborted) abortAll();
          try {
            progress.report({ message: 'Refreshing local usage…' });
            await refreshNow();
            if (token.isCancellationRequested || controller.signal.aborted) throw new ExportCancelledError();

            const themeKind = vscode.window.activeColorTheme?.kind;
            const resolvedTheme = themeKind === vscode.ColorThemeKind.Dark || themeKind === vscode.ColorThemeKind.HighContrast ? 'dark' : 'light';
            const pluginVersion = typeof __DOCK_BUNDLE_VERSION__ === 'string'
              ? __DOCK_BUNDLE_VERSION__
              : (context.extension?.packageJSON as { version?: string } | undefined)?.version ?? '1.4.0';

            let lastPct = 0;
            const snapshot = await buildOfflineSnapshot(current.data, cfg, {
              pluginVersion,
              resolvedTheme,
              signal: controller.signal,
              onProgress: (done, total) => {
                const pct = total > 0 ? Math.floor((done / total) * 100) : 100;
                const increment = Math.max(0, pct - lastPct);
                lastPct = pct;
                progress.report({ message: `Collecting session details (${done}/${total})…`, increment });
              },
            });
            if (token.isCancellationRequested || controller.signal.aborted) throw new ExportCancelledError();
            progress.report({ message: 'Generating HTML…' });
            return renderOfflineHtml(snapshot);
          } finally {
            sub.dispose();
            cancellation.signal.removeEventListener('abort', abortAll);
          }
        },
      );
      if (uri.scheme === 'file') {
        await publishPrivateFile(uri.fsPath, html);
        void vscode.window.showInformationMessage('agent-usage-dock: Offline HTML exported (mode 0600). It contains session metadata and first prompt summaries — keep it in a private location.');
      } else {
        await vscode.workspace.fs.writeFile(uri, Buffer.from(html, 'utf8'));
        void vscode.window.showWarningMessage('agent-usage-dock: Offline HTML exported to a non-local location where owner-only permissions (0600) cannot be enforced. It contains session metadata and first prompt summaries — store it privately.');
      }
    } catch (err) {
      if (err instanceof ExportCancelledError) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.appendLine(`${stamp()} offline HTML export failed: ${err instanceof Error ? err.stack : msg}`);
      void vscode.window.showErrorMessage(`agent-usage-dock: could not export offline HTML (${msg}).`);
    }
  };

  const exportBackup = async () => {
    await refreshNow();
    const current = store;
    if (!current) return;
    const picked = await pickExportScope(current.data.days, 'backup');
    if (picked.cancelled) return;
    const scope = picked.scope;
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const deviceId = current.data.deviceId ?? 'device';
    const suffix = scope ? exportScopeFileTag(scope) : today;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `agent-usage-dock-${deviceId}-${suffix}.db.gz`)),
      filters: { 'Portable backup (*.db.gz)': ['gz'] },
      saveLabel: 'Export Backup',
    });
    if (!uri) return;
    if (uri.scheme !== 'file') {
      void vscode.window.showWarningMessage('agent-usage-dock: Export Backup needs a local file (file: URI).');
      return;
    }
    try {
      const reply = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'agent-usage-dock: Exporting Backup' },
        async (progress) => {
          progress.report({ message: scope ? `Writing a validated backup (${formatExportScope(scope)})…` : 'Writing a validated snapshot…' });
          return runtime.exportBackup(uri.fsPath, scope);
        },
      );
      const done = reply.exportBackup;
      const id = done?.deviceId ?? deviceId;
      const scopeTag = done?.scope ? ` (${formatExportScope(done.scope)})` : '';
      log.appendLine(`${stamp()} export backup: ${uri.fsPath} (device ${id}, ${done?.recordCount ?? 0} records${done?.scope ? `, scope ${formatExportScope(done.scope)}` : ''})`);
      void vscode.window.showInformationMessage(`agent-usage-dock: Exported ${done?.recordCount ?? 0} records${scopeTag} to ${uri.fsPath} from device ${id}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.appendLine(`${stamp()} export backup failed: ${err instanceof Error ? err.stack : msg}`);
      void vscode.window.showErrorMessage(`agent-usage-dock: could not export backup (${msg}).`);
    }
  };

  const importBackup = async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Import Backup',
      filters: { 'Backup, ledger or CSV (.db.gz, .db, .json, .csv)': ['gz', 'db', 'json', 'csv'] },
    });
    const uri = picked?.[0];
    if (!uri) return;
    if (uri.scheme !== 'file') {
      void vscode.window.showWarningMessage('agent-usage-dock: Import Backup needs a local file (file: URI).');
      return;
    }
    const runImport = async (): Promise<void> => {
      try {
        const reply = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'agent-usage-dock: Importing Backup' },
          async (progress) => {
            progress.report({ message: 'Merging records from the backup…' });
            return runtime.importBackup(uri.fsPath);
          },
        );
        if ('data' in reply) {
          if (store) store.data = reply.data; else store = { data: reply.data };
          render();
        }
        const imported = reply.importBackup;
        if (!imported) return;
        const from = imported.sourceDeviceId ?? 'unknown device';
        const scopeTag = imported.exportScope ? ` (${formatExportScope(imported.exportScope)})` : '';
        if (imported.added > 0) {
          void vscode.window.showInformationMessage(`agent-usage-dock: Imported ${imported.added} new records${scopeTag} from ${from} (${imported.afterRecords} total).`);
        } else if (imported.sameDevice) {
          void vscode.window.showInformationMessage(`agent-usage-dock: Already up to date — this backup${scopeTag} is from this device (${from}).`);
        } else {
          void vscode.window.showInformationMessage(`agent-usage-dock: Already up to date — 0 new records${scopeTag} from ${from} (${imported.afterRecords} total).`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.appendLine(`${stamp()} import backup failed: ${err instanceof Error ? err.stack : msg}`);
        void vscode.window.showErrorMessage(`agent-usage-dock: could not import backup (${msg}).`);
      }
    };
    while (inFlight) await inFlight;
    await serialize(runImport);
  };

  const rebuildHistory = async () => {
    const ok = await vscode.window.showWarningMessage(
      `Rebuild re-reads enabled local source logs still on disk and merges them with the permanent history archive. Backups are saved in ${backupDir(sharedStoreFile())}.`,
      { modal: true },
      'Rebuild',
    );
    if (ok !== 'Rebuild') return;
    while (inFlight) await inFlight;
    await start(true);
  };

  /** Every command is registered before the store is read, so a store that cannot be loaded does not leave "command not found" behind. */
  const command = (id: string, run: () => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, () => (store ? run() : unavailable())));

  context.subscriptions.push({ dispose: () => { if (timer) clearInterval(timer); if (midnightTimer) clearTimeout(midnightTimer); } });
  command('agyTokenTracker.refresh', () => refreshNow());
  command('agyTokenTracker.openPanel', openPanel);
  command('agyTokenTracker.setBudget', setBudget);
  command('agyTokenTracker.configureRates', configureRates);
  command('agyTokenTracker.exportCsv', exportCsv);
  command('agyTokenTracker.exportOfflineHtml', exportOfflineHtml);
  command('agyTokenTracker.rebuildHistory', rebuildHistory);
  command('agyTokenTracker.syncCursor', syncCursorNow);
  command('agyTokenTracker.exportBackup', exportBackup);
  command('agyTokenTracker.importBackup', importBackup);
  // Backward-compatible aliases
  command('agyTokenMonitor.refresh', () => refreshNow());
  command('agyTokenMonitor.openPanel', openPanel);
  command('agyTokenMonitor.setBudget', setBudget);
  command('agyTokenMonitor.exportCsv', exportCsv);
  command('agyTokenMonitor.rebuildHistory', rebuildHistory);

  context.subscriptions.push(
    vscode.window.onDidChangeActiveColorTheme(() => render()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(SECTION) && !e.affectsConfiguration('agyTokenMonitor')) return;
      const prev = cfg;
      cfg = readConfig();
      pricing = new Pricing(cfg.rates, cfg.correctionFactor);
      if (cfg.pollIntervalSeconds !== armedSeconds) schedule();
      render();
      runtime.resetBackoff();
      const justEnabledCursor = !prev.cursorSyncEnabled && cfg.cursorSyncEnabled === true;
      if (justEnabledCursor) {
        if (inFlight) { rerun = true; rerunForceCursor = true; }
        else void start(false, true);
      } else if (collectionConfigKey(prev) !== collectionConfigKey(cfg)) {
        if (inFlight) rerun = true;
        else void poll();
      }
    }),
  );

  schedule();
  scheduleMidnight();
  void poll();
}

export function deactivate(): void {}
