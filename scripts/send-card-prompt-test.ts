import assert from "node:assert/strict";
import {
  CARD_PROMPT_MAX_LENGTH,
  resetCardPromptState,
  sendCardPromptTo,
  type CardPromptHost,
  type SendCardPromptOptions,
} from "../src/renderer/src/lib/sendCardPromptCore";

type Host = CardPromptHost & { sent: string[] };

function host(activeTaskId: string | null, behaviour?: "throw"): Host {
  const sent: string[] = [];
  return {
    activeTaskId,
    sent,
    sendMessage: (text: string) => {
      if (behaviour === "throw") throw new Error("原任务已暂停或问题已经结束");
      sent.push(text);
    },
  };
}

const call = (h: Host, text: string, options: SendCardPromptOptions = {}) => sendCardPromptTo(h, text, options);

async function main(): Promise<void> {
  resetCardPromptState();
  const idle = host("task-a");

  // 1. 空白不发
  for (const text of ["", "   ", "\n\t"]) {
    const result = await call(idle, text, { sourceKey: "blank" });
    assert.deepEqual(result.ok, false);
    assert.equal(result.ok === false && result.code, "empty");
  }
  assert.deepEqual(idle.sent, [], "空白不能触发发送");

  // 2. 长度：默认拒绝，truncate 才截断（不静默改坏授权原话）
  const long = "允".repeat(CARD_PROMPT_MAX_LENGTH + 1);
  const rejected = await call(host("task-a"), long, { sourceKey: "long" });
  assert.equal(rejected.ok === false && rejected.code, "too_long");
  const truncated = host("task-a");
  const cut = await call(truncated, long, { sourceKey: "long-truncate", truncate: true });
  assert.equal(cut.ok, true);
  assert.equal(truncated.sent[0]?.length, CARD_PROMPT_MAX_LENGTH, "只在显式 truncate 时截到上限");

  // 3. 目标会话不符不发
  const wrong = host("task-b");
  const wrongTask = await call(wrong, "允许", { expectedTaskId: "task-a", sourceKey: "wrong" });
  assert.equal(wrongTask.ok === false && wrongTask.code, "wrong_task");
  assert.deepEqual(wrong.sent, []);

  // 4. 并发双击只有第一条进得去
  let release: ((value?: unknown) => void) | undefined;
  const gate = host("task-a");
  gate.sendMessage = (text: string) => new Promise<void>((resolve) => {
    gate.sent.push(text);
    release = resolve;
  });
  const first = call(gate, "允许", { sourceKey: "double", expectedTaskId: "task-a" });
  const second = await call(gate, "不重试", { sourceKey: "double", expectedTaskId: "task-a" });
  assert.equal(second.ok === false && second.code, "in_flight");
  assert.deepEqual(gate.sent, ["允许"], "第二次点击不发第二条消息");
  release?.();
  assert.equal((await first).ok, true);

  // 5. 默认不冷却：连续两次都发得出去（卡片自身已防重入，不需要额外 2s 节流）
  const quick = host("task-a");
  assert.equal((await call(quick, "允许", { sourceKey: "quick" })).ok, true);
  assert.equal((await call(quick, "允许", { sourceKey: "quick" })).ok, true);
  assert.equal(quick.sent.length, 2);

  // 6. 显式冷却：窗口内拒绝，窗口外恢复；GenUI 仍然用自己的 2000ms 常量
  const throttled = host("task-a");
  let clock = 1_000;
  const options: SendCardPromptOptions = { sourceKey: "cooldown", cooldownMs: 2_000, now: () => clock };
  assert.equal((await call(throttled, "刷新图表", options)).ok, true);
  clock += 500;
  const cooling = await call(throttled, "刷新图表", options);
  assert.equal(cooling.ok === false && cooling.code, "cooldown");
  assert.equal(throttled.sent.length, 1);
  clock += 2_000;
  assert.equal((await call(throttled, "刷新图表", options)).ok, true);
  assert.equal(throttled.sent.length, 2);

  // 7. 发送抛错要回传原因，并且释放锁允许重试
  const broken = host("task-a", "throw");
  const failed = await call(broken, "允许", { sourceKey: "broken", expectedTaskId: "task-a" });
  assert.equal(failed.ok === false && failed.code, "send_failed");
  assert.match(failed.ok === false ? failed.reason : "", /原任务已暂停或问题已经结束/);
  broken.sendMessage = (text: string) => { broken.sent.push(text); };
  assert.equal((await call(broken, "允许", { sourceKey: "broken", expectedTaskId: "task-a" })).ok, true, "失败后锁已释放");

  resetCardPromptState();
  console.log("PASS 卡片回传通道：空/超长/会话不符/并发双击/默认无冷却/显式冷却/失败可重试");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
