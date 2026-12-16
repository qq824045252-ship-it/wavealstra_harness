import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { createModels, type AssistantMessage, type Context as PiContext, type Model, type Models } from "@earendil-works/pi-ai";
import { LiveDoc, MemoryStorage, type HookApi, type TaskId, type ToolExecutionResult } from "@earendil-works/pi-durable";
import {
  DurableToolLoopGuard,
  LOOP_GUARD_TAG,
  NON_RETRYABLE_HOST_TAG,
  PROGRESS_TAG,
  TURN_BUDGET_TAG,
  classifyNonRetryableHostError,
  normalizeToolErrorSignature,
  turnBudgetNotice,
} from "../src/main/agent/durable/DurableLoopGuard";
import { DurableBotRuntime, type DurableBotOptions } from "../src/main/agent/durable/DurableBotRuntime";
import { createPstackWorkflowHooks } from "../src/main/agent/pstack/PstackWorkflowHooks";
import { normalizePstackSettings } from "../src/shared/pstack";
import {
  SubagentConfigError,
  resolveSubagentSelection,
  subagentConfigErrorCodeFromText,
  type SubagentConfigErrorCode,
  type SubagentSelectionInput,
} from "../src/main/capabilities/subagent/selection";
import { assertSubagentModelAllowed } from "../src/shared/subagent-execution-policy";
import type { SubagentModelOptionLike } from "../src/shared/subagent-model-config";

function errResult(text: string): ToolExecutionResult {
  return { isError: true, output: [{ type: "text", text }] };
}

function okResult(text: string): ToolExecutionResult {
  return { isError: false, output: [{ type: "text", text }] };
}

function textOf(result: ToolExecutionResult | undefined): string {
  return (result?.output ?? []).flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
}

function testDeterministicHostErrorClassificationAndFastBreak(): void {
  assert.ok(classifyNonRetryableHostError("[memory] Core 模式下请使用异步助手记忆作用域查询"));
  assert.ok(classifyNonRetryableHostError("此操作仍依赖本地 SQLite，Core 数据库要求使用领域 IPC"));
  assert.ok(classifyNonRetryableHostError("此操作需要对应的 Core Work 领域接口"));
  assert.ok(classifyNonRetryableHostError("与 Rust Core 的协议不匹配（readDotsDelegationData）"));
  assert.ok(classifyNonRetryableHostError("Electron Main platform host is not registered（PLATFORM_OFFLINE）"));
  assert.equal(classifyNonRetryableHostError("ENOENT: no such file or directory"), undefined);

  const guard = new DurableToolLoopGuard();
  const call1 = { name: "memory_create", arguments: { title: "a" } };
  const call2 = { name: "memory_create", arguments: { title: "b" } };
  assert.equal(guard.beforeTool("c1", "r1", call1), undefined);
  const after1 = guard.afterTool("c1", "r1", call1, errResult("[memory] Core 模式下请使用异步助手记忆作用域查询"), true);
  assert.ok(textOf(after1).includes(NON_RETRYABLE_HOST_TAG), "1st deterministic host error must carry NON_RETRYABLE tag");

  assert.equal(guard.beforeTool("c1", "r1", call2), undefined);
  const after2 = guard.afterTool("c1", "r1", call2, errResult("[memory] Core 模式下请使用异步助手记忆作用域查询"), true);
  assert.ok(textOf(after2).includes(LOOP_GUARD_TAG), "2nd deterministic host error must trip loop guard");

  const blocked = guard.beforeTool("c1", "r1", { name: "memory_create", arguments: { title: "c" } });
  assert.ok(blocked?.block.includes(LOOP_GUARD_TAG), "3rd call to tripped deterministic-error tool must be blocked");

  // New run resets the guard.
  assert.equal(guard.beforeTool("c1", "r2", call1), undefined);
}

/** 子代理模型/角色配置错误是确定性的：必须被标成不可重试，同一次调用重试不会成功。 */
function testSubagentModelConfigurationErrorsAreNonRetryable(): void {
  const availableModels: SubagentModelOptionLike[] = [
    { id: "native/effort", metadata: { source: "pi", reasoningOptions: [{ type: "effort", values: ["none", "low", "high"] }] } },
    { id: "native/plain", metadata: { source: "pi", reasoningOptions: [] } },
  ];
  const defaults = { globalDefaultModel: "native/plain" };
  const select = (overrides: Partial<SubagentSelectionInput> = {}) => resolveSubagentSelection({ availableModels, defaults, ...overrides });
  const configError = (fn: () => unknown): SubagentConfigError => {
    try { fn(); } catch (error) {
      assert.ok(error instanceof SubagentConfigError, `expected SubagentConfigError, got ${String(error)}`);
      return error;
    }
    throw new Error("expected subagent configuration to be rejected");
  };

  const cases: Array<{ code: SubagentConfigErrorCode; error: SubagentConfigError }> = [
    { code: "SUBAGENT_MODEL_REFERENCE_INVALID", error: configError(() => select({ invocation: { model: " /plain" } })) },
    { code: "SUBAGENT_MODEL_ROLE_UNDEFINED", error: configError(() => select({ invocation: { model: "fast" }, roles: {} })) },
    { code: "SUBAGENT_MODEL_ROLE_NO_CANDIDATES", error: configError(() => select({ invocation: { model: "reviewer" }, roles: { reviewer: [] } })) },
    { code: "SUBAGENT_MODEL_ROLE_UNAVAILABLE", error: configError(() => select({ invocation: { model: "reviewer" }, roles: { reviewer: ["native/gone"] } })) },
    { code: "SUBAGENT_MODEL_UNAVAILABLE", error: configError(() => select({ invocation: { model: "native/gone" } })) },
    { code: "SUBAGENT_REASONING_UNREPRESENTABLE", error: configError(() => select({ invocation: { model: "native/plain", reasoning: { effort: "high" } } })) },
    { code: "SUBAGENT_MODEL_BLOCKED", error: configError(() => assertSubagentModelAllowed({ allowedModels: [] }, "native/effort")) },
    { code: "SUBAGENT_DEFAULT_MODEL_MISSING", error: configError(() => resolveSubagentSelection({ availableModels: [], defaults: {} })) },
  ];
  for (const { code, error } of cases) {
    assert.equal(error.name, "SubagentConfigError");
    assert.equal(error.code, code, `structured code must survive for ${code}`);
    assert.equal(error.nonRetryable, true, `${code} must be non-retryable`);
    assert.equal(subagentConfigErrorCodeFromText(error.message), code, `machine code must be embedded for ${code}`);
    assert.ok(classifyNonRetryableHostError(error.message), `must classify as non-retryable: ${error.message}`);
  }
  // 机器码是唯一判定依据：提示文案改成中文/任意措辞后仍必须判定为不可重试。
  for (const code of ["SUBAGENT_MODEL_UNAVAILABLE", "SUBAGENT_MODEL_BLOCKED"] as const) {
    const localized = new SubagentConfigError(code, "子代理配置有误：这是改写后的中文提示，不含任何英文设置路径或配置文案。");
    assert.ok(classifyNonRetryableHostError(localized.message), `${code} must classify after wording changes`);
    assert.equal(subagentConfigErrorCodeFromText(localized.message), code);
  }
  assert.equal(classifyNonRetryableHostError("[NON_RETRYABLE_SUBAGENT_CONFIG:NOT_A_REAL_CODE] 文案"), undefined,
    "an unknown machine code is not a classification signal");

  // 只收录明确的配置/能力错误：文件缺失、普通回退诊断与临时失败仍可重试。
  assert.equal(classifyNonRetryableHostError("ENOENT: no such file or directory"), undefined);
  assert.equal(classifyNonRetryableHostError(
    "Subagent model default openai/gpt-5 is unavailable in the native model scope; falling back"), undefined,
  "a fallback diagnostic is not the terminal configuration error");
  assert.equal(classifyNonRetryableHostError(
    'Subagent model role "diverse" needs 2 distinct available models for parallel, got 1'), undefined,
  "candidate-count diagnostics are not the no-candidate configuration error");
  assert.equal(classifyNonRetryableHostError("Subagent dispatch timed out"), undefined);

  // 真实的子代理配置拒绝（未定义别名）必须在 NON_RETRYABLE_BLOCK_COUNT 内被拦截，
  // 而不是让模型把同一个 pstack_delegate 调用反复重试到轮次上限。
  const guard = new DurableToolLoopGuard();
  const call = { name: "pstack_delegate", arguments: { role: "how-explorer", tasks: ["Inspect the caller."] } };
  const undefinedAlias = configError(() => select({ invocation: { model: "fast" }, roles: {} }));
  const rejected = errResult(`Subagent dispatch failed: pstack-how-explorer: ${undefinedAlias.message}`);
  assert.equal(guard.beforeTool("c-subagent", "r1", call), undefined);
  const first = guard.afterTool("c-subagent", "r1", call, rejected, true);
  assert.ok(textOf(first).includes(NON_RETRYABLE_HOST_TAG), "1st config rejection must carry the non-retryable tag");
  assert.equal(guard.beforeTool("c-subagent", "r1", call), undefined);
  const second = guard.afterTool("c-subagent", "r1", call, rejected, true);
  assert.match(textOf(second), /已连续 2 次命中不可重试宿主限制/u, "2nd rejection must trip the breaker");
  const blocked = guard.beforeTool("c-subagent", "r1", call);
  assert.ok(blocked?.block.includes(LOOP_GUARD_TAG), "3rd identical dispatch must be blocked before execution");

  // 提示文案被改写后（例如改为中文）仍能准确阻断重试，证明分类不依赖英文 UI 文案。
  const rewordingGuard = new DurableToolLoopGuard();
  const unreachableModel = configError(() => select({ invocation: { model: "native/gone" } }));
  const rewritten = errResult(`Subagent dispatch failed: ${new SubagentConfigError(unreachableModel.code,
    "子代理配置冲突：目标模型不可用（提示文案已改写）").message}`);
  assert.equal(rewordingGuard.beforeTool("c-rewrite", "r1", call), undefined);
  const firstRewrite = rewordingGuard.afterTool("c-rewrite", "r1", call, rewritten, true);
  assert.ok(textOf(firstRewrite).includes(NON_RETRYABLE_HOST_TAG), "rewritten wording must still be non-retryable");
  assert.equal(rewordingGuard.beforeTool("c-rewrite", "r1", call), undefined);
  const secondRewrite = rewordingGuard.afterTool("c-rewrite", "r1", call, rewritten, true);
  assert.match(textOf(secondRewrite), /已连续 2 次命中不可重试宿主限制/u, "rewritten wording must still trip the breaker");
  assert.ok(rewordingGuard.beforeTool("c-rewrite", "r1", call)?.block.includes(LOOP_GUARD_TAG),
    "rewritten wording must still block the 3rd retry");
}

