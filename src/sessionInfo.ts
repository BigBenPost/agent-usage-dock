import { promises as fs } from 'fs';
import * as path from 'path';
import { ANTIGRAVITY_BRAIN_ROOT, claudeHome, claudeProjects, codexHome, codexLogRoots, opencodeHome } from './paths';
import { isSafeSessionId } from './sessionId';
import { readDsh } from './collectors/dsh';
import { listJsonl, type ProjectedFileState } from './collectors/lines';
import { SqliteSession } from './collectors/sqlite';
import { listOpenCodeDatabases } from './collectors/opencode';
import { Source } from './types';

/**
 * What a conversation was about.
 */
export interface SessionInfo {
  file: string;
  folder?: boolean;
  title?: string;
  firstPrompt?: string;
  cwd?: string;
  branch?: string;
}

const HEAD_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 1024 * 1024;
const PROMPT_CHARS = 600;

/** A file the scanner already knows about that sits under one of `roots` and has a matching name, if it still exists. */
async function knownFile(known: Record<string, ProjectedFileState> | undefined, roots: string[], matches: (name: string) => boolean): Promise<string | undefined> {
  for (const file of Object.keys(known ?? {})) {
    if (!matches(path.basename(file)) || !roots.some(root => file.startsWith(root + path.sep))) continue;
    try {
      if ((await fs.stat(file)).isFile()) return file;
    } catch {
      // moved or deleted since the last scan; the folder walk looks again
    }
  }
  return undefined;
}

export interface OpenCodeSessionOptions {
  /** Cached result (or coalesced provider) of `listOpenCodeDatabases()`. */
  databases?: readonly string[] | (() => Promise<string[]>);
  /** Shared `SqliteSession` reused across calls; caller retains ownership of `close()`. */
  sqlite?: SqliteSession;
  /** Cancellation signal checked before and during OpenCode SQLite lookups. */
  signal?: AbortSignal;
}

/**
 * Finds the log file of a session, or undefined when it has been deleted. Paths the scanner recorded in `known` are tried
 * first; the log folders are walked only when none of them is still there.
 */
export async function findSessionLog(
  source: Source,
  id: string,
  antigravityBrain = ANTIGRAVITY_BRAIN_ROOT,
  homes: { claudeHome?: string; codexHome?: string; opencodeHome?: string } = {},
  known?: Record<string, ProjectedFileState>,
  list: (root: string) => Promise<string[]> = listJsonl,
  opencode?: OpenCodeSessionOptions,
): Promise<string | undefined> {
  if (!isSafeSessionId(id)) return undefined;
  if (source === 'claude') {
    const root = claudeProjects(claudeHome(homes.claudeHome));
    const name = `${id}.jsonl`;
    return await knownFile(known, [root], base => base === name) ?? (await list(root)).find(file => path.basename(file) === name);
  }
  if (source === 'codex') {
    const roots = codexLogRoots(codexHome(homes.codexHome));
    const suffix = `-${id}.jsonl`;
    const recorded = await knownFile(known, roots, base => base.endsWith(suffix));
    if (recorded) return recorded;
    for (const root of roots) {
      const found = (await list(root)).find(file => path.basename(file).endsWith(suffix));
      if (found) return found;
    }
    return undefined;
  }
  if (source === 'opencode') {
    opencode?.signal?.throwIfAborted();
    const databases = opencode?.databases
      ? (typeof opencode.databases === 'function' ? await opencode.databases() : opencode.databases)
      : await listOpenCodeDatabases(opencodeHome(homes.opencodeHome)).catch(() => []);
    if (!databases.length) return undefined;
    const ownsSqlite = !opencode?.sqlite;
    const sqlite = opencode?.sqlite ?? new SqliteSession(opencode?.signal);
    try {
      for (const dbFile of databases) {
        opencode?.signal?.throwIfAborted();
        try {
          const tables = await sqlite.rows(dbFile, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_message', 'session', 'message')");
          const names = new Set(tables.map(row => String(row.name)));
          const table = names.has('session_v2') && names.has('session_message')
            ? 'session_v2'
            : names.has('session') && names.has('message')
              ? 'session'
              : undefined;
          if (!table) continue;
          const found = await sqlite.rows(dbFile, `SELECT 1 AS found FROM ${table} WHERE id = '${id}' LIMIT 1`);
          if (found.length) return dbFile;
        } catch (err) {
          if (opencode?.signal?.aborted) throw err;
          // Not this database; try the next channel.
        }
      }
    } finally {
      if (ownsSqlite) await sqlite.close();
    }
    return undefined;
  }
  if (source !== 'antigravity') return undefined;
  const recorded = Object.entries(known ?? {}).find(([file, state]) => state.session === id && file.startsWith(antigravityBrain + path.sep) && file.endsWith('transcript.jsonl'))?.[0];
  const file = recorded ?? path.join(antigravityBrain, id, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    if ((await fs.stat(file)).isFile()) return file;
  } catch {
    // not found
  }
  return undefined;
}

/** Complete lines from the start and the end of a file; a huge log is not read in full. */
async function readEnds(file: string): Promise<{ head: string[]; tail: string[] }> {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const read = async (pos: number, len: number): Promise<string> => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      return buf.toString('utf8', 0, bytesRead);
    };
    if (size <= HEAD_BYTES + TAIL_BYTES) {
      const lines = (await read(0, size)).split('\n');
      return { head: lines, tail: [] };
    }
    const head = (await read(0, HEAD_BYTES)).split('\n');
    head.pop(); // cut mid-line
    const tail = (await read(size - TAIL_BYTES, TAIL_BYTES)).split('\n');
    tail.shift(); // starts mid-line
    return { head, tail };
  } finally {
    await fh.close();
  }
}

