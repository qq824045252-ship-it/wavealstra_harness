#!/usr/bin/env node
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInvariantChecks } from "./repo-invariants-lint.mjs";

function makeTempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), "mybuddy-inv-"));
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

test("real repository passes all executable invariants", () => {
  const res = runInvariantChecks();
  assert.equal(res.passed, true, `Unexpected violations: ${JSON.stringify(res.violations, null, 2)}`);
});

test("platform-boundary rejects process.platform branching in service layers", () => {
  const dir = makeTempRepo({
    "src/main/dots/BadService.ts": `export const cmd = process.platform === "win32" ? "a" : "b";\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "platform-boundary" && v.file === "src/main/dots/BadService.ts"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("platform-boundary also rejects branching on a process.platform alias", () => {
  // 真实回归：CloudflaredCli 把 process.platform 存进 `platform` 变量后再 `platform === "win32"`，
  // 只查字面量的旧规则看不到这类越界。
  const dir = makeTempRepo({
    "src/main/remote/AliasCli.ts": `export function pick(options) {
  const plat = options?.platform ?? process.platform;
  return plat === "win32" ? "a.exe" : "a";
}
`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "platform-boundary" && v.file === "src/main/remote/AliasCli.ts"),
      `alias branching must be reported: ${JSON.stringify(res.violations)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("platform-boundary allows handing process.platform to a platform helper without branching", () => {
  const dir = makeTempRepo({
    "src/main/remote/PassThrough.ts": `import { executableName, currentNodePlatform } from "../platform/runtime";
export const name = executableName("cloudflared", currentNodePlatform);
export const fallback = currentNodePlatform;
`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, true, `no branching, no violation: ${JSON.stringify(res.violations)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single-process-sqlite rejects PiNodeHost / rusqlite reintroduction", () => {
  const dir = makeTempRepo({
    "src/main/db/Sidecar.ts": `export class PiNodeHost {}\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "single-process-sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single-write-path rejects paired sync/async DB methods", () => {
  const dir = makeTempRepo({
    "src/main/db/Repo.ts": `export class Repo { saveTask() {} async saveTaskAsync() {} }\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "single-write-path"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("linux-computer-use-no-x11 rejects xdotool fallback", () => {
  const dir = makeTempRepo({
    "src/main/platform/computer-use/linux/fallback.ts": `export const tool = "xdotool";\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "linux-computer-use-no-x11"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite-pragmas catches missing wal_checkpoint(TRUNCATE)", () => {
  const dir = makeTempRepo({
    "src/main/db/AppDatabase.ts": `db.pragma("journal_mode = WAL"); db.exec("PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "sqlite-pragmas" && v.message.includes("wal_checkpoint")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no-non-null-assertion-in-platform-probes catches ! assertions", () => {
  const dir = makeTempRepo({
    "src/main/platform/process-probe.ts": `export function f(m: RegExpExecArray | null) { return m![1]!; }\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "no-non-null-assertion-in-platform-probes"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no-dots-regex-completion-gate blocks reintroducing regex completion gates", () => {
  const dir = makeTempRepo({
    "src/main/dots/DotsCompletion.ts": `export function incompleteAdmission() { return "blocked"; }\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "no-dots-regex-completion-gate"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no-dots-regex-completion-gate blocks the resident-read delegate gate", () => {
  const dir = makeTempRepo({
    "src/main/dots/DotsExtension.ts": `const resident = standaloneDotsResidentRead(text);\nif (resident) return { status: "direct_read_required" };\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "no-dots-regex-completion-gate" && v.file === "src/main/dots/DotsExtension.ts"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview-iframe-origin-isolation rejects allow-same-origin on srcDoc frames", () => {
  const dir = makeTempRepo({
    "src/renderer/src/components/BadPreview.tsx": `export const X = () => <iframe srcDoc={html} sandbox="allow-scripts allow-same-origin" />;\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "preview-iframe-origin-isolation" && v.file === "src/renderer/src/components/BadPreview.tsx"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview-iframe-origin-isolation allows allow-same-origin for http(s) frames", () => {
  const dir = makeTempRepo({
    "src/renderer/src/components/OkPreview.tsx": `export const X = () => <iframe src={url} sandbox="allow-scripts allow-same-origin" />;\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, true, JSON.stringify(res.violations));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 下面 4 个写法在 `d691f0a` 上实测全部漏检（只认单行 `const X = …process.platform` 的旧规则）：
// 解构默认值、参数默认值、先声明后赋值、换行把 `=` 与右侧拆开。
for (const [label, body] of Object.entries({
  "destructuring default": `export function f(opts) {
  const { platform = process.platform } = opts;
  return platform === "win32";
}
`,
  "parameter default": `export function f(platform = process.platform) {
  return platform === "win32";
}
`,
  "reassignment": `export function f() {
  let p = "linux";
  p = process.platform;
  return p === "win32";
}
`,
  "declaration split across lines": `export function f(options) {
  const p =
    options?.platform ?? process.platform;
  return p === "win32";
}
`,
})) {
  test(`platform-boundary catches an alias introduced by ${label}`, () => {
    const dir = makeTempRepo({ "src/main/remote/AliasShape.ts": body });
    try {
      const res = runInvariantChecks(dir);
      assert.equal(res.passed, false, `alias via ${label} must be reported`);
      assert.ok(res.violations.some(v => v.rule === "platform-boundary" && v.file === "src/main/remote/AliasShape.ts"),
        JSON.stringify(res.violations));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("platform-boundary does not mistake a platform value smuggled into a blob for an alias", () => {
  // 反向护栏：`sha(JSON.stringify([…, process.platform, …]))` 里的平台只是数据的一部分，
  // 之后对它 `=== a` 不是平台分支。放宽别名识别后必须仍然不报。
  const dir = makeTempRepo({
    "src/main/remote/Fingerprint.ts": `export function f() {
  const fingerprint = sha(JSON.stringify([1, process.platform, 2]));
  return fingerprint === "abc";
}
`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, true, JSON.stringify(res.violations));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readme-schema-sync rejects a stale schema number", () => {
  const dir = makeTempRepo({
    "src/shared/database-version.ts": `export const CURRENT_DATABASE_SCHEMA_VERSION = 37;\n`,
    "README.md": `当前数据库 schema 为 36。\n`,
  });
  try {
    const res = runInvariantChecks(dir);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.rule === "readme-schema-sync" && v.file === "README.md"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
