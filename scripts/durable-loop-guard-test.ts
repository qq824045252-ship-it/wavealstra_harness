import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { createModels, type AssistantMessage, type Context as PiContext, type Model, type Models } from "@earendil-works/pi-ai";
import { MemoryStorage, type TaskId, type ToolExecutionResult } from "@earendil-works/pi-durable";
import {
  DurableToolLoopGuard,
  LOOP_GUARD_TAG,
  NON_RETRYABLE_HOST_TAG,
  TURN_BUDGET_TAG,
  classifyNonRetryableHostError,
  normalizeToolErrorSignature,
  turnBudgetNotice,
} from "../src/main/agent/durable/DurableLoopGuard";
import { DurableBotRuntime } from "../src/main/agent/durable/DurableBotRuntime";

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
  let scenario: "host_error_loop" | "turn_budget" = "host_error_loop";

  const models: Models = Object.assign(createModels(), {
    getAuth: async () => undefined,
    getModel: () => model,
    streamSimple: (_m: Model<any>, context: PiContext) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        genCount += 1;
        const lastMsg = context.messages.at(-1);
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
        if (scenario === "host_error_loop") {
          if (genCount <= 3) {
            msg = reply([{ type: "toolCall", id: `call-${genCount}`, name: "broken_core_tool", arguments: { step: genCount } }], "toolUse");
          } else {
            msg = reply([{ type: "text", text: "stopped after loop guard" }], "stop");
          }
        } else {
          // Turn budget scenario with maxTurns=5: keep calling ok_tool until final-turn TURN_BUDGET notice arrives.
          const sawFinal = lastMsg?.role === "user" && typeof lastMsg.content === "string" && lastMsg.content.includes("最后一次生成机会");
          if (sawFinal) {
            msg = reply([{ type: "text", text: "wrapped up cleanly on final turn" }], "stop");
          } else {
            msg = reply([{ type: "toolCall", id: `budget-${genCount}`, name: "ok_tool", arguments: { step: genCount } }], "toolUse");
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
          execute: async (args) => ({ output: [{ type: "text", text: `ok ${JSON.stringify(args)}` }] }),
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

    // Scenario 2: maxTurns=5 -> model receives TURN_BUDGET final-turn notice at turns=4 and finishes cleanly instead of hitting turn_limit.
    scenario = "turn_budget";
    genCount = 0;
    observedNotices.length = 0;
    const sub2 = await runtime.submit("do multi-step work", "req-turn-budget");
    const settled2 = await sub2.wait(ctx);
    assert.equal(settled2.status, "done", "run must finish cleanly via final-turn TURN_BUDGET notice instead of turn_limit");
    await runtime.conversation.waitForIdle(ctx);
    assert.ok(observedNotices.some(n => n.includes(TURN_BUDGET_TAG) && n.includes("最后一次生成机会")), "final-turn TURN_BUDGET notice must reach model");
  } finally {
    await runtime?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  testDeterministicHostErrorClassificationAndFastBreak();
  console.log("PASS testDeterministicHostErrorClassificationAndFastBreak");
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
  await testEndToEndRuntimeBudgetAndLoopGuard();
  console.log("PASS testEndToEndRuntimeBudgetAndLoopGuard");
  console.log("[durable-loop-guard] 7 behavior groups passed");
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