function testIdenticalCallRepeatAndPollingAllowance(): void {
  const guard = new DurableToolLoopGuard();
  // Polling with changing output must NOT trip identical-call guard.
  for (let i = 0; i < 6; i++) {
    const call = { name: "terminal_exec", arguments: { action: "read", session_id: "s1" } };
    assert.equal(guard.beforeTool("c1", "r1", call), undefined);
    const after = guard.afterTool("c1", "r1", call, okResult(`progress line ${i}`), false);
    assert.equal(after, undefined);
  }

  // Identical success polling is allowed through 4 unchanged outputs; warns on 5th, blocks on 6th.
  const cA = { name: "bash", arguments: { command: "echo hi", cwd: "/tmp" } };
  const cB = { name: "bash", arguments: { cwd: "/tmp", command: "echo hi" } };
  assert.equal(guard.afterTool("c1", "r1", cA, okResult("hi"), false), undefined);
  assert.equal(guard.afterTool("c1", "r1", cB, okResult("hi"), false), undefined);
  assert.equal(guard.afterTool("c1", "r1", cA, okResult("hi"), false), undefined);
  assert.equal(guard.afterTool("c1", "r1", cB, okResult("hi"), false), undefined);
  const warn5 = guard.afterTool("c1", "r1", cA, okResult("hi"), false);
  assert.ok(textOf(warn5).includes(LOOP_GUARD_TAG), "5th identical no-progress call must warn");
  const block6 = guard.beforeTool("c1", "r1", cB);
  assert.ok(block6?.block.includes(LOOP_GUARD_TAG), "6th identical call must be blocked");

  // A changed output is progress and resets the success polling streak.
  const guard2 = new DurableToolLoopGuard();
  for (let i = 0; i < 4; i++) guard2.afterTool("c1", "r1", cA, okResult("hi"), false);
  assert.equal(guard2.afterTool("c1", "r1", cA, okResult("now done"), false), undefined);
  assert.equal(guard2.beforeTool("c1", "r1", cA), undefined, "progress resets the polling count");
}

function testSameErrorStreakWithTweakedArgsAndInterleavedReads(): void {
  const guard = new DurableToolLoopGuard();
  for (let i = 1; i <= 4; i++) {
    const call = { name: "pstack_workflow", arguments: { action: "advance", note: `v${i}` } };
    assert.equal(guard.beforeTool("c1", "r1", call), undefined);
    const out = guard.afterTool(
      "c1",
      "r1",
      call,
      errResult("Pass the current stage ID and its concrete outcome. req=12345678-1234-1234-1234-1234567890ab"),
      true,
    );
    if (i < 3) assert.equal(out, undefined);
    if (i === 3) assert.ok(textOf(out).includes(LOOP_GUARD_TAG), "3rd same-error failure must warn");
    if (i === 4) assert.match(textOf(out), /相同参数/u, "4th same-error failure must scope the breaker to this exact call");
    // Interleave an unrelated read tool: must NOT clear pstack_workflow's per-tool error streak.
    guard.afterTool("c1", "r1", { name: "read", arguments: { path: `f${i}.ts` } }, okResult(`content ${i}`), false);
  }
  assert.equal(guard.beforeTool("c1", "r1", { name: "pstack_workflow", arguments: { action: "advance", note: "v5" } }), undefined,
    "a new argument must still be allowed after 4 same-error failures");
  const blocked = guard.beforeTool("c1", "r1", { name: "pstack_workflow", arguments: { action: "advance", note: "v4" } });
  assert.ok(blocked?.block.includes(LOOP_GUARD_TAG), "the exact call that kept failing stays blocked");
  // Nested calls (e.g. inside codemode script) are not blocked.
  assert.equal(guard.beforeTool("c1", "r1", { name: "pstack_workflow", arguments: {}, parent: { taskId: 1 as TaskId, callId: "nested-1" } }), undefined);
}

function testGenericToolNotLockedAfterSameError(): void {
  const guard = new DurableToolLoopGuard();
  const error = errResult("error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.");
  for (let i = 1; i <= 4; i++) {
    const call = { name: "bash", arguments: { command: `pnpm test -- case-${i}` } };
    assert.equal(guard.beforeTool("c1", "r1", call), undefined, `bash attempt ${i} must run`);
    guard.afterTool("c1", "r1", call, error, true);
  }
  assert.equal(guard.beforeTool("c1", "r1", { name: "bash", arguments: { command: "pnpm test -- case-5" } }), undefined,
    "a different bash command must still run after 4 identical errors");
  assert.equal(guard.beforeTool("c1", "r1", { name: "edit", arguments: { path: "src/a.ts", old: "x", new: "y" } }), undefined,
    "other generic tools are unaffected");
  const replay = guard.beforeTool("c1", "r1", { name: "bash", arguments: { command: "pnpm test -- case-4" } });
  assert.ok(replay?.block.includes(LOOP_GUARD_TAG), "only the exact call that kept failing is blocked");
}

