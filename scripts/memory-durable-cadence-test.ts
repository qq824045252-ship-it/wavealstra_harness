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
const { DOTS_TASK_ID } = await import("../src/shared/dots");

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
  // 1. Phase 1 track split: ordinary tasks never capture L0 pending turns or arm
  //    background dreaming timers; Dots keeps instant capture and startup recovery.
  // ---------------------------------------------------------------------------
  task("ordinary-no-capture");
  agent.captureDurableTurns("ordinary-no-capture", [{
    taskId: "ordinary-no-capture", userText: "把日志按天分了目录，顺手清了两百兆",
    assistantText: "已按天归档并清理。", assistantMessageId: "ordinary-a1",
  }]);
  assert.equal(pipeline.turns.listPending("ordinary-no-capture", 5).length, 0, "ordinary tasks must not capture background L0 turns");
  assert(!agent.memoryBatchTimers.has("ordinary-no-capture"), "ordinary tasks must not arm dreaming timers");

  // Phase 4 steady state: Dots ingests raw turns directly into SAG2 with zero background LLM extraction.
  db.openDots();
  agent.captureDurableTurns(DOTS_TASK_ID, [{
    taskId: DOTS_TASK_ID, userText: "记住：以后周报一律用中文要点",
    assistantText: "已记下。", assistantMessageId: "dots-sag-a1",
  }]);
  await agent.resumePersistedTasks();
  assert.equal(requests.length, 0, "Phase 4 SAG2 cutover must incur zero background LLM extraction calls");
  const sagHits = await memory.sag.retrieveDotsEvidence("周报 中文要点", { enableSemanticRerank: false });
  assert.ok(sagHits.hits.length >= 1, "Dots turn must be immediately searchable in SAG2 without LLM extraction");

  // ---------------------------------------------------------------------------
  // 2. Read-only memory bridge (used by ordinary tasks) hides all write tools
  //    while keeping read-only escape hatches; Dots readWrite registers forget.
  // ---------------------------------------------------------------------------
  const readOnlyTools: string[] = [];
  await createMemoryExtension({ taskId: "ordinary-no-capture", service: memory, readOnly: true, sourceInput: () => undefined } as any)
    ({ registerTool: (tool: any) => { readOnlyTools.push(tool.name); } } as any);
  assert.deepEqual(readOnlyTools.sort(), ["memory_get", "memory_history", "memory_search"], "readOnly bridge must expose only read tools");

  const dotsTools: string[] = [];
  await createMemoryExtension({ taskId: DOTS_TASK_ID, service: memory, sourceInput: () => undefined } as any)
    ({ registerTool: (tool: any) => { dotsTools.push(tool.name); } } as any);
  assert(dotsTools.includes("memory_forget"), "writable bridge with provenance registers memory_forget");
  const withoutSource: string[] = [];
  await createMemoryExtension({ taskId: DOTS_TASK_ID, service: memory } as any)
    ({ registerTool: (tool: any) => { withoutSource.push(tool.name); } } as any);
  assert(!withoutSource.includes("memory_forget"), "without provenance memory_forget stays unregistered rather than always failing");

  void wait;
  console.log("PASS: memory-durable-cadence-test (ordinary no-capture, Dots recovery, readOnly tool surface)");
} finally {
  for (const timer of agent.memoryBatchTimers.values()) clearTimeout(timer);
  agent.memoryBatchTimers.clear();
  db.close();
  rmSync(sandbox, { recursive: true, force: true });
}