const clip = (s: string): string => {
  const t = s.trim();
  return t.length > PROMPT_CHARS ? `${t.slice(0, PROMPT_CHARS).trimEnd()}…` : t;
};

function parse(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function promptText(content: unknown): string | undefined {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.find(b => typeof b?.text === 'string')?.text : undefined;
  const prompt = typeof text === 'string' ? text.trim() : '';
  return prompt && !prompt.startsWith('<') ? prompt : undefined;
}

function codexPrompt(content: unknown): string | undefined {
  const prompt = promptText(content);
  if (!prompt || prompt.startsWith('# AGENTS.md')) return undefined;
  if (!prompt.startsWith('# Context')) return prompt;
  return /##\s*My request[^\n]*:\s*\n([\s\S]*)/.exec(prompt)?.[1].trim() || undefined;
}

function openCodePrompt(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const msg = data as { text?: unknown; content?: unknown; parts?: unknown };
  const fromField = (value: unknown): string | undefined => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed && !trimmed.startsWith('<') ? trimmed : undefined;
    }
    if (Array.isArray(value)) {
      for (const block of value) {
        if (typeof block === 'string') {
          const trimmed = block.trim();
          if (trimmed && !trimmed.startsWith('<')) return trimmed;
        } else if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
          const trimmed = (block as { text: string }).text.trim();
          if (trimmed && !trimmed.startsWith('<')) return trimmed;
        }
      }
    }
    return undefined;
  };
  return fromField(msg.text) ?? fromField(msg.content) ?? fromField(msg.parts);
}

