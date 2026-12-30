# Changelog

## 1.5.3 — 2026-12-30

- Skip inherited parent steps (`idx <= forkStep`) when scanning forked Antigravity conversation databases via `parent_references` (tolerating self-references and 64-bit `uint64(-1)` sentinel varints), and automatically prune previously ingested inherited duplicate steps on rescan/upgrade.
- Expand Antigravity's protobuf `modelFromEnum()` table with verified Claude 5.5, Gemini 4 Carbon/Hydrogen/Neon, and Gemini Helium enum IDs, bumping the Antigravity parser version to `4` so database-only steps resolve cleanly instead of falling back to `unknown-model`.
- Add built-in reference pricing for `claude-sonnet-5-6` (`$2 / $0.1 / $2.5 / $4 (1h) / $10`), `claude-opus-5-6` (`$4 / $0.2 / $5 / $8 (1h) / $20`), and the `gemini-4-helium` alias (`$1.5 / $0.075 / $1.5 / $7.5`).
- Exclude local AI agent harness directories (`.agents/**`, `.claude/**`, `.cursor/**`, `CLAUDE.md`) from `.vscodeignore` so VSIX packaging succeeds cleanly on Windows checkouts with directory symlinks/junctions.

## 1.5.2 — 2026-12-22

- Support exporting by UTC month(s) or UTC date range across VS Code (**Export Backup**, **Export CSV**) and CLI (`cli.js export <file> [--month YYYY-MM[,...]] [--from YYYY-MM-DD] [--to YYYY-MM-DD]`); `cli.js export` automatically writes either a portable `.db.gz` snapshot or v3 JSON based on the output extension.
- Tag partial `.db.gz` exports with `meta.export_scope` (no SQLite schema version bump) and omit local `files` cursors while preserving `device_id`, keeping **Import Backup** and `cli.js import` one-click additive merges while `cli.js restore` and `cli.js recover` refuse to overwrite a full store with a partial export.

## 1.5.1 — 2026-12-21

- Support importing Cursor dashboard usage-export CSV files via `cli.js import <file.csv>` and the VS Code **Import Backup** command.
- Share the `cursor-usage-monitor` event ID scheme and `CursorMatcher` deduplication so overlapping imports never double-count; ignore Cursor's charged `Cost` and user email, and count zero-token rows as requests only.

## 1.5.0 — 2026-12-19

### SQLite Storage & Migration

- Migrate storage from monolithic JSON (`~/.agy-token-tracker/usage-v3.json`) to a single owner-only (`0600`) SQLite WAL database at **`~/.agent-usage-dock/usage.db`** (override via `AGENT_USAGE_DOCK_HOME`, with `AGY_TOKEN_TRACKER_HOME` and `AGY_TOKEN_MONITOR_HOME` kept as fallbacks).
- Automatically migrate legacy `~/.agy-token-tracker/usage-v3.json` on first run and replace it with a version-4 tombstone so older `1.4.1` builds fail closed instead of rebuilding v3 from archive.
- Use a fixed SQLite schema layout (`PRAGMA user_version = 1005000`), decoupled from `package.json` minor/patch releases (`meta.app_version` still records the writing build version). Populated stores with an out-of-range `user_version` fail closed untouched, while future minor releases keeping the layout open the database with no migration.
- Store request records in a normalized 16-column SQLite table (`records`) and stream ingestion in bounded per-source transactions (`Design S`, `20,000` rows / `8 MB` spill budget, `synchronous=NORMAL` in WAL mode, `64 MiB` WAL cap, bounded head+tail JSONL fingerprinting, zero-write idle polls) via Node's built-in `node:sqlite` (`engines.vscode: "^1.123.0"`, `engines.node: "^22.22.3 || >=24.15.0"`), dropping Node 18–20 compatibility fallbacks.

### Portable Backups, Device Identity & Recovery

- Add a stable per-machine `device_id` (`meta.device_id`, `<short-hostname>-<8hex>`; no SQLite schema change) and VS Code **Export Backup** / **Import Backup** commands.
- Default backup exports to `agent-usage-dock-<deviceId>-YYYY-MM-DD.db.gz`; imports record peer provenance in `meta.imported_devices`, preserve local `device_id` and file cursors, report newly added records, and refuse raw WAL `usage.db` files without `-wal`. `cli.js check` and dashboard **Storage details** show the local ID and imported peers.
- Add validated immutable `.db.gz` backups (`backups/usage-*.db.gz`: daily 7, `pre-rebuild` 5, `pre-restore` 5, conditional post-`flush` 5), in-database `cli.js restore`, sole-ownership `cli.js recover`, `cli.js export --rollback`, and `cli.js check --holders`.

