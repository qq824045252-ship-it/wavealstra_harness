/**
 * 桌面端「看得见手机发起的 ACP 轮次」回归测试。
 *
 * 背景（真机复现的问题）：手机上发起 ACP 委托时，桌面端如果没打开过该任务，
 * 它没有这一轮的 user/assistant 消息；而 ACP 事件只有增量 patch，渲染层
 * （applyAgentPatch / applyAgentDeltaBatch）只更新「已存在」的消息，于是所有事件被静默丢弃，
 * 用户看到「手机上已经回复，电脑上什么都没有」。
 *
 * 本用例验证修复行为：
 *  1. 任务里没有 ACP 消息时，hydrateExternalAgentHistory 会把 user + assistant 补进 store
 *  2. 补齐后 assistant 带 externalAgent 归属、正文/工具块正确、按 createdAt 排序
 *  3. 已有的消息不会被覆盖或重复（增量补历史只补缺失项）
 *  4. 2 秒内的事件风暴只触发一次 loadTaskHistory（去抖）
 *  5. 拿不到 history 时不抛错、不产生假消息
 */
import assert from "node:assert/strict";
import { DOTS_TASK_ID } from "../src/shared/dots";
import { minimalTask, prepareTestEnv } from "./test-store-harness";
import { historyMessageToChatMessage, hydrateExternalAgentHistory, useAppStore } from "../src/renderer/src/store/appStore";
import {
  mergeExternalAgentHistoryMessages,
  projectDurableHistory,
  readTaskHistory,
} from "../src/renderer/src/store/app/runtime/taskHistoryRead";
import { botMessagePresentation } from "../src/renderer/src/lib/botMessagePresentation";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i += 1) await tick(); };

let passed = 0;
function ok(label: string): void { passed += 1; console.log(`  ✓ ${label}`); }

