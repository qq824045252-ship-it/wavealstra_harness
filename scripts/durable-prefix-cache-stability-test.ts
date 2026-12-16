/**
 * Durable 前缀缓存稳定性 + 工具图片滞回窗口回归测试。
 *
 * 覆盖三处 MyBuddy 侧缓存击穿根因：
 * 1. DurableLoopGuard.progressNotice 改为随 toolResult 落盘，连续 12+ 轮工具调用保持 100% 前缀稳定（不再每 10 轮 prefix=false）。
 * 2. DurableAnswerRouting 把静态调度策略放进系统提示词，历史 user 消息不再被改写；Dots 多轮对话（含重启后）前缀稳定。
 * 3. DurableToolImageWindow 对历史 toolResult 图片执行高/低水位滞回裁剪并落盘，保留用户输入图与最近读图，批次间 100% 前缀稳定。
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { createModels, type AssistantMessage, type Message, type Models } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { DurableBotRuntime } from "../src/main/agent/durable/DurableBotRuntime";
import { PROGRESS_TAG, TURN_BUDGET_TAG } from "../src/main/agent/durable/DurableLoopGuard";
import {
  TOOL_IMAGE_OMITTED_PLACEHOLDER,
  TOOL_IMAGE_PRUNE_KIND,
} from "../src/main/agent/durable/DurableToolImageWindow";
import { defaultAnswerRuleId, defaultDotsSchedulingPolicy } from "../src/shared/answer-routing";
import { NativeHookStore } from "../src/main/agent/hooks/NativeHookStore";

process.env.MYBUDDY_CACHE_TRACE = "0";

const model = {
  id: "fixture-cache",
  name: "fixture-cache",
  provider: "fixture",
  api: "openai-completions",
  baseUrl: "https://fixture.invalid",
  reasoning: false,
  input: ["text", "image"] as ("text" | "image")[],
  contextWindow: 128000,
  maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const usage = {
  input: 10,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 20,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const answer = (text: string, timestamp: number): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  stopReason: "stop",
  api: model.api,
  model: model.id,
  provider: model.provider,
  timestamp,
  usage,
});
const toolCallMsg = (id: string, name: string, args: Record<string, number>, timestamp: number): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name, arguments: args }],
  stopReason: "toolUse",
  api: model.api,
  model: model.id,
  provider: model.provider,
  timestamp,
  usage,
});

function assertStrictPrefix(prev: readonly Message[], next: readonly Message[], label: string): void {
  assert.ok(next.length >= prev.length, `${label}: next (${next.length}) < prev (${prev.length})`);
  assert.deepEqual(next.slice(0, prev.length), prev, `${label}: prefix mutated`);
}

// 1x1 PNG (valid minimal PNG so fit-images extension accepts it without errors).
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mybuddy-prefix-cache-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd);

  // ---------- 1. 连续 12 轮工具调用（跨第 10 轮 progressNotice）：前缀 100% 稳定 ----------
  {
    const requests: Message[][] = [];
    let step = 0;
    const models: Models = Object.assign(createModels(), {
      getModel: () => model,
      getAuth: async () => undefined,
      streamSimple: (_m: unknown, input: { messages: readonly Message[] }) => {
        requests.push(structuredClone([...input.messages]));
        const stream = createAssistantMessageEventStream();
        const cur = ++step;
        queueMicrotask(() => {
          const response = cur <= 12
            ? toolCallMsg(`step-call-${cur}`, "step_probe", { step: cur }, Date.now())
            : answer("all 12 steps done", Date.now());
          stream.push({ type: "done", reason: cur <= 12 ? "toolUse" : "stop", message: response });
          stream.end();
        });
        return stream;
      },
      completeSimple: async () => answer("summary", Date.now()),
    });
    const runtime = await DurableBotRuntime.open({
      directory: join(root, "loop-progress"),
      cwd,
      model: { provider: model.provider, modelId: model.id },
      models,
      toolMode: "native",
      instructions: () => "fixture",
      onSnapshot: () => {},
      tools: [
        defineTool({
          name: "step_probe",
          description: "returns step number",
          parameters: Type.Object({ step: Type.Number() }),
          replay: "safe",
          execute: async (args) => ({ output: [{ type: "text", text: `ok-${args.step}` }] }),
        }),
      ],
    });
    try {
      await (await runtime.submit("run 12 steps", "progress-input-1")).wait(context);
      await runtime.conversation.waitForIdle(context);
      assert.equal(requests.length, 13, "12 tool rounds + 1 final answer");
      for (let i = 1; i < requests.length; i += 1) {
        assertStrictPrefix(requests[i - 1], requests[i], `loop-progress step ${i} -> ${i + 1}`);
      }
      const lastReq = requests.at(-1)!;
      const progressInToolResult = lastReq.some(
        (m) =>
          m.role === "toolResult" &&
          m.content.some((part) => part.type === "text" && part.text.includes(PROGRESS_TAG)),
      );
      const ephemeralUserProgress = requests.some((req) =>
        req.some(
          (m) =>
            m.role === "user" &&
            typeof m.content === "string" &&
            m.content.includes(PROGRESS_TAG),
        ),
      );
      assert.equal(progressInToolResult, true, "PROGRESS_TAG must be delivered inside a persisted toolResult");
      assert.equal(ephemeralUserProgress, false, "PROGRESS_TAG must never be injected as an ephemeral user message");
    } finally {
      await runtime.close();
    }
    console.log("PASS 12-turn tool loop keeps 100% strict prefix across turn-10 progressNotice");
  }

  // ---------- 1b. 触及 maxTurns 软/硬预算提示并紧接「继续」：前缀 100% 稳定 ----------
  {
    const requests: Message[][] = [];
    let step = 0;
    const models: Models = Object.assign(createModels(), {
      getModel: () => model,
      getAuth: async () => undefined,
      streamSimple: (_m: unknown, input: { messages: readonly Message[] }) => {
        requests.push(structuredClone([...input.messages]));
        const stream = createAssistantMessageEventStream();
        const cur = ++step;
        queueMicrotask(() => {
          const last = input.messages.at(-1);
          const lastText = last?.role === "toolResult"
            ? last.content.filter((p): p is { type: "text"; text: string } => p.type === "text").map(p => p.text).join("\n")
            : "";
          const response = lastText.includes("最后一次生成机会") || cur >= 6
            ? answer(`budget-stop-${cur}`, Date.now())
            : toolCallMsg(`budget-call-${cur}`, "step_probe", { step: cur }, Date.now());
          stream.push({ type: "done", reason: response.stopReason === "toolUse" ? "toolUse" : "stop", message: response });
          stream.end();
        });
        return stream;
      },
      completeSimple: async () => answer("summary", Date.now()),
    });
    const runtime = await DurableBotRuntime.open({
      directory: join(root, "turn-budget-prefix"),
      cwd,
      model: { provider: model.provider, modelId: model.id },
      models,
      toolMode: "native",
      maxTurns: 5,
      instructions: () => "fixture",
      onSnapshot: () => {},
      tools: [
        defineTool({
          name: "step_probe",
          description: "returns step number",
          parameters: Type.Object({ step: Type.Number() }),
          replay: "safe",
          execute: async (args) => ({ output: [{ type: "text", text: `budget-ok-${args.step}` }] }),
        }),
      ],
    });
    try {
      await (await runtime.submit("run to budget", "budget-input-1")).wait(context);
      await (await runtime.submit("继续", "budget-input-2")).wait(context);
      await runtime.conversation.waitForIdle(context);
      assert.ok(requests.length >= 6, `expected budget run + follow-up (got ${requests.length})`);
      for (let i = 1; i < requests.length; i += 1) {
        assertStrictPrefix(requests[i - 1], requests[i], `turn-budget step ${i} -> ${i + 1}`);
      }
      const sawBudgetInTool = requests.at(-1)!.some(
        (m) => m.role === "toolResult" && m.content.some((p) => p.type === "text" && p.text.includes(TURN_BUDGET_TAG)),
      );
      assert.equal(sawBudgetInTool, true, "TURN_BUDGET_TAG must be persisted inside toolResult");
    } finally {
      await runtime.close();
    }
    console.log("PASS turn-budget soft/urgent/final notices + follow-up keep 100% strict prefix");
  }

  // ---------- 2. Dots 多轮 answerRouting：静态策略进系统提示词，历史 user 消息干净，含重启保持前缀 ----------
  {
    const requests: Message[][] = [];
    let callCount = 0;
    const models: Models = Object.assign(createModels(), {
      getModel: () => model,
      getAuth: async () => undefined,
      streamSimple: (_m: unknown, input: { messages: readonly Message[] }) => {
        requests.push(structuredClone([...input.messages]));
        const stream = createAssistantMessageEventStream();
        const cur = ++callCount;
        queueMicrotask(() => {
          stream.push({ type: "done", reason: "stop", message: answer(`dots-reply-${cur}`, Date.now()) });
          stream.end();
        });
        return stream;
      },
      completeSimple: async () => answer("summary", Date.now()),
    });
    const ruleText =
      "本轮回答调度。用户本次明确要求优先，包括只在对话内处理、暂停或停止。按本轮请求和现有任务状态选择直答、查询或委派。";
    const answerRouting = {
      enabled: () => true,
      prepare: async () => ({
        rule: {
          id: defaultAnswerRuleId,
          revision: 1,
          title: "默认调度策略",
          include: [],
          exclude: [],
          instruction: "",
          evidenceFile: "",
          enabled: true,
          projectId: null,
          sourceMemoryId: null,
          policy: defaultDotsSchedulingPolicy(),
        },
        text: ruleText,
        render: (instruction: string) => `${ruleText}\n${instruction}`,
        validate: () => {},
        record: () => {},
      }),
    };
    const dir = join(root, "dots-answer-routing");
    let runtime = await DurableBotRuntime.open({
      directory: dir,
      cwd,
      model: { provider: model.provider, modelId: model.id },
      models,
      toolMode: "native",
      instructions: () => "dots fixture",
      onSnapshot: () => {},
      answerRouting,
      tools: [],
    });
    try {
      await (await runtime.submit("第一轮问题", "dots-turn-1", "followUp", { text: "第一轮问题", displayText: "第一轮问题", attachments: [] })).wait(context);
      await (await runtime.submit("第二轮问题", "dots-turn-2", "followUp", { text: "第二轮问题", displayText: "第二轮问题", attachments: [] })).wait(context);
      await (await runtime.submit("第三轮问题", "dots-turn-3", "followUp", { text: "第三轮问题", displayText: "第三轮问题", attachments: [] })).wait(context);
      await runtime.conversation.waitForIdle(context);
      const snap = await runtime.refresh();
      const visibleUsers = snap.messages.filter((m) => m.role === "user").map((m) => m.text);
      assert.deepEqual(visibleUsers, ["第一轮问题", "第二轮问题", "第三轮问题"], "UI history stays clean without internal rule text");
    } finally {
      await runtime.close();
    }
    // Reopen from disk and send Turn 4: historical Turn 1-3 rule projections must replay byte-for-byte.
    runtime = await DurableBotRuntime.open({
      directory: dir,
      cwd,
      model: { provider: model.provider, modelId: model.id },
      models,
      toolMode: "native",
      instructions: () => "dots fixture",
      onSnapshot: () => {},
      answerRouting,
      tools: [],
    });
    try {
      await (await runtime.submit("第四轮重启后", "dots-turn-4", "followUp", { text: "第四轮重启后", displayText: "第四轮重启后", attachments: [] })).wait(context);
      await runtime.conversation.waitForIdle(context);
    } finally {
      await runtime.close();
    }
    assert.equal(requests.length, 4);
    for (let i = 1; i < requests.length; i += 1) {
      assertStrictPrefix(requests[i - 1], requests[i], `dots answerRouting turn ${i} -> ${i + 1}`);
    }
    const turn4UserTexts = requests[3]
      .filter((m) => m.role === "user")
      .map((m) => (Array.isArray(m.content) ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("") : m.content));
    assert.deepEqual(turn4UserTexts, ["第一轮问题", "第二轮问题", "第三轮问题", "第四轮重启后"],
      "user history never embeds scheduling rule text");
    const turn4System = requests[3]
      .filter((m) => m.role === "system")
      .map((m) => (Array.isArray(m.content) ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("") : m.content))
      .join("\n");
    assert.ok(turn4System.includes(ruleText), "the static scheduling policy lives in the system prompt");
    console.log("PASS Dots answer-rule static policy stays in the system prompt with a clean, strict-prefix history across turns and restart");
  }

  // ---------- 3. 工具读图高/低水位滞回裁剪：保护用户上传图、批次间前缀稳定、重启可重放 ----------
  {
    const requests: Message[][] = [];
    let step = 0;
    const models: Models = Object.assign(createModels(), {
      getModel: () => model,
      getAuth: async () => undefined,
      streamSimple: (_m: unknown, input: { messages: readonly Message[] }) => {
        requests.push(structuredClone([...input.messages]));
        const stream = createAssistantMessageEventStream();
        const cur = ++step;
        queueMicrotask(() => {
          // First run reads 8 images across 8 tool calls, then answers; second run (after restart) answers immediately.
          const response = cur <= 8
            ? toolCallMsg(`img-call-${cur}`, "read_img", { page: cur }, Date.now())
            : answer(`done-${cur}`, Date.now());
          stream.push({ type: "done", reason: cur <= 8 ? "toolUse" : "stop", message: response });
          stream.end();
        });
        return stream;
      },
      completeSimple: async () => answer("summary", Date.now()),
    });
    const imgTool = defineTool({
      name: "read_img",
      description: "returns a fixture PNG image",
      parameters: Type.Object({ page: Type.Number() }),
      replay: "safe",
      execute: async (args) => ({
        output: [
          { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
          { type: "text", text: `page-${args.page}` },
        ],
      }),
    });
    const dir = join(root, "tool-image-window");
    const countToolImages = (msgs: readonly Message[]) =>
      msgs
        .filter((m): m is Extract<Message, { role: "toolResult" }> => m.role === "toolResult")
        .reduce((sum, m) => sum + m.content.filter((p) => p.type === "image").length, 0);
    const countUserImages = (msgs: readonly Message[]) =>
      msgs
        .filter((m): m is Extract<Message, { role: "user" }> => m.role === "user")
        .reduce((sum, m) => sum + (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image").length : 0), 0);

    let runtime = await DurableBotRuntime.open({
      directory: dir,
      cwd,
      model: { provider: model.provider, modelId: model.id },
      models,
      toolMode: "native",
      instructions: () => "image fixture",
      onSnapshot: () => {},
      tools: [imgTool],
    });
    try {
      await (
        await runtime.submit(
          [
            { type: "text", text: "analyze all pages" },
            { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
          ],
          "img-turn-1",
        )
      ).wait(context);
      await runtime.conversation.waitForIdle(context);
      const entries = (await runtime.conversation.entries({ order: "ascending" }, 200, undefined, context)).items;
      assert.equal(
        entries.filter((e) => e.kind === TOOL_IMAGE_PRUNE_KIND).length,
        1,
        "exactly one batch prune should fire across 8 image reads (high=6 -> keep=2)",
      );
    } finally {
      await runtime.close();
    }
    // Reopen and send a follow-up turn: pruned images stay pruned deterministically!
    runtime = await DurableBotRuntime.open({
      directory: dir,
      cwd,
      model: { provider: model.provider, modelId: model.id },
      models,
      toolMode: "native",
      instructions: () => "image fixture",
      onSnapshot: () => {},
      tools: [imgTool],
    });
    try {
      await (await runtime.submit("follow up after restart", "img-turn-2")).wait(context);
      await runtime.conversation.waitForIdle(context);
    } finally {
      await runtime.close();
    }

    assert.equal(requests.length, 10, "9 requests in turn 1 (0..8 tool images) + 1 request after restart");
    // Requests 0..6 (0..6 tool images): zero pruning, 100% strict prefix!
    for (let i = 0; i <= 6; i += 1) {
      assert.equal(countToolImages(requests[i]), i, `request #${i + 1} keeps all ${i} tool images below high watermark`);
      assert.equal(countUserImages(requests[i]), 1, "user-uploaded image is always preserved");
      if (i > 0) assertStrictPrefix(requests[i - 1], requests[i], `before prune step ${i} -> ${i + 1}`);
    }
    // Request 7 (7th image arrived -> batch prune fires once!): keeps 2 newest tool images + 1 user image.
    assert.equal(countToolImages(requests[7]), 2, "batch prune trims 7 active tool images down to keepCount=2");
    assert.equal(countUserImages(requests[7]), 1, "user-uploaded image survives tool image batch prune");
    const omittedCount = requests[7].filter(
      (m) =>
        m.role === "toolResult" &&
        m.content.some((p) => p.type === "text" && p.text === TOOL_IMAGE_OMITTED_PLACEHOLDER),
    ).length;
    assert.equal(omittedCount, 5, "older 5 tool images replaced with deterministic placeholder");
    // Request 8 (8th image arrived -> 3 active <= 6): zero pruning, 100% strict prefix vs request 7!
    assert.equal(countToolImages(requests[8]), 3, "after batch prune, new image grows active set without re-pruning");
    assertStrictPrefix(requests[7], requests[8], "post-prune step 8 -> 9 keeps strict prefix");
    // Request 9 (after restart): deterministic replay keeps 100% strict prefix vs request 8!
    assert.equal(countToolImages(requests[9]), 3);
    assert.equal(countUserImages(requests[9]), 1);
    assertStrictPrefix(requests[8], requests[9], "post-restart turn keeps strict prefix");
    console.log("PASS tool-image hysteresis window bounds multimodal payload, preserves user images, and keeps strict prefix between batches & across restart");
  }

  // ---------- 4. DurableNativeHooks beforeRequest：当轮提示只附在当前请求，工具续跑前缀稳定，不写回历史 ----------
  {
    const requests: Message[][] = [];
    let step = 0;
    const models: Models = Object.assign(createModels(), {
      getModel: () => model,
      getAuth: async () => undefined,
      streamSimple: (_m: unknown, input: { messages: readonly Message[] }) => {
        requests.push(structuredClone([...input.messages]));
        const stream = createAssistantMessageEventStream();
        const cur = ++step;
        queueMicrotask(() => {
          const response = cur === 1
            ? toolCallMsg("hook-call-1", "step_probe", { step: 1 }, Date.now())
            : answer(`hook-reply-${cur}`, Date.now());
          stream.push({ type: "done", reason: cur === 1 ? "toolUse" : "stop", message: response });
          stream.end();
        });
        return stream;
      },
      completeSimple: async () => answer("summary", Date.now()),
    });
    const hookStore = new NativeHookStore(join(root, "native-hooks-prefix.db"));
    const hookTaskId = "native-hook-prefix-task";
    const published = await hookStore.publish({
      title: "prefix-check",
      event: "beforeRequest",
      actor: "all",
      tool: "",
      scope: { kind: "task", id: hookTaskId },
      script: 'return "ALWAYS_INCLUDE_PROJECT_TAG";',
      cases: [{ input: {}, expected: "ALWAYS_INCLUDE_PROJECT_TAG" }],
    });
    const probeTool = defineTool({
      name: "step_probe",
      description: "returns step number",
      parameters: Type.Object({ step: Type.Number() }),
      replay: "safe",
      execute: async (args) => ({ output: [{ type: "text", text: `hook-probe-${args.step}` }] }),
    });
    const dir = join(root, "native-hooks-prefix");
    let runtime = await DurableBotRuntime.open({
      taskId: hookTaskId,
      directory: dir,
      cwd,
      model: { provider: model.provider, modelId: model.id },
      models,
      toolMode: "native",
      instructions: () => "hook prefix fixture",
      onSnapshot: () => {},
      nativeHooks: { store: hookStore, scope: () => ({ taskId: hookTaskId }) },
      tools: [probeTool],
    });
    try {
      await (await runtime.submit("第一轮带工具", "hook-turn-1", "followUp", { text: "第一轮带工具", displayText: "第一轮带工具", attachments: [] })).wait(context);
      await (await runtime.submit("第二轮直答", "hook-turn-2", "followUp", { text: "第二轮直答", displayText: "第二轮直答", attachments: [] })).wait(context);
      await runtime.conversation.waitForIdle(context);
      const snap = await runtime.refresh();
      const visibleUsers = snap.messages.filter((m) => m.role === "user").map((m) => m.text);
      assert.deepEqual(visibleUsers, ["第一轮带工具", "第二轮直答"], "UI history stays clean without native hook projection");
    } finally {
      await runtime.close();
    }
    // Disable the hook before reopening: Turn 1 & Turn 2 MUST still replay their persisted notes byte-for-byte.
    hookStore.activate(published.id, published.generation, published.revision, false);
    runtime = await DurableBotRuntime.open({
      taskId: hookTaskId,
      directory: dir,
      cwd,
      model: { provider: model.provider, modelId: model.id },
      models,
      toolMode: "native",
      instructions: () => "hook prefix fixture",
      onSnapshot: () => {},
      nativeHooks: { store: hookStore, scope: () => ({ taskId: hookTaskId }) },
      tools: [probeTool],
    });
    try {
      await (await runtime.submit("第三轮停用hook重启后", "hook-turn-3", "followUp", { text: "第三轮停用hook重启后", displayText: "第三轮停用hook重启后", attachments: [] })).wait(context);
      await runtime.conversation.waitForIdle(context);
    } finally {
      await runtime.close();
      hookStore.close();
    }
    // 4 requests: Turn 1 step 1, Turn 1 step 2 (after tool), Turn 2, Turn 3 (after restart + hook disabled)
    assert.equal(requests.length, 4);
    // 当轮提示插在本轮 user 输入之后：本轮工具续跑前缀稳定，但不再写回历史，跨回合不重放旧提示。
    assertStrictPrefix(requests[0], requests[1], "native-hook within-turn tool continuation keeps strict prefix");
    const userTexts = (index: number) => requests[index]
      .filter((m) => m.role === "user")
      .map((m) => (Array.isArray(m.content) ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("") : m.content));
    assert.equal(userTexts(0).length, 2, "Turn 1 hook note is attached after the current user input");
    assert.equal(userTexts(0)[0], "第一轮带工具");
    assert.ok(userTexts(0)[1]?.includes("ALWAYS_INCLUDE_PROJECT_TAG"));
    assert.deepEqual(userTexts(1), userTexts(0), "Turn 1 tool continuation reuses the same current-turn note");
    assert.equal(userTexts(2).length, 3, "Turn 2 evaluates the still-enabled hook for its own request only");
    assert.equal(userTexts(2)[1], "第二轮直答");
    assert.ok(userTexts(2)[2]?.includes("ALWAYS_INCLUDE_PROJECT_TAG"));
    assert.deepEqual(userTexts(3), ["第一轮带工具", "第二轮直答", "第三轮停用hook重启后"],
      "Turn 3 neither replays old hook notes nor injects the disabled hook");
    assert.ok(!JSON.stringify(userTexts(3)).includes("ALWAYS_INCLUDE_PROJECT_TAG"));
    console.log("PASS DurableNativeHooks current-turn note keeps within-turn strict prefix without rewriting history");
  }

  console.log("\ndurable-prefix-cache-stability: ALL PASS");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
