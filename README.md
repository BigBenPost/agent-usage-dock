<div align="center">

# agent-usage-dock

An offline usage dock for your AI agents.<br>
A VS Code and Antigravity extension, with a CLI companion, for tracking local token usage, estimated costs, and shared monthly budgets.

![Platform](https://img.shields.io/badge/Platform-VS%20Code%20%2F%20Antigravity-4E82EE?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-22.22.3%2B%20%7C%2024.15%2B-668451?style=flat-square)
![Language](https://img.shields.io/badge/Language-TypeScript-3178C6?style=flat-square)
![Privacy](https://img.shields.io/badge/Privacy-Local%20%26%20Offline-9B958D?style=flat-square)
![License](https://img.shields.io/badge/License-GPL--3.0-C2805A?style=flat-square)

<br>

![agent-usage-dock](https://raw.githubusercontent.com/BigBenPost/agent-usage-dock/v1.5.2/media/readme/hero-banner.png)

</div>

- **Local & unified**: Reads local logs from **Antigravity**, **DSH**, **Claude Code**, **Codex**, and **OpenCode**, and imports **Cursor** usage directly from Cursor dashboard CSV exports (or follows `cursor-usage-monitor`'s `usage.json`) into one shared SQLite store (`~/.agent-usage-dock`).
- **Status bar & dashboard**: Live today/month totals, optional token or cost budgets with warning/critical indicators, hover chart, daily bars, model breakdown, session inspector, CSV & offline HTML exports, and portable cross-device backups.
- **Private by design**: Zero network requests, zero telemetry, and no credentials, user emails, or chat prompts in the accounting ledger. Explicit offline HTML exports include first-prompt summaries. Accounting days and billing months use UTC; session views support `UTC` or `SGT`.

<details>
<summary><strong>Dashboard screenshots</strong></summary>

| Dark (Noir) | Light (Mist) |
|:-:|:-:|
| ![Dashboard dark](https://raw.githubusercontent.com/BigBenPost/agent-usage-dock/v1.5.2/media/hero/dashboard-hero-dark.png) | ![Dashboard light](https://raw.githubusercontent.com/BigBenPost/agent-usage-dock/v1.5.2/media/hero/dashboard-hero-light.png) |
| ![Models dark](https://raw.githubusercontent.com/BigBenPost/agent-usage-dock/v1.5.2/media/hero/dashboard-models-dark.png) | ![Models light](https://raw.githubusercontent.com/BigBenPost/agent-usage-dock/v1.5.2/media/hero/dashboard-models-light.png) |

</details>

## Install & Build

Requires **VS Code 1.123+** (or **Cursor 3.10+**) and **Node 22.22.3+ / 24.15.0+** (bundling **SQLite 3.51.3+**, required for the WAL-reset concurrency fix).

- **DSH logs** (zstd-compressed) use built-in Node zstd decompression.
- **SQLite storage** (`usage.db`, **Antigravity** databases, and **OpenCode** databases) uses built-in `node:sqlite` directly (no external `sqlite3` binary required).

Download a pre-built `.vsix` (with `SHA256SUMS.txt`) from GitHub Releases, or build from source:

```sh
npm ci
npm run check && npm test
npm run package
code --install-extension "agent-usage-dock-$(node -p 'require("./package.json").version').vsix" --force
```

In Antigravity, install via **Extensions: Install from VSIX**.

## Data Sources

Each source resolves its root from `agyTokenTracker.*` settings first, then its environment variable, then its default path (`~` is expanded).

| Source | Log files / inputs | Setting | Env var | Default root |
|---|---|---|---|---|
| **Antigravity** | `brain/<id>/.system_generated/logs/transcript.jsonl`, `conversations/<id>.db`, `conversation_summaries.db` | `antigravityHome` | `ANTIGRAVITY_HOME` | `~/.gemini/antigravity` |
| **DSH** | `sessions/**/session.v4.jsonl.zstd` | `dshHome` | `DSH_HOME` | `~/.dsh` |
| **Claude Code** | `projects/**/*.jsonl` | `claudeHome` | `CLAUDE_CONFIG_DIR` | `~/.claude` |
| **Codex** | `sessions/**/*.jsonl`, `archived_sessions/**/*.jsonl` | `codexHome` | `CODEX_HOME` | `~/.codex` |
| **OpenCode** | `opencode.db`, `opencode-*.db` (SQLite `session_v2`/`session_message`, legacy `session`/`message`) | `opencodeHome` | `OPENCODE_DATA_DIR` (or `OPENCODE_DB` for one DB file) | `${XDG_DATA_HOME:-~/.local/share}/opencode` |
| **Cursor** *(import / opt-in)* | Dashboard usage-export `.csv` *(via `import` / **Import Backup**)*; optional `usage.json` *(read-only follower of `cursor-usage-monitor`)* | `cursorMonitorHome` | `CURSOR_USAGE_MONITOR_HOME` | `~/.cursor-usage-monitor` |

- **OpenCode**: Reads OpenCode's SQLite store directly and read-only (never writes to it), streaming assistant messages one changed database at a time. `input` excludes cache reads, `output` excludes reasoning and both `output + reasoning` are billed at the output rate; `cache.read`/`cache.write` map to cache read/write. Rows without tokens (for example a failed request) are skipped silently; malformed token counts are reported and skipped (and fail a strict CLI flush). Fork sessions count only messages from the fork point onward, channel databases are discovered beside `opencode.db`, and unchanged databases are skipped by file + WAL revision.
- **Cursor**: Cursor stores no local usage logs. Bring Cursor usage in either of two ways—both are additive-only (never delete stored history), price tokens from the dock's own tables (ignoring Cursor's billed cost), and share the same event ID scheme and deduplication so overlapping imports never double-count:
  - **Dashboard CSV (no extra extension needed)**: Export usage from Cursor's dashboard and import via `cli.js import <file.csv>` or the **Import Backup** command. `User` email and `Cost` columns are ignored, and zero-token (`Free`) rows count as requests only without distorting estimated cost.
  - **`cursor-usage-monitor` ledger (opt-in)**: Enable periodic sync (`agyTokenTracker.cursorSyncEnabled`, default `false`, 24h cadence) or run **Sync Cursor Usage Now** / CLI `flush --source cursor` / `import ~/.cursor-usage-monitor/usage.json` to follow its ledger read-only, safely backfilling folded `daily` buckets with a UTC/local boundary guard.
- **Health states**: Scanned sources report **Ready**, **Incomplete** (partial read or skipped lines; prior usage retained), **Not installed** (missing default root), or **Disabled** (switched off via `*Enabled`, retaining existing history). Cursor reports **Sync off** / **Imported** (opt-in sync disabled), **Following** (sync enabled and healthy), **No ledger yet** (missing `usage.json`), or **Incomplete** (unreadable, malformed, or >128 MiB ledger; prior usage retained). Explicit custom paths for scanned sources that do not exist report **Incomplete**.
- **DSH links**: Symlinked folders and logs are followed only within the real `sessions/` root and collected once. Links outside that root, dangling links, loops and permission failures report **Incomplete** and make CLI `flush` exit `1`. Discovery always selects the highest log generation, including through aliases.

## Commands & Settings

Open the Command Palette (`agent-usage-dock:`):

- **Refresh Now** — Scan local logs immediately.
- **Open Dashboard** — View monthly/daily charts, model cards, sessions, and collection status.
- **Set Monthly Budget** — Set `tokenBudgetLimit` (M tokens) or `budgetLimit` (USD); `0` disables indicators.
- **Configure Rates** — Override per-million-token USD rates for models seen in the current view.
- **Export CSV** — Save daily usage (`day,source,model,requests,input,cache_read,cache_write,cache_write_1h,output,estimated_usd,provider,tier,estimate_note`) for all data, one or more UTC months, or a UTC date range.
- **Export Offline HTML** — Save a self-contained `.html` snapshot (`agent-usage-dock-YYYY-MM-DD.html`) for offline viewing in any JavaScript-capable browser (`file://`, no VS Code/Node/network required).
  - Includes all retained historical months, sessions, collection status, custom rates, budgets, `correctionFactor`, and session metadata/first-prompt summaries.
  - Static point-in-time snapshot (not encrypted): re-export after new usage; viewing on another device does not merge usage across machines; store privately. Some mobile file previewers disable JavaScript—open in a standard browser instead.
- **Rebuild History** — Back up the ledger, rescan logs on disk, and merge with the durable archive.
- **Sync Cursor Usage Now** — Force an immediate additive sync from `cursor-usage-monitor`'s `usage.json`, even when periodic sync is disabled or throttled.
- **Export Backup** — Refresh, pick a scope (all data, selected/latest UTC month, multiple UTC months, or a UTC date range), and write a validated portable `.db.gz` to a path you choose. Full backups default to `agent-usage-dock-<deviceId>-YYYY-MM-DD.db.gz`; scoped exports tag the filename with the chosen month(s) or date range (e.g., `agent-usage-dock-<deviceId>-2026-12.db.gz`), omit local file cursors, and can be merged on any machine via **Import Backup** while `cli.js restore` / `recover` refuse to overwrite a full store with a partial export. It leaves `backups/` and `snapshot_rev` untouched.
- **Import Backup** — Pick a `.db.gz`, `.db`, JSON backup/ledger, or Cursor dashboard usage-export `.csv` and merge its records into the local store. Your own `device_id` and file cursors stay intact, and a toast reports newly added records (and the source device for `.db.gz` / `.db` backups). Raw WAL `usage.db` files without their `-wal` sidecar are refused; export a portable `.db.gz` instead.

### Configuration (`agyTokenTracker.*`)

Collection roots and `*Enabled` switches are machine-scoped (user settings only). Legacy `agyTokenMonitor.*` settings, command IDs, and `AGY_TOKEN_MONITOR_HOME` remain supported as fallbacks.

| Setting | Default | Description |
|---|---|---|
| `antigravityEnabled`, `dshEnabled`, `claudeEnabled`, `codexEnabled`, `opencodeEnabled` | `true` | Enable or pause each collector without deleting stored history |
| `antigravityHome`, `dshHome`, `claudeHome`, `codexHome`, `opencodeHome` | `""` | Custom root directory for each tool |
| `cursorSyncEnabled` | `false` | Opt-in periodic read-only sync from `cursor-usage-monitor`'s `usage.json` |
| `cursorSyncIntervalHours` | `24` | Minimum hours between automatic Cursor syncs (`0`–`168`; `0` checks on every refresh) |
| `cursorMonitorHome` | `""` | Custom `cursor-usage-monitor` directory containing `usage.json` |
| `budgetMode` | `"tokens"` | Monthly budget metric: `"tokens"` or `"cost"` |
| `tokenBudgetLimit` / `budgetLimit` | `0` | Monthly cap in millions of tokens / USD (`0` disables) |
| `warningThreshold` / `criticalThreshold` | `0.75` / `0.9` | Budget fractions (`0`–`1`) for amber and red status indicators |
| `pollIntervalSeconds` | `60` | Background scan interval (`15`–`86400` seconds) |
| `rates` | `{}` | USD per 1M tokens keyed by `model`, `source/model`, or `source[provider]/model` (wildcards `*` supported; up to 1,000 entries and 256 characters per key) |
| `correctionFactor` | `1` | Global multiplier applied to estimated costs |
| `dashboardTheme` | `"light"` | `"light"`, `"dark"`, or `"auto"` |
| `timeZone` | `"SGT"` | Session display timezone: `"UTC"` or `"SGT"` |
| `statusBarStyle` | `"percent"` | `"percent"`, `"gauge"`, or `"ring"` |
| `levelIndicator` | `"bar"` | `"bar"` or `"ring"` |
| `tooltipChart` | `true` | Render the daily chart image in the status bar hover |

## CLI

The extension installs `cli.js` (and `dshWorker-<version>.js`) into `~/.agent-usage-dock` (overridable via `AGENT_USAGE_DOCK_HOME`; `AGY_TOKEN_TRACKER_HOME` and `AGY_TOKEN_MONITOR_HOME` remain supported as fallbacks). The CLI reads flags and environment variables rather than editor settings.

```sh
# macOS / Linux
node ~/.agent-usage-dock/cli.js flush [--source antigravity|dsh|claude|codex|opencode|cursor|all] \
                                      [--home PATH] [--dsh-home PATH] [--claude-home PATH] [--codex-home PATH] \
                                      [--opencode-home PATH] [--cursor-monitor-home PATH]
node ~/.agent-usage-dock/cli.js import <store-backup-or-cursor-csv>
node ~/.agent-usage-dock/cli.js export <path-to-output.json|output.db.gz> [--month YYYY-MM[,...]] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
node ~/.agent-usage-dock/cli.js export --rollback <staging-dir>
node ~/.agent-usage-dock/cli.js restore <path-to-backup.db.gz>
node ~/.agent-usage-dock/cli.js recover [--confirm-no-other-windows]
node ~/.agent-usage-dock/cli.js check [--holders]
node ~/.agent-usage-dock/cli.js --help
```

On Windows PowerShell 7 (`pwsh`):

```powershell
node "$env:USERPROFILE\.agent-usage-dock\cli.js" flush --source all
node "$env:USERPROFILE\.agent-usage-dock\cli.js" import "$env:USERPROFILE\Downloads\team-usage-events.csv"
node "$env:USERPROFILE\.agent-usage-dock\cli.js" check --holders
```

- `flush` streams logs directly into per-source SQLite WAL transactions (default `--source antigravity`), exits `1` on any unreadable line, incomplete collection, or lock timeout, and writes a verified post-flush `.db.gz` snapshot only when `problems.length === 0` and new facts were committed. `--source cursor` (or `--cursor-monitor-home` with `--source all`) forces one Cursor ledger sync regardless of `cursorSyncEnabled`.
- `import` merges a v1–v3 JSON ledger, a `cursor-usage-monitor` `usage.json`, a Cursor dashboard usage-export CSV, or a portable `.db.gz` / `.db` snapshot into the shared store (raw WAL-mode `usage.db` files without `-wal` are rejected; copy a `backups/usage-*.db.gz` snapshot or `cli.js export` output for cross-machine transfer).
  - Cursor's dashboard usage-export CSV can be imported directly with `cli.js import <file.csv>`; Cursor's charged cost is not imported (tokens are priced from the dock's own tables), and rows with no token data count as requests only.
- `export` reads a consistent read-only snapshot to v3 JSON (`.json`) or a portable SQLite snapshot (`.db.gz`), optionally filtered by `--month YYYY-MM` (repeatable or comma-separated) or `--from`/`--to` (`YYYY-MM-DD`, UTC); `export --rollback <dir>` writes a consistent `usage-v3.json` + `archive/history-ledger-v3.json` + `SHA256SUMS.txt` pair for rolling back to `v1.4.1`.
- `restore` validates a full `.db.gz` snapshot (refusing partial month/date-range exports), takes a `pre-restore` backup, and replaces store contents in place inside one transaction.
- `recover` is the sole command that quarantines a physically damaged database (`.db`, `-wal`, `-shm`) and rebuilds from the newest validated backup (requires sole ownership).
- `check` reports the runtime SQLite WAL-reset gate verdict, store health (including `app_version` and `PRAGMA user_version`), open holders (`--holders`), and bytes occupied by retained legacy v3 files.
- **Runtime prerequisite:** Write commands require **Node 22.22.3+** or **24.15.0+** (SQLite `3.51.3+`); older Node versions exit `1` with an actionable message (`check` and `export` remain read-only when `node:sqlite` exists). Exit codes: `0` success, `1` collection/store/lock/runtime failure, `2` invalid arguments.

## Pricing, Privacy & Storage

- **Estimates, not invoices**: Built-in reference tables price Claude, OpenAI/Codex, Gemini, Cursor, and DeepSeek models at current rates (DSH official routes apply half-price off-peak tiers outside UTC weekdays `01:00–04:00` and `06:00–10:00`, excluding holidays). Models without a price remain visible with their token counts and are flagged as unpriced.
- **Privacy**: The ledger records token counts, UTC timestamps, model/route names, session IDs, the final folder name of the working directory, Antigravity/DSH titles, plus scanned log paths and error diagnostics. Prompts, chat text, tool output, credentials, and Cursor CSV `User` emails / billed costs are never stored; Claude Code and Codex session titles/first prompts are read on demand when opening a session detail popup.
- **Storage layout (`~/.agent-usage-dock/`)**:
  - `usage.db` (`-wal`, `-shm`) — Single working SQLite store (WAL mode with `synchronous=NORMAL`, `FULL` fallback outside WAL, owner-only `0600`) with per-source transactions and bounded streaming ingestion. `PRAGMA user_version` is the fixed SQLite schema layout version (`1005000` for this schema), decoupled from `package.json` minor/patch releases; `meta.app_version` records the writing build's version. Future minor and patch releases that keep the same table layout open the database directly with no migration.
  - `backups/usage-*.db.gz` — Immutable validated snapshots created via read-only `VACUUM INTO` + gzip: daily (7), `pre-rebuild` (5), `pre-restore` (5), and conditional post-`flush` (5).
  - `~/.agy-token-tracker/usage-v3.json` — Legacy migration tombstone (`{"version":4,"migratedTo":"~/.agent-usage-dock/usage.db"}`) preventing older `1.4.1` builds from overwriting migrated data.
  - `~/.agy-token-tracker/usage-v3.pre-v4.json`, `archive/history-ledger-v3.json`, `backups/usage-v3-*.json` — Retained untouched legacy files for rollback until you delete them manually (`cli.js check` reports their size).
  - `meta.device_id` — A stable per-machine identity (`<sanitized-short-hostname>-<8hex>`, for example `mac-4f16c371`) generated once when the database is first created. Hostname changes and imports never rewrite it; `cli.js check` and the dashboard's **Storage details** show it.
  - `meta.imported_devices` — When a backup from another device is imported, its `device_id`, last import time, newly added records, and cumulative imported total are recorded here and shown in `cli.js check` and **Storage details**.

### Recovering a damaged store or archive

Damaged files are never deleted or overwritten automatically.

1. Close every editor window and stop any running CLI processes.
2. Back up the entire `~/.agent-usage-dock` folder (including `-wal` and `-shm`).
3. Run `node ~/.agent-usage-dock/cli.js check --holders` to confirm sole ownership and inspect the damage class.
4. For physical database damage, run `node ~/.agent-usage-dock/cli.js recover` (moves damaged `.db`/sidecars into `quarantine/` and restores the highest-revision validated snapshot).
5. To roll back to `v1.4.1` (close every editor window and stop the CLI first), run `node ~/.agent-usage-dock/cli.js export --rollback <staging-dir>` while the v4 store is still intact. Then rename the existing `~/.agy-token-tracker/archive/history-ledger-v3.json` to `~/.agy-token-tracker/archive/history-ledger-v3.pre-v4.json` **before** placing the exported pair: move `~/.agent-usage-dock/usage.db*` and `~/.agy-token-tracker/usage-v3.json` aside (keep them as backups), copy `<staging-dir>/usage-v3.json` and `<staging-dir>/archive/history-ledger-v3.json` into `~/.agy-token-tracker/`, verify `SHA256SUMS.txt`, and install `v1.4.1`'s `cli.js` and `dshWorker-1.4.1.js`. Renaming the old archive first prevents the rollback archive from being mixed with the stale pre-v4 one (or overwritten accidentally).

## Development

Ledger loading, collection, reconciliation, and SQLite writes run in a persistent summary-resident worker; only summaries and file cursors return to the extension host. JSONL cursor versions invalidate old parser results on upgrade.

```sh
npm run check       # Type-check sources and tests (tsconfig.test.json)
npm test            # Hermetic tests; builds its offline fixture from source, no dist/ needed
npm run build       # Bundle extension, CLI, workers, and offline app into dist/
npm run watch       # Incremental esbuild with source maps
npm run smoke       # Run bundled CLI in a clean sandbox
npm run benchmark   # After npm test: synthetic JSONL/ledger/export timings and I/O counts
npm run package     # Clean dist/, bundle, and build agent-usage-dock-<version>.vsix
npm run check:vsix  # Verify VSIX contents, manifest, bundles, and README parity
npm run clean       # Remove out/ and dist/
```

- Dashboard keyboard/CSP browser smoke check (after `npm test`): `uv run --no-project --with playwright==1.60.0 python -B tools/browser_test_dashboard.py`
- Pass `npm test -- --skip-allowlist tools/skip-allowlist.json` to enforce exact skipped test names against the committed per-platform allow-list.
- Where browser policy blocks `file://`, set `AGY_TEST_OFFLINE_HTTP=1` for the browser check to load the same offline HTML through loopback HTTP. This does not validate `file://` support.
- Optional icon font regeneration: `uv run --no-project --with fonttools python -I tools/build-icon-font.py`
- `package.json` packages `README.md` verbatim (`--no-rewrite-relative-links`), so keep links absolute or text-only.

## License

GNU General Public License v3.0 (GPL-3.0) — see `LICENSE` (`LICENSE.txt` in packaged VSIX).
