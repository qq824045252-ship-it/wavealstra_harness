#!/usr/bin/env node
/**
 * run-test.mjs — 通用单测执行入口，避免每加一个测试都在 package.json 写一条 esbuild 样板命令。
 *
 * 用法：
 *   pnpm run test:run memory-kernel            # 自动解析 scripts/memory-kernel-test.ts
 *   pnpm run test:run scripts/foo-test.ts      # 直接传入脚本路径
 *   pnpm run test:run foo-test.mjs -- --flag   # 透传测试参数
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const rawArgs = process.argv.slice(2);
const sep = rawArgs.indexOf("--");
const target = sep === -1 ? rawArgs[0] : rawArgs.slice(0, sep)[0];
const passArgs = sep === -1 ? rawArgs.slice(1) : rawArgs.slice(sep + 1);

if (!target) {
  console.error("用法: pnpm run test:run <name-or-script-path> [-- <args...>]");
  process.exit(2);
}

const candidates = [
  resolve(ROOT, target),
  join(ROOT, "scripts", target),
  join(ROOT, "scripts", `${target}.ts`),
  join(ROOT, "scripts", `${target}-test.ts`),
  join(ROOT, "scripts", `${target}-test.mjs`),
  join(ROOT, "scripts", `${target}-test.cjs`),
];
const entry = candidates.find((p) => existsSync(p));
if (!entry) {
  console.error(`[test:run] 找不到测试脚本: ${target}`);
  process.exit(2);
}

const ext = extname(entry).toLowerCase();
const guard = join(ROOT, "scripts", "test-guard.mjs");

if (ext === ".mjs" || ext === ".cjs" || ext === ".js") {
  const res = spawnSync(process.execPath, [guard, process.execPath, entry, ...passArgs], {
    cwd: ROOT,
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

const outDir = join(ROOT, "out", "tests");
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${basename(entry, ext)}.mjs`);
const buildRes = spawnSync(
  "npx",
  [
    "esbuild",
    entry,
    "--bundle",
    "--platform=node",
    "--format=esm",
    "--packages=external",
    `--outfile=${outFile}`,
  ],
  { cwd: ROOT, stdio: "inherit", shell: true },
);
if (buildRes.status !== 0) process.exit(buildRes.status ?? 1);

const runRes = spawnSync(process.execPath, [guard, process.execPath, outFile, ...passArgs], {
  cwd: ROOT,
  stdio: "inherit",
});
process.exit(runRes.status ?? 1);
