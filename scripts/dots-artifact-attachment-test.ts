/**
 * Dots 会话「自带产物」回归测试
 *
 * 现场：Dots 是一个长期存在的任务，后台常驻能力每小时把简报写进「常驻能力」目录，
 * 于是每份简报都被登记成任务产物；而对话历史是窗口化的（DURABLE_HISTORY_ENTRY_LIMIT=200），
 * 这些自动回合的回复早就滚出窗口，产物对账便把「所有没对上消息的产物」统统挂到最后一条回复上。
 * 用户看到的现象：换个对话 / 新建会话后，Dots 的最新回复下面仍然挂着十几份历史 md。
 *
 * 覆盖：
 *  A. 消息产物对账：挂回真正的出产回合；出产回合不在窗口时不再越级挂到最新回复。
 *  B. 产物登记：Dots 自己的「常驻能力」简报不登记为任务产物（只对 Dots 生效）。
 *
 * 运行：pnpm run test:dots-artifact-attachment
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import type { ChatMessage } from "@/types";
import type { ArtifactDescriptor } from "../src/shared/artifact-types";
import {
  reconcileMessagesArtifactIds,
  setHistoryArtifactHints,
} from "../src/renderer/src/lib/messageArtifactReconcile";
import { isDotsArtifactExcluded } from "../src/main/dots/DotsArtifactPolicy";

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function test(name: string, fn: () => void): void {
  try {
    fn();
    results.push({ name, ok: true, detail: "" });
    console.log(`PASS  ${name}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    console.error(`FAIL  ${name}\n      ${detail}`);
  }
}

const OLD = Date.parse("2026-12-05T09:00:00+08:00");
const TURN_START = Date.parse("2026-12-09T10:00:00+08:00");
const TURN_END = Date.parse("2026-12-09T10:03:00+08:00");

function message(id: string, role: "user" | "assistant", createdAt: number): ChatMessage {
  return { id, role, createdAt } as unknown as ChatMessage;
}

function artifact(
  id: string,
  createdAt: number,
  createdByMessageId?: string,
): ArtifactDescriptor {
  return {
    id,
    taskId: "task-1",
    kind: "markdown",
    source: { type: "workspace-file", entryFile: `C:/w/${id}.md`, rootDir: "C:/w" },
    version: 1,
    capabilities: {},
    createdAt,
    updatedAt: createdAt,
    ...(createdByMessageId ? { createdByMessageId } : {}),
  };
}

/** 当前对话窗口：上一轮已结束，最后一轮是 10:00 起的这次。 */
function conversation(): ChatMessage[] {
  return [
    message("m-user-1", "user", TURN_START - 60_000),
    message("m-asst-1", "assistant", TURN_START - 30_000),
    message("m-user-2", "user", TURN_START),
    message("m-asst-2", "assistant", TURN_END),
  ];
}

const idsOf = (messages: ChatMessage[], id: string): string[] | undefined =>
  messages.find((item) => item.id === id)?.artifactIds;

// ---------------------------------------------------------------- A. 消息对账

test("A1 出产回合仍在窗口内时挂回那条回复，而不是最后一条", () => {
  const messages = conversation();
  messages.splice(2, 0, message("m-asst-mid", "assistant", TURN_START - 10_000));
  const reconciled = reconcileMessagesArtifactIds(
    messages,
    [artifact("art-1", TURN_START - 20_000, "m-asst-mid")],
    "task-dots",
  );
  assert.deepEqual(idsOf(reconciled, "m-asst-mid"), ["art-1"], "应挂在出产回合上");
  assert.equal(idsOf(reconciled, "m-asst-2"), undefined, "不应挂到最新回复上");
});

test("A2 出产回合已滚出窗口时保持未挂接（Dots 常驻简报现场）", () => {
  const messages = conversation();
  const reconciled = reconcileMessagesArtifactIds(
    messages,
    [
      artifact("brief-old", OLD, "durable-3112"),
      artifact("brief-older", OLD - 86_400_000, "durable-3049"),
    ],
    "task-dots",
  );
  assert.equal(reconciled, messages, "没有可挂接的产物时不应改写消息");
  assert.equal(idsOf(reconciled, "m-asst-2"), undefined, "最新回复不应带上历史产物");
});

