import { promises as fs } from 'fs';
import { ensureCutover } from './cutover';
import {
  assertWriteRuntime,
  classifyDatabase,
  probeNodeSqlite,
  sqliteOpenPath,
  storageUnavailableMessage,
  suppressSqliteExperimentalWarning,
  walResetSafe,
} from './db';
import { refreshUsageV4 } from './ingest';
import { legacyDirFor, sharedDir, sharedStoreFile } from './paths';
import { checkPosixHolders, legacyDiskBytes, recoverStore } from './recover';
import { exportPortableSnapshotTo, exportRollbackPair, exportV3Json, publishSnapshot, restoreFromSnapshot } from './snapshot';
import { formatExportScope, isMonth, normalizeExportScope, type ExportScope } from './exportScope';
import { SqliteUsageStore, validateStore } from './sqliteStore';
import { SOURCE_LABELS, SOURCES, type Source } from './types';
import { isDay } from './validation';

suppressSqliteExperimentalWarning();

const USAGE = `agent-usage-dock CLI
  node cli.js flush [--source ${SOURCES.join('|')}|all]
                    [--home PATH] [--dsh-home PATH] [--claude-home PATH] [--codex-home PATH]
                    [--cursor-monitor-home PATH] [--opencode-home PATH]
                                      read selected local logs (default: antigravity)
  node cli.js import <file>           import and merge a v1-v3 JSON store, Cursor ledger/CSV, or v4 .db/.db.gz
  node cli.js export <file> [--month YYYY-MM[,...]] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
                                      export a v3 JSON or portable .db.gz snapshot (read-only)
  node cli.js export --rollback <dir> export a consistent v3 store + archive + SHA256SUMS pair for rollback
  node cli.js restore <backup.db.gz>  restore the shared store in-place from a validated .db.gz snapshot
  node cli.js recover [--confirm-no-other-windows] [--start-empty --i-understand-facts-may-be-lost]
                                      quarantine a physically damaged store and recover from the newest valid backup
  node cli.js check [--holders]       inspect store health, runtime SQLite gate, holders, and legacy v3 disk bytes
  node cli.js help | --help | -h      print this text`;

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(USAGE);
    return 0;
  }

  // Read-only commands: work whenever node:sqlite exists, even if SQLite < 3.51.3 (D1, D7 Option D).
  if (cmd === 'check') {
    const args = process.argv.slice(3);
    if (args.some(a => a !== '--holders')) { console.error(USAGE); return 2; }
    const showHolders = args.includes('--holders');
    const probe = probeNodeSqlite();
    const dbFile = sharedStoreFile();
    const legDir = legacyDirFor(dbFile);
    const legacyBytes = await legacyDiskBytes(sharedDir())
      + (legDir !== sharedDir() ? await legacyDiskBytes(legDir) : 0);
    if (!probe.available) {
      console.error(storageUnavailableMessage('cli', undefined, process.versions.node));
      console.log(`Legacy v3 files on disk: ${(legacyBytes / (1024 * 1024)).toFixed(2)} MiB`);
      return 1;
    }
    const safe = walResetSafe(probe.sqliteVersion);
    console.log(`Runtime: Node ${process.versions.node}, SQLite ${probe.sqliteVersion} (WAL-reset safe: ${safe ? 'yes' : 'NO'})`);
    const cls = await classifyDatabase(dbFile, probe.mod);
    console.log(`Store ${dbFile}: ${cls.kind}`);
    let broken = false;
    if (cls.kind === 'working') {
      const db = new probe.mod.DatabaseSync(sqliteOpenPath(dbFile), { readOnly: true });
      try {
        const verdict = validateStore(db);
        if (verdict.valid) {
          const uv = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
          const ver = verdict.meta.appVersion ? `${verdict.meta.appVersion} (user_version ${uv})` : `user_version ${uv}`;
          console.log(`Health: OK (${verdict.recordCount} records, ${verdict.dayCount} days, ${verdict.sessionCount} sessions, rev ${verdict.meta.recordsRev}, snapshot_rev ${verdict.meta.snapshotRev}, version ${ver})`);
          if (verdict.meta.deviceId) console.log(`Device ID: ${verdict.meta.deviceId}`);
          for (const [id, peer] of Object.entries(verdict.meta.importedDevices ?? {})) {
            console.log(`Imported device: ${id} (last imported ${peer.lastImportedAt}, records added ${peer.recordsAdded}, total imported ${peer.totalImported})`);
          }
        } else {
          console.error(`Health: INVALID (${verdict.reason})`);
          broken = true;
        }
      } finally {
        db.close();
      }
    } else if (cls.kind === 'corrupt-physical') {
      console.error(`Health: DAMAGED (${cls.reason})`);
      broken = true;
    } else if (cls.kind === 'upgradeable-v150') {
      console.error('Health: UPGRADE REQUIRED (legacy KV records table; open the extension or run "cli.js flush")');
      broken = true;
    } else if (cls.kind !== 'uninitialized') {
      const detail = cls.kind === 'newer-version' || cls.kind === 'older-version'
        ? `${cls.kind}, user_version ${cls.userVersion}`
        : `${cls.kind}, ${cls.reason}`;
      console.error(`Health: UNUSABLE (${detail})`);
      broken = true;
    }
    if (showHolders) {
      const holders = await checkPosixHolders(dbFile);
      console.log(`Holders: ${holders.toolAvailable ? (holders.pids.length ? holders.pids.join(', ') : 'none') : 'lsof unavailable'}`);
    }
    console.log(`Legacy v3 files on disk: ${(legacyBytes / (1024 * 1024)).toFixed(2)} MiB`);
    return safe && !broken ? 0 : 1;
  }

  if (cmd === 'export') {
    const args = process.argv.slice(3);
    const probe = probeNodeSqlite();
    if (!probe.available) {
      console.error(storageUnavailableMessage('cli', undefined, process.versions.node));
      return 1;
    }
    const dbFile = sharedStoreFile();
    if (args[0] === '--rollback') {
      const dir = args[1];
      if (!dir || args.length !== 2) { console.error(USAGE); return 2; }
      const pair = await exportRollbackPair(dbFile, dir);
      console.log(`Exported rollback pair to ${dir}: ${pair.recordCount} records (${pair.storeFile}, ${pair.archiveFile}, ${pair.checksumFile}).`);
      return 0;
    }
    let outFile: string | undefined;
    const months: string[] = [];
    let from: string | undefined;
    let to: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--month' || arg === '--from' || arg === '--to') {
        const value = args[++i];
        if (!value || value.startsWith('--')) { console.error(USAGE); return 2; }
        if (arg === '--month') {
          for (const part of value.split(',')) {
            const trimmed = part.trim();
            if (!isMonth(trimmed)) {
              console.error(`ERROR: invalid --month value "${trimmed}" (expected YYYY-MM)`);
              return 2;
            }
            months.push(trimmed);
          }
        } else if (arg === '--from') {
          if (from !== undefined) { console.error(USAGE); return 2; }
          if (!isDay(value)) {
            console.error(`ERROR: invalid --from date "${value}" (expected YYYY-MM-DD)`);
            return 2;
          }
          from = value;
        } else {
          if (to !== undefined) { console.error(USAGE); return 2; }
          if (!isDay(value)) {
            console.error(`ERROR: invalid --to date "${value}" (expected YYYY-MM-DD)`);
            return 2;
          }
          to = value;
        }
      } else if (arg.startsWith('--') || outFile !== undefined) {
        console.error(USAGE);
        return 2;
      } else {
        outFile = arg;
      }
    }
    if (!outFile) { console.error(USAGE); return 2; }
    if (months.length > 0 && (from !== undefined || to !== undefined)) {
      console.error('ERROR: cannot combine --month with --from/--to');
      return 2;
    }
    if (from !== undefined && to !== undefined && from > to) {
      console.error(`ERROR: --from date ${from} is after --to date ${to}`);
      return 2;
    }
    const scope: ExportScope | undefined = months.length > 0
      ? normalizeExportScope({ kind: 'month', months })
      : (from !== undefined || to !== undefined)
        ? normalizeExportScope({ kind: 'range', ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) })
        : undefined;
    const scopeSuffix = scope ? ` (${formatExportScope(scope)})` : '';
    if (outFile.toLowerCase().endsWith('.db.gz') || outFile.toLowerCase().endsWith('.gz')) {
      const exported = await exportPortableSnapshotTo(dbFile, outFile, { ...(scope ? { scope } : {}) });
      console.log(`Exported ${dbFile} to ${outFile}${scopeSuffix}: ${exported.recordCount} records.`);
      return 0;
    }
    const exported = await exportV3Json(dbFile, outFile, { ...(scope ? { scope } : {}) });
    console.log(`Exported ${dbFile} to ${outFile}${scopeSuffix}: ${exported.recordCount} records across ${exported.days} days, ${exported.sessions} sessions.`);
    return 0;
  }

  if (!['flush', 'import', 'restore', 'recover'].includes(cmd ?? '')) {
    console.error(USAGE);
    return 2;
  }

  // Write commands: enforce Node/SQLite WAL-reset gate cleanly BEFORE touching any database (D1, D7 Option D).
  try {
    assertWriteRuntime('cli');
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const dbFile = sharedStoreFile();

  if (cmd === 'recover') {
    const args = process.argv.slice(3);
    const allowed = new Set(['--confirm-no-other-windows', '--start-empty', '--i-understand-facts-may-be-lost']);
    if (args.some(a => !allowed.has(a))) { console.error(USAGE); return 2; }
    const res = await recoverStore(dbFile, {
      confirmNoOtherWindows: args.includes('--confirm-no-other-windows'),
      startEmpty: args.includes('--start-empty'),
      understandFactsMayBeLost: args.includes('--i-understand-facts-may-be-lost'),
    });
    if (res.quarantineDir) console.log(`Quarantined damaged files to ${res.quarantineDir}.`);
    console.log(`Recovered ${dbFile} from ${res.recoveredFrom}: ${res.recordCount} records (rev ${res.recordsRev}).`);
    return 0;
  }

  if (cmd === 'restore') {
    const backupFile = process.argv[3];
    if (!backupFile || process.argv.length !== 4) { console.error(USAGE); return 2; }
    await ensureCutover(dbFile, { surface: 'cli', skipInitialSnapshot: true });
    const store = await SqliteUsageStore.open(dbFile, { surface: 'cli', resident: false });
    try {
      const res = await restoreFromSnapshot(store.handle, backupFile);
      console.log(`Restored ${dbFile} from ${backupFile}: ${res.recordCount} records (rev ${res.recordsRev}${res.preRestoreBackup ? `, pre-restore saved to ${res.preRestoreBackup}` : ''}).`);
      return 0;
    } finally {
      store.close();
    }
  }

  if (cmd === 'import') {
    const file = process.argv[3];
    if (!file || process.argv.length !== 4) { console.error(USAGE); return 2; }
    await ensureCutover(dbFile, { surface: 'cli' });
    const store = await SqliteUsageStore.open(dbFile, { surface: 'cli', resident: 'summary' });
    try {
      const res = await store.absorb(file);
      if (!res.ok) {
        console.error(`ERROR: file not found: ${file}`);
        return 1;
      }
      const scopeSuffix = res.exportScope ? ` (${formatExportScope(res.exportScope)})` : '';
      console.log(`Imported ${file}${scopeSuffix} into ${dbFile}: ${res.added} new records added (total ${res.afterRecords} records across ${Object.keys(store.data.days).length} days, ${Object.keys(store.data.sessions ?? {}).length} sessions).`);
      return 0;
    } finally {
      store.close();
    }
  }

  // `flush`
  const args = process.argv.slice(3);
  let source: Source | 'all' = 'antigravity';
  const homes: Partial<Record<string, string>> = {};
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!['--home', '--source', '--dsh-home', '--claude-home', '--codex-home', '--opencode-home', '--cursor-monitor-home'].includes(flag) || !value || value.startsWith('--') || seen.has(flag)) { console.error(USAGE); return 2; }
    seen.add(flag);
    if (flag === '--source') {
      const selected = value === 'all' ? value : SOURCES.find(s => s === value);
      if (!selected) { console.error(USAGE); return 2; }
      source = selected;
    } else {
      homes[flag] = value;
    }
  }

  const cutover = await ensureCutover(dbFile, { surface: 'cli' });
  for (const w of cutover.warnings) console.error(`WARNING: ${w}`);
  const store = await SqliteUsageStore.open(dbFile, { surface: 'cli', resident: false });
  try {
    const forceCursorSync = source === 'cursor' || Boolean(homes['--cursor-monitor-home']);
    const result = await refreshUsageV4(store.handle, homes['--home'], false, {
      source,
      strict: true,
      resident: false,
      dshHome: homes['--dsh-home'],
      claudeHome: homes['--claude-home'],
      codexHome: homes['--codex-home'],
      opencodeHome: homes['--opencode-home'],
      cursorMonitorHome: homes['--cursor-monitor-home'],
      cursorSyncEnabled: forceCursorSync,
      forceCursorSync,
      onBeforeFirstWrite: async (nowMs) => {
        await publishSnapshot(dbFile, 'daily', { now: nowMs, handle: store.handle });
      },
      onProgress: (p) => {
        if (process.stderr.isTTY && (p.phase === 'spill' || p.phase === 'commit')) {
          process.stderr.write(`[${p.source ?? 'store'}] ${p.phase}: ${p.rows} rows\n`);
        }
      },
    });
    console.log(`Usage store ${dbFile}: ${result.changed} records added or updated from ${result.files} changed files.`);
    const labels = { ok: 'Ready', incomplete: 'Incomplete', 'not-found': 'Not installed', disabled: 'Disabled' };
    for (const { source: name, status } of result.sources) console.log(`${SOURCE_LABELS[name]}: ${labels[status]}`);
    for (const problem of result.problems) console.error(`ERROR: ${problem}`);
    if (result.problems.length) {
      console.error('ERROR: some logs could not be read, so their usage is not in the store yet.');
      return 1;
    }
    // D2: conditional post-flush snapshot only when problems.length === 0 and records_rev !== snapshot_rev.
    if (result.recordsRev !== result.snapshotRev) {
      const snap = await publishSnapshot(dbFile, 'flush', { onlyIfRevChanged: true, handle: store.handle });
      if (!snap.skipped && snap.file) {
        console.log(`Snapshot verified: ${snap.file}`);
      }
    }
    return 0;
  } finally {
    store.close();
    void fs;
  }
}

/** Output is flushed by letting the process end on its own; the timer only stops a stray handle from keeping it alive. */
function finish(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(), 2000).unref();
}

// Fail closed: if `main()` never settles, the process must not exit 0 by accident.
process.exitCode = 1;
main().then(finish, (err) => {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  finish(1);
});
