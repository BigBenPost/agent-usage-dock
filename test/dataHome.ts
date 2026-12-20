import * as path from 'path';
import { STORE_FILE_NAME } from '../src/paths';

export const storeFilePath = (dir: string): string => path.join(dir, STORE_FILE_NAME);
export const legacyV3FilePath = (dir: string): string => path.join(dir, 'usage-v3.json');

/** Points every default location of the shared store, and the home folder, at `dir` while `run` executes. */
export async function withDataHome<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const names = ['HOME', 'USERPROFILE', 'AGENT_USAGE_DOCK_HOME', 'AGY_TOKEN_TRACKER_HOME', 'AGY_TOKEN_MONITOR_HOME'] as const;
  const saved = names.map(name => process.env[name]);
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.AGENT_USAGE_DOCK_HOME = dir;
  delete process.env.AGY_TOKEN_TRACKER_HOME;
  delete process.env.AGY_TOKEN_MONITOR_HOME;
  try { return await run(); }
  finally { names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; }); }
}
