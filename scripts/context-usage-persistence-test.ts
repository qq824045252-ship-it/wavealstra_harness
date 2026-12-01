/**
 * context-usage-persistence —— 上下文用量必须落库，否则重启即空。
 *
 * 现场：「上下文用量」面板重启后全是「—」（`已使用 —`、`-/1.049M`）。
 * 根因不是读取坏了，而是**从来没写过**：Durable 只发 `context_usage` UI 补丁，
 * 没有任何路径更新 `tasks.context_used_tokens`；重启后 registry 为空，
 * `getContextUsage` 回落到该列，读到的永远是 NULL。
 *
 * 验证方式：连上**正在运行**的 Core（同一份库），挑一个非活跃任务写入、读回、
 * 再还原成原值。不动运行中的任务，也不留下测试数据。
 *
 * 用法（app 在跑）：pnpm test:context-usage
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { locateRuntimeAudit, RuntimeAuditReader } from "../src/main/platform/runtime-audit";

if (process.env.MYBUDDY_CONTEXT_USAGE_SKIP === "1") {
  console.log("context-usage-persistence: skipped");
  process.exit(0);
}

const dataDirectory = join(homedir(), ".mybuddy");
const database = join(dataDirectory, "app.db");
if (!existsSync(database)) throw new Error(`找不到真实库：${database}`);
const executable = process.env.RUNTIME_AUDIT_BINARY ?? locateRuntimeAudit(process.cwd());
if (!executable) throw new Error("需要真实的 Rust worker 二进制");

let passed = 0;
const ok = (label: string, check: () => void): void => {
  try { check(); } catch (error) { throw new Error(`断言失败：${label}`, { cause: error }); }
  passed += 1;
  console.log(`  ✓ ${label}`);
};

// 加入正在跑的 Core：另起 worker 会因写租约拿不到库。
const core = new RuntimeAuditReader(executable, database, { coreDataDirectory: dataDirectory });
try {
  const tasks = (await core.taskList("mybuddy-dots", false)) ?? [];
  // 取列表末尾的老任务：它不是当前会话，写入窗口内不会被真实用量覆盖。
  const task = tasks.at(-1);
  if (!task) throw new Error("真实库里没有任务，无法验证");
  const taskId = task.id;

  const before = await core.readTaskContextUsage(taskId);
  ok("读回执存在（查询本身可用）", () => assert.notEqual(before, undefined));
  const original = (before ?? { usedTokens: null, contextWindow: 128_000, cacheHitRate: null }) as {
    usedTokens: number | null; contextWindow: number; cacheHitRate: number | null;
  };

  try {
    const written = await core.writeTaskContextUsageBatch([
      { taskId, usedTokens: 12_345, contextWindow: 1_000_000, cacheHitRate: 0.625 },
    ]);
    ok("写入被 Core 确认", () => assert.equal((written as { status?: string })?.status, "saved"));

    const after = await core.readTaskContextUsage(taskId);
    ok("用量已落库（重启后仍有数可读）", () => assert.notEqual(after, null));
    ok("usedTokens 往返一致", () => assert.equal((after as { usedTokens: number }).usedTokens, 12_345));
    ok("contextWindow 往返一致", () => assert.equal((after as { contextWindow: number }).contextWindow, 1_000_000));
    ok("cacheHitRate 往返一致", () => assert.equal((after as { cacheHitRate: number }).cacheHitRate, 0.625));
  } finally {
    // 还原成写入前的值，不给线上留测试痕迹。
    await core.writeTaskContextUsageBatch([{ taskId, ...original }]).catch(error =>
      console.warn("[context-usage] 还原失败:", error instanceof Error ? error.message : String(error)));
  }

  const restored = await core.readTaskContextUsage(taskId);
  ok("已还原成写入前的值", () => assert.equal((restored as { usedTokens: number | null } | null)?.usedTokens ?? null, original.usedTokens));
} finally {
  await core.close().catch(() => undefined);
}

console.log(`context-usage-persistence: passed=${passed}`);
