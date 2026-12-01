/**
 * 实机探针：通过真实 Core + 真实 Pi Node Host 验证辅助执行通道。
 *
 * 目的：验证「Core 托管的 Main（isolated-client）→ pi_control → 宿主模型运行时」
 * 在真进程里能跑通，而不是只在类型层成立。这两条通道曾经在 isolated-client 下
 * 必定失败：文字生成抛「模型运行时尚未初始化」，选区改写抛「所选模型不在可用范围」，
 * 而渲染层只显示一句「增强失败，请重试」——只有实机能发现。
 *
 * 用法（需要 app 在跑，Core 与 Pi Node Host 已就绪）：
 *   pnpm test:aux-host
 *
 * 注意：必须用真实家目录（`--host-home`）。test-guard 默认把 HOME 换成沙箱，
 * 那样会连到另一个没有 Pi Node Host 的 Core，表现为「150s 内没有终态」。
 * 因此本用例在 NETWORK 桶、不进 default：它会用真实模型跑两次，并在
 * `core_execution_runs` 留下 `probe-*` 行作为证据。
 * 无 Core 的机器上用 MYBUDDY_AUX_PROBE_SKIP=1 跳过。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { CoreBusinessClient } from "../src/main/platform/core-business-client";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";

if (process.env.MYBUDDY_AUX_PROBE_SKIP === "1") {
  console.log("aux-host-probe: skipped (MYBUDDY_AUX_PROBE_SKIP=1)");
  process.exit(0);
}

const executable = process.env.RUNTIME_AUDIT_BINARY ?? locateRuntimeAudit(process.cwd());
if (!executable) throw new Error("需要真实的 Rust worker 二进制");
const dataDirectory = join(homedir(), ".mybuddy");
const modelId = process.env.MYBUDDY_AUX_PROBE_MODEL ?? "magpie/opencode-go/deepseek-v4.1-flash";

const client = await CoreBusinessClient.connect(executable, join(dataDirectory, "app.db"), {
  dataDirectory, role: "ui", clientId: `aux-probe-${randomUUID()}`,
});
console.log("core connected");

/** 提交一次 pi_control 并等它终态，返回结果文本。 */
async function runControl(controlAction: string, request: Record<string, unknown>, timeoutMs = 150_000): Promise<string> {
  const executionId = `probe-${controlAction}-${randomUUID()}`;
  const submitted = await client.submitExecution({
    executionId, idempotencyKey: executionId, taskId: "__auxiliary__", kind: "pi_control",
    payload: { controlAction, request },
  });
  assert.equal(submitted.status, "ok", `${controlAction}: Core 应接受该 control`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exec = (await client.executionStatus(executionId).catch(() => undefined))?.execution;
    if (exec && ["completed", "failed", "cancelled", "unknown"].includes(exec.status ?? "")) {
      if (exec.status !== "completed") {
        throw new Error(`${controlAction} 终态 ${exec.status}：${exec.errorMessage ?? "(无错误信息)"}`);
      }
      return String(exec.result ?? "");
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`${controlAction} 在 ${timeoutMs}ms 内没有终态`);
}

let passed = 0;
const ok = (check: () => void, label: string): void => {
  try { check(); } catch (error) { throw new Error(`断言失败：${label}`, { cause: error }); }
  passed += 1;
  console.log(`  ✓ ${label}`);
};

// —— 通道 1：一次性文本生成（提示词增强 / 专家草稿 / Dots 播报走同一条） ——
const text = await runControl("auxiliaryText", {
  id: `probe-enhance-${randomUUID()}`,
  kind: "prompt-enhance",
  cwd: process.cwd(),
  instructions: "你是测试探针。只输出大写字母 OK，不要输出其他任何内容。",
  prompt: "## 用户原始输入\n请把这句话改写得更清楚：帮我看看这个报错。",
  thinking: "off",
});
ok(() => assert.match(text, /OK/), `auxiliaryText 返回文本（拿到 ${JSON.stringify(text.slice(0, 60))}）`);

// —— 通道 2：选区改写（HTML AI 编辑走这条） ——
const edited = await runControl("proposeSelectedEdit", {
  modelId, instruction: "只把里面的英文单词改成大写", html: "hello world",
});
ok(() => assert.equal(edited.trim(), "HELLO WORLD"), `proposeSelectedEdit 返回改写结果（拿到 ${JSON.stringify(edited.trim())}）`);

console.log(`aux-host-probe: passed=${passed}`);
process.exit(0);