async function main(): Promise<void> {
  prepareTestEnv();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (globalThis as any).window.api;

  let historyCalls = 0;
  let historyPayload: unknown = null;
  api.agent.loadTaskHistory = async (taskId: string) => {
    historyCalls += 1;
    return historyPayload ?? { taskId, messages: [] };
  };

  const seed = (taskId: string, messages: unknown[] = []): void => {
    useAppStore.setState((state) => ({
      tasks: [{ ...minimalTask(taskId, "手机 ACP 任务"), messages } as never, ...state.tasks.filter((t) => t.id !== taskId)],
    }));
  };
  const taskOf = (taskId: string) => useAppStore.getState().tasks.find((task) => task.id === taskId);

  // ---------- 1/2. 未知 ACP 轮次 → 补历史，消息与投影正确 ----------
  historyPayload = {
    taskId: "t-acp",
    messages: [
      { id: "acp-u1", role: "user", text: "在手机上发起的指令", createdAt: 100, attachments: [{ name: "shot.png" }] },
      {
        id: "acp-a1", role: "assistant", text: "手机上看到的回复", createdAt: 101,
        thinking: "先看看工作目录", tools: [{ id: "tc-1", tool: "execute", summary: "echo hi", status: "success" }],
        externalAgent: {
          id: "opencode", name: "OpenCode", protocol: "acp", runId: "run-1",
          sessionReady: true, resumeSupported: true, recoveryState: "none",
          verificationStatus: "workspace_observed", outputCursor: 42,
        },
      },
    ],
  };
  seed("t-acp");
  historyCalls = 0;
  hydrateExternalAgentHistory("t-acp");
  await settle();
  const task = taskOf("t-acp")!;
  assert.equal(historyCalls, 1, "未知 ACP 轮次必须补一次 history");
  assert.deepEqual(task.messages.map((m) => m.id), ["acp-u1", "acp-a1"], "user 与 assistant 都要落进 store");
  const assistant = task.messages[1]!;
  assert.equal(assistant.externalAgent?.name, "OpenCode", "必须保留 ACP 归属，避免 UI 把外部 Agent 标成 MyBuddy");
  assert.equal(assistant.externalAgent?.verificationStatus, "workspace_observed");
  assert.deepEqual(assistant.finalBlocks?.map((b) => (b.type === "text" ? b.text : "")), ["手机上看到的回复"]);
  assert.ok(assistant.blocks.some((b) => b.type === "thinking"), "thinking 段必须保留");
  assert.ok(assistant.blocks.some((b) => b.type === "tool" && b.toolCall.id === "tc-1"), "工具段必须保留");
  assert.equal(task.messages[0]!.blocks[0]?.type, "text");
  ok("补历史把手机发起的 ACP 轮次完整投影进桌面端");

  // ---------- 3. 只补缺失项，不覆盖已有消息 ----------
  historyPayload = {
    taskId: "t-acp",
    messages: [
      { id: "acp-u1", role: "user", text: "在手机上发起的指令", createdAt: 100 },
      { id: "acp-a1", role: "assistant", text: "手机上看到的回复", createdAt: 101 },
      { id: "acp-u2", role: "user", text: "第二轮", createdAt: 200 },
      { id: "acp-a2", role: "assistant", text: "第二轮回复", createdAt: 201 },
    ],
  };
  useAppStore.setState((state) => ({
    tasks: state.tasks.map((t) => t.id === "t-acp"
      ? { ...t, messages: t.messages.map((m) => m.id === "acp-a1" ? { ...m, blocks: [{ type: "text" as const, text: "本地已渲染的更完整内容" }] } : m) }
      : t),
  }));
  await new Promise((resolve) => setTimeout(resolve, 2100));
  hydrateExternalAgentHistory("t-acp");
  await settle();
  const merged = taskOf("t-acp")!;
  assert.deepEqual(merged.messages.map((m) => m.id), ["acp-u1", "acp-a1", "acp-u2", "acp-a2"], "只追加缺失消息，不重复");
  assert.equal(
    merged.messages.find((m) => m.id === "acp-a1")!.blocks[0]?.type === "text"
      ? (merged.messages.find((m) => m.id === "acp-a1")!.blocks[0] as { text: string }).text
      : "",
    "本地已渲染的更完整内容",
    "已存在的消息不得被历史快照覆盖",
  );
  ok("补历史只追加缺失项（不覆盖、不重复）");

  // ---------- 4. 去抖：事件风暴只拉一次 ----------
  seed("t-storm");
  historyPayload = { taskId: "t-storm", messages: [] };
  historyCalls = 0;
  for (let i = 0; i < 12; i += 1) hydrateExternalAgentHistory("t-storm");
  await settle();
  assert.equal(historyCalls, 1, "同一任务的连续事件必须去抖成一次 loadTaskHistory");
  ok("事件风暴去抖");

  // ---------- 5. 失败不抛错、不造假消息 ----------
  seed("t-fail");
  api.agent.loadTaskHistory = async () => { throw new Error("ipc down"); };
  await new Promise((resolve) => setTimeout(resolve, 2100));
  hydrateExternalAgentHistory("t-fail");
  await settle();
  assert.deepEqual(taskOf("t-fail")!.messages, [], "历史拉取失败时不得塞入假消息");
  ok("历史拉取失败安全降级");

  // ---------- 6. 纯映射函数：assistant 无正文时不产生空 finalBlocks ----------
  const empty = historyMessageToChatMessage({ id: "x", role: "assistant", text: "", createdAt: 1 } as never);
  assert.equal(empty.finalBlocks, undefined, "空正文不得生成空白 finalBlocks（否则气泡会空占位）");
  assert.equal(empty.streaming, false);
  ok("historyMessageToChatMessage 边界正确");

  // ---------- 7. Durable 投影不得抹掉 ACP 回合（切任务丢对话回归） ----------
  const context = {
    get: () => useAppStore.getState(),
    set: (partial: unknown) => useAppStore.setState(partial as never),
    getApi: () => (globalThis as any).window.api,
    runtime: {
      deletedTaskRuntimeTombstones: new Set<string>(),
      retiredDurableEpochs: new Map(),
      taskHistoryReads: new Map(),
    },
  } as never;
  const durableSnapshot = {
    epoch: "epoch-1", revision: 1, historyId: "history-1", activityAt: 300,
    pendingInputs: [],
    messages: [
      { id: "durable-u", role: "user", text: "durable question", createdAt: 100 },
      { id: "durable-a", role: "assistant", text: "durable answer", createdAt: 101 },
    ],
  } as never;
  seed("t-durable", [
    { id: "durable-u", role: "user", blocks: [{ type: "text", text: "durable question" }], createdAt: 100 },
    { id: "durable-a", role: "assistant", blocks: [], finalBlocks: [{ type: "text", text: "durable answer" }], createdAt: 101 },
    {
      id: "acp-u-durable", role: "user", createdAt: 200,
      blocks: [{ type: "text", text: "acp question" }],
      externalAgentUser: { runId: "run-durable", agentId: "sourceharness" },
    },
    {
      id: "acp-a-durable", role: "assistant", createdAt: 201, streaming: true,
      blocks: [], finalBlocks: [{ type: "text", text: "acp partial" }],
      externalAgent: { id: "sourceharness", name: "SourceHarness", protocol: "acp", runId: "run-durable", sessionReady: true, resumeSupported: true },
    },
  ]);
  projectDurableHistory(context, "t-durable", durableSnapshot);
  const projected = taskOf("t-durable")!;
  assert.deepEqual(
    projected.messages.map((m) => m.id),
    ["durable-u", "durable-a", "acp-u-durable", "acp-a-durable"],
    "Durable 投影必须保留 ACP 用户/助手消息",
  );
  assert.equal(
    projected.messages.find((m) => m.id === "acp-a-durable")?.streaming,
    true,
    "保留下来的 ACP 消息继续处于 streaming，后续增量还能接上",
  );
  ok("Durable snapshot 投影不抹掉 ACP 回合");

  // 冷启：内存里没有 ACP 消息时，用合并历史的 ACP 切片补回（且不重复）。
  seed("t-durable-cold");
  projectDurableHistory(context, "t-durable-cold", durableSnapshot);
  mergeExternalAgentHistoryMessages(context, "t-durable-cold", [
    { id: "cold-u", role: "user", text: "cold acp question", createdAt: 200, externalAgentUser: { runId: "run-cold", agentId: "sourceharness" } },
    { id: "cold-a", role: "assistant", text: "cold acp answer", createdAt: 201, externalAgent: { id: "sourceharness", name: "SourceHarness", protocol: "acp", runId: "run-cold" } },
  ] as never);
  mergeExternalAgentHistoryMessages(context, "t-durable-cold", [
    { id: "cold-u", role: "user", text: "cold acp question", createdAt: 200, externalAgentUser: { runId: "run-cold", agentId: "sourceharness" } },
  ] as never);
  const cold = taskOf("t-durable-cold")!;
  assert.deepEqual(
    cold.messages.map((m) => m.id),
    ["durable-u", "durable-a", "cold-u", "cold-a"],
    "冷启按时间补回 ACP 消息且不重复",
  );
  ok("切任务/冷启后 ACP 历史可补回");

  // 走完整激活读路径：loadTaskHistory 返回 durable + 合并进来的 ACP 消息。
  api.agent.loadTaskHistory = async () => ({
    durable: durableSnapshot,
    messages: [
      { id: "durable-u", role: "user", text: "durable question", createdAt: 100 },
      { id: "durable-a", role: "assistant", text: "durable answer", createdAt: 101 },
      { id: "cold-u", role: "user", text: "cold acp question", createdAt: 200, externalAgentUser: { runId: "run-cold", agentId: "sourceharness" } },
      { id: "cold-a", role: "assistant", text: "cold acp answer", createdAt: 201, externalAgent: { id: "sourceharness", name: "SourceHarness", protocol: "acp", runId: "run-cold" } },
    ],
  });
  seed("t-activation-read");
  await readTaskHistory(context, "t-activation-read");
  const activated = taskOf("t-activation-read")!;
  assert.deepEqual(
    activated.messages.map((m) => m.id),
    ["durable-u", "durable-a", "cold-u", "cold-a"],
    "切任务读历史（durable + ACP 合并）后 ACP 对话仍在",
  );
  ok("任务激活读历史保留 ACP 轮次");

  // ---------- 8. 纯 Durable 插话乱序时间戳 + 流式占位气泡不被吞并 ----------
  const steerSnapshot = {
    epoch: "epoch-steer", revision: 1, historyId: "history-steer", activityAt: 350,
    pendingInputs: [],
    messages: [
      { id: "user-a", role: "user", text: "第一轮提问", createdAt: 100 },
      { id: "reply-a", role: "assistant", text: "第一轮完成回复", createdAt: 300, presentationKey: "durable-generation-1" },
      { id: "user-b-steer", role: "user", text: "运行中插话", createdAt: 200 },
      { id: "durable-live-t-steer", role: "assistant", text: "", createdAt: 100, streaming: true, presentationKey: "durable-generation-2" },
    ],
  } as never;
  seed("t-durable-steer");
  projectDurableHistory(context, "t-durable-steer", steerSnapshot);
  const steerTask = taskOf("t-durable-steer")!;
  assert.deepEqual(
    steerTask.messages.map((m) => m.id),
    ["user-a", "reply-a", "user-b-steer", "durable-live-t-steer"],
    "纯 Durable 插话与流式占位不得按 createdAt 全量重排",
  );
  const presented = botMessagePresentation(steerTask.messages);
  assert.deepEqual(
    presented.map((m) => m.id),
    ["user-a", "reply-a", "user-b-steer", "durable-live-t-steer"],
    "botMessagePresentation 必须保留独立流式气泡，不得将其吞并进前一条助手回复",
  );
  assert.equal(presented.at(-1)?.streaming, true, "尾部流式占位必须保持 streaming");
  ok("纯 Durable 插话顺序与尾部流式气泡不被打乱或吞并");

  // ---------- 9. Durable + ACP 混排：保留 Durable 相对顺序且 ACP 插入正确时间槽位 ----------
  const mixedDurableSnapshot = {
    epoch: "epoch-mixed", revision: 1, historyId: "history-mixed", activityAt: 450,
    pendingInputs: [],
    messages: [
      { id: "user-a", role: "user", text: "第一轮提问", createdAt: 100 },
      { id: "reply-a", role: "assistant", text: "第一轮完成回复", createdAt: 300 },
      { id: "user-b-steer", role: "user", text: "运行中插话", createdAt: 200 },
    ],
  } as never;
  seed("t-durable-mixed", [
    {
      id: "acp-u-mid", role: "user", createdAt: 250,
      blocks: [{ type: "text", text: "中间 ACP 提问" }],
      externalAgentUser: { runId: "run-mid", agentId: "sourceharness" },
    },
    {
      id: "acp-a-mid", role: "assistant", createdAt: 251,
      blocks: [], finalBlocks: [{ type: "text", text: "中间 ACP 回复" }],
      externalAgent: { id: "sourceharness", name: "SourceHarness", protocol: "acp", runId: "run-mid" },
    },
  ]);
  projectDurableHistory(context, "t-durable-mixed", mixedDurableSnapshot);
  const mixedProjected = taskOf("t-durable-mixed")!;
  assert.deepEqual(
    mixedProjected.messages.map((m) => m.id),
    ["user-a", "acp-u-mid", "acp-a-mid", "reply-a", "user-b-steer"],
    "projectDurableHistory 必须保持 Durable 相对顺序并将 ACP 轮次插入对应时间槽位",
  );
  mergeExternalAgentHistoryMessages(context, "t-durable-mixed", [
    { id: "acp-u-late", role: "user", text: "末尾 ACP 提问", createdAt: 400, externalAgentUser: { runId: "run-late", agentId: "sourceharness" } },
    { id: "acp-a-late", role: "assistant", text: "末尾 ACP 回复", createdAt: 401, externalAgent: { id: "sourceharness", name: "SourceHarness", protocol: "acp", runId: "run-late" } },
  ] as never);
  const mixedMerged = taskOf("t-durable-mixed")!;
  assert.deepEqual(
    mixedMerged.messages.map((m) => m.id),
    ["user-a", "acp-u-mid", "acp-a-mid", "reply-a", "user-b-steer", "acp-u-late", "acp-a-late"],
    "mergeExternalAgentHistoryMessages 补回 ACP 消息时不得打乱已有 Durable 相对顺序",
  );
  // 同样验证 hydrateExternalAgentHistory 不重排已有 Durable 顺序
  seed("t-hydrate-mixed", [
    { id: "user-a", role: "user", blocks: [{ type: "text", text: "第一轮提问" }], createdAt: 100 },
    { id: "reply-a", role: "assistant", blocks: [], finalBlocks: [{ type: "text", text: "第一轮回复" }], createdAt: 300 },
    { id: "user-b-steer", role: "user", blocks: [{ type: "text", text: "运行中插话" }], createdAt: 200 },
  ]);
  historyPayload = {
    taskId: "t-hydrate-mixed",
    messages: [
      { id: "acp-u-late", role: "user", text: "末尾 ACP 提问", createdAt: 400, externalAgentUser: { runId: "run-late", agentId: "sourceharness" } },
      { id: "acp-a-late", role: "assistant", text: "末尾 ACP 回复", createdAt: 401, externalAgent: { id: "sourceharness", name: "SourceHarness", protocol: "acp", runId: "run-late" } },
    ],
  };
  api.agent.loadTaskHistory = async () => historyPayload;
  hydrateExternalAgentHistory("t-hydrate-mixed");
  await settle();
  const hydrateMixed = taskOf("t-hydrate-mixed")!;
  assert.deepEqual(
    hydrateMixed.messages.map((m) => m.id),
    ["user-a", "reply-a", "user-b-steer", "acp-u-late", "acp-a-late"],
    "hydrateExternalAgentHistory 补历史时不得打乱已有 Durable 顺序",
  );
  ok("Durable + ACP 混排保持 Durable 相对顺序且 ACP 插入正确时间槽位");

  // ---------- 10. Dots 会话禁止 ACP：历史、pin、发送都不得进外部 Agent ----------
  seed(DOTS_TASK_ID, []);
  const dotsHistory = {
    taskId: DOTS_TASK_ID,
    messages: [
      { id: "acp-dots-u", role: "user", text: "旧 ACP 提问", createdAt: 300, externalAgentUser: { runId: "run-dots", agentId: "sourceharness" } },
      { id: "acp-dots-a", role: "assistant", text: "旧 ACP 回复", createdAt: 301, externalAgent: { id: "sourceharness", name: "SourceHarness", protocol: "acp", runId: "run-dots" } },
    ],
  };
  historyPayload = dotsHistory;
  historyCalls = 0;
  hydrateExternalAgentHistory(DOTS_TASK_ID);
  await settle();
  assert.equal(historyCalls, 0, "Dots 不得补 ACP 历史");
  assert.deepEqual(taskOf(DOTS_TASK_ID)!.messages, [], "Dots 不得出现 ACP 历史消息");
  mergeExternalAgentHistoryMessages(context, DOTS_TASK_ID, dotsHistory.messages as never);
  assert.deepEqual(taskOf(DOTS_TASK_ID)!.messages, [], "Dots 合并 ACP 历史必须被忽略");
  ok("Dots 会话不补、不合并 ACP 历史");

  const pinWrites: unknown[] = [];
  api.db.upsertTask = async (task: unknown) => { pinWrites.push(task); };
  useAppStore.setState({ activeTaskId: DOTS_TASK_ID });
  useAppStore.getState().setExternalAgentPin({ id: "sourceharness", name: "SourceHarness", pinnedAt: 1 } as never);
  assert.equal(taskOf(DOTS_TASK_ID)!.externalAgentPin, undefined, "Dots 不能被 pin 到 ACP");
  assert.deepEqual(pinWrites, [], "Dots 不得写入 externalAgentPin");
  ok("Dots 禁止绑定 ACP 执行器");

  let externalPromptCalls = 0, agentPromptCalls = 0;
  const upserts: Array<Record<string, unknown>> = [];
  api.db.upsertTask = async (task: Record<string, unknown>) => { upserts.push(task); };
  api.db.listTasks = async () => [];
  api.externalAgent = { prompt: async () => { externalPromptCalls += 1; return { runId: "bad" }; } };
  api.agent.prompt = async () => { agentPromptCalls += 1; return { queued: true, receipt: { taskId: DOTS_TASK_ID, operationId: "op", submissionId: 1, status: "placed" } }; };
  useAppStore.setState((state) => ({
    activeTaskId: DOTS_TASK_ID,
    tasks: state.tasks.map((task) => task.id === DOTS_TASK_ID
      ? { ...task, externalAgentPin: { id: "sourceharness", name: "SourceHarness", pinnedAt: 1 }, messages: [], spaceId: undefined, welcomeMode: "general", modePresetId: "native" } as never
      : task),
  }));
  await useAppStore.getState().sendMessage("Dots 测试消息");
  await settle();
  assert.equal(externalPromptCalls, 0, "Dots 禁止调用 ACP prompt");
  assert.equal(agentPromptCalls, 1, "Dots 消息必须走内置 Pi Durable");
  assert(upserts.every((row) => row.externalAgentPin === null), "Dots upsert 必须清空 externalAgentPin");
  ok("Dots 发送消息强制走内置执行器，残留 ACP pin 也被忽略");

  console.log(`\ndesktop ACP hydration: PASS (${passed} checks)`);
}

main().catch((error) => { console.error(error); process.exit(1); });
