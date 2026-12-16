import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { LiveDoc, type HookApi, type TaskId, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  DurableToolLoopGuard,
  LOOP_GUARD_TAG,
  NON_RETRYABLE_HOST_TAG,
  classifyNonRetryableHostError,
  normalizeToolErrorSignature,
} from "../src/main/agent/durable/DurableLoopGuard";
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
  return (result?.output ?? []).flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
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
  assert.equal(guard.beforeTool("c1", "r2", call1), undefined, "a new run resets the guard");
}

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
  for (const code of ["SUBAGENT_MODEL_UNAVAILABLE", "SUBAGENT_MODEL_BLOCKED"] as const) {
    const localized = new SubagentConfigError(code, "子代理配置有误：这是改写后的中文提示，不含任何英文设置路径或配置文案。");
    assert.ok(classifyNonRetryableHostError(localized.message), `${code} must classify after wording changes`);
    assert.equal(subagentConfigErrorCodeFromText(localized.message), code);
  }
  assert.equal(classifyNonRetryableHostError("[NON_RETRYABLE_SUBAGENT_CONFIG:NOT_A_REAL_CODE] 文案"), undefined);
  assert.equal(classifyNonRetryableHostError("ENOENT: no such file or directory"), undefined);
  assert.equal(classifyNonRetryableHostError("Subagent dispatch timed out"), undefined);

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
  assert.ok(guard.beforeTool("c-subagent", "r1", call)?.block.includes(LOOP_GUARD_TAG), "3rd identical dispatch must be blocked before execution");
}

function testRepeatedFailedCallIsBlocked(): void {
  const guard = new DurableToolLoopGuard();
  const call = { name: "broken_tool", arguments: { path: "same.ts" } };
  assert.equal(guard.beforeTool("c1", "r1", call), undefined);
  for (let i = 1; i <= 3; i += 1) {
    const after = guard.afterTool("c1", "r1", call, errResult("same failure"), true);
    if (i === 1) assert.equal(after, undefined);
    if (i === 3) assert.ok(textOf(after).includes(LOOP_GUARD_TAG), "3rd identical failure must warn");
    if (i < 3) assert.equal(guard.beforeTool("c1", "r1", call), undefined);
  }
  const blocked = guard.beforeTool("c1", "r1", call);
  assert.ok(blocked?.block.includes(LOOP_GUARD_TAG), "the 4th identical failing call must be blocked");
  assert.equal(guard.beforeTool("c1", "r1", { name: "broken_tool", arguments: { path: "other.ts" } }), undefined,
    "a new argument is a new attempt");
}

function testSameErrorStreakWithTweakedArgsAndInterleavedReads(): void {
  const guard = new DurableToolLoopGuard();
  for (let i = 1; i <= 4; i += 1) {
    const call = { name: "pstack_workflow", arguments: { action: "advance", note: `v${i}` } };
    assert.equal(guard.beforeTool("c1", "r1", call), undefined);
    const out = guard.afterTool("c1", "r1", call,
      errResult("Pass the current stage ID and its concrete outcome. req=12345678-1234-1234-1234-1234567890ab"), true);
    if (i < 3) assert.equal(out, undefined);
    if (i === 3) assert.ok(textOf(out).includes(LOOP_GUARD_TAG), "3rd same-error failure must warn");
    if (i === 4) assert.match(textOf(out), /相同参数/u, "4th same-error failure must scope the breaker to this exact call");
    guard.afterTool("c1", "r1", { name: "read", arguments: { path: `f${i}.ts` } }, okResult(`content ${i}`), false);
  }
  assert.equal(guard.beforeTool("c1", "r1", { name: "pstack_workflow", arguments: { action: "advance", note: "v5" } }), undefined);
  const blocked = guard.beforeTool("c1", "r1", { name: "pstack_workflow", arguments: { action: "advance", note: "v4" } });
  assert.ok(blocked?.block.includes(LOOP_GUARD_TAG), "the exact call that kept failing stays blocked");
  assert.equal(guard.beforeTool("c1", "r1", { name: "pstack_workflow", arguments: {}, parent: { taskId: 1 as TaskId, callId: "nested-1" } }), undefined);
}

function testGenericToolNotLockedAfterSameError(): void {
  const guard = new DurableToolLoopGuard();
  const error = errResult("error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.");
  for (let i = 1; i <= 4; i += 1) {
    const call = { name: "bash", arguments: { command: `pnpm test -- case-${i}` } };
    assert.equal(guard.beforeTool("c1", "r1", call), undefined, `bash attempt ${i} must run`);
    guard.afterTool("c1", "r1", call, error, true);
  }
  assert.equal(guard.beforeTool("c1", "r1", { name: "bash", arguments: { command: "pnpm test -- case-5" } }), undefined,
    "a different bash command must still run after 4 identical errors");
  assert.equal(guard.beforeTool("c1", "r1", { name: "edit", arguments: { path: "src/a.ts", old: "x", new: "y" } }), undefined,
    "other generic tools are unaffected");
  assert.ok(guard.beforeTool("c1", "r1", { name: "bash", arguments: { command: "pnpm test -- case-4" } })?.block.includes(LOOP_GUARD_TAG),
    "only the exact call that kept failing is blocked");
}

