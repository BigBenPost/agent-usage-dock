import { parentPort } from 'worker_threads';
import type { Config } from './config';
import { ensureCutover } from './cutover';
import { CorruptDatabaseError, StorageUnavailableError } from './db';
import { refreshUsageV4 } from './ingest';
import { claudeHome, codexHome, cursorMonitorHome, dataPaths, dshHome, opencodeDbOverride, opencodeHome, sharedStoreFile } from './paths';
import { exportPortableSnapshotTo, publishSnapshot } from './snapshot';
import type { ExportScope } from './exportScope';
import { SqliteUsageStore } from './sqliteStore';
import { projectFiles, type RuntimeReply, type UsageSnapshot } from './usageRuntime';

const port = parentPort!;
const cancellation = new AbortController();
const activeCancels = new Map<number, AbortController>();
let store: SqliteUsageStore | undefined;
let lastPrunedRoots = '';
let lastFullSignature = '';
let lastDamageNotice: string | undefined;
let queue = Promise.resolve();

/** One-shot damage notice: every reply that carries it drains it, so 60 s polls don't repeat the toast. */
function takeDamageNotice(): string | undefined {
  const notice = lastDamageNotice;
  lastDamageNotice = undefined;
  return notice;
}

/** Storage warnings (foreign host, non-WAL filesystem) stay visible in health.problems after the toast drains. */
function withLocationWarnings(data: SqliteUsageStore['data'], warnings: readonly string[]): void {
  if (!warnings.length) return;
  const base = data.health;
  data.health = {
    root: base?.root ?? '',
    attemptedAt: base?.attemptedAt ?? new Date().toISOString(),
    ...(base?.succeededAt !== undefined ? { succeededAt: base.succeededAt } : {}),
    problems: [...new Set([...(base?.problems ?? []), ...warnings])],
  };
}

function replyHealth(health: SqliteUsageStore['data']['health'], attemptedAt: string): SqliteUsageStore['data']['health'] {
  if (!health) return health;
  return {
    ...health,
    attemptedAt,
    ...(health.problems.length === 0 ? { succeededAt: attemptedAt } : {}),
  };
}

function buildSlimSnapshot(data: SqliteUsageStore['data'], attemptedAt?: string): UsageSnapshot {
  const { records: _records, files, legacy, ...rest } = data;
  return {
    ...rest,
    ...(attemptedAt !== undefined && rest.health ? { health: replyHealth(rest.health, attemptedAt) } : {}),
    files: projectFiles(files),
    legacyHistory: !!legacy && Object.keys(legacy.days).length > 0,
  };
}

function dataSignature(data: SqliteUsageStore['data']): string {
  return JSON.stringify({
    days: data.days,
    sessions: data.sessions,
    firstDay: data.firstDay,
    hiddenSessions: data.hiddenSessions,
    legacyHistory: !!data.legacy && Object.keys(data.legacy.days).length > 0,
    files: projectFiles(data.files),
    deviceId: data.deviceId,
    importedDevices: data.importedDevices,
  });
}

async function ensureOpen(id: number): Promise<SqliteUsageStore> {
  if (store && !store.handle.isClosed) return store;
  const dbFile = sharedStoreFile();
  port.postMessage({ id, progress: { bytes: 0, rows: 0, phase: 'scan' } });
  const cutover = await ensureCutover(dbFile, { surface: 'editor' });
  if (cutover.warnings.length) lastDamageNotice = cutover.warnings.join(' ');
  const opened = await SqliteUsageStore.open(dbFile, { surface: 'editor', allowEmpty: true, resident: 'summary' });
  if (opened.locationWarnings.length) {
    lastDamageNotice = [lastDamageNotice, ...opened.locationWarnings].filter(Boolean).join(' ');
    withLocationWarnings(opened.data, opened.locationWarnings);
  }
  store = opened;
  return opened;
}