### OpenCode Collector

- Add local **OpenCode** metering (`opencode`) via read-only streaming scans of `opencode.db` and `opencode-*.db` (`session_v2`/`session_message` with legacy `session`/`message` fallback), exact token mapping (`input`, cache read/write, `output + reasoning`), fork deduplication, and file/WAL-revision cursors.
- Wire up settings (`opencodeEnabled`, `opencodeHome`), CLI flags (`--source opencode`, `--opencode-home`), session inspector lookup, CSV and offline HTML exports, and built-in pricing tables with vendor-prefix handling (pricing `deepseek-v4.1-flash-free` at DeepSeek flash reference rates; other unlisted free models stay unpriced unless overridden).

### Worker Architecture & Reliability

- Keep the persistent editor worker summary-resident (streaming SQLite projection with zero raw `UsageRecord` objects held in V8 heap), paired with dynamic `resourceLimits`, an OOM backoff/`held` state machine, a progress-based 120 s stall watchdog, cooperative cancel, and slim unchanged-poll IPC replies.
- Fix write-session re-entrancy false positives on queued callers, Antigravity spill error propagation, streaming CLI validation and schema-version hardening, per-source failure isolation, Antigravity unchanged-poll no-op writes and exact skipped-step counts, **Refresh Now** / manual retry and `held` recovery, toast deduplication, per-file scan progress, and staged rollback instructions.

### Hardening, Pricing & Dashboard Polish

- Harden release workflow tag checks, CI skip allow-list enforcement, `0600` offline HTML export, Cursor folded daily bucket day ±1 double-count guard, Antigravity metadata/incremental scanning, DSH torn-tail retention, UTC midnight re-render, and UTF-8 BOM CSV export.
- Update built-in Gemini and OpenAI pricing tables, and collapse DSH peak/off-peak breakdowns by default on model cards so cards share a uniform height.

## 1.4.1 — 2026-12-10

- Deduplicate Cursor requests whose model name changes between `unknown-model` and a real model name across scheduled sync, **Sync Cursor Usage Now**, `cli.js flush --source cursor`, `cli.js import`, and archive sync — preserving existing request IDs and preferring real model names over `unknown-model` in both directions.
- Strip effort suffixes (`-extra-high`, `-xhigh`, `-high`, `-medium`, `-low`, `-minimal`) from `cursor-grok-*` and `grok-*` names while keeping the `cursor-` prefix so Cursor Grok models stay in the Composer family and colour.
- Add built-in pricing for Grok models (`cursor-grok-4.5`/`4.6`/`4.7` and `-fast`, `grok-4.3`, `grok-build-0.1`, `grok-4`, `grok-4-fast`, `grok-4.1-fast`, `grok-code-fast-1`, `grok-3`, `grok-3-fast`, `grok-3-mini`) and common Cursor/OpenAI models (`composer-1.5`, `gpt-5-mini`, `gpt-4.1`, `gpt-4.1-mini`, `o4-mini`).
- Add a GitHub Actions release workflow (`.github/workflows/release.yml`) to build, verify, and publish packaged `.vsix` assets and `SHA256SUMS.txt` on `v*` tags.

## 1.4.0 — 2026-12-09

- Add opt-in read-only sync from `cursor-usage-monitor`'s ledger (`~/.cursor-usage-monitor/usage.json`) via machine-scoped settings (`cursorSyncEnabled`, default `false`; `cursorSyncIntervalHours`, default `24`, range `0`–`168`; `cursorMonitorHome`), command **Sync Cursor Usage Now** (`agyTokenTracker.syncCursor`), and CLI `flush --source cursor` / `--cursor-monitor-home`.
- Support optional `requests` counts on `UsageRecord` to safely backfill folded Cursor `daily` buckets with a UTC/local double-count boundary guard, preserving exact request counts and list-rate pricing without triggering the legacy aggregate banner.
- Surface Cursor follower health states (**Sync off** / **Imported**, **Following**, **No ledger yet**, **Incomplete**), update availability hints, account-change notices, and interactive sync controls in **Collection status** (omitted in offline HTML snapshots while preserving `cursorSync` metadata and strict CSP).
- Skip unnecessary disk scans on UI, timezone, theme, budget, or rate-only configuration changes; re-run stale file-cursor pruning whenever configured `*Home` roots change.
- Unify collection-attention detection across the dashboard top banner, **Collection status** header, and status bar hover; add field-by-field fast-path equality for `sameAccounting()` and archive restoration; harden empty-results rejection attribution and offline export cancellation handling.

