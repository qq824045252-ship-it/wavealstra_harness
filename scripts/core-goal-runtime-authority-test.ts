import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Model, Models } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { MemoryStorage, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { DurableBotRuntime, type DurableBotOptions } from "../src/main/agent/durable/DurableBotRuntime";
import { SUMMARY_MARKER } from "../src/main/agent/durable/context/DurableContextManager";
import { NATIVE_FILE_INTENT_MEMO } from "../src/main/agent/durable/DurableEffectRecovery";
import { TOOL_NOT_STARTED_MEMO } from "../src/main/agent/durable/DurableToolOutcome";
import { CoreGoalContinuationRevokedError } from "../src/main/agent/work/CoreGoalContinuationDriver";

const root = await mkdtemp(join(tmpdir(), "mybuddy-goal-authority-"));
const taskId = "fixture-task";
const marker = { taskId, workId: "fixture-work", intentRevision: 2, ownerEpoch: 3, attempt: 1, attemptSerial: 7,
  claimOperationId: "fixture-claim", hostGeneration: "original-host", storeId: "fixture-store" };
const requestId = "goal-continuation:fixture-work:2:7";
const model = { id: "fixture", name: "fixture", provider: "fixture", api: "openai-completions", reasoning: false, input: ["text"],
  contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<"openai-completions">;
const ref = { provider: model.provider, modelId: model.id };
const text = (value: string) => [{ type: "text" as const, text: value }];
const metadata = { text: "Goal nudge", displayText: "Goal nudge", attachments: [], goalContinuation: marker };

function fixture(name: string, mode: "valid" | "stale-payload" | "stale-tool" | "stale-after-file-intent" | "resume-tool" | "resume-foreground") {
  const backend = new MemoryStorage();
  let allowed = true;
  let fileIntentSaved = false;
  let toolNotStarted = false;
  const storage = new Proxy(backend, { get(target, key, receiver) {
    if (key === "close") return async () => {};
    if (key === "commit" && mode === "stale-after-file-intent") return async (...args: Parameters<MemoryStorage["commit"]>) => {
      const result = await target.commit(...args);
      for (const batch of args[0].slice(0, result.stored)) for (const write of batch) {
        if (write.type !== "task" || !("memos" in write.value)) continue;
        if (write.value.memos?.[NATIVE_FILE_INTENT_MEMO]) { fileIntentSaved = true; allowed = false; }
        if (write.value.memos?.[TOOL_NOT_STARTED_MEMO]) toolNotStarted = true;
      }
      return result;
    };
    const member = Reflect.get(target, key, receiver);
    return typeof member === "function" ? member.bind(target) : member;
  } });
  let sends = 0;
  let toolChecks = 0;
  let initialToolCalls = 0;
  const file = join(root, `${name}.txt`);
  const effect = defineTool({ name: "fixture_effect", description: "write fixture marker", parameters: Type.Object({}), replay: "safe",
    execute: async (_args, _api, context) => {
      if ((mode === "resume-tool" || mode === "resume-foreground") && initialToolCalls++ === 0) await new Promise<never>((_resolve, reject) => {
        const signal = context.abortSignal!;
        signal.throwIfAborted();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      await writeFile(file, "effect committed");
      return { output: text("fixture effect committed") };
    } });
  const models = { getModel: () => model, getAuth: async () => undefined,
    streamSimple: (_model: Model<"openai-completions">, _input: unknown, options: Parameters<Models["streamSimple"]>[2]) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        let message: AssistantMessage = { role: "assistant", content: [], stopReason: "stop", api: model.api, model: model.id, provider: model.provider,
          timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        try {
          if (mode === "stale-payload") allowed = false;
          await options?.onPayload?.({}, model);
          sends++;
          if (mode === "stale-tool") allowed = false;
          if (sends === 1) {
            message = { ...message, stopReason: "toolUse", content: [{ type: "toolCall", id: "effect",
              ...(mode === "stale-after-file-intent" ? { name: "write", arguments: { path: file, content: "effect committed" } }
                : { name: effect.name, arguments: {} }) }] };
            stream.push({ type: "done", reason: "toolUse", message });
          } else {
            message = { ...message, content: text("fixture done") };
            stream.push({ type: "done", reason: "stop", message });
          }
        } catch (error) {
          stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted", errorMessage: String(error) } });
        }
        stream.end();
      })();
      return stream;
    } } as unknown as Models;
  const options: DurableBotOptions = { directory: join(root, name), cwd: root, taskId, storage, models, model: ref, toolMode: "native",
    tools: [effect], instructions: () => "Goal fixture", onSnapshot: () => {},
    beforeToolExecution: () => { toolChecks++; },
    verifyGoalContinuation: async origin => {
      const { conversationId, runTaskId, ...scope } = origin;
      assert(conversationId > 0 && runTaskId > 0);
      assert.deepEqual(scope, { taskId, workId: marker.workId, intentRevision: 2, ownerEpoch: 3, attemptSerial: 7,
        claimOperationId: marker.claimOperationId, hostGeneration: marker.hostGeneration, storeId: marker.storeId });
      if (!allowed) throw new CoreGoalContinuationRevokedError();
    } };
  return { open: () => DurableBotRuntime.open(options), file, sends: () => sends, toolChecks: () => toolChecks,
    started: () => initialToolCalls, fence: () => { allowed = false; }, fileIntentSaved: () => fileIntentSaved, toolNotStarted: () => toolNotStarted,
    toolStates: async () => (await storage.scanTasks({}, 100, undefined, ctx)).items.filter(task => task.kind.includes("tool")).map(task => task.state) };
}

try {
  for (const mode of ["valid", "stale-payload", "stale-tool", "stale-after-file-intent"] as const) {
    const gate = fixture(mode, mode);
    const runtime = await gate.open();
    try {
      runtime.resume();
      const submission = await runtime.submit("Goal nudge", requestId, "reject", metadata);
      const result = await submission.wait({ ...ctx, abortSignal: AbortSignal.timeout(10_000) });
      if (mode === "valid") {
        assert.equal(result.status, "done");
        assert.equal(await readFile(gate.file, "utf8"), "effect committed");
        assert.equal(gate.sends(), 2);
      } else {
        assert.equal(result.status, "unanswered");
        await assert.rejects(readFile(gate.file), { code: "ENOENT" });
        assert.equal(gate.sends(), mode === "stale-payload" ? 0 : 1);
        if (mode === "stale-tool") assert.equal(gate.toolChecks(), 1);
        if (mode === "stale-after-file-intent") {
          assert(gate.fileIntentSaved(), "the file intent was persisted before the Goal changed");
          assert(gate.toolNotStarted(), "the denied write has a durable not-started receipt");
        }
      }
    } finally { await runtime.close(); }
  }

  const gate = fixture("restart", "resume-tool");
  let runtime = await gate.open();
  try {
    runtime.resume();
    const submission = await runtime.submit("Goal nudge", requestId, "reject", metadata);
    for (let tick = 0; gate.started() === 0 && tick < 250; tick++) await setTimeout(10);
    assert.equal(gate.started(), 1, "the safe tool's first invocation entered before the interruption");
    await runtime.close();
    const before = await gate.toolStates();
    assert.equal(before[0]?.status, "pending", "close preserved the safe native tool's checkpoint");
    gate.fence();
    runtime = await gate.open();
    const restored = await runtime.harness.submission(submission.id, ctx);
    runtime.resume();
    assert.equal((await restored?.wait({ ...ctx, abortSignal: AbortSignal.timeout(10_000) }))?.status, "unanswered");
    assert.equal(gate.started(), 1, "Pi recovery did not run the stale tool's effect again");
    await runtime.refresh();
    assert.equal(gate.toolChecks(), 2, "the resumed safe tool reached the final claim gate");
    assert(runtime.snapshot.messages.some(message => message.tools?.some(tool => tool.output?.includes("Goal 自动续跑的执行授权已失效"))));
    await assert.rejects(readFile(gate.file), { code: "ENOENT" });
    const foreground = await runtime.submit("foreground after restart", "ordinary-request", "reject");
    assert.equal((await foreground.wait({ ...ctx, abortSignal: AbortSignal.timeout(10_000) })).status, "done");
  } finally { await runtime.close(); }

  for (const interruptDrain of [false, true]) {
    const resumed = fixture(interruptDrain ? "restart-twice" : "restart-queued", "resume-foreground");
    runtime = await resumed.open();
    try {
      runtime.resume();
      const obsolete = await runtime.submit("Goal nudge", requestId, "reject", metadata);
      for (let tick = 0; resumed.started() === 0 && tick < 250; tick++) await setTimeout(10);
      assert.equal(resumed.started(), 1);
      const ordinary = await runtime.submit("persisted foreground after restart", "queued-ordinary-request", "followUp");
      assert.equal((await ordinary.status(ctx)).status, "queued");
      await runtime.close();
      resumed.fence();
      runtime = await resumed.open();
      if (interruptDrain) {
        const wait = runtime.harness.waitForTask.bind(runtime.harness);
        runtime.harness.waitForTask = async (id, context) => {
          await wait(id, context);
          throw new Error("fixture interruption after durable abort");
        };
        await assert.rejects(runtime.recoverRevokedGoal(), /fixture interruption after durable abort/);
        assert.equal((await (await runtime.harness.submission(obsolete.id, ctx))?.status(ctx))?.status, "unanswered");
        assert.equal((await (await runtime.harness.submission(ordinary.id, ctx))?.status(ctx))?.status, "queued");
        await runtime.close();
        runtime = await resumed.open();
      }
      await runtime.recoverRevokedGoal();
      runtime.resume();
      const old = await runtime.harness.submission(obsolete.id, ctx);
      const queued = await runtime.harness.submission(ordinary.id, ctx);
      assert.equal((await old?.status(ctx))?.status, "unanswered");
      assert.equal((await queued?.wait({ ...ctx, abortSignal: AbortSignal.timeout(10_000) }))?.status, "done");
      assert.equal(resumed.started(), 1);
      assert.equal(resumed.sends(), 2, "only the first Goal provider call and the recovered ordinary input crossed the boundary");
      await assert.rejects(readFile(resumed.file), { code: "ENOENT" });
    } finally { await runtime.close(); }
  }

  // Billion-context summarization must share ProviderDoc.sessionId with Pi's completeSimple
  // Goal authority guard: ordinary turns and authorized Goal runs fold cleanly, while a revoked
  // Goal run is blocked without poisoning billion-context health for subsequent foreground turns.
  {
    const longBody = (index: number) => `Section ${index} path /repo/mod-${index}.ts ERROR_${index} v4.7.\n` + "detailed log payload ".repeat(360);
    const seedHistory = (count: number): Message[] => Array.from({ length: count }, (_, index) => index % 2
      ? {
        role: "assistant", content: text(longBody(index)), stopReason: "stop", api: model.api, model: model.id, provider: model.provider,
        timestamp: index + 1, usage: { input: 2000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 2100,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }
      : { role: "user", content: longBody(index), timestamp: index + 1 } as Message);

    const openContextGate = (name: string, revokeDuringSummaryPayload = false) => {
      const storage = new MemoryStorage();
      let allowed = true;
      let verifyCalls = 0;
      const streamSessions: Array<string | undefined> = [];
      const summarySessions: Array<string | undefined> = [];
      const usageConversationIds: string[] = [];
      const outboundMessages: Array<readonly Message[]> = [];
      let summaryHttpSends = 0;
      const models = {
        getModel: () => model,
        getAuth: async () => undefined,
        completeSimple: async (_m: Model<"openai-completions">, _input: unknown, opts: Parameters<Models["completeSimple"]>[2]) => {
          summarySessions.push(opts?.sessionId);
          if (revokeDuringSummaryPayload) allowed = false;
          await opts?.onPayload?.({}, model);
          summaryHttpSends++;
          return {
            role: "assistant", content: text("Folded earlier sections preserving /repo/mod-0.ts and ERROR_0."),
            stopReason: "stop", api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(),
            usage: { input: 1200, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 1240,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          } satisfies AssistantMessage;
        },
        streamSimple: (_m: Model<"openai-completions">, input: { messages: readonly Message[] }, opts: Parameters<Models["streamSimple"]>[2]) => {
          streamSessions.push(opts?.sessionId);
          outboundMessages.push([...input.messages]);
          const stream = createAssistantMessageEventStream();
          void (async () => {
            const msg: AssistantMessage = {
              role: "assistant", content: text("Acknowledged."), stopReason: "stop", api: model.api, model: model.id, provider: model.provider,
              timestamp: Date.now(), usage: { input: 500, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 510,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            };
            try {
              await opts?.onPayload?.({}, model);
              stream.push({ type: "done", reason: "stop", message: msg });
            } catch (error) {
              stream.push({ type: "error", reason: "aborted", error: { ...msg, stopReason: "aborted", errorMessage: String(error) } });
            }
            stream.end();
          })();
          return stream;
        },
      } as unknown as Models;
      const options: DurableBotOptions = {
        directory: join(root, name), cwd: root, taskId, storage, models, model: ref, toolMode: "native",
        instructions: () => "Context authority fixture", onSnapshot: () => {},
        initialHistory: { messages: seedHistory(16), context: [] },
        contextManagement: { policy: () => ({ ratio: 0.1, absoluteTokens: null }), engine: () => "billion-context", toolEstimateTokens: () => 0 },
        onProviderUsage: input => { usageConversationIds.push(input.conversationId); },
        verifyGoalContinuation: async origin => {
          verifyCalls++;
          assert.equal(origin.taskId, taskId);
          assert.equal(origin.workId, marker.workId);
          if (!allowed) throw new CoreGoalContinuationRevokedError();
        },
      };
      return {
        open: () => DurableBotRuntime.open(options),
        allow: (value: boolean) => { allowed = value; },
        verifyCalls: () => verifyCalls,
        streamSessions,
        summarySessions,
        usageConversationIds,
        outboundMessages,
        summaryHttpSends: () => summaryHttpSends,
      };
    };

    // (a) Ordinary foreground turn + manual compact under Core verifyGoalContinuation
    const ordinary = openContextGate("bc-ordinary");
    const ordinaryRuntime = await ordinary.open();
    try {
      ordinaryRuntime.resume();
      const first = await ordinaryRuntime.submit("Continue ordinary conversation", "bc-ordinary-1", "reject");
      assert.equal((await first.wait({ ...ctx, abortSignal: AbortSignal.timeout(10_000) })).status, "done");
      assert(ordinary.summaryHttpSends() >= 1, "billion-context must automatically summarize on ordinary Core turns");
      assert(ordinary.summarySessions.every(id => typeof id === "string" && id.length > 0),
        "billion-context completeSimple must carry ProviderDoc.sessionId");
      assert.equal(ordinary.summarySessions[0], ordinary.streamSessions[0],
        "billion-context summarization and generation must share the same ProviderDoc.sessionId");
      assert(ordinary.usageConversationIds.some(id => id === `${ordinary.summarySessions[0]}:compaction-v2`),
        `compaction usage must bind to provider sessionId, got ${JSON.stringify(ordinary.usageConversationIds)}`);
      assert(ordinary.outboundMessages.at(-1)!.some(m => typeof m.content === "string" && m.content.includes(SUMMARY_MARKER)),
        "folded summary block must be projected to the provider");
      const status = ordinaryRuntime.contextManagementStatus()!;
      assert.equal(status.enabled, true, "billion-context must remain enabled/healthy");
      assert.notEqual(status.phase, "failed");
      assert((status.blocks ?? 0) >= 1, "at least one top-level summary block must be active");
      // Manual compact on an idle ordinary conversation also passes Goal compaction verification.
      const manual = await ordinaryRuntime.compact();
      assert.equal(manual.engine, "billion-context");
      assert(!manual.skippedReason?.includes("Goal 自动续跑的执行授权已失效"),
        `manual compaction must not trip Goal authority: ${manual.skippedReason}`);
    } finally { await ordinaryRuntime.close(); }

    // (b) Authorized Goal continuation folds with billion-context and verifies the Goal claim
    const validGoal = openContextGate("bc-valid-goal");
    const validGoalRuntime = await validGoal.open();
    try {
      validGoalRuntime.resume();
      const res = await validGoalRuntime.submit("Goal nudge", requestId, "reject", metadata);
      assert.equal((await res.wait({ ...ctx, abortSignal: AbortSignal.timeout(10_000) })).status, "done");
      assert(validGoal.summaryHttpSends() >= 1, "authorized Goal run must fold with billion-context");
      assert(validGoal.verifyCalls() >= 2, "Goal authority must verify both generation and billion-context summarization");
      assert.equal(validGoalRuntime.contextManagementStatus()?.enabled, true);
    } finally { await validGoalRuntime.close(); }

    // (c) Revoked Goal continuation is blocked before summary HTTP send without poisoning billion-context health
    const revokedGoal = openContextGate("bc-revoked-goal", true);
    const revokedGoalRuntime = await revokedGoal.open();
    try {
      revokedGoalRuntime.resume();
      const staleRun = await revokedGoalRuntime.submit("Goal nudge", requestId, "reject", metadata);
      assert.equal((await staleRun.wait({ ...ctx, abortSignal: AbortSignal.timeout(10_000) })).status, "unanswered");
      assert.equal(revokedGoal.summaryHttpSends(), 0, "revoked Goal must not send a summary provider request");
      assert.equal(revokedGoalRuntime.contextManagementStatus()?.enabled, true,
        "Goal revocation must not poison billion-context consecutiveFailures/health");
      // Next ordinary foreground turn still folds cleanly with billion-context.
      revokedGoal.allow(true);
      // Clear payload revocation hook by submitting a non-Goal turn (verifyGoalContinuation is not triggered).
      const fg = await revokedGoalRuntime.submit("Foreground turn after revoked Goal", "bc-after-revoked", "reject");
      assert.equal((await fg.wait({ ...ctx, abortSignal: AbortSignal.timeout(10_000) })).status, "done");
      assert(revokedGoal.summaryHttpSends() >= 1, "ordinary turn after revoked Goal must still fold with billion-context");
      assert.equal(revokedGoalRuntime.contextManagementStatus()?.enabled, true);
    } finally { await revokedGoalRuntime.close(); }

    console.log("PASS billion-context shares ProviderDoc.sessionId with Goal compaction authority without poisoning health");
  }
} finally { await rm(root, { recursive: true, force: true }); }

console.log("PASS persisted Goal marker gates the real Pi provider, native tool and resumed safe tool while foreground input still runs");