port.on('message', (message: { id: number; type: string; cfg: Config; rebuild: boolean; forceCursorSync?: boolean; targetPath?: string; sourcePath?: string; scope?: ExportScope }) => {
  if (message.type === 'dispose') {
    cancellation.abort();
    for (const c of activeCancels.values()) c.abort();
    void queue.finally(() => {
      store?.close();
      port.close();
    });
    return;
  }
  if (message.type === 'cancel') {
    if (message.id !== undefined) activeCancels.get(message.id)?.abort();
    else for (const c of activeCancels.values()) c.abort();
    return;
  }
  const reqAbort = new AbortController();
  const onDispose = () => reqAbort.abort();
  cancellation.signal.addEventListener('abort', onDispose, { once: true });
  activeCancels.set(message.id, reqAbort);

  queue = queue.then(async () => {
    try {
      reqAbort.signal.throwIfAborted();
      const s = await ensureOpen(message.id);

      if (message.type === 'exportBackup') {
        if (!message.targetPath) throw new Error('Export Backup needs a target file path');
        const emitProgress = () => port.postMessage({ id: message.id, progress: { bytes: 0, rows: 0, phase: 'snapshot' } });
        emitProgress();
        const heartbeat = setInterval(emitProgress, 10_000);
        heartbeat.unref?.();
        let exported;
        try {
          exported = await exportPortableSnapshotTo(s.file, message.targetPath, {
            onProgress: emitProgress,
            ...(message.scope ? { scope: message.scope } : {}),
          });
        } finally {
          clearInterval(heartbeat);
        }
        port.postMessage({
          id: message.id,
          reply: {
            unchanged: true,
            exportBackup: {
              path: exported.file,
              ...(s.meta.deviceId ? { deviceId: s.meta.deviceId } : {}),
              recordCount: exported.recordCount,
              ...(exported.scope ? { scope: exported.scope } : {}),
            },
            recordCount: s.recordCount,
            recordsRev: s.meta.recordsRev,
          },
        });
        return;
      }

      if (message.type === 'importBackup') {
        if (!message.sourcePath) throw new Error('Import Backup needs a source backup path');
        const emitProgress = (phase: 'scan' | 'lock-wait' = 'scan') =>
          port.postMessage({ id: message.id, progress: { bytes: 0, rows: 0, phase } });
        emitProgress('scan');
        const heartbeat = setInterval(() => emitProgress('scan'), 10_000);
        heartbeat.unref?.();
        let imported;
        try {
          imported = await s.absorb(message.sourcePath, {
            signal: reqAbort.signal,
            onWaitProgress: () => emitProgress('lock-wait'),
          });
        } finally {
          clearInterval(heartbeat);
        }
        if (!imported.ok) throw new Error(`file not found: ${message.sourcePath}`);
        withLocationWarnings(s.data, s.locationWarnings);
        lastFullSignature = dataSignature(s.data);
        const damageNotice = takeDamageNotice();
        port.postMessage({
          id: message.id,
          reply: {
            data: buildSlimSnapshot(s.data),
            recovered: [],
            ...(damageNotice ? { damageNotice } : {}),
            importBackup: {
              added: imported.added,
              beforeRecords: imported.beforeRecords,
              afterRecords: imported.afterRecords,
              ...(imported.sourceDeviceId ? { sourceDeviceId: imported.sourceDeviceId } : {}),
              sameDevice: imported.sameDevice,
              ...(imported.exportScope ? { exportScope: imported.exportScope } : {}),
            },
            recordCount: s.recordCount,
            recordsRev: s.meta.recordsRev,
          },
        });
        return;
      }

      if (message.type === 'refresh') {
        const cfg = message.cfg;
        let residentUpdated = false;
        const result = await refreshUsageV4(s.handle, cfg.antigravityHome, message.rebuild, {
          ...cfg,
          source: 'all',
          forceCursorSync: Boolean(message.forceCursorSync),
          signal: reqAbort.signal,
          resident: 'summary',
          residentData: s.data,
          residentEpoch: s.meta.epoch,
          residentRecordsRev: s.meta.recordsRev,
          onProgress: (progress) => port.postMessage({ id: message.id, progress }),
          onBeforeRebuild: async () => {
            port.postMessage({ id: message.id, progress: { bytes: 0, rows: 0, phase: 'snapshot' } });
            const snap = await publishSnapshot(s.file, 'pre-rebuild', { handle: s.handle });
            return snap.file;
          },
          onBeforeFirstWrite: async (nowMs) => {
            port.postMessage({ id: message.id, progress: { bytes: 0, rows: 0, phase: 'snapshot' } });
            await publishSnapshot(s.file, 'daily', { now: nowMs, handle: s.handle });
          },
          onResidentUpdate: (data, recordCount, recordsRev, epoch, meta) => {
            residentUpdated = true;
            withLocationWarnings(data, s.locationWarnings);
            s.data = data;
            s.recordCount = recordCount;
            if (meta) {
              s.meta = {
                ...meta,
                ...(data.health ? { health: data.health } : {}),
              };
            } else {
              s.meta = {
                role: s.meta.role,
                ...(s.meta.appVersion ? { appVersion: s.meta.appVersion } : {}),
                epoch,
                recordsRev,
                snapshotRev: s.meta.snapshotRev,
                filesSeq: s.meta.filesSeq,
                ...(s.meta.migration ? { migration: s.meta.migration } : {}),
                ...(s.meta.migratedFrom ? { migratedFrom: s.meta.migratedFrom } : {}),
                ...(s.meta.lastWriter ? { lastWriter: s.meta.lastWriter } : {}),
                ...(data.deviceId ? { deviceId: data.deviceId } : {}),
                ...(data.importedDevices ? { importedDevices: data.importedDevices } : {}),
                ...(data.legacy ? { legacy: data.legacy } : {}),
                ...(data.hiddenSessions ? { hiddenSessions: data.hiddenSessions } : {}),
                ...(data.firstDay ? { firstDay: data.firstDay } : {}),
                ...(data.health ? { health: data.health } : {}),
                ...(data.sourceHealth ? { sourceHealth: data.sourceHealth } : {}),
                ...(data.cursorSync ? { cursorSync: data.cursorSync } : {}),
              };
            }
          },
          onInvalidate: () => {
            residentUpdated = true;
            s.reload();
            withLocationWarnings(s.data, s.locationWarnings);
          },
        });

        let pruneError: string | undefined;
        const ocOverride = opencodeDbOverride();
        const roots = [dataPaths(cfg.antigravityHome).home, dshHome(cfg.dshHome), claudeHome(cfg.claudeHome), codexHome(cfg.codexHome), opencodeHome(cfg.opencodeHome), cursorMonitorHome(cfg.cursorMonitorHome)];
        const exactFiles = ocOverride ? [ocOverride] : [];
        const rootsKey = JSON.stringify({ roots, exactFiles });
        if (rootsKey !== lastPrunedRoots) {
          try {
            const removed = await s.pruneFiles(roots, exactFiles);
            if (removed > 0) residentUpdated = true;
            lastPrunedRoots = rootsKey;
          } catch (error) { pruneError = String(error); }
        }

        const slimResult = {
          changed: result.changed,
          files: result.files,
          problems: result.problems,
          sources: result.sources,
          backup: result.backup,
        };
        const sig = !message.rebuild && !residentUpdated && lastFullSignature !== '' ? lastFullSignature : dataSignature(s.data);
        if (!message.rebuild && sig === lastFullSignature) {
          const damageNotice = takeDamageNotice();
          const reply: RuntimeReply = {
            unchanged: true,
            health: replyHealth(s.data.health, result.attemptedAt),
            sourceHealth: s.data.sourceHealth,
            cursorSync: s.data.cursorSync,
            result: slimResult,
            recovered: [],
            ...(damageNotice ? { damageNotice } : {}),
            ...(pruneError ? { pruneError } : {}),
            recordCount: s.recordCount,
            recordsRev: result.recordsRev,
          };
          port.postMessage({ id: message.id, reply });
          return;
        }
        lastFullSignature = sig;
        const damageNotice = takeDamageNotice();
        const reply: RuntimeReply = {
          data: buildSlimSnapshot(s.data, result.attemptedAt),
          result: slimResult,
          recovered: [],
          ...(damageNotice ? { damageNotice } : {}),
          ...(pruneError ? { pruneError } : {}),
          recordCount: s.recordCount,
          recordsRev: result.recordsRev,
        };
        port.postMessage({ id: message.id, reply });
        return;
      }

      lastFullSignature = dataSignature(s.data);
      const damageNotice = takeDamageNotice();
      const reply: RuntimeReply = {
        data: buildSlimSnapshot(s.data),
        recovered: [],
        ...(damageNotice ? { damageNotice } : {}),
        recordCount: s.recordCount,
        recordsRev: s.meta.recordsRev,
      };
      port.postMessage({ id: message.id, reply });
    } catch (error) {
      if (error instanceof CorruptDatabaseError) {
        lastDamageNotice = error.physical
          ? 'store damaged: close every window and run cli.js recover'
          : `store invalid (${error.message}): close every window and run cli.js recover`;
        port.postMessage({ id: message.id, error: takeDamageNotice() });
        return;
      }
      if (error instanceof StorageUnavailableError) {
        lastDamageNotice = error.message;
        port.postMessage({ id: message.id, error: takeDamageNotice() });
        return;
      }
      port.postMessage({ id: message.id, error: error instanceof Error ? error.message : String(error) });
    } finally {
      activeCancels.delete(message.id);
      cancellation.signal.removeEventListener('abort', onDispose);
    }
  });
});
