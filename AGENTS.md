# Agent notes

## Git & Delivery Workflow

- **Branching**: `main` is the only active local branch. Commit and push only when explicitly requested; there is no standing release authorization.
- **Push to `main`**: When asked to commit and push, `git fetch` and rebase onto `origin/main`, fast-forward merge into `main`, push `origin main`, and delete any temporary remote branch. Only push a feature branch when a PR/review is explicitly requested.
- **Dev verification only**: After edits, verify with `pnpm run typecheck` + targeted `pnpm run test:<name>`, and run `pnpm dev` for live UI checks. Do **not** run `pnpm run build`, `pack:*`, `dist*`, `electron-builder`, version bumps, or shortcut updates unless explicitly requested.
- **Baseline versions**: Node.js 26, `pnpm@12.14.0`, Pi SDK `1.8.0` only (pinned in `src/main/capabilities/subagent/worker-launcher.mjs` as `EXPECTED_PI_VERSION`). Do not reintroduce compatibility layers for older Pi versions.

## Testing & Quality Gates

- **Typecheck**: `pnpm run typecheck` (includes `scripts/`).
- **Full headless gate**: `pnpm run test:all` (GUI/NETWORK/DATASET/ARTIFACT buckets are classified in `scripts/test-all.mjs`; use `--list` / `--audit` to inspect). Any failure fails the gate; there is no known-failure baseline.
- **Artifacts / GUI gates**:
  - `pnpm run test:all:artifacts`: verifies built `out/main` assets without triggering a build.
  - `pnpm run test:all:gui`: requires a real desktop session (unset `ELECTRON_RUN_AS_NODE` for Electron UI tests: `env -u ELECTRON_RUN_AS_NODE pnpm run test:<ui>`). GUI tests must use temporary `userData`/HOME and never read `~/.mybuddy` credentials.
- **Assertions**: Prefer asserting runtime behavior over `readFileSync` source-text matching. Read version/schema constants from code (`CURRENT_DATABASE_SCHEMA_VERSION`, `EXPECTED_PI_VERSION`) instead of hardcoding.
- **Git Bash note**: Run `esbuild` through `pnpm` scripts rather than raw CLI commands (MSYS path conversion mangles `--alias:@/...`).

## Storage & Data Guardrails (Electron + better-sqlite3)

- **Single process**: The Electron main process owns SQLite through `better-sqlite3`. There is no Rust core, no `PiNodeHost`, and no `isolated-client`; do not reintroduce a second database owner, RPC layer, or native sidecar.
- **Storage**: Production data lives in `~/.mybuddy/app.db` (SQLite WAL mode). Main logs: `~/.mybuddy/logs/main-YYYYMMDD.log`; crash dumps: `~/.mybuddy/crashdumps/`.
- **Current schema only**: `AppDatabase` creates the current schema and compares `user_version`. On mismatch, delete the database, its `-wal`/`-shm` sidecars, and the orphaned `durable/` conversation store, then recreate it. Do not write migrations or keep discarded backups. Never treat permission, I/O, or corruption errors as an old format.
- **Preserve non-database state**: `~/.mybuddy/settings.json`, `~/.mybuddy/auth.json`, and the `dots/google/` authorization directory must survive a database reset.
- **Single write path**: Domain writes run directly against `better-sqlite3` in one transaction. Do not add sync/`*Async` dual-track duplication or 1:1 SQL passthrough RPCs.
- **SQLite performance**: Keep `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout`, and `PRAGMA wal_checkpoint(TRUNCATE)` on shutdown.

## Domain Contracts

- **Summary size (`SummaryBudget.ts`)**: All host summary budgets must derive from `Config.compress.maxSummaryLength` via `src/main/agent/durable/context/SummaryBudget.ts`. Do not add a second token budget or relax limits; split oversized ranges along atomic boundaries. Verify with `test:durable-summary-budget` and `test:durable-context-summary-limit`.
- **Memory correctness**: Forget/withdrawal parsing must preserve full document structure (quotes, examples, prohibitions, questions) and require both title and fact content to invalidate history. Verify with `test:memory-correctness` and `test:memory-semantic-scale`.

## Platform & Build Constraints

- **Platform boundary**: Keep OS differences inside `src/main/platform/`; do not add `process.platform` branches in service layers.
- **Linux (Wayland / Hyprland)**:
  - Keep `--password-store=gnome-libsecret` before `app.ready`; `basic_text` is rejected for Gateway credentials.
  - Computer Use (`src/main/platform/computer-use/linux/`) uses AT-SPI + Hyprland IPC + `ydotool`. Do not reintroduce X11 fallbacks or OCR coordinate guessing. Validate with `test:computer-use-linux` and `test:computer-use-linux:packaged` in a real Hyprland session.
  - Stop dev instances by sending `SIGTERM` to the Electron main PID only (never broad `pkill electron`).

## Explicit Release Workflow

- Only run when packaging/release is explicitly requested:
  - `afterPack` runs `scripts/verify-packaged-app.cjs` (unpacked payload + worker `--version` == `EXPECTED_PI_VERSION`). Manual check: `pnpm run verify:packaged -- --app-dir <dir>`.
  - `electron-builder` 26.x rewrites root `package.json` in place during packaging; `scripts/check-root-package-json.cjs` backs up and restores it from `HEAD`. Always check `git status` after manual `electron-builder` runs.
  - Linux formal release: `pnpm run remote:build && pnpm exec electron-vite build && pnpm exec electron-builder --linux AppImage deb --publish never`, followed by root `package.json` guard, `test:all:artifacts`, and isolated packaged verification.
  - When updating shortcuts, read back target, working directory, icon, and AppUserModelID. Retain one accepted desktop release; never interrupt active user tasks.
