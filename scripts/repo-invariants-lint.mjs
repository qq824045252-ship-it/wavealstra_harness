#!/usr/bin/env node
/**
 * repo-invariants-lint.mjs — Executable architecture & domain invariant linter.
 *
 * Replaces unstructured prose rules from AGENTS.md / docs/ with mechanical CI checks.
 * Zero external dependencies; runs in Node >= 18.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function walkFiles(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "out" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, exts, out);
    else if (exts.some(ext => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function rel(root, p) {
  return relative(root, p).replaceAll("\\", "/");
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

/**
 * Run all invariant checks against `rootDir`.
 * Returns `{ passed: boolean, violations: Array<{ rule, file, line?, message }>, stats: Record<string, number> }`.
 */
export function runInvariantChecks(rootDir = DEFAULT_ROOT) {
  const violations = [];
  const stats = {};
  const add = (rule, file, message, line) => violations.push({ rule, file, ...(line ? { line } : {}), message });

  const mainDir = join(rootDir, "src", "main");
  const mainFiles = walkFiles(mainDir, [".ts", ".tsx", ".js", ".mjs", ".cjs"]);

  // 1. platform-boundary: no process.platform branching outside src/main/platform/
  // 两阶段检测：先记下「谁把 process.platform 存进了变量」，再看这个变量是否被用来分支。
  // 只查字面量的话，`const plat = options.platform ?? process.platform; plat === "win32"` 会漏网
  // —— CloudflaredCli 就是这么越界的。
  const branchRe = /(?:process\.platform\s*(?:===|!==|==|!=)|switch\s*\(\s*process\.platform\s*\))/;
  // 别名只认「直接取平台」的形状：`X = process.platform` 或 `X = 某个取值 ?? process.platform`。
  // 不含逗号/括号，所以 `const fingerprint = sha(JSON.stringify([..., process.platform, ...]))`
  // 这类"顺手带进一串字段"的变量不会被当成平台别名（否则后续 fingerprint === a 全是误报）。
  const platformAliasRhsRe = /^(?:[\w$.?\[\]"\'\s]+\s*(?:\?\?|\|\|)\s*)?process\.platform$/;
  // 赋值右侧允许的「前缀」：只有 `X ??` / `X ||` 这种直取形状，不含括号与逗号。
  const aliasPrefixRe = /^[\w$.?\[\]"\'\s]*\s*(?:\?\?|\|\|)\s*$/;
  const aliasBranchRe = (alias) =>
    new RegExp(`(?<![.\\w$])${alias}\\s*(?:===|!==|==|!=)|switch\\s*\\(\\s*${alias}\\s*\\)`);

  /**
   * 回收文件里所有「平台别名」。
   *
   * 只看 `const X = …process.platform` 这一种形状会漏掉四种实际写法（都已实测漏检过）：
   * 解构默认值、函数参数默认值、先声明后赋值、以及换行把 `=` 和右侧拆开。
   * 统一做法：从每个 `process.platform` 出现处往回看一小段，判断紧邻的赋值形状。
   */
  const collectPlatformAliases = (cleaned) => {
    const names = [];
    const platformRe = /process\.platform/g;
    let match;
    while ((match = platformRe.exec(cleaned))) {
      const lookback = cleaned.slice(Math.max(0, match.index - 140), match.index);
      // NAME (= 或 : NAME = 或 { … NAME =) [X ??|…] ← 必须正好停在 process.platform 之前
      const assign = /(?:(?:const|let|var)\s+)?(?:\{?\s*)?([A-Za-z_$][\w$]*)(?:\s*:[^=;{}]{0,60})?\s*=(?![=>])\s*([\w$.?\[\]"\'\s]*(?:\?\?|\|\|)?\s*)$/.exec(lookback);
      if (!assign) continue;
      const prefix = assign[2];
      // 前缀要么为空，要么是 `X ??`/`X ||`；其它（含括号、逗号）说明这不是直取平台。
      if (prefix.trim() === "" || aliasPrefixRe.test(prefix)) names.push(assign[1]);
    }
    return names;
  };

  for (const f of mainFiles) {
    const r = rel(rootDir, f);
    if (r.startsWith("src/main/platform/") || /\/(test|tests)\//.test(r)) continue;
    const cleaned = stripComments(readFileSync(f, "utf8"));
    const lines = cleaned.split("\n");
    const aliases = [...new Set(collectPlatformAliases(cleaned))];
    const aliasBranches = aliases.map(aliasBranchRe);
    for (let i = 0; i < lines.length; i++) {
      const direct = branchRe.test(lines[i]);
      const viaAlias = aliasBranches.some(re => re.test(lines[i]));
      if (direct || viaAlias) {
        add("platform-boundary", r, "OS branching on process.platform is forbidden outside src/main/platform/", i + 1);
      }
    }
  }

  // 2. single-process-sqlite: no retired Rust core / PiNodeHost / isolated-client / duckdb / rusqlite
  const retiredRe = /\b(PiNodeHost|isolated-client|CoreBusinessClient|rusqlite|duckdb)\b/;
  const srcFiles = walkFiles(join(rootDir, "src"), [".ts", ".tsx", ".js", ".mjs", ".cjs"]);
  for (const f of srcFiles) {
    const r = rel(rootDir, f);
    if (/\/(test|tests)\//.test(r)) continue;
    const cleaned = stripComments(readFileSync(f, "utf8"));
    const lines = cleaned.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = retiredRe.exec(lines[i]);
      if (m) add("single-process-sqlite", r, `Retired multi-process/sidecar symbol "${m[1]}" must not be reintroduced`, i + 1);
    }
  }
  if (existsSync(join(rootDir, "native", "runtime-audit"))) {
    add("single-process-sqlite", "native/runtime-audit", "Retired Rust core sidecar directory must not be reintroduced");
  }

  // 3. sqlite-pragmas: AppDatabase.ts must keep WAL, synchronous=NORMAL, busy_timeout, wal_checkpoint(TRUNCATE)
  const appDbPath = join(rootDir, "src", "main", "db", "AppDatabase.ts");
  if (existsSync(appDbPath)) {
    const dbSrc = readFileSync(appDbPath, "utf8");
    for (const [label, rx] of [
      ["journal_mode=WAL", /journal_mode\s*=\s*WAL/i],
      ["synchronous=NORMAL", /synchronous\s*=\s*NORMAL/i],
      ["busy_timeout / Database({ timeout })", /busy_timeout|new\s+Database\([^)]*timeout\s*:/i],
      ["wal_checkpoint(TRUNCATE)", /wal_checkpoint\s*\(\s*TRUNCATE\s*\)/i],
    ]) {
      if (!rx.test(dbSrc)) add("sqlite-pragmas", "src/main/db/AppDatabase.ts", `Missing required SQLite PRAGMA: ${label}`);
    }
  }

  // 4. no-schema-migrations: no migrations/ directory under src/main/db/
  if (existsSync(join(rootDir, "src", "main", "db", "migrations"))) {
    add("no-schema-migrations", "src/main/db/migrations", "Schema migrations are forbidden; recreate DB on user_version mismatch");
  }

  // 5. single-write-path: no paired foo() + fooAsync() dual-track methods in src/main/db/
  const dbFiles = walkFiles(join(rootDir, "src", "main", "db"), [".ts"]);
  for (const f of dbFiles) {
    const r = rel(rootDir, f);
    const src = stripComments(readFileSync(f, "utf8"));
    const methods = new Set();
    for (const m of src.matchAll(/(?:public|private|protected)?\s*(?:async\s+)?([a-z][A-Za-z0-9_]*)\s*\(/g)) {
      methods.add(m[1]);
    }
    for (const name of methods) {
      if (name.endsWith("Async") && methods.has(name.slice(0, -5))) {
        add("single-write-path", r, `Dual-track sync/async method pair detected: ${name.slice(0, -5)} / ${name}`);
      }
    }
  }

  // 6. linux-password-store: gnome-libsecret before app.ready & basic_text rejected
  const linuxCreds = join(rootDir, "src", "main", "platform", "credentials", "linux.ts");
  if (existsSync(linuxCreds)) {
    const s = readFileSync(linuxCreds, "utf8");
    if (!/LINUX_PASSWORD_STORE_SWITCH\s*=\s*["']gnome-libsecret["']/.test(s)) {
      add("linux-password-store", "src/main/platform/credentials/linux.ts", "Must keep LINUX_PASSWORD_STORE_SWITCH = 'gnome-libsecret'");
    }
  }
  const gwCreds = join(rootDir, "src", "main", "gateway", "GatewayProviderConfig.ts");
  if (existsSync(gwCreds)) {
    const s = readFileSync(gwCreds, "utf8");
    if (!/basic_text/.test(s)) {
      add("linux-password-store", "src/main/gateway/GatewayProviderConfig.ts", "Gateway credentials must reject basic_text safeStorage backend");
    }
  }

  // 7. linux-computer-use-no-x11: no X11 fallbacks in src/main/platform/computer-use/linux/
  const linuxCuFiles = walkFiles(join(rootDir, "src", "main", "platform", "computer-use", "linux"), [".ts", ".js", ".mjs"]);
  const x11Re = /\b(xdotool|xclip|xsel)\b/;
  for (const f of linuxCuFiles) {
    const r = rel(rootDir, f);
    const cleaned = stripComments(readFileSync(f, "utf8"));
    const lines = cleaned.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = x11Re.exec(lines[i]);
      if (m) add("linux-computer-use-no-x11", r, `Forbidden X11 tool "${m[1]}" in Wayland/Hyprland computer-use module`, i + 1);
    }
  }

  // 8. version-baseline-sync: .nvmrc, package.json, verify.yml stay aligned
  const pkgPath = join(rootDir, "package.json");
  const nvmrcPath = join(rootDir, ".nvmrc");
  const verifyYmlPath = join(rootDir, ".github", "workflows", "verify.yml");
  if (existsSync(pkgPath) && existsSync(nvmrcPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const nvmrc = readFileSync(nvmrcPath, "utf8").trim();
    const pm = String(pkg.packageManager ?? "");
    const nodeEngine = String(pkg.engines?.node ?? "");
    if (nvmrc && !nodeEngine.includes(nvmrc)) {
      add("version-baseline-sync", ".nvmrc", `.nvmrc (${nvmrc}) disagrees with package.json engines.node (${nodeEngine})`);
    }
    if (existsSync(verifyYmlPath)) {
      const yml = readFileSync(verifyYmlPath, "utf8");
      const pnpmMatch = /PNPM_VERSION:\s*([0-9.]+)/.exec(yml);
      if (pnpmMatch && pm && !pm.endsWith(`@${pnpmMatch[1]}`)) {
        add("version-baseline-sync", ".github/workflows/verify.yml", `PNPM_VERSION (${pnpmMatch[1]}) disagrees with packageManager (${pm})`);
      }
    }
  }

  // 9. test-source-matching-ratchet: cap readFileSync(...src/...) in scripts/*test* & *check*
  // Baseline recorded at audit time (86). Ratchet only allows shrinking, never growing.
  const RATCHET_CAP = 86;
  const scriptFiles = walkFiles(join(rootDir, "scripts"), [".ts", ".tsx", ".js", ".mjs", ".cjs"]);
  let sourceMatchCount = 0;
  for (const f of scriptFiles) {
    const r = rel(rootDir, f);
    if (r === "scripts/repo-invariants-lint.mjs" || r === "scripts/repo-invariants-lint.test.mjs") continue;
    if (!/(test|check)/.test(r)) continue;
    const text = readFileSync(f, "utf8");
    const matches = text.match(/readFileSync\([^)]*src\//g);
    if (matches) sourceMatchCount += matches.length;
  }
  stats.sourceTextAssertionCount = sourceMatchCount;
  if (sourceMatchCount > RATCHET_CAP) {
    add("test-source-matching-ratchet", "scripts/", `readFileSync(...src/...) count (${sourceMatchCount}) exceeded ratchet cap (${RATCHET_CAP}); assert runtime behavior instead`);
  }

  // 10. no-non-null-assertion-in-platform-probes: recurring eval failure mode turned into lint
  const probeFile = join(rootDir, "src", "main", "platform", "process-probe.ts");
  if (existsSync(probeFile)) {
    const cleaned = stripComments(readFileSync(probeFile, "utf8"));
    const lines = cleaned.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (/(?:\]|\w)!(?![=])/.test(lines[i])) {
        add("no-non-null-assertion-in-platform-probes", "src/main/platform/process-probe.ts", "Avoid TypeScript non-null assertions (!); use explicit narrowing", i + 1);
      }
    }
  }

  // 11. no-dots-regex-completion-gate: prevent reintroducing regex completion gates / recovery tool-scope loops
  for (const forbidden of ["src/main/dots/DotsRecovery.ts", "src/main/dots/DotsArtifactUsability.ts"]) {
    if (existsSync(join(rootDir, forbidden))) {
      add("no-dots-regex-completion-gate", forbidden, "Retired Dots completion-gate / recovery-scope module must not be reintroduced");
    }
  }
  const dotsGateRe = /\b(DOTS_RECOVER_COMMIT|DotsRecoveryToolScope|dotsCompletionGaps|incompleteAdmission|assertDotsWorkCompletion|missingDotsPartitionRequirements|standaloneDotsResidentRead|direct_read_required)\b/;
  for (const f of mainFiles) {
    const r = rel(rootDir, f);
    if (/\/(test|tests)\//.test(r)) continue;
    const cleaned = stripComments(readFileSync(f, "utf8"));
    const lines = cleaned.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = dotsGateRe.exec(lines[i]);
      if (m) add("no-dots-regex-completion-gate", r, `Forbidden Dots regex completion gate / recovery symbol "${m[1]}"`, i + 1);
    }
  }

  // 12. preview-iframe-origin-isolation: a srcdoc preview frame must not keep
  // the renderer origin, or agent-authored HTML can call window.parent.api.
  const rendererFiles = walkFiles(join(rootDir, "src", "renderer"), [".ts", ".tsx"]);
  for (const f of rendererFiles) {
    const r = rel(rootDir, f);
    if (/\/(test|tests)\//.test(r)) continue;
    const text = readFileSync(f, "utf8");
    if (/\bsrcDoc\b/.test(text) && /allow-same-origin/.test(text)) {
      add("preview-iframe-origin-isolation", r,
        "A srcdoc preview frame must not use allow-same-origin: agent-authored HTML would inherit the renderer origin and could call window.parent.api");
    }
  }

  // 13. readme-schema-sync: the published schema number must come from code.
  const readmePath = join(rootDir, "README.md");
  const versionPath = join(rootDir, "src", "shared", "database-version.ts");
  if (existsSync(readmePath) && existsSync(versionPath)) {
    const versionMatch = /CURRENT_DATABASE_SCHEMA_VERSION\s*=\s*(\d+)/.exec(readFileSync(versionPath, "utf8"));
    const readme = readFileSync(readmePath, "utf8");
    if (versionMatch && !readme.includes(`schema 为 ${versionMatch[1]}`)) {
      add("readme-schema-sync", "README.md", `README must state "schema 为 ${versionMatch[1]}" to match src/shared/database-version.ts`);
    }
  }

  return { passed: violations.length === 0, violations, stats };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootArg = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_ROOT;
  const result = runInvariantChecks(rootArg);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.passed ? 0 : 1;
}
