/**
 * 实机探针：验证 BTW 临时会话在 Core 托管下真的能跑。
 *
 * BTW 不是一个控制命令：它要长驻 runtime、多轮 prompt、流式快照。之前主进程
 * isolated-client 下直接抛「模型运行时尚未初始化」，用户点了就废。现在宿主持
 * runtime、Main 只发 pi_control/btw，快照补丁走 progress 回传。
 *
 * 用法（app 在跑）：pnpm test:btw-host
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { CoreBusinessClient } from "../src/main/platform/core-business-client";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";

if (process.env.MYBUDDY_BTW_PROBE_SKIP === "1") {
  console.log("btw-host-probe: skipped");
  process.exit(0);
}

const executable = process.env.RUNTIME_AUDIT_BINARY ?? locateRuntimeAudit(process.cwd());
if (!executable) throw new Error("需要真实的 Rust worker 二进制");
const dataDirectory = join(homedir(), ".mybuddy");
const client = await CoreBusinessClient.connect(executable, join(dataDirectory, "app.db"), {
  dataDirectory, role: "ui", clientId: `btw-probe-${randomUUID()}`,
});
console.log("core connected");

let passed = 0;
const ok = (label: string, check: () => void): void => {
  try { check(); } catch (error) { throw new Error(`断言失败：${label}`, { cause: error }); }
  passed += 1;
  console.log(`  ✓ ${label}`);
};

interface ControlResult { status: string; result?: unknown; errorMessage?: string; patches: unknown[] }

// 领域事件要先订阅才会推送：`onCoreEvent` 只是个本地回调注册表，不订阅收不到任何东西。
// （第一版探针就栽在这里，patch 一直是 0 条，看起来像流式没接上。）
const subscription = await client.openEventSubscription({
  onEvent: (event) => {
    const progress = (event.payload as { progress?: { kind?: string; patch?: unknown } } | undefined)?.progress;
    if (progress?.kind === "btw_patch" && progress.patch) currentPatches.push(progress.patch);
  },
});
const currentPatches: unknown[] = [];

async function runControl(btwId: string, op: string, extra: Record<string, unknown>, timeoutMs = 180_000): Promise<ControlResult> {
  const executionId = `probe-btw-${op}-${randomUUID()}`;
  currentPatches.length = 0;
  const submitted = await client.submitExecution({
    executionId, idempotencyKey: executionId, taskId: "__auxiliary__", kind: "pi_control",
    payload: { controlAction: "btw", op, btwId, ...extra },
  });
  if (submitted.status !== "ok") throw new Error(`Core 拒绝了 btw/${op}：${submitted.code ?? submitted.status}`);
  const deadline = Date.now() + timeoutMs;
  let result: ControlResult = { status: "pending", patches: [] };
  while (Date.now() < deadline) {
    const exec = (await client.executionStatus(executionId).catch(() => undefined))?.execution;
    if (exec && ["completed", "failed", "cancelled", "unknown"].includes(exec.status ?? "")) {
      result = { status: exec.status ?? "unknown", result: exec.result ?? undefined, errorMessage: exec.errorMessage ?? undefined, patches: [] };
      break;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return { ...result, patches: [...currentPatches] };
}

const parentTaskId = process.env.MYBUDDY_BTW_PARENT_TASK ?? "";
const btwId = `btw-probe-${randomUUID()}`;

// 1) start：宿主必须能开出一个 BTW 会话（此前必抛「执行器缺失」）
const started = await runControl(btwId, "start", { request: { btwId, parentTaskId } });
if (started.status !== "completed") {
  // 父任务不存在时宿主会明确报「BTW 父任务不存在」——那也证明通道到了宿主。
  ok("BTW start 到达宿主（成功或明确业务错误）", () =>
    assertMatch(started.errorMessage ?? "", /BTW|btw/));
} else {
  ok("BTW start 在宿主侧完成", () => undefined);
}

// 2) 真正跑一轮问答：这一步才验证「流式快照经 progress 回传」是否成立。
//    默认关闭（会请求真实模型、耗时且计费），用 MYBUDDY_BTW_PROMPT=1 打开。
if (process.env.MYBUDDY_BTW_PROMPT === "1") {
  const prompted = await runControl(btwId, "prompt", {
    request: { btwId, text: "用一句话说明你现在能看到几条消息。", userMessageId: `btw-u-${randomUUID()}`, assistantMessageId: `btw-a-${randomUUID()}` },
  }, 300_000);
  ok("BTW prompt 完成", () => {
    if (prompted.status !== "completed") throw new Error(`${prompted.status}: ${prompted.errorMessage ?? ""}`);
  });
  ok(`BTW 流式补丁已回传（${prompted.patches.length} 条）`, () => {
    if (prompted.patches.length === 0) throw new Error("一轮问答期间没有任何 btw_patch");
  });
}

// 3) keepalive / abort / close 都必须被宿主接受（不再「执行器缺失」）
for (const [op, extra] of [["keepalive", { btwIds: [btwId] }], ["abort", {}], ["close", {}]] as const) {
  const result = await runControl(btwId, op, extra as Record<string, unknown>, 30_000);
  ok(`BTW ${op} 被宿主接受`, () => {
    if (result.status !== "completed") throw new Error(`${result.status}: ${result.errorMessage ?? ""}`);
    assertMatch(String(result.errorMessage ?? ""), /^$/);
  });
}

function assertMatch(value: string, pattern: RegExp): void {
  if (!pattern.test(value)) throw new Error(`期望匹配 ${pattern}，实际 ${JSON.stringify(value.slice(0, 200))}`);
}

console.log(`btw-host-probe: passed=${passed}`);
await client.close().catch(() => undefined);
process.exit(0);
