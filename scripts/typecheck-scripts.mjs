#!/usr/bin/env node
/**
 * typecheck-scripts.mjs — scripts/ 目录的 TypeScript 严格检查（零容忍，非 0 即失败）。
 *
 * 用法：
 *   node scripts/typecheck-scripts.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = process.env.TYPECHECK_SCRIPTS_CONFIG
  ? resolve(ROOT, process.env.TYPECHECK_SCRIPTS_CONFIG)
  : join(ROOT, "tsconfig.scripts.json");

if (!existsSync(CONFIG)) {
  console.error(`[typecheck-scripts] 缺少 ${relative(ROOT, CONFIG)}`);
  process.exit(2);
}

// Run the local compiler directly. `npx` parses the CI short path (`C:\r`) as
// an escape sequence and resolves tsc to `C:\typescript\bin\tsc` on Node 26.
const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(TSC)) {
  console.error(`[typecheck-scripts] 缺少本地 typescript：${relative(ROOT, TSC)}`);
  process.exit(2);
}

const result = spawnSync(process.execPath, [TSC, "--noEmit", "-p", CONFIG], {
  cwd: ROOT,
  stdio: "inherit",
});

if (result.error) {
  console.error(`[typecheck-scripts] 无法运行 tsc: ${result.error.message}`);
  process.exit(2);
}

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

console.log("[typecheck-scripts] OK");
process.exit(0);
