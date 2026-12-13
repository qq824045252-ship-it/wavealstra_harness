import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

// Real settings/db/repositories; replace only the process and model boundaries.
const sandbox = mkdtempSync(join(tmpdir(), "mybuddy-memory-cadence-"));
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;
const { AppDatabase } = await import("../src/main/db/AppDatabase");
const { AgentService } = await import("../src/main/agent/AgentService");
const { MemoryService } = await import("../src/main/memory/MemoryService");
const { MemoryPipelineManager } = await import("../src/main/memory/MemoryPipelineManager");
const { createMemoryExtension } = await import("../src/main/memory/memory-extension");

const db = new AppDatabase(":memory:");
const memory = new MemoryService(db, { semantic: false });
// The shipped cadence: dual-lane dynamic dreaming, batch of three, 90s idle window.
const pipeline = new MemoryPipelineManager(db, {
  mode: "dynamic", batchSize: 3, maxWaitMs: 90_000, instantOnExplicit: true, instantOnProcedure: true,
});
const agent = Object.create(AgentService.prototype) as any;
const requests: any[] = [];
Object.assign(agent, {
  db, memoryService: memory, memoryPipeline: pipeline, memoryDisposed: false,
  memoryWriteQueue: Promise.resolve(), memorySourceEpoch: 0, dotsMemoryEpoch: 0,
  memoryBatchTimers: new Map(),
  readSettingsDefaultModelId: () => "test/model",
  settingsStore: { read: () => ({ memoryEnabled: true, defaultModelId: "test/model" }) },
  resolveTaskExecutionWorkspaceCwd: () => sandbox,
  resolveEnabledModel: async () => ({ id: "model", provider: "test" }),
  notifyMemoryChanged: () => {},
  durableBots: { resumePersisted: async () => undefined },
  goalContinuations: { reconcileRestart: () => undefined },
  modelRuntime: { completeSimple: async (_model: unknown, request: any) => {
    try { requests.push(JSON.parse(request.messages[0].content)); } catch { requests.push(request); }
    return { content: [{ type: "text", text: JSON.stringify({ candidates: [] }) }], stopReason: "stop" };
  } },
});
const task = (id: string) => db.upsertTask({ id, title: `真实任务 ${id}`, updatedAt: Date.now(), status: "completed" });
const state = (id: string) => pipeline.turns.get(id)?.extractionState;

try {
  // ---------------------------------------------------------------------------
  // 1. A short durable conversation must not wait for the next batch threshold.
  //    captureDurableTurns owns the deferred lane's timer; without it a one- or
  //    two-turn ordinary conversation stayed pending until a third turn arrived.
  // ---------------------------------------------------------------------------
  task("cadence-deferred");
  // An earlier visit already aged most of the 90s idle window:
  // the deferred decision must hand the remaining wait to a real timer.
  pipeline.turns.capture({
    taskId: "cadence-deferred", userText: "上次留下的进展：驱动已升级",
    assistantText: "已记录。", capturedAt: Date.now() - 88_500,
  });
  agent.captureDurableTurns("cadence-deferred", [{
    taskId: "cadence-deferred", userText: "把日志按天分了目录，顺手清了两百兆",
    assistantText: "已按天归档并清理。", assistantMessageId: "cadence-deferred-a1",
  }]);
  const pending = pipeline.turns.listPending("cadence-deferred", 5);
  assert.equal(pending.length, 2, "ordinary turns are captured as L0 pending evidence");
  assert(pending.every(turn => turn.extractionState === "pending"));
  assert(agent.memoryBatchTimers.has("cadence-deferred"), "deferred dynamic lane must arm an idle flush timer");

  await wait(2_400);
  assert(pending.every(turn => state(turn.id) === "completed"), "idle flush must extract the pending turns without a third turn");
  assert(requests.length >= 1, "the scheduled flush actually reached the extraction model");
  assert(!agent.memoryBatchTimers.has("cadence-deferred"), "the flush timer is consumed, not leaked");

  // The third turn of a batch still takes the instant path and drops any armed timer.
  task("cadence-batch");
  agent.captureDurableTurns("cadence-batch", [{ taskId: "cadence-batch", userText: "先记下当前进度", assistantText: "好", assistantMessageId: "cadence-batch-a1" }]);
  assert(agent.memoryBatchTimers.has("cadence-batch"), "first batching turn arms the idle timer");
  for (let index = 2; index <= 3; index++) {
    agent.captureDurableTurns("cadence-batch", [{ taskId: "cadence-batch", userText: `进度补充 ${index}`, assistantText: "好", assistantMessageId: `cadence-batch-a${index}` }]);
  }
  assert(!agent.memoryBatchTimers.has("cadence-batch"), "reaching the batch threshold clears the idle timer");
  await agent.memoryWriteQueue;
  assert.equal(pipeline.turns.listPending("cadence-batch", 5).length, 0, "the batch threshold drains synchronously through the write queue");

  // ---------------------------------------------------------------------------
  // 2. Restart recovery must drain every ordinary task, not only Dots.
  //    A crash between capture and the idle flush leaves ordinary L0 pending.
  // ---------------------------------------------------------------------------
  task("cadence-restart");
  const orphan = pipeline.capture({ taskId: "cadence-restart", userText: "排查串口重连，结论是驱动版本问题", assistantText: "已定位驱动版本。" }).turn;
  assert.equal(orphan.extractionState, "pending");
  assert.equal(pipeline.turns.pendingTaskIds().includes("cadence-restart"), true);
  await agent.resumePersistedTasks();
  await agent.memoryWriteQueue;
  assert.equal(state(orphan.id), "completed", "startup recovery drains pending ordinary turns, not only Dots");

  // ---------------------------------------------------------------------------
  // 3. Ordinary tasks must expose memory_forget, otherwise the prompt tells the
  //    model to call a tool that does not exist. Registration is the contract:
  //    the durable run supplies the exact user submission, and the tool itself
  //    refuses anything that is not an explicit forget request.
  // ---------------------------------------------------------------------------
  const withSource: string[] = [];
  await createMemoryExtension({ taskId: "cadence-restart", service: memory, sourceInput: () => undefined } as any)
    ( { registerTool: (tool: any) => { withSource.push(tool.name); } } as any );
  assert(withSource.includes("memory_forget"), "a bridge with user-message provenance registers memory_forget");
  const withoutSource: string[] = [];
  await createMemoryExtension({ taskId: "cadence-restart", service: memory } as any)
    ( { registerTool: (tool: any) => { withoutSource.push(tool.name); } } as any );
  assert(!withoutSource.includes("memory_forget"), "without provenance memory_forget stays unregistered rather than always failing");

  console.log("PASS: memory-durable-cadence-test (idle flush, batch drain, restart recovery, forget registration)");
} finally {
  for (const timer of agent.memoryBatchTimers.values()) clearTimeout(timer);
  agent.memoryBatchTimers.clear();
  db.close();
  rmSync(sandbox, { recursive: true, force: true });
}