function testConsecutiveAllErrorRoundsCircuitBreaker(): void {
  const guard = new DurableToolLoopGuard();
  for (let round = 1; round <= 5; round++) {
    guard.recordRoundOutcome("c1", "r1", 2, 2);
    assert.equal(guard.beforeTool("c1", "r1", { name: `tool_${round}`, arguments: { round } }), undefined);
    assert.equal(guard.beforeRequestNotice("c1", "r1", round, 120), undefined);
  }
  // 6th consecutive all-error round trips the round-level breaker.
  guard.recordRoundOutcome("c1", "r1", 1, 1);
  const notice = guard.beforeRequestNotice("c1", "r1", 6, 120);
  assert.ok(notice?.includes(LOOP_GUARD_TAG), "6 consecutive all-error rounds must inject stop notice");
  const blocked = guard.beforeTool("c1", "r1", { name: "fresh_tool", arguments: { x: 1 } });
  assert.ok(blocked?.block.includes(LOOP_GUARD_TAG), "6 consecutive all-error rounds must block further tool calls");

  // A round with any success resets the counter.
  guard.recordRoundOutcome("c1", "r1", 2, 1);
  assert.equal(guard.beforeTool("c1", "r1", { name: "fresh_tool", arguments: { x: 2 } }), undefined);
}

function testTurnBudgetNoticeScaling(): void {
  assert.equal(turnBudgetNotice(0, 120), undefined);
  assert.equal(turnBudgetNotice(111, 120), undefined);
  assert.ok(turnBudgetNotice(112, 120)?.includes(TURN_BUDGET_TAG), "112/120 (remaining=8) soft notice");
  assert.equal(turnBudgetNotice(113, 120), undefined);
  assert.ok(turnBudgetNotice(117, 120)?.includes(TURN_BUDGET_TAG), "117/120 (remaining=3) urgent notice");
  assert.ok(turnBudgetNotice(119, 120)?.includes("最后一次生成机会"), "119/120 (remaining=1) final-turn notice");
  assert.equal(turnBudgetNotice(120, 120), undefined);

  // Smaller maxTurns (e.g. 30 for subagents, 5 for small runs)
  assert.ok(turnBudgetNotice(27, 30)?.includes(TURN_BUDGET_TAG));
  assert.ok(turnBudgetNotice(29, 30)?.includes("最后一次生成机会"));
  assert.equal(turnBudgetNotice(1, 3), undefined, "tiny maxTurns < 4 should not nag");
  assert.equal(normalizeToolErrorSignature("err 1796350180979 abcdef0123456789"), "err <epoch> <hex>");
}

/**
 * A → B → A → B：每次切换都会重置连续计数，但总调用次数照样烧穿轮次预算。
 * 滑动窗口按 callKey 在最近 10 次调用里数，命中后第一次只提示收尾，第二次直接 terminate。
 */
function testAlternationWindowAndHardBrake(): void {
  const guard = new DurableToolLoopGuard();
  const callA = { name: "alt_a", arguments: { q: "same" } };
  const callB = { name: "alt_b", arguments: { q: "same" } };
  const errA: ToolExecutionResult = { isError: true, output: [{ type: "text", text: "alt_a failed" }] };
  const errB: ToolExecutionResult = { isError: true, output: [{ type: "text", text: "alt_b failed" }] };
  const run = (call: typeof callA, result: ToolExecutionResult) => {
    assert.equal(guard.beforeTool("c1", "r1", call), undefined, `${call.name} still runs before the window trips`);
    guard.afterTool("c1", "r1", call, result, true);
  };
  run(callA, errA); run(callB, errB);
  run(callA, errA); run(callB, errB);
  run(callA, errA); run(callB, errB);
  const trippedA = guard.beforeTool("c1", "r1", callA);
  assert.ok(trippedA?.block.includes(LOOP_GUARD_TAG) && trippedA.block.includes("来回打转"),
    "alternating A/B must trip on the 3rd failure of one key inside the window");
  const firstBlocked: ToolExecutionResult = { isError: true, diagnostics: [{ severity: "error", code: "blocked", message: trippedA!.block }] };
  const firstAfter = guard.afterTool("c1", "r1", callA, firstBlocked, true);
  assert.equal(firstAfter?.control?.terminate, undefined, "the first block only asks for a text wrap-up");

  // 一次模型请求才是一轮：被拦后仍在同一轮里的调用不重复记账。
  guard.beforeRequestNotice("c1", "r1", 3, undefined);
  const trippedB = guard.beforeTool("c1", "r1", callB);
  assert.ok(trippedB?.block.includes(LOOP_GUARD_TAG), "the other half of the loop is blocked too");
  const secondBlocked: ToolExecutionResult = { isError: true, diagnostics: [{ severity: "error", code: "blocked", message: trippedB!.block }] };
  assert.equal(guard.afterTool("c1", "r1", callB, secondBlocked, true)?.control?.terminate, true,
    "ignoring the first block ends the run instead of burning the turn budget");
  // Every result of that round must ask to terminate, or Pi keeps the run alive.
  const lateSuccess: ToolExecutionResult = { output: [{ type: "text", text: "ok" }] };
  assert.equal(guard.afterTool("c1", "r1", { name: "other_tool", arguments: {} }, lateSuccess, false)?.control?.terminate, true,
    "once braked, the whole round terminates");

  // 正常探索不该被干预：10 次各不相同、有进展的调用零拦截。
  const normal = new DurableToolLoopGuard();
  for (let index = 0; index < 10; index += 1) {
    const call = { name: "read", arguments: { path: `file-${index}.ts` } };
    assert.equal(normal.beforeTool("c2", "r2", call), undefined, `normal exploration ${index} must not be blocked`);
    normal.afterTool("c2", "r2", call, { output: [{ type: "text", text: `content ${index}` }] }, false);
  }
  // 无变化轮询 5 次才拦：前 4 次零干预。
  const poll = new DurableToolLoopGuard();
  const pollCall = { name: "read", arguments: { path: "status.json" } };
  for (let index = 0; index < 4; index += 1) {
    assert.equal(poll.beforeTool("c3", "r3", pollCall), undefined, `poll ${index} must run`);
    poll.afterTool("c3", "r3", pollCall, { output: [{ type: "text", text: "same" }] }, false);
  }
  assert.ok(poll.beforeTool("c3", "r3", pollCall) === undefined, "the 5th identical poll still runs (consecutive warn handles it)");
}

