# Agent notes

## Git & Delivery Workflow

- **Branching**: `main` is the only active local branch. Commit and push only when explicitly requested; there is no standing release authorization.
- **Push to `main`**: When asked to commit and push, `git fetch` and rebase onto `origin/main`, fast-forward merge into `main`, push `origin main`, and delete any temporary remote branch. Only push a feature branch when a PR/review is explicitly requested.
- **Dev verification only**: After edits, verify with `pnpm run typecheck` + targeted `pnpm run test:<name>`, and run `pnpm dev` for live UI checks. Do **not** run `pnpm run build`, `pack:*`, `dist*`, `electron-builder`, version bumps, or shortcut updates unless explicitly requested.
- **Baseline versions**: Node.js 26, `pnpm@12.14.0`, Pi SDK `1.8.0` only (pinned in `src/main/capabilities/subagent/worker-launcher.mjs` as `EXPECTED_PI_VERSION`). Do not reintroduce compatibility layers for older Pi versions.

## Testing & Quality Gates

- **Typecheck**: `pnpm run typecheck` (includes `scripts/`).
- **Full headless gate**: `pnpm run test:all` (GUI/NETWORK/DATASET/ARTIFACT buckets are classified in `scripts/test-all.mjs`; use `--list` / `--audit` to inspect).
- **Artifacts / GUI / Native gates**:
  - `pnpm run test:all:artifacts`: verifies built `out/main` assets without triggering a build.
  - `pnpm run test:all:gui`: requires a real desktop session (unset `ELECTRON_RUN_AS_NODE` for Electron UI tests: `env -u ELECTRON_RUN_AS_NODE pnpm run test:<ui>`). GUI tests must use temporary `userData`/HOME and never read `~/.mybuddy` credentials.
  - `pnpm run test:all:native`: builds and validates the real Rust Core binary (`out/native/<platform>/mybuddy-runtime-audit*`, protocol version `121`).
- **Assertions**: Prefer asserting runtime behavior over `readFileSync` source-text matching. Read version/schema constants from code (`CURRENT_DATABASE_SCHEMA_VERSION`, `EXPECTED_PI_VERSION`) instead of hardcoding.
- **Git Bash note**: Run `esbuild` through `pnpm` scripts rather than raw CLI commands (MSYS path conversion mangles `--alias:@/...`).

## Rust Core & Data Guardrails (Route B: Single SQLite + HotState)

- **Storage**: Production data lives in `~/.mybuddy/app.db` (SQLite WAL mode, statically linked via `rusqlite` `bundled` + FTS5/JSON1 in `native/runtime-audit`). Main logs: `~/.mybuddy/logs/main-YYYYMMDD.log`; crash dumps: `~/.mybuddy/crashdumps/`.
- **Current format only**: Do not migrate legacy formats or create discarded backups. Recreate only after positively confirming an incompatible format/schema; never mistake permission, I/O, or corruption errors for an old format.
- **No 1:1 SQL passthrough RPCs**: Expose coarse-grained domain Views or single-transaction Commands; keep invariant checks inside Rust Core transactions.
- **No external `fsync` for pure DB writes**: `.runtime-operations/*.json` is only for external side effects (process lifecycle, filesystem moves/deletes). Pure SQLite writes rely on SQLite WAL atomicity.
- **In-memory request receipts only**: Only `committed` and `failed` terminal states; return real errors directly (no disk receipts, no `OUTCOME_UNKNOWN`, no event outbox).
- **No new sync/`*Async` dual-track duplication**: Converge subsystems onto async Core interfaces; test fixtures use in-memory instances or thin adapters.
- **SQLite performance**: Keep `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout`, and `PRAGMA wal_checkpoint(TRUNCATE)` on shutdown. Read-only pool check-in must not run `ROLLBACK`.

## Domain Contracts

- **Summary size (`SummaryBudget.ts`)**: All host summary budgets must derive from `Config.compress.maxSummaryLength` via `src/main/agent/durable/context/SummaryBudget.ts`. Do not add a second token budget or relax limits; split oversized ranges along atomic boundaries. Verify with `test:durable-summary-budget` and `test:durable-context-summary-limit`.
- **Memory correctness**: Forget/withdrawal parsing must preserve full document structure (quotes, examples, prohibitions, questions) and require both title and fact content to invalidate history. Verify with `test:memory-correctness` and `test:memory-semantic-scale`.

## Platform & Build Constraints

- **Platform boundary**: Keep OS differences inside `src/main/platform/`; do not add `process.platform` branches in service layers.
- **Windows Rust build**: `scripts/prepare-runtime-audit.cjs` auto-detects rustup (falling back from `huacnlee/cargo` fork if needed) and injects VS 2022 MSVC + Windows 10 SDK + CMake/Ninja via `vswhere`. Default parallelism is `availableParallelism() - 2` (`RUNTIME_AUDIT_JOBS` overrides). Never run `icacls /setintegritylevel` on directories; only set Medium IL (`M`) on individual `.exe` files one at a time.
- **Linux (Wayland / Hyprland)**:
  - Keep `--password-store=gnome-libsecret` before `app.ready`; `basic_text` is rejected for Gateway credentials.
  - Computer Use (`src/main/platform/computer-use/linux/`) uses AT-SPI + Hyprland IPC + `ydotool`. Do not reintroduce X11 fallbacks or OCR coordinate guessing. Validate with `test:computer-use-linux` and `test:computer-use-linux:packaged` in a real Hyprland session.
  - Stop dev instances by sending `SIGTERM` to the Electron main PID only (never broad `pkill electron`).

## Explicit Release Workflow

- Only run when packaging/release is explicitly requested:
  - `afterPack` runs `scripts/verify-packaged-app.cjs` (unpacked payload + worker `--version` == `EXPECTED_PI_VERSION`, plus Linux AT-SPI/input-guardian handshake). Manual check: `pnpm run verify:packaged -- --app-dir <dir>`.
  - `electron-builder` 26.x rewrites root `package.json` in place during packaging; `scripts/check-root-package-json.cjs` backs up and restores it from `HEAD`. Always check `git status` after manual `electron-builder` runs.
  - Linux formal release: `pnpm run remote:build && pnpm exec electron-vite build && pnpm exec electron-builder --linux AppImage deb --publish never`, followed by root `package.json` guard, `test:all:artifacts`, and isolated packaged verification.
  - When updating shortcuts, read back target, working directory, icon, and AppUserModelID. Retain one accepted desktop release; never interrupt active user tasks.
