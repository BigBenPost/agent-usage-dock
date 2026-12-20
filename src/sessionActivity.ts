import * as path from 'path';
import type { ProjectedFileState } from './collectors/lines';
import { ACTIVE_WINDOW_MS } from './types';

export { ACTIVE_WINDOW_MS };

const FUTURE_MTIME_SLACK_MS = 60_000;

export function activeSessionKeys(files: Record<string, ProjectedFileState>, now = Date.now()): Set<string> {
  const keys = new Set<string>();
  for (const [file, state] of Object.entries(files)) {
    const m = state.mtimeMs;
    if (!Number.isFinite(m) || m > now + FUTURE_MTIME_SLACK_MS || now - m > ACTIVE_WINDOW_MS) continue;
    if (state.source && state.session) keys.add(`${state.source}:${state.session}`);
    if (file.endsWith('session.v4.jsonl.zstd') && state.session) keys.add('dsh:' + state.session);
    if (file.endsWith('.db') && state.source !== 'opencode' && !/^opencode(?:-[^/]+)?\.db$/i.test(path.basename(file))) keys.add(`antigravity:${state.session ?? path.basename(file, '.db')}`);
    if (file.includes('transcript.jsonl')) {
      const parts = file.split(path.sep);
      const cidIdx = parts.lastIndexOf('.system_generated') - 1;
      const cid = cidIdx >= 0 ? parts[cidIdx] : undefined;
      if (state.session ?? cid) keys.add(`antigravity:${state.session ?? cid}`);
    }
  }
  return keys;
}
