#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermeticEnvironment } from './hermetic.mjs';

/**
 * Runs the compiled tests (out/test/*.test.js, or the files named) in a hermetic environment: a temporary HOME, no variables that
 * select real data folders, and the network guard preloaded. `npm test` compiles first; this file never compiles.
 *
 *   --max-skipped N          fail when more than N tests were skipped
 *   --skip-allowlist <file>  fail when skipped test names differ from the committed per-platform JSON allow-list
 *   other -options           passed to `node --test`; other arguments are test files
 */
const project = fileURLToPath(new URL('../', import.meta.url));
const guard = path.join(project, 'tools', 'net-guard.cjs');
const SKIPPED = /^(?:ℹ|#)\s+skipped\s+(\d+)\s*$/gm;
const TAP_SKIP = /^\s*(?:ok|not ok)\s+\d+\s+-\s+(.+?)\s+#\s+SKIP(?:\s|$)/gm;
const SPEC_SKIP = /^\s*[﹣⊘-]\s+(.+?)\s+\([\d.]+m?s\)\s+#\s+SKIP(?:\s|$)/gm;
const ANSI_COLOR = /\u001b\[[0-9;]*m/g;

function parseArguments(argv) {
  const nodeOptions = [], files = [];
  let maxSkipped, skipAllowlist;
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (flag === '--max-skipped') {
      const value = inline ?? argv[++i];
      if (!/^\d+$/.test(value ?? '')) throw new Error(`--max-skipped needs a whole number, not ${JSON.stringify(value)}`);
      maxSkipped = Number(value);
    } else if (flag === '--skip-allowlist') {
      const value = inline ?? argv[++i];
      if (!value) throw new Error('--skip-allowlist needs a path to a JSON file');
      skipAllowlist = value;
    } else if (argv[i].startsWith('-')) nodeOptions.push(argv[i]);
    else files.push(argv[i]);
  }
  return { nodeOptions, files, maxSkipped, skipAllowlist };
}

function parseSkippedNames(output) {
  const clean = output.replace(ANSI_COLOR, '');
  const names = new Set();
  for (const match of clean.matchAll(TAP_SKIP)) names.add(match[1].trim());
  for (const match of clean.matchAll(SPEC_SKIP)) names.add(match[1].trim());
  return [...names].sort();
}

/** Compiled tests whose source was deleted keep running from an old out/ folder: refuse them. */
function staleTests() {
  const compiled = path.join(project, 'out', 'test');
  if (!existsSync(compiled)) throw new Error('out/test does not exist; compile first (npm test does)');
  const sources = path.join(project, 'test');
  return readdirSync(compiled)
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => ({ name, source: path.join(sources, name.replace(/\.js$/, '.ts')) }))
    .filter(({ source }) => !existsSync(source))
    .map(({ name }) => name);
}

let options;
try {
  options = parseArguments(process.argv.slice(2));
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exit(2);
}

let files = options.files;
if (!files.length) {
  try {
    const stale = staleTests();
    if (stale.length) throw new Error(`out/test holds compiled tests without a source in test/: ${stale.join(', ')}. Run npm run clean, then compile again.`);
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(2);
  }
  files = readdirSync(path.join(project, 'out', 'test')).filter((name) => name.endsWith('.test.js')).map((name) => path.join(project, 'out', 'test', name));
}

const { name } = JSON.parse(await fs.readFile(path.join(project, 'package.json'), 'utf8'));
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), `${name}-tests-`));
const home = path.join(temporary, 'home');
await fs.mkdir(home);
const env = hermeticEnvironment(process.env, { home, temporary, guard });
const counting = options.maxSkipped !== undefined;
const checkingAllowlist = options.skipAllowlist !== undefined;
const capturing = counting || checkingAllowlist;
const hasReporter = options.nodeOptions.some((opt) => opt === '--test-reporter' || opt.startsWith('--test-reporter='));
const runnerArgs = ['--test', '--require', guard, ...(checkingAllowlist && !hasReporter ? ['--test-reporter=tap'] : []), ...options.nodeOptions, ...files];
let child;
const stop = (signal) => child?.kill(signal);
const interrupt = () => stop('SIGINT');
const terminate = () => stop('SIGTERM');

try {
  child = spawn(process.execPath, runnerArgs, {
    cwd: project,
    env,
    stdio: ['inherit', capturing ? 'pipe' : 'inherit', 'inherit'],
  });
  let tail = '';
  const capturedChunks = [];
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => {
    process.stdout.write(chunk);
    if (counting) tail = (tail + chunk).slice(-16384);
    if (checkingAllowlist) capturedChunks.push(chunk);
  });
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve(status ?? (signal === 'SIGINT' ? 130 : 1)));
  });
  process.exitCode = code;
  if (counting && code === 0) {
    const counts = [...tail.replace(ANSI_COLOR, '').matchAll(SKIPPED)];
    if (!counts.length) {
      console.error('error: the test output has no skipped count, so --max-skipped cannot be checked');
      process.exitCode = 1;
    } else if (Number(counts.at(-1)[1]) > options.maxSkipped) {
      console.error(`error: ${counts.at(-1)[1]} tests were skipped, at most ${options.maxSkipped} are allowed`);
      process.exitCode = 1;
    }
  }
  if (checkingAllowlist && process.exitCode === 0) {
    const allowlistPath = path.resolve(project, options.skipAllowlist);
    let table;
    try {
      table = JSON.parse(await fs.readFile(allowlistPath, 'utf8'));
    } catch (err) {
      console.error(`error: could not read skip allow-list ${allowlistPath}: ${err.message}`);
      process.exitCode = 1;
    }
    if (table) {
      const allowedRaw = table[process.platform];
      if (!Array.isArray(allowedRaw) || !allowedRaw.every((x) => typeof x === 'string')) {
        console.error(`error: skip allow-list ${allowlistPath} has no string array for platform ${process.platform}`);
        process.exitCode = 1;
      } else {
        const output = capturedChunks.join('');
        const counts = [...output.replace(ANSI_COLOR, '').matchAll(SKIPPED)];
        const actualCount = counts.length ? Number(counts.at(-1)[1]) : 0;
        const skipped = parseSkippedNames(output);
        if (actualCount !== skipped.length) {
          console.error(`error: reporter reported ${actualCount} skipped test(s), but parsed ${skipped.length} name(s)`);
          process.exitCode = 1;
        }
        const allowedSet = new Set(allowedRaw);
        const skippedSet = new Set(skipped);
        const unexpected = skipped.filter((name) => !allowedSet.has(name));
        const missing = [...allowedSet].filter((name) => !skippedSet.has(name));
        if (unexpected.length) {
          console.error(`error: unexpected skipped test(s) on ${process.platform}: ${unexpected.join(', ')}`);
          process.exitCode = 1;
        }
        if (missing.length) {
          console.error(`error: allow-listed test(s) no longer skipped on ${process.platform}: ${missing.join(', ')}`);
          process.exitCode = 1;
        }
      }
    }
  }
} finally {
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', terminate);
  await fs.rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