## 1.3.2 — 2026-12-07

- Prune fully covered legacy groups before merging reconciliation baselines.
- Update built-in Gemini 4 Carbon rates from `$2`/`$0.1`/`$2`/`$10` to `$4`/`$0.2`/`$4`/`$20` per million tokens (removing the expired introductory rate note).

## 1.3.1 — 2026-11-25

### Collection & Accounting

- Follow DSH symlinks within the `sessions/` root once; report broken, looping, or escaping links as **Incomplete** and fail strict flushes while preserving history and unreadable cursors.
- Track Antigravity title/project revisions independently of request counters, including metadata-only renames, explicit clears, and archive recovery, and preserve conversation identities across relocated logs and symlink aliases.
- Match duplicate Cursor requests one-to-one across reordered, growing, and pruned ledger snapshots.
- Reject overflowing accounting aggregates atomically before writing the ledger or archive.
- Version JSONL cursors so parser upgrades re-read unchanged logs; clarify the privacy scope of offline HTML exports.

### Architecture, Dashboard & Configuration

- Move ledger loading, scans, reconciliation, and serialization into a persistent worker; keep raw requests out of the extension host.
- Replace rate wildcard regexes with bounded matching and cap rule size and count to prevent extension-host stalls.
- Keep the selected historical month through offline sorting, filtering, pagination, and timezone changes; retain navigation for token-only legacy months and sources.
- Edit only the selected configuration scope and show the correct inherited rates.

### Testing & Performance

- Build offline test fixtures directly from source so clean checkouts and stale `dist/` folders run the same tests.
- Reuse a per-export log directory index for missing sessions, and add synthetic JSONL/ledger/export performance benchmarks.

## 1.3.0

### Data Sources & Collection

- **Cursor as a fifth tool**: Add Cursor with its own name, Composer teal colour, tools filter entry, **By tool** chart series, CSV output, and **Collection status** card (**Imported** or **No data**). `import ~/.cursor-usage-monitor/usage.json` imports one request per event using position-independent IDs so re-imports add only new events.
- **Cursor conversation separation**: Requests sharing the same millisecond, model, and counts across different conversations no longer merge regardless of snapshot order; a request imported without its conversation adopts it from a later snapshot without changing existing IDs.
- **Resilient unreadable-line handling**: In the extension, lines that fail parsing or validation are skipped and the cursor advances; the problem reports file, byte offset, and reason on every poll while present and keeps the source **Incomplete**. Lines over 32 MiB are skipped without buffering. Strict CLI `flush` still exits `1` on any unreadable line.
- **Strict record validation & CLI flushes**: Validate every record before counting (timestamps outside `1970-01-01` to `9999-12-31` are rejected as invalid timestamps rather than creating malformed days or extra months; Claude Code entries with no token fields such as `server_tool_use`-only entries are ignored). Verify JSONL prefixes before incremental reads; strict CLI flushes accept complete final lines without a trailing newline, report damaged or ambiguous usage, show collection status by source, and fail on recognized but unreadable usage (Codex usage record without payload; Antigravity database step with token counts but no timestamp, while zero-token steps remain ignored).
- **Symlink traversal**: Follow symlinked folders and log files under Claude Code, Codex, and Antigravity roots with loop protection (dangling links count as vanished files; loops and permission failures are reported as problems). DSH discovery keeps its containment rules.
- **DSH parsing & error resilience**: Read DSH logs containing `U+2028`, `U+2029`, `U+0085`, or CRLF inside JSON strings. Remember unchangeable content problems by fingerprint without re-decoding on every poll (timeouts, worker crashes, files modified mid-scan, and unsupported generations still retry). Read around unlistable folders (reporting the folder, keeping the source **Incomplete**, collecting other logs, and preserving inner log states), and repair DSH revisions that omit a known route.
- **Antigravity database scanning**: Skip undecodable database steps with a persistent problem while still collecting valid steps. Run SQLite work in one worker per scan pass instead of one per page, cache conversation titles until `conversation_summaries.db` changes, stagger the 10-minute full pass by a stable offset up to 20%, and repair zero corrections and model fallback.
- **Claude Code & Codex reconciliation**: Repair UTC attribution for copied Claude messages and merge copies count by count (streamed partial updates no longer erase input and cache counts). Pair Codex requests one-to-one (a response with a counter no longer claims a later counter, differing cumulative totals become two requests, and a fork of a fork no longer double-counts) and repair Codex compatibility and fork reconciliation.
- **Deterministic cross-machine ordering**: Break ties by code unit rather than system locale, derive session title and project from the latest non-empty record, and attribute equal-timestamp Claude Code copies in code-unit order.