async function testEndToEndRuntimeBudgetAndLoopGuard(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mybuddy-loop-guard-"));
  const model: Model<any> = {
    id: "loop-guard-test",
    provider: "fixture",
    api: "openai-completions",
    name: "Loop Guard Test",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    content,
    stopReason,
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });

  const observedNotices: string[] = [];
  const observedToolTexts: string[] = [];
  let genCount = 0;
  let scenario: "host_error_loop" | "turn_budget" | "alternation" | "steer" | "empty_error" = "host_error_loop";
  let steerRequested = false;
  let steerPlaced = false;
  let closingExecutions = 0;
  // 前景钩子观察到的收尾判定：验证 runtime 在记账之后把 skipContinuation 传给钩子。
  const responseControls: Array<{ skipContinuation: boolean; text: string }> = [];
  const foregroundHooks: NonNullable<DurableBotOptions["foregroundHooks"]> = {
    beforeTool: () => undefined,
    afterResponse: async (message, _api, _context, control) => {
      responseControls.push({
        skipContinuation: control?.skipContinuation === true,
        text: message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"),
      });
    },
    onYield: () => undefined,
  };

  const models: Models = Object.assign(createModels(), {
    getAuth: async () => undefined,
    getModel: () => model,
    streamSimple: (_m: Model<any>, context: PiContext) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        genCount += 1;
        const lastMsg = context.messages.at(-1);
        const sawMidRunInput = lastMsg?.role === "user" && typeof lastMsg.content === "string"
          && lastMsg.content.includes("期间发来了新消息");
        if (sawMidRunInput) steerPlaced = true;
        if (lastMsg?.role === "user" && typeof lastMsg.content === "string"
          && (lastMsg.content.includes(TURN_BUDGET_TAG) || lastMsg.content.includes(LOOP_GUARD_TAG))) {
          observedNotices.push(lastMsg.content);
        }
        for (const m of context.messages) {
          if (m.role === "toolResult") {
            const t = m.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map(c => c.text).join("\n");
            observedToolTexts.push(t);
          }
        }
        let msg: AssistantMessage;
        if (scenario === "empty_error" && genCount <= 3) {
          // provider 直接失败（真实事故里是 HTTP 503），和"模型回了 error"不是同一条路径。
          stream.push({ type: "error", reason: "error", error: {
            role: "assistant", content: [], api: "openai-completions", provider: model.provider, model: model.id,
            timestamp: Date.now(), stopReason: "error", errorMessage: "OpenKodo: HTTP 503 model_temporarily_unavailable",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          } as AssistantMessage });
          stream.end();
          return;
        }
        if (scenario === "empty_error") {
          msg = reply([{ type: "text", text: "stopped after empty errors" }], "stop");
        } else if (scenario === "host_error_loop") {
          if (genCount <= 3) {
            msg = reply([{ type: "toolCall", id: `call-${genCount}`, name: "broken_core_tool", arguments: { step: genCount } }], "toolUse");
          } else {
            msg = reply([{ type: "text", text: "stopped after loop guard" }], "stop");
          }
        } else if (scenario === "alternation") {
          // 同样的两次失败调用来回切换：不靠连续计数，只能靠窗口拦。
          msg = reply([{ type: "toolCall", id: `alt-${genCount}`, name: genCount % 2 === 1 ? "alt_a" : "alt_b", arguments: {} }], "toolUse");
        } else if (scenario === "turn_budget") {
          // Turn budget scenario with maxTurns=5: keep calling ok_tool until final-turn TURN_BUDGET notice arrives
          // (persisted inside the previous toolResult so prompt cache prefix stays unbroken).
          const lastText = lastMsg?.role === "toolResult"
            ? lastMsg.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map(c => c.text).join("\n")
            : lastMsg?.role === "user" && typeof lastMsg.content === "string" ? lastMsg.content : "";
          const sawFinal = lastText.includes("最后一次生成机会");
          if (sawFinal) {
            msg = reply([{ type: "text", text: "wrapped up cleanly on final turn" }], "stop");
          } else {
            msg = reply([{ type: "toolCall", id: `budget-${genCount}`, name: "ok_tool", arguments: { step: genCount } }], "toolUse");
          }
        } else {
          // 插话后：一次性并发吐两条调用，只有 1 条额度；看到拦截说明就收尾。
          const sawClosingBlock = context.messages.some(m => m.role === "toolResult"
            && m.content.some(c => c.type === "text" && c.text.includes("收尾调用额度")));
          if (sawClosingBlock) {
            msg = reply([{ type: "text", text: "stopped after the interrupt" }], "stop");
          } else if (steerPlaced) {
            msg = reply([
              { type: "toolCall", id: `par-a-${genCount}`, name: "ok_tool", arguments: { step: genCount } },
              { type: "toolCall", id: `par-b-${genCount}`, name: "ok_tool", arguments: { step: -genCount } },
            ], "toolUse");
          } else {
            msg = reply([{ type: "toolCall", id: `spin-${genCount}`, name: "ok_tool", arguments: { step: genCount } }], "toolUse");
          }
        }
        stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
        stream.end();
      });
      return stream;
    },
  });

  let brokenExecutions = 0;
  let runtime: DurableBotRuntime | undefined;
  try {
    runtime = await DurableBotRuntime.open({
      directory: dir,
      cwd: dir,
      storage: new MemoryStorage(),
      taskId: "test-loop-guard-task",
      models,
      model: { provider: model.provider, modelId: model.id },
      toolMode: "native",
      maxTurns: 5,
      instructions: () => "test instructions",
      onSnapshot: () => {},
      foregroundHooks,
      tools: [
        {
          name: "broken_core_tool",
          description: "throws deterministic core error",
          parameters: { type: "object", properties: { step: { type: "number" } } },
          execute: async () => {
            brokenExecutions += 1;
            return { isError: true, output: [{ type: "text", text: "此操作需要对应的 Core Work 领域接口" }] };
          },
        },
        {
          name: "ok_tool",
          description: "succeeds",
          parameters: { type: "object", properties: { step: { type: "number" } } },
          execute: async (args) => {
            if (scenario === "steer") {
              if (steerPlaced) closingExecutions += 1;
              else if (!steerRequested) {
                steerRequested = true;
                // 真实 steer：同一个 run 追加一条输入（runKey 不变），插话后应立刻进入收尾态。
                void runtime?.submit("停，别测了，先给结论", "req-mid-run-steer", "steer",
                  { text: "停，别测了，先给结论", displayText: "停，别测了，先给结论", attachments: [] });
                // 等 admission 落库再返回，steer 才会在本轮边界被放置（不阻塞工具、也不会死锁）。
                await new Promise(resolve => setTimeout(resolve, 25));
              }
            }
            return { output: [{ type: "text", text: `ok ${JSON.stringify(args)}` }] };
          },
        },
        {
          name: "alt_a",
          description: "fails the same way every time",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ isError: true, output: [{ type: "text", text: "alt_a failed" }] }),
        },
        {
          name: "alt_b",
          description: "fails the other half of the loop",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ isError: true, output: [{ type: "text", text: "alt_b failed" }] }),
        },
      ],
    });

    // Scenario 1: deterministic host error -> #1 tagged, #2 trips breaker, #3 blocked BEFORE execute().
    const sub1 = await runtime.submit("run broken tool", "req-host-err");
    const settled1 = await sub1.wait(ctx);
    assert.equal(settled1.status, "done");
    await runtime.conversation.waitForIdle(ctx);
    assert.equal(brokenExecutions, 2, "3rd call to broken_core_tool must be blocked in beforeTool without executing");
    assert.ok(observedToolTexts.some(t => t.includes(NON_RETRYABLE_HOST_TAG)), "model must see NON_RETRYABLE_HOST_TAG");
    assert.ok(observedToolTexts.some(t => t.includes(LOOP_GUARD_TAG)), "model must see LOOP_GUARD_TAG");
    assert.ok(responseControls.some(item => item.skipContinuation && item.text.includes("stopped after loop guard")),
      "a run whose guard tripped must tell foreground hooks to stop continuation");

    // Scenario 2: maxTurns=5 -> model receives TURN_BUDGET final-turn notice via persisted toolResult at turns=4 and finishes cleanly.
    scenario = "turn_budget";
    genCount = 0;
    observedNotices.length = 0;
    observedToolTexts.length = 0;
    responseControls.length = 0;
    const sub2 = await runtime.submit("do multi-step work", "req-turn-budget");
    const settled2 = await sub2.wait(ctx);
    assert.equal(settled2.status, "done", "run must finish cleanly via final-turn TURN_BUDGET notice instead of turn_limit");
    await runtime.conversation.waitForIdle(ctx);
    assert.ok(observedToolTexts.some(t => t.includes(TURN_BUDGET_TAG) && t.includes("最后一次生成机会")),
      "final-turn TURN_BUDGET notice must reach model inside persisted toolResult");
    assert.equal(observedNotices.some(n => n.includes(TURN_BUDGET_TAG)), false,
      "TURN_BUDGET notice must not be injected as an ephemeral user message in normal tool loops");
    // 账单必须真的落到持久化的答复上：模型改不掉，用户看得到。
    const budgetEntries = await runtime.conversation.entries({ order: "ascending" }, 2000, undefined, ctx);
    const answerTexts = budgetEntries.items.flatMap(entry => entry.model ?? [])
      .filter(entry => entry.role === "assistant")
      .flatMap(entry => entry.content)
      .filter(content => content.type === "text")
      .map(content => content.text);
    assert.ok(answerTexts.some(text => text.includes("本轮客观账单")),
      "the runtime must append its own ledger to the answer that ends at the budget boundary");
    assert.ok(responseControls.some(item => item.skipContinuation
      && item.text.includes("wrapped up cleanly on final turn") && item.text.includes("本轮客观账单")),
      "at the budget boundary the hook must see the already-appended ledger and skipContinuation=true");

    // Scenario 3: A → B → A → B 交替失败，必须在约 10 轮内被硬刹车，而不是烧到 maxTurns。
    scenario = "alternation";
    genCount = 0;
    observedNotices.length = 0;
    const sub3 = await runtime.submit("alternate two failing tools", "req-alternation");
    const settled3 = await sub3.wait(ctx);
    // control.terminate 按 Pi 语义结束本轮且不再请求模型：这一轮没有文本答复，结算为 unanswered。
    // 这正是硬刹车的取舍——宁可这一轮没有答复，也不要空转到轮次上限。
    assert.equal(settled3.status, "unanswered", "a terminated round settles without another model request");
    await runtime.conversation.waitForIdle(ctx);
    assert.ok(genCount <= 10, `alternation must stop within 10 generations（actual ${genCount}）`);

    // Scenario 4: 真实 steer 送进正在跑的同一个 run。这一条专门防集成层回归：
    // runKey 若随 run.inputs 漂移，守卫状态会被重建，插话额度永远不会生效（单测用固定 runKey 抓不到）。
    scenario = "steer";
    genCount = 0;
    observedNotices.length = 0;
    observedToolTexts.length = 0;
    responseControls.length = 0;
    steerRequested = false;
    steerPlaced = false;
    closingExecutions = 0;
    const sub4 = await runtime.submit("keep polling forever", "req-mid-run-steer-run");
    const settled4 = await sub4.wait(ctx);
    await runtime.conversation.waitForIdle(ctx);
    assert.ok(steerPlaced, "the steer must reach the running turn as a mid-run user input");
    assert.ok(observedNotices.some(n => n.includes("期间发来了新消息")), "the model must be told the person spoke");
    assert.equal(closingExecutions, 1, "a parallel round after the interrupt must not slip the whole round past the budget");
    assert.ok(observedToolTexts.some(t => t.includes("收尾调用额度")), "the block must reach the model as a tool result");
    assert.equal(settled4.status, "done", "the run must answer instead of burning the turn budget");
    assert.ok(responseControls.some(item => item.skipContinuation && item.text.includes("stopped after the interrupt")),
      "after a mid-run interrupt foreground hooks must not restart the run");

    // Scenario 5: 连续空错误生成必须被 afterResponse 计数并打断，而不是静默重试到轮次上限。
    scenario = "empty_error";
    genCount = 0;
    observedNotices.length = 0;
    responseControls.length = 0;
    const sub5 = await runtime.submit("provider keeps failing", "req-empty-error");
    const settled5 = await sub5.wait(ctx);
    await runtime.conversation.waitForIdle(ctx);
    assert.equal(settled5.status, "done", "the run must answer after the empty-error breaker");
    assert.ok(observedNotices.some(n => n.includes("生成失败")), "afterResponse must count empty error generations");
    assert.ok(genCount <= 5, `the breaker must cut the retry short（actual ${genCount}）`);
    assert.ok(responseControls.some(item => !item.skipContinuation && item.text.includes("stopped after empty errors")),
      "the ordinary answer after the empty-error breaker is not a skip-continuation turn");
  } finally {
    await runtime?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** installExtension() 重装扩展（Code Mode 预热、native 工具重建）不能重置本轮熔断状态。 */
async function testInstallExtensionKeepsLoopState(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mybuddy-loop-guard-install-"));
  let runtime: DurableBotRuntime | undefined;
  try {
    runtime = await DurableBotRuntime.open({
      directory: dir, cwd: dir, storage: new MemoryStorage(), taskId: "test-loop-guard-install",
      models: Object.assign(createModels(), { getAuth: async () => undefined, getModel: () => undefined }),
      model: undefined, toolMode: "native", instructions: () => "test", onSnapshot: () => {},
    });
    const guard = (runtime as unknown as { loopGuard: DurableToolLoopGuard }).loopGuard;
    const call = { name: "alt_a", arguments: { q: "same" } };
    for (let index = 0; index < 3; index += 1) {
      guard.beforeTool("c", "run", call);
      guard.afterTool("c", "run", call, { isError: true, output: [{ type: "text", text: "alt_a failed" }] }, true);
    }
    assert.ok(guard.beforeTool("c", "run", call)?.block.includes(LOOP_GUARD_TAG), "guard trips before the reinstall");
    (runtime as unknown as { installExtension(): void }).installExtension();
    assert.equal((runtime as unknown as { loopGuard: DurableToolLoopGuard }).loopGuard, guard,
      "installExtension must keep the same guard instance");
    assert.ok(guard.beforeTool("c", "run", call)?.block.includes(LOOP_GUARD_TAG), "the trip survives the reinstall");
  } finally {
    await runtime?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 人插话是唯一不需要"理解文本"的打转信号：只要同一 run 里的 user 消息数涨了，就说明模型已经不是
 * 唯一在推进这件事的人。额度用尽必须交还控制权，而不是继续跑到轮次上限。
 */
function testMidRunUserInputHandsControlBack(): void {
  const guard = new DurableToolLoopGuard();
  const call = (n: string) => ({ name: "bash", arguments: { command: `echo ${n}` } });

  // 本轮第一次请求建立基线：run 自带的输入不算插话。
  assert.equal(guard.beforeRequestNotice("c1", "r1", 1, undefined, 4), undefined);
  assert.equal(guard.beforeRequestNotice("c1", "r1", 2, undefined, 4), undefined);
  assert.equal(guard.midRunHandoffActive("c1", "r1"), false, "no closing mode before the person speaks");

  // 用户在工具执行中途插话（steer 往同一个 run 追加一条输入）：计数增长即触发，不解析文本。
  const notice = guard.beforeRequestNotice("c1", "r1", 3, undefined, 5);
  assert.ok(notice?.includes(LOOP_GUARD_TAG), "mid-run user input must inject a notice");
  assert.equal(guard.midRunHandoffActive("c1", "r1"), true, "the run must report its closing mode to onYield");

  // 插话后的那一轮一次性并发 3 个调用：第 1 个消耗额度，第 2、3 个被拦。
  const first = call("a");
  assert.equal(guard.beforeTool("c1", "r1", first), undefined, "the one closing call runs");
  assert.equal(guard.afterTool("c1", "r1", first, okResult("ok"), false), undefined);
  const blockedB = guard.beforeTool("c1", "r1", call("b"));
  const blockedC = guard.beforeTool("c1", "r1", call("c"));
  assert.ok(blockedB?.block.includes(LOOP_GUARD_TAG) && blockedC?.block.includes(LOOP_GUARD_TAG),
    "the closing budget must block the rest of the burst");
  const blockedResult = (block: string): ToolExecutionResult =>
    ({ isError: true, diagnostics: [{ severity: "error", code: "blocked", message: block }] });
  assert.equal(guard.afterTool("c1", "r1", call("b"), blockedResult(blockedB!.block), true)?.control?.terminate, undefined,
    "a burst is one block, so the model still gets its text wrap-up");
  assert.equal(guard.afterTool("c1", "r1", call("c"), blockedResult(blockedC!.block), true)?.control?.terminate, undefined,
    "3 parallel calls must not end the run before the model can answer");

  // 同一轮里用户又催第二句：额度不能被重置，否则每催一次就多送一次工具调用。
  const second = guard.beforeRequestNotice("c1", "r1", 4, undefined, 6);
  assert.ok(second?.includes(LOOP_GUARD_TAG), "a second message still reaches the model");
  const refused = guard.beforeTool("c1", "r1", call("d"));
  assert.ok(refused?.block.includes(LOOP_GUARD_TAG), "a second interrupt must not refill the closing budget");

  // 下一轮仍然无视拦截，才真的结束本轮。
  assert.equal(guard.afterTool("c1", "r1", call("d"), blockedResult(refused!.block), true)?.control?.terminate, true,
    "ignoring the block in the next round ends the run instead of letting it loop on");

  // 新一轮换代基线：上一轮插话的额度不带过去。
  assert.equal(guard.beforeRequestNotice("c1", "r2", 1, undefined, 6), undefined);
  assert.equal(guard.beforeTool("c1", "r2", call("next-run")), undefined);
}

/**
 * 交办方的 steer（Dots 委派追加的输入）同样让 run 变长，但那是交办方在下发新要求，不是人在旁边插话：
 * 套上 1 次收尾额度，改向就只剩一句「已收到」，活没干。
 */
function testCallerSteerKeepsWorking(): void {
  const guard = new DurableToolLoopGuard();
  const call = (n: string) => ({ name: "bash", arguments: { command: `echo ${n}` } });
  assert.equal(guard.beforeRequestNotice("c2", "r1", 1, undefined, 1), undefined);
  assert.equal(guard.beforeRequestNotice("c2", "r1", 2, undefined, 2, true), undefined,
    "caller steer must not open the closing budget");
  assert.equal(guard.midRunHandoffActive("c2", "r1"), false, "the worker keeps the whole turn");
  assert.equal(guard.beforeTool("c2", "r1", call("read")), undefined);
  assert.equal(guard.beforeTool("c2", "r1", call("write")), undefined);
  assert.equal(guard.beforeTool("c2", "r1", call("register")), undefined);

  // 同一轮里真的由人插话，收尾额度照常生效；交办方的输入不能把额度提前花掉。
  const notice = guard.beforeRequestNotice("c2", "r1", 3, undefined, 3);
  assert.ok(notice?.includes(LOOP_GUARD_TAG), "a real person interrupt still hands control back");
  assert.equal(guard.midRunHandoffActive("c2", "r1"), true);
}

/** 空错误生成（provider 503 之类）不执行工具，工具轮计数看不到它，只能按生成结果计数。 */
function testEmptyErrorGenerationBreaker(): void {
  const guard = new DurableToolLoopGuard();
  const emptyError = { stopReason: "error", content: [] as Array<{ type: string; text?: string }> };
  // 状态由一次真实请求建立；错误响应本身不得重建它。
  guard.beforeRequestNotice("c-err", "r1", 1, undefined, 1);
  assert.equal(guard.recordGenerationOutcome("c-err", "r1", emptyError), false);
  assert.equal(guard.recordGenerationOutcome("c-err", "r1", emptyError), false);
  assert.equal(guard.shouldSkipContinuation("c-err", "r1"), false, "two failures still allow a retry");
  assert.equal(guard.recordGenerationOutcome("c-err", "r1", emptyError), true, "the third empty failure trips the breaker");
  assert.equal(guard.shouldSkipContinuation("c-err", "r1"), true, "onYield must not restart a broken generation");
  assert.ok(guard.beforeTool("c-err", "r1", { name: "bash", arguments: { command: "echo hi" } })?.block.includes(LOOP_GUARD_TAG),
    "a tripped breaker blocks tool calls");
  assert.ok(guard.beforeRequestNotice("c-err", "r1", 4, undefined, 1)?.includes(LOOP_GUARD_TAG), "and tells the model to stop");

  // 任何有内容的回合清零空错误计数；但该 run 此前已被守卫拦截过一次（blockedAfterTripCount > 0），
  // 按收尾语义 onYield 仍须交还控制权，不能因为后续生成恢复正常就重新续跑。
  assert.equal(guard.recordGenerationOutcome("c-err", "r1", { stopReason: "stop", content: [{ type: "text", text: "ok" }] }), false);
  assert.equal(guard.shouldSkipContinuation("c-err", "r1"), true,
    "a run whose guard tripped must hand control back even after a healthy generation");

  // 从未被拦截过的 run：空错误清零后照常允许续跑。
  const healthy = new DurableToolLoopGuard();
  healthy.beforeRequestNotice("c-healthy", "r1", 1, undefined, 1);
  healthy.recordGenerationOutcome("c-healthy", "r1", emptyError);
  healthy.recordGenerationOutcome("c-healthy", "r1", emptyError);
  assert.equal(healthy.shouldSkipContinuation("c-healthy", "r1"), false, "two failures still allow a retry");
  healthy.recordGenerationOutcome("c-healthy", "r1", emptyError);
  assert.equal(healthy.shouldSkipContinuation("c-healthy", "r1"), true, "the third empty failure trips the breaker");
  healthy.recordGenerationOutcome("c-healthy", "r1", { stopReason: "stop", content: [{ type: "text", text: "ok" }] });
  assert.equal(healthy.shouldSkipContinuation("c-healthy", "r1"), false,
    "a healthy generation on a never-tripped run keeps continuation allowed");

  // 过期作用域不得清空正在跑的 run：否则恰好在这个钩子里丢掉插话额度。
  assert.equal(guard.recordGenerationOutcome("c-err", "another-run", emptyError), false);
  assert.equal(guard.beforeTool("c-err", "r1", { name: "bash", arguments: { command: "echo again" } }), undefined,
    "a stale scope must not reset the live run");
}

/** 除了插话与空错误，熔断、已拦截、预算边界同样要求 onYield 交还控制权。 */
function testSkipContinuationCoversGuardTerminalStates(): void {
  // 状态不存在或 runKey 不匹配：不得跳过续跑。
  const fresh = new DurableToolLoopGuard();
  assert.equal(fresh.shouldSkipContinuation("missing", "r1"), false);

  // 正常进行中的 run 不跳过。
  const normal = new DurableToolLoopGuard();
  normal.beforeRequestNotice("c-normal", "r1", 1, undefined, 1);
  assert.equal(normal.shouldSkipContinuation("c-normal", "r1"), false);
  assert.equal(normal.shouldSkipContinuation("c-normal", "stale-run"), false, "a stale scope must not see the live run");

  // 轮次预算边界：最后一轮答复已带客观账单，钩子不得再续跑把它覆写掉。
  const budget = new DurableToolLoopGuard();
  assert.ok(budget.beforeRequestNotice("c-budget", "r1", 4, 5, 1)?.includes(TURN_BUDGET_TAG));
  assert.equal(budget.shouldSkipContinuation("c-budget", "r1"), true, "the budget boundary must stop continuation");

  // 连续全部工具调用失败：熔断后模型只剩一次收尾答复，不得被重新推回循环。
  const errors = new DurableToolLoopGuard();
  for (let round = 1; round <= 5; round += 1) {
    errors.recordRoundOutcome("c-errors", "r1", 1, 1);
    assert.equal(errors.shouldSkipContinuation("c-errors", "r1"), false, `round ${round} is still below the breaker limit`);
  }
  errors.recordRoundOutcome("c-errors", "r1", 1, 1);
  assert.equal(errors.shouldSkipContinuation("c-errors", "r1"), true, "consecutive all-error rounds must stop continuation");

  // 守卫已拦截过调用（首次 trip）：模型这次纯文本收尾就是本轮答复，不得续跑。
  const blocked = new DurableToolLoopGuard();
  blocked.beforeRequestNotice("c-blocked", "r1", 1, undefined, 1);
  const hostError = "memory_create 失败：Core 模式下请使用异步助手记忆作用域查询";
  const firstCall = { name: "memory_create", arguments: { title: "a" } };
  const secondCall = { name: "memory_create", arguments: { title: "b" } };
  blocked.beforeTool("c-blocked", "r1", firstCall);
  blocked.afterTool("c-blocked", "r1", firstCall, errResult(hostError), true);
  assert.equal(blocked.shouldSkipContinuation("c-blocked", "r1"), false, "a single host error has not blocked the tool yet");
  blocked.beforeTool("c-blocked", "r1", secondCall);
  blocked.afterTool("c-blocked", "r1", secondCall, errResult(hostError), true);
  assert.equal(blocked.shouldSkipContinuation("c-blocked", "r1"), false,
    "tagging the tool as non-retryable is not a trip yet");
  const trip = blocked.beforeTool("c-blocked", "r1", { name: "memory_create", arguments: { title: "c" } });
  assert.ok(trip?.block.includes(LOOP_GUARD_TAG));
  assert.equal(blocked.shouldSkipContinuation("c-blocked", "r1"), true, "after the guard tripped, onYield must hand control back");

  // 新 run 不继承上一轮的收尾状态。
  assert.equal(blocked.shouldSkipContinuation("c-blocked", "r2"), false);
}

function pstackAnswer(text: string): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "fixture",
    model: "fixture",
    timestamp: 1,
    content: [{ type: "text", text }],
    stopReason: "stop",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function pstackAfterResponseFixture(options: {
  run?: Record<string, unknown>;
  transcript?: Array<{ kind: string; model: Array<{ role: "user"; content: string }> }>;
} = {}) {
  const run = {
    task: "pstack-task", run: 1, first: 1, inputs: [1], revision: 1, playbook: "feature", config: "{}",
    phase: "running", stage: 0, block: "", notes: [], operations: [], verification: null, delegates: [],
    ...options.run,
  };
  const api = {
    conversationId: "pstack-conversation",
    taskId: 1 as TaskId,
    snapshot: async (doc: unknown) => doc === LiveDoc
      ? { run: { taskId: 1 as TaskId, inputs: [1], turns: 1, first: 1 } }
      : { run },
    entries: async () => ({ items: options.transcript ?? [], next: undefined }),
  } as unknown as HookApi;
  const hooks = createPstackWorkflowHooks({
    taskId: "pstack-task", cwd: tmpdir(), active: () => true, settings: () => normalizePstackSettings({}),
  });
  return { hooks, api };
}

/**
 * 循环守卫判定本轮收尾时，pstack 钩子必须保留模型正文与 stopReason，只追加非破坏性提示；
 * 普通路径仍保持既有“正在继续”/unfinished 语义，blocked 分支照旧。
 */
async function testPstackAfterResponseRespectsSkipContinuation(): Promise<void> {
  const nudges = [0, 1].map(index => ({
    kind: "pi.user",
    model: [{ role: "user" as const, content: `[MyBuddy pstack 1] nudge ${index}` }],
  }));

  // 跳过续跑 + continue 门：保留正文与 stopReason，只追加提示。
  {
    const { hooks, api } = pstackAfterResponseFixture();
    const answer = pstackAnswer("模型原始答复");
    // 运行时在钩子之前追加的客观账单必须原样保留，提示只能排在其后。
    answer.content.push({ type: "text", text: "本轮客观账单：耗时约 1.0 分钟 / 1 轮" });
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: true });
    assert.equal(answer.content.length, 3, "original content and ledger kept, one status hint appended");
    assert.deepEqual(answer.content[0], { type: "text", text: "模型原始答复" });
    assert.deepEqual(answer.content[1], { type: "text", text: "本轮客观账单：耗时约 1.0 分钟 / 1 轮" });
    const hint = answer.content[2];
    assert.ok(hint.type === "text" && hint.text.includes("[pstack]") && hint.text.includes("未继续自动续跑"));
    assert.equal(answer.stopReason, "stop", "the skipped turn keeps the model's stopReason");
    assert.equal(answer.errorMessage, undefined);
  }

  // 未跳过续跑 + continue 门：保持既有“正在继续”改写，由 onYield 发起续跑。
  {
    const { hooks, api } = pstackAfterResponseFixture();
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: false });
    assert.equal(answer.content.length, 1);
    assert.ok(answer.content[0].type === "text" && answer.content[0].text.includes("正在继续"));
    assert.equal(answer.stopReason, "stop");
  }

  // 2 次 nudge 后仍未完成 + 跳过续跑：保留正文，不改 stopReason / errorMessage。
  {
    const { hooks, api } = pstackAfterResponseFixture({ transcript: nudges });
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: true });
    assert.equal(answer.content.length, 2);
    assert.deepEqual(answer.content[0], { type: "text", text: "模型原始答复" });
    const hint = answer.content[1];
    assert.ok(hint.type === "text" && hint.text.includes("[pstack]") && hint.text.includes("未继续自动续跑"));
    assert.equal(answer.stopReason, "stop");
    assert.equal(answer.errorMessage, undefined);
  }

  // 2 次 nudge 后仍未完成 + 正常路径：保留正文、追加明确提示，仍以 aborted 标记未完成。
  {
    const { hooks, api } = pstackAfterResponseFixture({ transcript: nudges });
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: false });
    assert.equal(answer.content.length, 2);
    assert.deepEqual(answer.content[0], { type: "text", text: "模型原始答复" });
    const notice = answer.content[1];
    assert.ok(notice.type === "text" && notice.text.includes("尚未通过完成检查"));
    assert.equal(answer.stopReason, "aborted");
    assert.ok(answer.errorMessage?.includes("尚未通过完成检查"));
  }

  // blocked 分支照旧整段替换为阻碍报告。
  {
    const { hooks, api } = pstackAfterResponseFixture({ run: { phase: "blocked", block: "等待用户选择仓库" } });
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: true });
    assert.equal(answer.content.length, 1);
    assert.ok(answer.content[0].type === "text" && answer.content[0].text.includes("等待用户选择仓库"));
  }
}