test("A3 本轮产生且无溯源信息的产物仍回退到最后一条回复（刷新后芯片不丢）", () => {
  const reconciled = reconcileMessagesArtifactIds(
    conversation(),
    [artifact("legacy-now", TURN_START + 30_000)],
    "task-legacy",
  );
  assert.deepEqual(idsOf(reconciled, "m-asst-2"), ["legacy-now"]);
});

test("A4 更早的历史遗留产物不再堆到最后一条回复", () => {
  const messages = conversation();
  const reconciled = reconcileMessagesArtifactIds(messages, [artifact("legacy-old", OLD)], "task-legacy");
  assert.equal(reconciled, messages);
  assert.equal(idsOf(reconciled, "m-asst-2"), undefined);
});

test("A5 历史 name/path 线索仍能把产物补回它自己的消息", () => {
  const descriptors: ArtifactDescriptor[] = [{
    ...artifact("art-report", TURN_START - 20_000),
    source: { type: "workspace-file", entryFile: "C:/w/报告.md", rootDir: "C:/w" },
  }];
  setHistoryArtifactHints("task-hints", [{
    messageId: "m-asst-1",
    items: [{ name: "报告.md", path: "C:/w/报告.md" }],
  }]);
  const reconciled = reconcileMessagesArtifactIds(conversation(), descriptors, "task-hints");
  assert.deepEqual(idsOf(reconciled, "m-asst-1"), ["art-report"]);
  assert.equal(idsOf(reconciled, "m-asst-2"), undefined);
});

test("A6 关联已经正确时返回原数组（避免 store 每帧发布新 Task）", () => {
  const messages = conversation();
  messages[3] = { ...messages[3]!, artifactIds: ["art-already"] };
  const same = reconcileMessagesArtifactIds(
    messages,
    [artifact("art-already", TURN_START + 1_000)],
    "task-stable",
  );
  assert.equal(same, messages);
});

test("A7 已关联的产物不会重复挂接", () => {
  const messages = conversation();
  messages[3] = { ...messages[3]!, artifactIds: ["art-dup"] };
  const reconciled = reconcileMessagesArtifactIds(
    messages,
    [artifact("art-dup", TURN_START + 1_000, "m-asst-2")],
    "task-dup",
  );
  assert.deepEqual(idsOf(reconciled, "m-asst-2"), ["art-dup"]);
});

// ------------------------------------------------------------ B. 产物登记排除

test("B1 Dots 的常驻能力简报不算任务产物", () => {
  const root = join("C:", "Users", "servi", ".mybuddy", "dots", "workspaces", "2026-12-09", "dots-091900-170802ce");
  const brief = join(root, "常驻能力", "Todo", "2026-12-09_090000-abc.md");
  assert.equal(isDotsArtifactExcluded("mybuddy-dots", root, brief), true);
});

test("B2 Dots 工作区里的正常交付文件照常登记", () => {
  const root = join("C:", "Users", "servi", ".mybuddy", "dots", "workspaces", "2026-12-09", "dots-091900-170802ce");
  assert.equal(isDotsArtifactExcluded("mybuddy-dots", root, join(root, "方案.md")), false);
});

test("B3 其它任务的同名目录不受影响（排除只对 Dots 生效）", () => {
  const root = join("C:", "work", "恒逸能源");
  const brief = join(root, "常驻能力", "Todo", "2026-12-09_090000-abc.md");
  assert.equal(isDotsArtifactExcluded("local-1796700224844-2", root, brief), false);
});

test("B4 名字相近的兄弟目录不被误排除", () => {
  const root = join("C:", "Users", "servi", ".mybuddy", "dots", "workspaces", "2026-12-09", "dots-091900-170802ce");
  assert.equal(isDotsArtifactExcluded("mybuddy-dots", root, join(root, "常驻能力备份", "a.md")), false);
});

const failed = results.filter((item) => !item.ok);
console.log(
  `\ndots artifact attachment: ${results.length - failed.length}/${results.length} passed`,
);
if (failed.length) process.exitCode = 1;
