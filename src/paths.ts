import { existsSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { tightenOwnedPath } from './privateFiles';

export const ANTIGRAVITY_HOME = process.env.ANTIGRAVITY_HOME
  || path.join(os.homedir(), '.gemini', 'antigravity');
export const ANTIGRAVITY_BRAIN_ROOT = path.join(ANTIGRAVITY_HOME, 'brain');
export const ANTIGRAVITY_CONVERSATIONS_ROOT = path.join(ANTIGRAVITY_HOME, 'conversations');
export const ANTIGRAVITY_DB_PATH = path.join(ANTIGRAVITY_HOME, 'conversation_summaries.db');

const resolveHome = (dir: string): string => path.resolve(dir.replace(/^~(?=$|[\\/])/, os.homedir()));

export const STORE_FILE_NAME = 'usage.db';
export const DEFAULT_STORE_DIR_NAME = '.agent-usage-dock';
export const LEGACY_STORE_DIR_NAME = '.agy-token-tracker';
export const HOME_ENV_VARS = ['AGENT_USAGE_DOCK_HOME', 'AGY_TOKEN_TRACKER_HOME', 'AGY_TOKEN_MONITOR_HOME'] as const;

/** Folder shared by every editor and the CLI, so history survives log deletion and does not depend on which editor was open. */
export function sharedDir(): string {
  for (const name of HOME_ENV_VARS) {
    const raw = process.env[name];
    if (!raw) continue;
    const expanded = raw.replace(/^~(?=$|[\\/])/, os.homedir());
    if (!path.isAbsolute(expanded)) {
      throw new Error(`${name} must be an absolute path (got ${JSON.stringify(raw)})`);
    }
    return expanded;
  }
  return path.join(os.homedir(), DEFAULT_STORE_DIR_NAME);
}

export const defaultStoreDir = (): string => path.join(os.homedir(), DEFAULT_STORE_DIR_NAME);
export const sharedLegacyDir = (): string => path.join(os.homedir(), LEGACY_STORE_DIR_NAME);
export const sharedStoreFile = (): string => path.join(sharedDir(), STORE_FILE_NAME);
export const sharedLegacyV3File = (): string => path.join(legacyDirFor(sharedStoreFile()), 'usage-v3.json');
export const sharedCliFile = (): string => path.join(sharedDir(), 'cli.js');

/**
 * Resolves where legacy v3 JSON files live for a target SQLite DB path.
 * Custom homes and tests stay strictly self-contained; the default `~/.agent-usage-dock/usage.db`
 * migrates from `~/.agy-token-tracker` when no local `usage-v3.json` sits beside `usage.db`.
 */
export function legacyDirFor(dbFile: string): string {
  const dir = path.dirname(dbFile);
  if (existsSync(path.join(dir, 'usage-v3.json'))) return dir;
  if (path.resolve(dir) === path.resolve(defaultStoreDir())) return sharedLegacyDir();
  return dir;
}

/** Resolve one data root for collection and session inspection. */
export function dataPaths(configured?: string): { home: string; brain: string; db: string; conversations: string } {
  const home = resolveHome(configured || ANTIGRAVITY_HOME);
  return { home, brain: path.join(home, 'brain'), db: path.join(home, 'conversation_summaries.db'), conversations: path.join(home, 'conversations') };
}

export function dshHome(configured?: string): string {
  return resolveHome(configured || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
}

export function claudeHome(configured?: string): string {
  return resolveHome(configured || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
}

export function codexHome(configured?: string): string {
  return resolveHome(configured || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

export function cursorMonitorHome(configured?: string): string {
  return resolveHome(configured || process.env.CURSOR_USAGE_MONITOR_HOME || path.join(os.homedir(), '.cursor-usage-monitor'));
}

export function cursorLedgerFile(configured?: string): string {
  return path.join(cursorMonitorHome(configured), 'usage.json');
}

export function claudeProjects(home = claudeHome()): string {
  return path.join(home, 'projects');
}

export function codexLogRoots(home = codexHome()): string[] {
  return ['sessions', 'archived_sessions'].map(dir => path.join(home, dir));
}

/**
 * OpenCode's data folder: the `opencodeHome` setting, then OPENCODE_DATA_DIR, then
 * `${XDG_DATA_HOME:-$HOME/.local/share}/opencode`.
 */
export function opencodeHome(configured?: string): string {
  if (configured) return resolveHome(configured);
  if (process.env.OPENCODE_DATA_DIR) return resolveHome(process.env.OPENCODE_DATA_DIR);
  const xdg = process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.trim() ? resolveHome(process.env.XDG_DATA_HOME) : path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'opencode');
}

/** `OPENCODE_DB` names one database file directly; `:memory:` is ignored (the dock only reads durable stores). */
export function opencodeDbOverride(): string | undefined {
  const raw = process.env.OPENCODE_DB;
  if (!raw || raw === ':memory:') return undefined;
  return resolveHome(raw);
}

export async function migrateLegacyStore(): Promise<boolean> {
  const target = sharedLegacyV3File();
  if (!HOME_ENV_VARS.some(name => process.env[name])) await tightenOwnedPath(sharedDir(), 0o700);
  const { UsageStore } = await import('./store');
  const store = await UsageStore.load(target); // Never mask a corrupt or future v3 with older data.
  let migrated = false;
  await store.transaction(async () => {
    try { await fs.access(target); return; }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    for (const dir of [sharedDir(), path.join(os.homedir(), '.agy-token-monitor')]) {
      for (const name of ['usage-v2.json', 'usage.json']) {
        const source = path.join(dir, name);
        try {
          const prior = await UsageStore.load(source);
          await fs.access(source);
          store.data = prior.data;
          await prior.restoreArchivedDays();
          store.data = prior.data;
          store.markDirty();
          migrated = true;
          return;
        } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
      }
    }
    // An archive may be all that survived a prior installation.
    if (await store.restoreArchivedDays()) { store.markDirty(); migrated = true; }
  });
  return migrated;
}

/** Recover only the current working file; a failed legacy migration must remain visible. */
export async function initializeUsageStore(report: (aside: string) => void) {
  const { InvalidStoreError, UsageStore } = await import('./store');
  const file = sharedLegacyV3File();
  try { await migrateLegacyStore(); }
  catch (error) {
    if (!(error instanceof InvalidStoreError) || path.resolve(error.file) !== path.resolve(file)) throw error;
  }
  return UsageStore.recover(file, report);
}