/** 撞到轮次上限时，客观账单由运行时追加，不依赖模型转述。 */
function testBudgetBoundaryLedgerIsRuntimeAuthored(): void {
  const guard = new DurableToolLoopGuard();
  guard.beforeRequestNotice("c-led", "r1", 1, 36, 1);
  const sed = { name: "bash", arguments: { command: "sed -i 's/a/b/' src/tray.ts" } };
  guard.beforeTool("c-led", "r1", sed);
  guard.afterTool("c-led", "r1", sed, okResult("ok"), false);
  const edit = { name: "edit", arguments: { path: "src/io.ts" } };
  guard.beforeTool("c-led", "r1", edit);
  guard.afterTool("c-led", "r1", edit, okResult("ok"), false);

  // 没到预算边界：普通答复不加账单。
  const early = { stopReason: "stop", content: [{ type: "text", text: "done" }] };
  assert.equal(guard.appendBudgetLedger("c-led", "r1", early), false);
  assert.equal(early.content.length, 1);

  // 最后一次生成机会：账单追加在模型正文之后。
  assert.ok(guard.beforeRequestNotice("c-led", "r1", 35, 36, 1)?.includes(TURN_BUDGET_TAG));
  const finalMessage = { stopReason: "stop", content: [{ type: "text", text: "快完成了" }] };
  assert.equal(guard.appendBudgetLedger("c-led", "r1", finalMessage), true);
  assert.equal(finalMessage.content.length, 2, "the runtime appends its own block after the answer");
  const ledger = finalMessage.content[1].text ?? "";
  assert.ok(ledger.includes("本轮客观账单"));
  assert.ok(ledger.includes("/ 35 轮"), "the ledger reports the turn count the runtime saw");
  assert.ok(ledger.includes("bash×1") && ledger.includes("edit×1"), "the ledger reports real tool counts");
  assert.ok(ledger.includes("src/tray.ts") && ledger.includes("src/io.ts"), "shell writes count as modified files");
  assert.equal(guard.appendBudgetLedger("c-led", "r1", finalMessage), false, "appending is idempotent");
}

