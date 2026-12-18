# Agent notes

## Workflow & Safety
- Commit/push only when explicitly requested. Do not run `pnpm run build`, `pack:*`, `dist*`, `electron-builder`, or version bumps unless requested.
- Verify edits with `pnpm run lint:invariants` (`node scripts/repo-invariants-lint.mjs`), `pnpm run typecheck`, and targeted tests.
- Stop dev Electron instances with `SIGTERM` to main PID only (never `pkill electron`).
- 从本仓库启动的原生程序（Electron）若写 `%TEMP%`、用户目录或任务工作目录时报 `os error 5` / `EPERM` 且换新文件名同样失败，先查目录的强制完整性标签：本机有工具会给工作区打 Low 标签并继承到整棵树（本机 2026-10 已有同样指纹，施加上层程序未查明），树内 `.exe` 便以 Low 运行。`pnpm dev` 会在启动前自动把可执行文件拉回 Medium（`scripts/prepare-workspace-integrity.mjs`）；整树修复用 `pnpm repair:workspace-integrity`，判定用 `:check`（详见 `docs/windows-workspace-integrity.md`）。

## Domain & Architecture Boundaries
- **Platform boundary**: Keep all OS branching (`process.platform`) inside `src/main/platform/`; service layers must call platform helpers.
- **Single-process SQLite**: Electron main owns `~/.mybuddy/app.db` via `better-sqlite3` (WAL, `synchronous=NORMAL`, `timeout`, `wal_checkpoint(TRUNCATE)`). No migrations, no dual sync/async write paths, no sidecar DB owner.
- **Compaction budget**: All host compaction thresholds must derive from `shared/compaction-policy` through `src/main/agent/durable/context/CompactionPolicy.ts` (product defaults = `DEFAULT_PRODUCT_COMPACTION_SETTINGS`); never add a second token budget.
- **Testing**: Assert runtime behavior rather than `readFileSync` source-text matching.