### Pricing & Model Normalization

- **Unified Claude pricing**: Price Claude models from a single Anthropic reference table across both Claude Code and Antigravity. Resolve dated IDs, `@YYYYMMDD`, `-latest`, `anthropic/`, Bedrock/Vertex spellings, and dotted versions; overrides match both logged IDs and reference forms (exact or wildcard) and note `user override`.
- **Plain model name normalization**: Strip vendor effort/thinking suffixes for pricing and display (`-max`, `-high`, `-xhigh`, `-medium`, `-low`, `-thinking` on Claude; `-extra-high`, `-xhigh`, `-high`, `-medium`, `-low`, `-minimal` on GPT and o-series; `-high`, `-xhigh`, `-medium`, `-low`, `-minimal` on Gemini) while keeping `gpt-5.1-codex-max`, `kimi-k2-thinking`, and `-fast` distinct. Normalize Cursor's `claude-4.6-opus` to `claude-opus-4-6` and unify dotted, dated, and prefixed Claude spellings; retain logged names in the ledger and list them in card hover. Rate wildcards match plain names (so `claude-opus-4*` prices Cursor's Opus 4.6).
- **Default DeepSeek pricing**: Price DSH default route `deepseek-official` like `deepseek` and `deepseek-account` for flash (`deepseek-chat`, `deepseek-reasoner`) and pro (`deepseek-pro`, `deepseek-v4-pro`) models; apply the same peak rates for DeepSeek models reported by Claude Code, Codex, or Antigravity. Unlisted models and other DSH routes stay unpriced.
- **Cursor, OpenAI & Gemini reference rates**: Add built-in rates for Cursor's models (`composer-2.5` and `composer-2.5-fast` from Cursor's models page; `composer-1`, `composer-2`, `composer-2-fast`, `cursor-auto`, and `cursor-agent-review` fitted to a Cursor usage ledger) with Composer as its own chart family; GPT-5 to GPT-5.2 and Codex variants; GPT-5.5 fast mode at 2× standard rate; Gemini 3 Pro, 3.1 Pro, 3.5 Flash, 3.8 Flash (`$0.75`/`$0.075`/`$3.75` introductory rate through 2026-12-31), Gemini 4 Hydrogen (including Antigravity model enum 1525), Gemini 4 Neon, Gemini 4 Carbon, and `gemini-4-argon`. Unknown models stay unpriced and appear in the banner.
- **Partial & mixed rate display**: Preserve known costs when some token types have no price; use exact reference models and recognized aliases, support source and provider overrides, and consolidate fixed-rate CSV rows. Display `mixed` on token tiles billed at multiple rates with per-rate breakdown in hover (tool, route, tier, tokens), name both rate sources when mixing settings and built-in tables, and show `est. cost + ?` in the ring for partly priced models with a lower-bound note under the legend.
- **Scoped `rates` merging & Configure Rates**: Merge `rates` across user, workspace, and workspace-folder settings (matching VS Code object-setting behavior). Add the optional **Configure Rates** action (saving only into the scope holding the rates) and independent collection switches; edit budgets and display timezones in the effective scope.

### Dashboard, Exports & UX