function testLoopGuardErrorSignatureNormalization(): void {
  assert.equal(normalizeToolErrorSignature("failed 123e4567-e89b-12d3-a456-426614174000 at 2026-12-17T00:00:00Z"),
    "failed <uuid> at <ts>");
}

function pstackAnswer(text: string): AssistantMessage {
  return { role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1,
    content: [{ type: "text", text }], stopReason: "stop",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

function pstackAfterResponseFixture(options: { run?: Record<string, unknown>;
  transcript?: Array<{ kind: string; model: Array<{ role: "user"; content: string }> }> } = {}) {
  const run = { task: "pstack-task", run: 1, first: 1, inputs: [1], revision: 1, playbook: "feature", config: "{}",
    phase: "running", stage: 0, block: "", notes: [], operations: [], verification: null, delegates: [], ...options.run };
  const api = { conversationId: "pstack-conversation", taskId: 1 as TaskId,
    snapshot: async (doc: unknown) => doc === LiveDoc
      ? { run: { taskId: 1 as TaskId, inputs: [1], turns: 1, first: 1 } } : { run },
    entries: async () => ({ items: options.transcript ?? [], next: undefined }) } as unknown as HookApi;
  const hooks = createPstackWorkflowHooks({ taskId: "pstack-task", cwd: tmpdir(), active: () => true,
    settings: () => normalizePstackSettings({}) });
  return { hooks, api };
}

async function testPstackAfterResponseRespectsSkipContinuation(): Promise<void> {
  const nudges = [0, 1].map(index => ({ kind: "pi.user", model: [{ role: "user" as const, content: `[MyBuddy pstack 1] nudge ${index}` }] }));
  {
    const { hooks, api } = pstackAfterResponseFixture();
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: true });
    assert.equal(answer.content.length, 2, "original content kept, one status hint appended");
    assert.deepEqual(answer.content[0], { type: "text", text: "模型原始答复" });
    const hint = answer.content[1];
    assert.ok(hint.type === "text" && hint.text.includes("[pstack]") && hint.text.includes("未继续自动续跑"));
    assert.equal(answer.stopReason, "stop", "the skipped turn keeps the model's stopReason");
    assert.equal(answer.errorMessage, undefined);
  }
  {
    const { hooks, api } = pstackAfterResponseFixture();
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: false });
    assert.equal(answer.content.length, 1);
    assert.ok(answer.content[0].type === "text" && answer.content[0].text.includes("正在继续"));
    assert.equal(answer.stopReason, "stop");
  }
  {
    const { hooks, api } = pstackAfterResponseFixture({ transcript: nudges });
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: true });
    assert.equal(answer.content.length, 2);
    const hint = answer.content[1];
    assert.ok(hint.type === "text" && hint.text.includes("[pstack]") && hint.text.includes("未继续自动续跑"));
    assert.equal(answer.stopReason, "stop");
    assert.equal(answer.errorMessage, undefined);
  }
  {
    const { hooks, api } = pstackAfterResponseFixture({ transcript: nudges });
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: false });
    assert.equal(answer.content.length, 2);
    const notice = answer.content[1];
    assert.ok(notice.type === "text" && notice.text.includes("尚未通过完成检查"));
    assert.equal(answer.stopReason, "aborted");
    assert.ok(answer.errorMessage?.includes("尚未通过完成检查"));
  }
  {
    const { hooks, api } = pstackAfterResponseFixture({ run: { phase: "blocked", block: "等待用户选择仓库" } });
    const answer = pstackAnswer("模型原始答复");
    await hooks.afterResponse(answer, api, ctx, { skipContinuation: true });
    assert.equal(answer.content.length, 1);
    assert.ok(answer.content[0].type === "text" && answer.content[0].text.includes("等待用户选择仓库"));
  }
}

async function main(): Promise<void> {
  testDeterministicHostErrorClassificationAndFastBreak();
  testSubagentModelConfigurationErrorsAreNonRetryable();
  testRepeatedFailedCallIsBlocked();
  testSameErrorStreakWithTweakedArgsAndInterleavedReads();
  testGenericToolNotLockedAfterSameError();
  testLoopGuardErrorSignatureNormalization();
  await testPstackAfterResponseRespectsSkipContinuation();
  console.log("durable loop guard tests: ok");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
