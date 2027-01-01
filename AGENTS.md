# agent-usage-dock development

This standalone TypeScript repository owns the editor extension, CLI, collectors, durable usage ledger and shared dashboard/offline renderer. Start with [README](README.md), package.json and .github/workflows/ci.yml. No sibling checkout is required.

Use Node 22.22.3+ or 24.15+ (VS Code 1.123+) for development and VSIX packaging; Node 18–20 are no longer supported runtimes (the CLI fails closed with an actionable message on older Node). DSH collection uses native zstd. Antigravity and OpenCode SQLite use the built-in `node:sqlite` through a worker. Missing capabilities must remain explicit health states.

Keep collection, reconciliation and storage in the worker boundary. Both editor and offline hosts share panelRender; preserve escaping, CSP, DOM IDs, keyboard interaction and offline operation. Maintain legacy command/configuration IDs and CLI/import compatibility. Durable history, lock behavior, deduplication and accounting totals are contracts.

Read only task-authorized local data. Use synthetic fixtures; never commit credentials, personal logs or accounting databases. Offline exports may contain first-prompt summaries and must remain private. No telemetry or network collection is implied by development work.

Validation from this root:

```sh
npm ci
npm run check
npm test
npm run build
npm run smoke
npm run package
npm run check:vsix
```

Run affected browser/CSP/keyboard tests from README for renderer changes. Run npm run benchmark after npm test before claiming performance improvement; compare repeated runs and I/O counts. Preserve existing OS/runtime matrix and explicit skip allowances. Packaging retains README verbatim, so its links must remain absolute or text-only.

Keep all repository documentation, comments, filenames, and user-facing text strictly in English. Default ongoing development targets the `develop` branch (or short-lived feature/fix branches off `develop`); `main` is reserved for verified releases merged from `develop` and tagged `vX.Y.Z`. Stage named paths, review diffs, and use a single-line Conventional Commits subject (`type[(scope)][!]: description`, no body or trailers). Push only with user authorization. Application behavior and packaging require their corresponding evidence; mocks do not establish real-client acceptance.
