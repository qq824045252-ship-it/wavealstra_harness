# Agent notes

## Workflow & Safety
- Commit/push only when explicitly requested. Do not run `pnpm run build`, `pack:*`, `dist*`, `electron-builder`, or version bumps unless requested.
- Verify edits with `pnpm run lint:invariants` (`node scripts/repo-invariants-lint.mjs`), `pnpm run typecheck`, and targeted tests.
- Stop dev Electron instances with `SIGTERM` to main PID only (never `pkill electron`).

## Domain & Architecture Boundaries
- **Platform boundary**: Keep all OS branching (`process.platform`) inside `src/main/platform/`; service layers must call platform helpers.
- **Single-process SQLite**: Electron main owns `~/.mybuddy/app.db` via `better-sqlite3` (WAL, `synchronous=NORMAL`, `timeout`, `wal_checkpoint(TRUNCATE)`). No migrations, no dual sync/async write paths, no sidecar DB owner.
- **SummaryBudget**: All host summary budgets must derive from `Config.compress.maxSummaryLength` via `src/main/agent/durable/context/SummaryBudget.ts`; never add a second token budget.
- **Testing**: Assert runtime behavior rather than `readFileSync` source-text matching.