/** 对外发布动作必须由人在这一轮里再开口一次，否则模型会把小改动自己升级成发版流水线。 */
function testOutwardPublishNeedsAFreshUserMessage(): void {
  const guard = new DurableToolLoopGuard();
  const push = { name: "bash", arguments: { command: "git push origin main" } };
  guard.beforeRequestNotice("c-pub", "r1", 3, undefined, 1);
  const blocked = guard.beforeTool("c-pub", "r1", push);
  assert.ok(blocked?.block.includes(LOOP_GUARD_TAG), "pushing before the person spoke is blocked");
  assert.ok(blocked?.block.includes("git push"), "the block names the refused action");
  assert.ok(guard.beforeTool("c-pub", "r1", { name: "bash", arguments: { command: "git tag -a v0.3.0 -m x" } })?.block.includes("git tag"));
  assert.ok(guard.beforeTool("c-pub", "r1", { name: "bash", arguments: { command: "gh release create v0.3.0" } })?.block.includes("gh release"));
  // 只读用法与普通命令不受影响。
  assert.equal(guard.beforeTool("c-pub", "r1", { name: "bash", arguments: { command: "git status --short" } }), undefined);
  assert.equal(guard.beforeTool("c-pub", "r1", { name: "bash", arguments: { command: "git tag -l" } }), undefined);
  assert.equal(guard.beforeTool("c-pub", "r1", { name: "bash", arguments: { command: "git push --dry-run" } }), undefined);

  // 用户在这一轮里说了一句话，才放行——而且这条确认不占用收尾额度。
  guard.beforeRequestNotice("c-pub", "r1", 4, undefined, 2);
  assert.equal(guard.beforeTool("c-pub", "r1", push), undefined, "a fresh user message unlocks it");
  assert.equal(guard.beforeTool("c-pub", "r1", { name: "bash", arguments: { command: "git push origin v0.3.0" } }), undefined,
    "the rest of the confirmed publish sequence is not capped by the closing budget");
  // 非发布类工作仍然受收尾额度约束：1 次后继续被拦。
  assert.equal(guard.beforeTool("c-pub", "r1", { name: "bash", arguments: { command: "cmd /c build.cmd" } }), undefined);
  assert.ok(guard.beforeTool("c-pub", "r1", { name: "bash", arguments: { command: "ls dist" } })?.block.includes(LOOP_GUARD_TAG),
    "ordinary work stays inside the closing budget");
}