- **Offline HTML export**: Add **Export Offline HTML** (`agyTokenTracker.exportOfflineHtml`) to save a self-contained single-file snapshot of all retained months, sessions, details, and charts for offline viewing in any browser.
- **Token Usage ring & folded legend**: Add a thin hairline model-share ring (larger center estimated cost, sliver rendering for narrow slices, omitting unpriced models from the cost ring and naming them) and move it into the **Token Usage** card alongside the **Cost** / **Tokens** switch (replacing the separate **By model** ring card and redundant Cost stat while keeping Today, Requests, and Conversations). The ring shows six models before grouping the rest into one slice (evolving from the initial eight-slice **By model** ring); the legend shows four rows (five when that is all) with the rest folded behind "6 more models" across refreshes.
- **Synchronized Cost / Tokens toggle**: Switching between **Cost** and **Tokens** also switches **Daily spend** to **Daily tokens** (bars, axis, peak, legend, hover, including unpriced models) entirely in-page with no extension round-trip, persisting across refreshes, updating focus names/tab stops and thinned day labels, and drawing the even-pace line in the active budget unit.
- **Unified cross-tool model cards**: Deduplicate models used across multiple tools into one card (with per-tool capsules), one legend row, one ring slice, and one daily chart colour (**Configure Rates** still lists each tool and spelling). Redraw cards with model + cost heading, tool/request/share capsules, five reflowable token tiles (`In`, `Cache read`, `Cache write`, `Write 1h`, `Out` with dashes for unused types and inline rate rows like `$2 $0.1 $2.5 $4 $10`), and a rate-source line with reference URLs in hover.
- **Colour system & typography**: Align tool colours with model families — Codex in GPT lavender grey (`#7f79a1` light / `#b0a9c9` dark), Claude Code in Claude orange, DSH in DeepSeek blue, Cursor in Composer teal — and assign the family colour to its costliest model. Set chart text, ring figures, session token counts, and the status bar chart in the page's typeface.
- **Chart readability & formatting**: Sort legend by cost before truncating; list top models plus an other row in a scrollable per-day hover; keep model colours distinct in dark themes; align the even-pace line to the active budget metric/mode and hide it when unbudgeted; call out future-dated usage instead of stretching the axis; carry values cleanly at unit boundaries (`999,500` reads `1.0M`); format sub-cent **Daily spend** amounts with up to six decimals so low-spend months do not collapse to `$0.00`.
- **Sessions controls & visual consistency**: Replace **Cost per session** tool buttons with a multi-select checkbox dropdown (keeping **All tools** ticked when showing all tools, staying open across refreshes, and defaulting older saved pages to **All tools**). Consolidate sorting into a matching custom pill button, rotating caret, and floating menu with an active tick. Standardize pill heights, carets, chevrons, thousands separators, `"1 request"` singularization, captions, and narrow-panel alignment.
- **Status bar, diagnostics & steady refreshes**: Show every source in collapsed **Collection status** and label missing default folders **Not installed** (replacing Not found; leftover folders still count as found) in both dashboard and CLI. Show the ledger file and archive folder in **Storage details**. Keep nested diagnostic sections open with preserved focus, avoid rebuilding session popups when unchanged or while text is selected (displaying the session title in the heading), mark critical budget level with the status bar's error background, and keep the status bar clickable with matching accessibility labels after failed polls without showing `~$?` in token mode.
- **Accessibility & security**: Single tab stop with arrow-key navigation and accessible names on chart columns, real section headings, keyboard-accessible full titles and exact values, forced-colors mode drawing, higher chip contrast, CSP `form-action 'none'` and `base-uri 'none'`, and bidirectional control character isolation/stripping for log-sourced strings.
- **Timezone options**: Remove `JST` from `timeZone` (now `UTC` and `SGT`; saved `JST` falls back to `SGT`).

### Storage, Locking, Legacy Sessions & CLI