export async function readSessionInfo(
  source: Source,
  file: string,
  sessionId?: string,
  opencode?: Pick<OpenCodeSessionOptions, 'sqlite' | 'signal'>,
): Promise<SessionInfo> {
  if (source === 'dsh') {
    const result = await readDsh(file, (await fs.stat(file)).mtimeMs, undefined, true);
    return { file: path.dirname(file), folder: true, title: result.title, firstPrompt: result.firstPrompt };
  }
  if (source === 'opencode') {
    opencode?.signal?.throwIfAborted();
    const info: SessionInfo = { file, folder: true };
    if (!sessionId || !isSafeSessionId(sessionId)) return info;
    const ownsSqlite = !opencode?.sqlite;
    const sqlite = opencode?.sqlite ?? new SqliteSession(opencode?.signal);
    try {
      const tables = await sqlite.rows(file, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_message', 'session', 'message')");
      const names = new Set(tables.map(row => String(row.name)));
      const v2 = names.has('session_v2') && names.has('session_message');
      const sessionTable = v2 ? 'session_v2' : names.has('session') ? 'session' : undefined;
      if (!sessionTable) return info;
      const meta = await sqlite.rows(file, `SELECT title, directory FROM ${sessionTable} WHERE id = '${sessionId}' LIMIT 1`);
      const row = meta[0];
      if (typeof row?.title === 'string' && row.title.trim()) info.title = clip(row.title);
      if (typeof row?.directory === 'string' && row.directory.trim()) info.cwd = row.directory;
      const messageTable = v2 ? 'session_message' : names.has('message') ? 'message' : undefined;
      if (messageTable) {
        const where = v2 ? "type = 'user'" : "json_valid(data) AND json_extract(data, '$.role') = 'user'";
        const prompts = await sqlite.rows(file, `SELECT data FROM ${messageTable} WHERE session_id = '${sessionId}' AND ${where} ORDER BY time_created ASC, id ASC LIMIT 20`);
        for (const promptRow of prompts) {
          try {
            const parsed = JSON.parse(String(promptRow.data));
            const text = openCodePrompt(parsed);
            if (text) { info.firstPrompt = clip(text); break; }
          } catch {
            // A malformed user message only loses its prompt preview.
          }
        }
      }
    } catch (err) {
      if (opencode?.signal?.aborted) throw err;
      // Session metadata is best effort.
    } finally {
      if (ownsSqlite) await sqlite.close();
    }
    return info;
  }
  const { head, tail } = await readEnds(file);
  const info: SessionInfo = { file };
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  for (const line of head) {
    if (!line) continue;
    const entry = parse(line);
    if (!entry) continue;
    if (source === 'claude') {
      info.cwd ??= typeof entry.cwd === 'string' ? entry.cwd : undefined;
      info.branch ??= typeof entry.gitBranch === 'string' && entry.gitBranch !== 'HEAD' ? entry.gitBranch : undefined;
      if (!info.firstPrompt && entry.type === 'user' && !entry.isMeta && !entry.isSidechain) {
        const prompt = promptText(entry.message?.content);
        if (prompt) info.firstPrompt = clip(prompt);
      }
      if (typeof entry.customTitle === 'string' && entry.customTitle.trim()) customTitle = clip(entry.customTitle);
      if (typeof entry.aiTitle === 'string' && entry.aiTitle.trim()) aiTitle = clip(entry.aiTitle);
    } else if (source === 'codex') {
      const p = entry.payload;
      if (entry.type === 'session_meta' || entry.type === 'turn_context') {
        info.cwd ??= typeof p?.cwd === 'string' ? p.cwd : undefined;
        info.branch ??= typeof p?.git?.branch === 'string' ? p.git.branch : undefined;
      } else if (!info.firstPrompt && p) {
        const content = entry.type === 'response_item' && p.type === 'message' && p.role === 'user' ? p.content
          : entry.type === 'event_msg' && p.type === 'user_message' ? p.message : undefined;
        const prompt = codexPrompt(content);
        if (prompt) info.firstPrompt = clip(prompt);
      }
    } else if (!info.firstPrompt && (entry.type === 'USER_INPUT' || entry.role === 'user')) {
      const text = typeof entry.content === 'string' ? entry.content : typeof entry.prompt === 'string' ? entry.prompt : undefined;
      if (text && text.trim() && !text.trim().startsWith('<')) {
        info.firstPrompt = clip(text);
      }
    }
  }
  if (source === 'claude') {
    for (const line of tail) {
      if (!line.includes('"aiTitle"') && !line.includes('"customTitle"')) continue;
      const entry = parse(line);
      if (typeof entry?.customTitle === 'string' && entry.customTitle.trim()) customTitle = clip(entry.customTitle);
      if (typeof entry?.aiTitle === 'string' && entry.aiTitle.trim()) aiTitle = clip(entry.aiTitle);
    }
    info.title = customTitle ?? aiTitle;
  }
  return info;
}