/** 调用成本必须在预算耗尽前可见，且随 toolResult 持久落盘，不得走临时 user 消息打断前缀缓存。 */
function testProgressCounterCadence(): void {
  const guard = new DurableToolLoopGuard();
  const call = (name: string) => ({ name: "bash", arguments: { command: `echo ${name}` } });
  for (let turn = 1; turn <= 9; turn += 1) {
    assert.equal(guard.beforeRequestNotice("c-prog", "r1", turn, 36, 1), undefined, `turn ${turn} must stay quiet`);
  }
  for (const name of ["a", "b"]) {
    guard.beforeTool("c-prog", "r1", call(name));
    const res = guard.afterTool("c-prog", "r1", call(name), okResult("ok"), false);
    assert.equal(res, undefined, "non-cadence turns do not attach progress note");
  }
  // 第 10 轮 beforeRequestNotice 不得吐临时 PROGRESS_TAG（否则第 11 轮消失导致 prefix=false）。
  assert.equal(guard.beforeRequestNotice("c-prog", "r1", 10, 36, 1), undefined,
    "beforeRequestNotice must stay prefix-stable and not inject ephemeral progress user message");
  guard.beforeTool("c-prog", "r1", call("c"));
  const tenth = guard.afterTool("c-prog", "r1", call("c"), okResult("ok"), false);
  const note = tenth?.output?.map(b => b.type === "text" ? b.text : "").join("\n");
  assert.ok(note?.includes(PROGRESS_TAG), "the 10th turn attaches progress report to committed tool result");
  assert.ok(note?.includes("第 10/36 轮"), "the report names the budget position");
  assert.ok(note?.includes("工具调用 3 次") && note?.includes("bash×3"), "the report counts tool calls");
  assert.ok(note?.includes("已改文件 0 个"));
  // 同轮并行第二个工具或重试不得重复写第二份计数。
  guard.beforeTool("c-prog", "r1", call("d"));
  const tenthSecond = guard.afterTool("c-prog", "r1", call("d"), okResult("ok"), false);
  assert.equal(tenthSecond, undefined, "one turn reports progress once");
  // DOTS / gateway 任务没有轮次上限，也要看得到成本。
  assert.equal(guard.beforeRequestNotice("c-prog", "r1", 20, undefined, 1), undefined);
  guard.beforeTool("c-prog", "r1", call("e"));
  const twentieth = guard.afterTool("c-prog", "r1", call("e"), okResult("ok"), false);
  const note20 = twentieth?.output?.map(b => b.type === "text" ? b.text : "").join("\n");
  assert.ok(note20?.includes("无轮次上限"));
}