- **Locking & atomic commits**: Fence working store and archive writes with the same lock, stage and rename new files inside the lock folder so writers with reclaimed locks fail safely, validate archive generations, and protect local accounting and backup files with private permissions.
- **PID-reuse-safe lock recovery & cleanup**: Wait for locks with heartbeat ≤15 s old, reclaim dead same-host locks after 15 s, reclaim any lock >5 min old regardless of owner, measure future-dated locks by absolute delta, re-verify ownership before every save, and sweep only this extension's own leftover temporary files and displaced lock folders older than one hour.
- **Lean ledger persistence & rendering**: Skip rewriting the ledger for revision-only differences (deferring up to 15 min while saving real differences including downward corrections immediately), drop redundant `seen`/`open` tables (backward-compatible), skip reading the archive back before writing, recompute invalid `firstDay` on load, drop vanished out-of-root file cursors, reuse verified snapshots on unchanged polls, render one page of sessions at a time, and coalesce detail reads.
- **Legacy conversation & session preservation**: Carry per-session totals in `legacySessions` beside the baseline on ledger import so pruned-log months retain conversation counts; consume against live logs by session ID without double-counting, merge snapshots by larger count, keep token-only legacy session totals in rows/drawers/month totals, show a `129+` floor indicator with hover when >1% of requests lack a session, and average session tokens over sessions' own tokens.
- **Import validation**: Preserve scan report and collection status on ledger import (loading cleanly without a damaged scan report and rejecting timestamps outside 1970–9999).
- **Resilient startup & settings updates**: Register every command (including legacy aliases) at activation before initialization so commands stay alive while the store is unavailable — showing one warning with **Retry**, **Open Data Folder**, and **Show Log**, keeping the status bar clickable, retrying automatically on the poll interval, logging Output failures only when text changes, and pointing damaged archives to README recovery steps without moving them. Apply mid-poll settings changes with one follow-up poll, restarting the timer only when the interval changed.
- **Predictable CLI**: `--help`, `-h`, and `help` print usage to stdout (exit `0`); missing or unknown commands print usage to stderr (exit `2`). The CLI installer removes `dshWorker-<version>.js` files older than the installed CLI.

### Testing, Packaging & Docs

- Make the test runner hermetic (temporary home folder, no data-location env vars, loopback-only, clearing stale compiled tests); have CI build before testing, smoke-run the bundled CLI, verify the VSIX file list, and audit production dependencies.
- Remove dangling source-map references from packaged bundles, pin type definitions to the oldest supported VS Code and Node 18, declare license, Node engine, and workspace capabilities, and rewrite `README.md` as reference documentation.

## 1.2.0

- Collect Claude Code transcripts and active and archived Codex rollouts in the shared usage ledger.
- Add both sources to the Dock's tool chart, session filters, collection status, and CSV; load session detail titles and prompts from local logs on demand.
- Use personal API reference rates for Claude Code and Codex, and add source selection and custom data roots to the CLI.

## 1.1.0

### Collection & Storage

- Collect local DSH v4 zstd logs in a streaming worker; reconcile attempts, retries, call replacements, and fork inheritance.
- Read every concatenated DSH zstd frame on Node 22, including frames splitting a JSON line; rescan fingerprints from the older decoder.
- Keep DSH call identities stable after invalid-usage repair; persist verified sequence aliases so old archives cannot restore duplicate charges.
- Migrate to v3 storage and archives with isolated backup names while retaining all older files.
- Preserve legacy imports through restart and archive recovery; reject ambiguous aggregate overlap and malformed historic data before writing.
- Add source health, cancellation, fingerprint rescans, and explicit CLI source selection (default `flush` stays Antigravity-only).
- Surface migration failures without publishing an empty store; checkpoint unchanged scan health at 15-minute intervals instead of rewriting the ledger on every poll.

### Branding, Dashboard & Pricing

- Rename the display name to `agent-usage-dock`, preserving extension, command, and configuration identities and the data directory.
- Share current-rate provider/tier pricing across the dashboard, status bar, sessions, details, and CSV; expose unknown routes as unpriced and holiday estimates explicitly.
- Finish hover branding, compact the token overview, make collection diagnostics a matching collapsed card with source status visible, keep daily trends in **Daily spend**, and remove the redundant **By day** dashboard card.
- Keep cost budget colours and accessible labels on the selected metric; reject stale detail responses, trap popup focus, and preserve focus across updates.

### Tooling & Tests

- Update build tools and pin the packager's patched `minimatch` dependency; retain the Node 18 runtime build target.
- Add synthetic accounting, migration, worker, failure, CLI, and rendering regressions.

## 1.0.0

- Preserve request identities and source revisions; make rebuild and restart recovery idempotent, including after log pruning.
- Migrate v1 aggregates to an explicitly qualified baseline in `usage-v2.json`, preserving originals and refusing unknown schemas.
- Keep corrupt archives intact; report collection failures, pricing gaps, and scan coverage.
- Read SQLite in workers with portable CLI fallback, paginated queries, WAL detection, recent-step rechecks, and periodic full reconciliation.
- Connect custom roots and legacy settings; support token or cost budgets; stop guessing modern model prices and treating missing prices as zero.
- Remove unavailable delete actions, split webview assets, and clarify current-rate estimates in the UI and documentation.
- Add accounting/recovery regressions and Linux/macOS/Windows CI; pin VSIX tooling.