async function main(): Promise<void> {
  testDeterministicHostErrorClassificationAndFastBreak();
  console.log("PASS testDeterministicHostErrorClassificationAndFastBreak");
  testSubagentModelConfigurationErrorsAreNonRetryable();
  console.log("PASS testSubagentModelConfigurationErrorsAreNonRetryable");
  testIdenticalCallRepeatAndPollingAllowance();
  console.log("PASS testIdenticalCallRepeatAndPollingAllowance");
  testSameErrorStreakWithTweakedArgsAndInterleavedReads();
  console.log("PASS testSameErrorStreakWithTweakedArgsAndInterleavedReads");
  testGenericToolNotLockedAfterSameError();
  console.log("PASS testGenericToolNotLockedAfterSameError");
  testConsecutiveAllErrorRoundsCircuitBreaker();
  console.log("PASS testConsecutiveAllErrorRoundsCircuitBreaker");
  testTurnBudgetNoticeScaling();
  console.log("PASS testTurnBudgetNoticeScaling");
  testMidRunUserInputHandsControlBack();
  console.log("PASS testMidRunUserInputHandsControlBack");
  testCallerSteerKeepsWorking();
  console.log("PASS testCallerSteerKeepsWorking");
  testEmptyErrorGenerationBreaker();
  console.log("PASS testEmptyErrorGenerationBreaker");
  testSkipContinuationCoversGuardTerminalStates();
  console.log("PASS testSkipContinuationCoversGuardTerminalStates");
  testBudgetBoundaryLedgerIsRuntimeAuthored();
  console.log("PASS testBudgetBoundaryLedgerIsRuntimeAuthored");
  testOutwardPublishNeedsAFreshUserMessage();
  console.log("PASS testOutwardPublishNeedsAFreshUserMessage");
  testProgressCounterCadence();
  console.log("PASS testProgressCounterCadence");
  testAlternationWindowAndHardBrake();
  console.log("PASS testAlternationWindowAndHardBrake");
  await testEndToEndRuntimeBudgetAndLoopGuard();
  console.log("PASS testEndToEndRuntimeBudgetAndLoopGuard");
  await testInstallExtensionKeepsLoopState();
  console.log("PASS testInstallExtensionKeepsLoopState");
  await testPstackAfterResponseRespectsSkipContinuation();
  console.log("PASS testPstackAfterResponseRespectsSkipContinuation");
  console.log("[durable-loop-guard] 18 behavior groups passed");
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
