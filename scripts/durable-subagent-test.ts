import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { cp, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AgentDoc, configure, createRegistry, defineExtension, defineTool, GenerationTask, Harness, hook, ToolTask, type ToolExecutionApi, type ConversationId, type Storage } from "@earendil-works/pi-durable";
import { openDurableStorage } from "../src/main/agent/durable/DurableStorage";
import { readDurableSteerReceipts } from "../src/main/agent/durable/DurableSteerReceipts";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import type { WorkRevisionBinding } from "../src/main/agent/durable/DurableWorkRevisionContext";
import { recoverMissingSubitems } from "../src/main/agent/durable/DurableMissingSubitems";
import { readDurableWorkExecution, readNativeSubitems } from "./fixtures/durable-work-execution-fixture";
import { Value } from "typebox/value";
import { assertWorktreeIsolationPreflight, createDurableSubagentIpcBackend, createDurableSubagentTools, DurableSubagentIdentity, durableSubagentIpcBackend, legacyPlannedWorkspace, resolveChildToolNames, resolveDurableExecutionCwd } from "../src/main/agent/durable/DurableSubagents";
import { findDurableUserEntry, forkDurableConversation, resolveActiveDurableConversation } from "../src/main/agent/durable/DurableConversationBranch";
import { guardSubagentWriteCall } from "../src/main/capabilities/subagent/write-conflict";
import { ListParams, SubagentParams } from "../src/main/capabilities/subagent/shared";

const root = await realpath(await mkdtemp(join(tmpdir(), "mybuddy-durable-child-")));
const agentDir = join(root, "agent"), cwd = join(root, "workspace"), directory = join(root, "state");
const previousDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
await mkdir(join(agentDir, "agents"), { recursive: true });
await mkdir(cwd);
let writes = 0;
/** D-2: file writes the fixture `write` tool actually performed (a blocked write never lands here). */
let writtenFiles: Array<{ path: string; content: string }> = [];
let allowFinal = false;
let auditDirtyRepo = "";
let waiting: (() => void) | undefined;
let serverError: unknown;
const reachedWaiting = new Promise<void>(resolve => { waiting = resolve; });
const seenChildTools: string[][] = [];
const steerProviderRequests: Array<{ text: string; respond: () => void; fail: () => void }> = [];

/** D-1 observations: child requests, in-flight peaks and per-task start/end (reset per scenario). */
type PoolProbe = { requests: number; inFlight: number; maxInFlight: number; start: Map<number, number>; end: Map<number, number> };
let pool: PoolProbe = { requests: 0, inFlight: 0, maxInFlight: 0, start: new Map(), end: new Map() };
/**
 * D-1: how many child requests the fixture still rejects with the provider membership-quota 400, and
 * how many it rejected. The budget models a quota that is full while the dispatch starts and frees up
 * by the time the deferred serial retry runs.
 */
let tierLimitBudget = 0;
let tierLimitRejections = 0;
const resetPool = () => {
  pool = { requests: 0, inFlight: 0, maxInFlight: 0, start: new Map(), end: new Map() };
  tierLimitBudget = 0; tierLimitRejections = 0;
  writtenFiles = [];
};
const tierLimitBody = { code: "tier_limit_exceeded",
  message: "Open Design: [code=tier_limit_exceeded] membership concurrency limit exceeded: 11/10 resets 2026-11-06T01:00:00Z",
  param: null, type: "invalid_request_error" };

const sse = (response: ServerResponse, items: unknown[], usage: Record<string, unknown> = { input_tokens: 20, output_tokens: 10 }) => {
  // A timed-out child aborts its request while the fixture is still holding it; writing to that
  // response must stay quiet instead of surfacing as a server failure.
  if (response.destroyed || response.writableEnded) return;
  try {
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const item of items) for (const type of ["response.output_item.added", "response.output_item.done"]) {
      response.write(`data: ${JSON.stringify({ type, output_index: 0, item })}\n\n`);
    }
    response.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${Date.now()}`, status: "completed", output: items, usage } })}\n\n`);
  } catch { /* the client is gone (aborted request) */ }
};

/**
 * What the parent asks for, keyed by a scenario marker carried in the user prompt.
 * Undefined keeps the original single-task delegation used by the recovery flow below.
 */
const parentDispatch = (prompt: string): Record<string, unknown> | undefined => {
  const marker = (name: string) => prompt.includes(`SCENARIO=${name}`);
  const model = "fixture/child", isolation = "shared";
  if (marker("steer-receipt")) return { agent: "worker", task: "SCENARIO=steer-receipt", model, isolation };
  if (marker("work-revision")) return { agent: "worker", task: "SCENARIO=work-revision Only handle B, parent has no copied history here", model, isolation };
  if (marker("parallel-status")) return { tasks: [
    { agent: "worker", task: "SCENARIO=parallel-status task one", model, isolation },
    { agent: "worker", task: "SCENARIO=parallel-status CHILD_FAIL", model, isolation },
  ] };
  if (marker("truncate")) return { tasks: Array.from({ length: 9 }, (_, index) => ({
    agent: "worker", task: index === 0 ? "SCENARIO=truncate CHILD_BIG" : `SCENARIO=truncate ok ${index}`, model, isolation })) };
  // No isolation → auto + parallel + writable, which must be preflighted once before dispatch.
  if (marker("preflight")) return { tasks: [
    { agent: "worker", task: "SCENARIO=preflight one", model },
    { agent: "worker", task: "SCENARIO=preflight two", model },
  ] };
  if (marker("pool")) return { tasks: Array.from({ length: 6 }, (_, index) => ({
    agent: "worker", task: `SCENARIO=pool POOL_TASK=${index}${index === 0 ? " POOL_SLOW" : ""}`, model, isolation })) };
  // D-1: twelve tasks, two of which the fixture rejects with the provider membership-quota 400.
  if (marker("retry")) return { tasks: Array.from({ length: 12 }, (_, index) => ({
    agent: "worker", task: `SCENARIO=retry RETRY_TASK=${index}`, model, isolation })) };
  // D-1: a plain request error must stay failed and must never be retried.
  if (marker("plain-400")) return { tasks: [
    { agent: "worker", task: "SCENARIO=plain-400 PLAIN_FAIL", model, isolation },
    { agent: "worker", task: "SCENARIO=plain-400 ok", model, isolation },
  ] };
  // Marker strings are prefixes of each other, so the more specific one must be checked first.
  if (marker("timeout-override")) return { agent: "worker", task: "SCENARIO=timeout-override TIMEOUT_SLOW", model, isolation, timeout_ms: 1000 };
  if (marker("timeout")) return { agent: "worker", task: "SCENARIO=timeout task", model, isolation, timeout_ms: 30000 };
  // D-2: two parallel shards write the same file; exactly one write may land.
  if (marker("write-conflict")) return { tasks: [
    { agent: "writer", task: "SCENARIO=write-conflict WRITE_ONE", model, isolation },
    { agent: "writer", task: "SCENARIO=write-conflict WRITE_TWO", model, isolation },
  ] };
  // D-2: chain steps writing the same file is legal — no guard outside a concurrent parallel dispatch.
  if (marker("chain-write")) return { chain: [
    { agent: "writer", task: "SCENARIO=chain-write WRITE_ONE", model, isolation },
    { agent: "writer", task: "SCENARIO=chain-write WRITE_TWO", model, isolation },
  ] };
  // Marker strings are prefixes of each other, so the more specific one must be checked first.
  if (marker("chain-rejected")) return { chain: [
    { agent: "worker", task: "SCENARIO=chain-rejected step one", model, isolation },
    { agent: "no-such-agent", task: "SCENARIO=chain-rejected step two", model, isolation },
    { agent: "worker", task: "SCENARIO=chain-rejected step three", model, isolation },
  ] };
  if (marker("agent-alias")) return {
    agent: /ALIAS=([\w-]+)/.exec(prompt)?.[1] ?? "general-purpose",
    task: "SCENARIO=agent-alias task", model, isolation,
  };
  if (marker("chain")) return { chain: [
    { agent: "worker", task: "SCENARIO=chain step one", model, isolation },
    { agent: "worker", task: "SCENARIO=chain step two after {previous}", model, isolation },
  ] };
  // Cache accounting: one child, two provider requests; the fixture declares the second request's
  // prefix as cached (cached_tokens), which is the only way to observe cacheRead without a real
  // upstream. The scenario asserts the harness records it per generation instead of dropping it.
  if (marker("cache-usage")) return { agent: "worker", task: "SCENARIO=cache-usage CACHE_FIXTURE review", model, isolation };
  // Same cache fixture, three parallel children: each child's cacheRead is charged to its own
  // conversation, so the dispatch total is the sum, never a diluted average of a shared prefix.
  if (marker("cache-parallel")) return { tasks: [0, 1, 2].map(index => ({
    agent: "worker", task: `SCENARIO=cache-parallel CACHE_FIXTURE shard ${index}`, model, isolation })) };
  // N-1: one item's isolation preflight fails (non-Git, auto) — the valid items must still run.
  if (marker("partial-one-valid")) return { tasks: [
    { agent: "no-such-agent", task: "SCENARIO=partial-one-valid invalid", model },
    { agent: "worker", task: "SCENARIO=partial-one-valid valid", model },
  ] };
  if (marker("partial")) return { tasks: [
    { agent: "worker", task: "SCENARIO=partial valid one", model, isolation },
    { agent: "worker", task: "SCENARIO=partial invalid auto", model },
    { agent: "worker", task: "SCENARIO=partial valid two", model, isolation },
  ] };
  // D-5: auto does not isolate single tasks or a one-item tasks array; the result must say why.
  if (marker("forbidden-auto")) return { tasks: [
    { agent: "writer", task: "SCENARIO=forbidden-auto WRITE_ONE", model },
    { agent: "writer", task: "SCENARIO=forbidden-auto WRITE_TWO", model },
  ] };
  if (marker("forbidden-explicit")) return { tasks: [
    { agent: "writer", task: "SCENARIO=forbidden-explicit WRITE_ONE", model, isolation: "worktree" },
    { agent: "writer", task: "SCENARIO=forbidden-explicit WRITE_TWO", model, isolation: "worktree" },
  ] };
  if (marker("auto-single")) return { agent: "worker", task: "SCENARIO=auto-single task", model };
  // D-5: an explicit `auto` that cannot isolate must say so instead of reading like a silent choice.
  if (marker("auto-explicit")) return { agent: "worker", task: "SCENARIO=auto-explicit task", model, isolation: "auto" };
  if (marker("auto-tasks-one")) return { tasks: [{ agent: "worker", task: "SCENARIO=auto-tasks-one task", model }] };
  // Audit regressions: default builtin roles without disk .md files, and read-only
  // scout parallel runs in a dirty Git repository (auto must resolve to shared).
  if (marker("scout-dirty")) return { tasks: [
    { agent: "scout", task: "SCENARIO=scout-dirty one", model, cwd: auditDirtyRepo },
    { agent: "scout", task: "SCENARIO=scout-dirty two", model, cwd: auditDirtyRepo },
  ] };
  if (marker("blank-worker")) return { agent: "worker", task: "SCENARIO=blank-worker task", model };
  if (marker("blank-general")) return { agent: "general-purpose", task: "SCENARIO=blank-general task", model };
  if (marker("deny-bash")) return { agent: "worker", task: "SCENARIO=deny-bash task", model };
  return undefined;
};

const childRequests: unknown[] = [];
const server = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString();
    const body = JSON.parse(text) as { model?: unknown };
    assert(body && typeof body === "object" && typeof body.model === "string");
    const model = String(body.model);
    const bodyTools = (body as { tools?: unknown }).tools;
    const tools = Array.isArray(bodyTools) ? bodyTools.map(tool => String((tool as { name?: unknown }).name)) : [];
    const returned = text.includes("function_call_output");
    if (model === "parent") {
      // D-1: the retry scenario starts against a full membership quota: the first two concurrent
      // children are rejected, and the deferred serial retry afterwards finds a free slot.
      if (!returned && text.includes("SCENARIO=retry")) tierLimitBudget = 2;
      sse(response, [returned
        ? { type: "message", id: "msg_parent_done", role: "assistant", status: "completed", content: [{ type: "output_text", text: "parent done", annotations: [] }] }
        : { type: "function_call", id: "fc_parent", call_id: "parent_call", name: "subagent",
            arguments: JSON.stringify(parentDispatch(text) ?? { agent: "worker", task: "Write proof once", model: "fixture/child", isolation: "shared", displayName: "皮卡丘" }) }]);
      return;
    }
    seenChildTools.push(tools);
    childRequests.push(body);
    assert(!tools.includes("subagent"), "child must not inherit recursive delegation");
    if (text.includes("SCENARIO=steer-receipt")) {
      steerProviderRequests.push({ text, fail: () => {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "fixture rejected placed steer" } }));
      }, respond: () => sse(response, [{
        type: "message", id: "msg_steer_done", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "child answered", annotations: [] }],
      }]) });
      return;
    }
    if (returned && !allowFinal) { waiting?.(); return; }
    const taskIndex = /POOL_TASK=(\d+)/.exec(text)?.[1];
    const index = taskIndex === undefined ? undefined : Number(taskIndex);
    pool.requests += 1;
    if (index !== undefined) {
      if (!pool.start.has(index)) pool.start.set(index, Date.now());
      pool.inFlight += 1;
      pool.maxInFlight = Math.max(pool.maxInFlight, pool.inFlight);
    }
    try {
      if (tierLimitBudget > 0) {
        // D-1: exactly the provider rejection that the retry path must recognise and defer.
        tierLimitBudget -= 1;
        tierLimitRejections += 1;
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify(tierLimitBody));
        return;
      }
      if (text.includes("PLAIN_FAIL")) {
        // A real request error: it must stay failed and must never be classified as a quota rejection.
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "invalid_request_error",
          message: "invalid request: unsupported parameter value", param: "temperature", type: "invalid_request_error" }));
        return;
      }
      if (text.includes("CHILD_FAIL")) {
        // Same shape as the provider 400 in the defect report: non-retryable, surfaces as failed.
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify(tierLimitBody));
        return;
      }
      if (text.includes("POOL_SLOW")) await new Promise(done => setTimeout(done, 800));
      // D-4: hold the request open past the per-call 1s limit so the timeout path is exercised.
      if (text.includes("TIMEOUT_SLOW")) await new Promise(done => setTimeout(done, 3_000));
      sse(response, [model === "child" && !returned && tools.includes("proof") && !/WRITE_/.test(text)
        ? { type: "function_call", id: "fc_proof", call_id: "proof_call", name: "proof", arguments: "{}" }
        // D-2: the writer shards all target the same relative path, so only the guard separates them.
        : model === "child" && !returned && tools.includes("write")
          ? { type: "function_call", id: "fc_write", call_id: "write_call", name: "write",
              arguments: JSON.stringify({ path: "shared.txt",
                content: text.includes("WRITE_ONE") ? "one" : "two" }) }
          : { type: "message", id: "msg_done", role: "assistant", status: "completed",
            // Many short lines keep the 50KB per-task cap (and its hint) inside the host's
            // 50KB tool-result projection, so the truncation notice stays observable.
            content: [{ type: "output_text", text: text.includes("CHILD_BIG") ? `${"B".repeat(99)}\n`.repeat(600) : `${model} done`, annotations: [] }] }],
        // Cache fixture: OpenAI counts cached prompt tokens inside input_tokens, so a 1000-token
        // prefix that is fully cached shows up as input_tokens=1010 / cached_tokens=1000.
        text.includes("CACHE_FIXTURE")
          ? returned
            ? { input_tokens: 1010, output_tokens: 10, total_tokens: 1020, input_tokens_details: { cached_tokens: 1000 } }
            : { input_tokens: 1000, output_tokens: 10, total_tokens: 1010, input_tokens_details: { cached_tokens: 0 } }
          : undefined);
    } finally {
      if (index !== undefined) { pool.inFlight -= 1; pool.end.set(index, Date.now()); }
    }
  } catch (error) { serverError = error; if (!response.headersSent) response.writeHead(500); response.end("{}"); }
});
let harness: Harness | undefined;
try {
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert(address && typeof address !== "string");
  const models = ["parent", "child"].map(id => ({ id, name: id, reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-responses", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-only", models } } }));
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "parent", enabledModels: ["fixture/parent", "fixture/child"] }));
  // D-1: two concurrent children make the rolling-pool/barrier difference observable.
  // D-4: a fixed policy must keep governing the timeout while the ignored override is reported.
  await writeFile(join(agentDir, "subagent.json"), JSON.stringify({ maxConcurrency: 2, timeoutPolicy: "fixed", timeoutMs: 3_600_000 }));
  await writeFile(join(agentDir, "agents", "worker.md"), "---\nname: worker\ndescription: fixture child\ntools: proof\n---\nWrite proof then answer.\n");
  await writeFile(join(agentDir, "agents", "writer.md"), "---\nname: writer\ndescription: fixture writer\ntools: write\n---\nWrite the file then answer.\n");
  const native = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), refreshOnCreate: false, allowModelNetwork: false });
  let permission: "auto" | "readonly" = "auto";
  let allowGitIsolation = true;
  const proof = defineTool({ name: "proof", description: "Write proof", parameters: Type.Object({}), replay: "unsafe", execute: async (_args, api) => {
    assert.equal((await api.agent(ctx)).cwd, cwd);
    writes++;
    await writeFile(join(cwd, "proof.txt"), String(writes));
    return { output: [{ type: "text", text: "proof written" }] };
  } });
  /**
   * D-2 fixture: a real `write` tool (same name and {path, content} shape as pi's) so the guard sees
   * the exact call the product guards. Executed writes are recorded; a blocked call never runs.
   */
  const write = defineTool({ name: "write", description: "Write a file", replay: "unsafe",
    parameters: Type.Object({ path: Type.String(), content: Type.String() }), execute: async (args, api) => {
      assert.equal((await api.agent(ctx)).cwd, cwd);
      const target = resolve(cwd, args.path);
      writtenFiles.push({ path: target, content: args.content });
      await writeFile(target, args.content);
      return { output: [{ type: "text", text: `wrote ${args.path}` }] };
    } });
  // Audit fixtures: host tools that built-in worker/scout policy must filter correctly.
  const readFixture = defineTool({ name: "read", description: "Read fixture", replay: "safe",
    parameters: Type.Object({ path: Type.Optional(Type.String()) }), execute: async () => ({ output: [{ type: "text" as const, text: "fixture read" }] }) });
  const editFixture = defineTool({ name: "edit", description: "Edit fixture", replay: "unsafe",
    parameters: Type.Object({ path: Type.String(), oldText: Type.Optional(Type.String()), newText: Type.Optional(Type.String()) }),
    execute: async () => ({ output: [{ type: "text" as const, text: "fixture edit" }] }) });
  const bashFixture = defineTool({ name: "bash", description: "Bash fixture", replay: "unsafe",
    parameters: Type.Object({ command: Type.String() }), execute: async () => ({ output: [{ type: "text" as const, text: "fixture bash" }] }) });
  const computerExecFixture = defineTool({ name: "computer_exec", description: "Computer use fixture", replay: "unsafe",
    parameters: Type.Object({}), execute: async () => ({ output: [{ type: "text" as const, text: "fixture computer" }] }) });
  const readIdentity = async (h: Harness, id: ConversationId) => (await h.snapshot(DurableSubagentIdentity, id, ctx))?.value;
  type Identity = NonNullable<Awaited<ReturnType<typeof readIdentity>>>;
  let legacyFixture: "uncreated" | "owned" | undefined;
  let seededIdentity: Identity | undefined;
  let legacyChildId: number | undefined;
  let workBinding: WorkRevisionBinding | undefined;
  let workBindingReads = 0;
  const open = async (store: string, providedStorage?: Storage, onChildAnswer?: () => Promise<void>) => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "fixture",
      tools: [proof, write, readFixture, editFixture, bashFixture, computerExecFixture, ...createDurableSubagentTools({ taskId: "test-task", cwd, models: native, permissionMode: () => permission, allowGitBranchOrWorktree: () => allowGitIsolation,
        workBinding: () => { workBindingReads++; return workBinding; } }).map(tool => {
        if (tool.name !== "subagent" || !legacyFixture) return tool;
        const fixture = legacyFixture;
        return { ...tool, execute: async (args, api, context) => {
          const proxy = new Proxy(api, { get(target, key) {
            if (key !== "memo") return Reflect.get(target, key);
            return async (...values: unknown[]) => {
              if (values[0] !== "dispatch" || values.length !== 3) return Reflect.apply(target.memo, target, values);
              const dispatch = structuredClone(values[1]) as { items: Identity["item"][]; timeout: Identity["timeout"] };
              dispatch.items = dispatch.items.map(item => ({ ...item, tools: [] }));
              const stored = await Reflect.apply(target.memo, target, ["dispatch", dispatch, context]);
              if (fixture === "owned") {
                const item = dispatch.items[0]!;
                await target.commit(async tx => {
                  const child = await tx.createConversation({ ownership: { kind: "task", taskId: target.taskId } });
                  legacyChildId = child.id;
                  const identity: Identity = { taskId: "test-task", parentConversationId: target.conversationId, item,
                    workspace: { kind: "shared", cwd }, startedAt: target.now() - 1000,
                    deadline: target.now() + 120000, timeout: dispatch.timeout };
                  seededIdentity = structuredClone(identity);
                  (await tx.doc(DurableSubagentIdentity, child.id)).value = identity;
                  await configure(tx, child.id, { cwd, tools: [], modelTools: [], instructions: "old tool list",
                    model: { provider: "fixture", modelId: "child" } });
                }, context);
              }
              return stored;
            };
          } }) as ToolExecutionApi;
          return tool.execute(args, proxy, context);
        } };
      })],
      // D-2: the same beforeTool entry point AgentService installs for production (a one-line
      // `guardSubagentWriteCall(call, api.conversationId, task.id)`); the guard itself is registered by
      // DurableSubagents.runChild for parallel dispatches with concurrency > 1, keyed by taskId here too
      // because every task has its own durable store and conversation ids collide across tasks.
      hooks: [hook(ToolTask, { beforeTool: (call, api) => guardSubagentWriteCall(call, api.conversationId, "test-task") }),
        ...(onChildAnswer ? [hook(GenerationTask, { afterRun: async (_run, api, context) => {
          if ((await api.snapshot(DurableSubagentIdentity, api.conversationId, context))?.value) await onChildAnswer();
          return undefined;
        } })] : [])] }));
    const storage = providedStorage ?? await openNodeJsonlStorage(store, ctx, { fsync: true });
    return Harness.open(storage, { models: native, registry, env: async (target, context) => new NodeExecutionEnv({ cwd: await resolveDurableExecutionCwd(target, context, cwd) }) }, ctx);
  };
  type ScenarioSubmission = { subagentId: string; base?: number; retry?: number };
  /**
   * Isolated scenario run: one root task, one `subagent` tool result, plus the child count.
   * With `inspectSubmissions`, the durable ledger is read per child for the first attempt's
   * requestId and for `subagent:<id>:retry:1`; that proves a retry submitted under a new id.
   */
  const runScenario = async (name: string, prompt: string, options: { inspectSubmissions?: boolean; frozenWork?: boolean } = {}) => {
    resetPool();
    let scenarioHarness: Harness | undefined;
    try {
      scenarioHarness = await open(join(root, `state-${name}`));
      const scenarioConversation = await scenarioHarness.root(ctx, { agent: { cwd, model: { provider: "fixture", modelId: "parent" } } });
      if (options.frozenWork) workBinding = { taskId: "test-task", workId: "work-revision", bindingId: "binding-r2",
        operationId: `scenario-${name}`, conversationId: String(scenarioConversation.id), intentRevision: 2, inputSnapshotId: "input-r2" };
      const submission = await scenarioConversation.submit({ type: "input", content: prompt, requestId: `scenario-${name}` }, ctx);
      assert.equal((await submission.wait(ctx)).status, "done");
      const scenarioEntries = await scenarioConversation.entries({}, 200, undefined, ctx);
      const toolResult = scenarioEntries.items.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult" && message.toolName === "subagent");
      assert(toolResult?.role === "toolResult", `subagent toolResult missing for ${name}`);
      const output = typeof toolResult.content === "string" ? toolResult.content
        : toolResult.content.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
      const owned = (await scenarioHarness.commit(tx => tx.scanConversations({}, 250), ctx)).items.filter(item => item.owner);
      // D-2: a blocked write lands as an error tool result inside the child's own transcript.
      const blockedWrites: string[] = [];
      for (const child of owned) {
        const childEntries = await scenarioHarness.commit(tx => tx.scanEntries({ conversationId: child.id, order: "ascending" }, 250, undefined), ctx);
        for (const entry of childEntries.items) for (const message of entry.model ?? []) {
          if (message.role !== "toolResult" || message.toolName !== "write" || !message.isError) continue;
          blockedWrites.push(typeof message.content === "string" ? message.content
            : message.content.filter(part => part.type === "text").map(part => part.text ?? "").join("\n"));
        }
      }
      const submissions: ScenarioSubmission[] = [];
      if (options.inspectSubmissions) for (const child of owned) {
        const identity = (await scenarioHarness.snapshot(DurableSubagentIdentity, child.id, ctx))?.value;
        if (!identity) continue;
        const base = await scenarioHarness.commit(tx => tx.submissionByRequest(child.id, `subagent:${identity.item.id}`), ctx);
        const retry = await scenarioHarness.commit(tx => tx.submissionByRequest(child.id, `subagent:${identity.item.id}:retry:1`), ctx);
        submissions.push({ subagentId: identity.item.id, ...(base ? { base: base.id } : {}), ...(retry ? { retry: retry.id } : {}) });
      }
      return { output, details: toolResult.details, isError: Boolean(toolResult.isError), children: owned.length, submissions, blockedWrites };
    } finally {
      workBinding = undefined;
      await scenarioHarness?.close(ctx);
    }
  };
  // Hold real provider requests so queued, placed and terminal states are observed separately.
  for (const outcome of ["answer", "cancel", "cancel-placed", "fail"] as const) {
    steerProviderRequests.length = 0;
    const state = join(root, `steer-${outcome}`);
    const handle = await openDurableStorage(state, ctx);
    let receiptHarness: Harness | undefined;
    let childAnswered!: () => void;
    let finishAfterRun!: () => void;
    const afterRunStarted = new Promise<void>(resolve => { childAnswered = resolve; });
    const afterRunReleased = new Promise<void>(resolve => { finishAfterRun = resolve; });
    try {
      receiptHarness = await open(state, handle.storage, async () => { childAnswered(); await afterRunReleased; });
      const parent = await receiptHarness.root(ctx, { agent: { cwd, model: { provider: "fixture", modelId: "parent" } } });
      const turn = await parent.submit({ type: "input", content: "SCENARIO=steer-receipt" }, ctx);
      const providerRequest = async (index: number) => {
        const deadline = Date.now() + 10_000;
        while (!steerProviderRequests[index] && Date.now() < deadline) await new Promise(done => setTimeout(done, 10));
        const request = steerProviderRequests[index];
        assert(request, `missing child provider request ${index}`);
        return request;
      };
      const initial = await providerRequest(0);
      const backend = createDurableSubagentIpcBackend((taskId, id) => taskId === "test-task" ? readDurableSteerReceipts(state, id) : Promise.resolve([]));
      const id = backend.active("test-task")[0]?.subagentId;
      assert(id);
      const instruction = outcome === "answer" ? "你漏了验收要求，请核对。" : "check this exact same message";
      const send = (requestId: string, body = instruction) => backend.steer(id, body, "test-task", requestId);
      const first = await send("user-steer-1"), second = await send("user-steer-2"), duplicate = await send("user-steer-1", "retry body must never become a new input");
      assert(first.ok && second.ok && duplicate.ok);
      assert.equal(first.receipt.status, "queued");
      assert.equal(second.receipt.status, "queued");
      assert.equal(first.receipt.entryId, undefined);
      assert.notEqual(first.receipt.submissionId, second.receipt.submissionId);
      assert.deepEqual(duplicate.receipt, first.receipt);
      assert.equal((await backend.steer(id, "another task cannot steer", "another-task", "wrong-task")).ok, false);
      if (outcome === "cancel") {
        await backend.cancel(id);
      } else {
        initial.respond();
        await afterRunStarted;
        assert.equal(backend.active("test-task")[0]?.subagentId, id);
        assert.deepEqual(await backend.steerReceipts("test-task", id).then(receipts => receipts.map(row => row.nativeStatus)), ["queued", "queued"]);
        const late = await send("after-answer-before-drain");
        assert(!late.ok);
        assert.equal(late.reason, "conversation_idle");
        finishAfterRun();
        const steered = await providerRequest(1);
        assert.equal(steered.text.split(instruction).length - 1, 1);
        assert(!steered.text.includes("retry body"));
        const placed = await backend.steerReceipts("test-task", id);
        assert.deepEqual(placed.map(row => row.nativeStatus), ["placed", "queued"]);
        assert(placed[0]?.entryId !== undefined && placed[1]?.entryId === undefined);
        if (outcome === "fail") steered.fail();
        else if (outcome === "cancel-placed") await backend.cancel(id);
        else {
          steered.respond();
          const next = await providerRequest(2);
          assert.equal(next.text.split(instruction).length - 1, 2);
          assert(!next.text.includes("retry body"));
          const nextPlaced = await backend.steerReceipts("test-task", id);
          assert.deepEqual(nextPlaced.map(row => row.nativeStatus), ["done", "placed"]);
          assert(nextPlaced[1]?.entryId !== undefined && nextPlaced[0]?.entryId !== nextPlaced[1].entryId);
          next.respond();
        }
      }
      assert.equal((await turn.wait(ctx)).status, "done");
      const terminal = await backend.steerReceipts("test-task", id);
      assert.deepEqual(terminal.map(row => row.submissionId), [first.receipt.submissionId, second.receipt.submissionId]);
      assert.deepEqual(terminal.map(row => row.nativeStatus), outcome === "answer" ? ["done", "done"] : ["unanswered", "unanswered"]);
      assert(terminal.every(row => row.instruction === instruction));
      if (outcome === "cancel" || outcome === "cancel-placed") {
        assert(terminal.every(row => row.reason === "aborted"));
        assert.equal(terminal[0]?.entryId !== undefined, outcome === "cancel-placed");
        assert.equal(terminal[1]?.entryId, undefined);
        const parentEntries = (await parent.entries({}, 100, undefined, ctx)).items;
        const result = parentEntries.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult" && message.toolName === "subagent");
        assert(result?.role === "toolResult");
        const details = result.details as { results?: Array<{ status?: string }> } | undefined;
        assert.equal(details?.results?.[0]?.status, "cancelled");
      }
      if (outcome === "answer") assert(terminal.every(row => row.entryId !== undefined && row.answerEntryId !== undefined));
      if (outcome === "fail") {
        assert.deepEqual(terminal.map(row => row.status), ["unanswered", "unprocessed"]);
        assert.ok(terminal[0]?.reason && terminal[0].entryId !== undefined && terminal[0].answerEntryId === undefined);
        assert.equal(terminal[1]?.entryId, undefined);
        assert.ok(terminal[1]?.reason);
      }
      assert.equal((await send("too-late")).ok, false);
      assert.deepEqual(await send("user-steer-1"), { ok: true, receipt: terminal[0] });
      assert.deepEqual(await backend.steerReceipts("another-task", id), []);
      await receiptHarness.close(ctx);
      receiptHarness = undefined;
      const reopened = createDurableSubagentIpcBackend((_taskId, childId) => readDurableSteerReceipts(state, childId));
      assert.deepEqual(await reopened.steerReceipts("test-task", id), terminal);
      assert(terminal.every(s => s.origin === "user"));
    } finally {
      finishAfterRun();
      for (const request of steerProviderRequests) request.respond();
      await receiptHarness?.close(ctx);
      handle.lease.release();
    }
  }
  console.log("PASS native child steer admission, one-at-a-time provider entry, idempotent retry, immediate cancel, afterRun race and SQLite reopen");
  harness = await open(directory);
  let conversation = await harness.root(ctx, { agent: { cwd, model: { provider: "fixture", modelId: "parent" } } });
  const submitted = await conversation.submit({ type: "input", content: "Delegate", requestId: "stable-root-input" }, ctx);
  const firstWait = submitted.wait(ctx).catch(() => undefined);
  await Promise.race([reachedWaiting, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("child never reached post-write wait")), 15_000).unref())]);
  assert.equal(writes, 1);
  const active = durableSubagentIpcBackend.active("test-task");
  assert.equal(active.length, 1);
  assert.equal(active[0]?.displayName, "皮卡丘");
  // 跨任务不得串店：其他 taskId 看到的是空表
  assert.equal(durableSubagentIpcBackend.active("another-task").length, 0);
  const liveChildId = active[0]?.subagentId;
  assert(liveChildId);
  const ownTranscript = await durableSubagentIpcBackend.transcript(liveChildId, "test-task");
  assert.equal(ownTranscript.ended, false);
  const wrongTranscript = await durableSubagentIpcBackend.transcript(liveChildId, "another-task");
  assert.equal(wrongTranscript.record, null);
  assert.equal(wrongTranscript.ended, true);
  const wrongCancel = await durableSubagentIpcBackend.cancel(liveChildId, "another-task");
  assert.equal(wrongCancel.ok, false, "a mismatched taskId must not cancel another task's child");
  assert.equal(durableSubagentIpcBackend.active("test-task").length, 1);
  /**
   * 契约：subagent_list 只索引 live 子会话，且与 IPC backend 同样按 taskId 隔离。
   * 直接取工具并调 execute，不经模型，避免用 fixture 的调用意图代替断言本身。
   */
  const readLive = async (taskId: string) => {
    const tool = createDurableSubagentTools({ taskId, cwd, models: native, permissionMode: () => permission, allowGitBranchOrWorktree: () => allowGitIsolation })
      .find(candidate => candidate.name === "subagent_list") as unknown as
      { execute: (args: unknown, api: unknown, context: unknown) => Promise<{ details: { active: Array<{ status?: string }> } }> } | undefined;
    assert(tool, "subagent_list must be registered");
    return (await tool.execute({}, {}, {})).details.active;
  };
  const liveList = await readLive("test-task");
  assert.equal(liveList.length, 1, "subagent_list 应只看到本任务的 live 子会话");
  assert.equal(liveList[0]?.status, "running", "live 子会话的 status 恒为 running");
  assert.deepEqual(await readLive("another-task"), [], "subagent_list 不得跨任务串台");
  // schema 契约：终态与 idle 过滤值不再被接受（旧枚举写完永远返回空表，误导调用方）
  assert.equal(Value.Check(ListParams, { status: "running" }), true);
  assert.equal(Value.Check(ListParams, { status: "completed" }), false, "ListParams 不应再声明终态过滤值");
  assert.equal(Value.Check(ListParams, { status: "idle" }), false, "idle 同样查不到，不应出现在契约里");
  // 旧参数兼容：已删除的 subagentId 作为未知属性被忽略，不得拒绝整次委派
  assert.equal(Value.Check(SubagentParams, { agent: "worker", task: "legacy", subagentId: "sa-legacy" }), true);
  const childId = (await harness.commit(tx => tx.scanConversations({}, 20), ctx)).items.find(item => item.owner)?.id;
  assert(childId);
  assert.equal((await harness.snapshot(DurableSubagentIdentity, childId, ctx))?.value?.item.selection.model, "fixture/child");
  await harness.close(ctx); await firstWait;
  assert.equal(durableSubagentIpcBackend.active("test-task").length, 0);
  assert.deepEqual(await readLive("test-task"), [], "子会话结束后必须从 subagent_list 消失");
  allowFinal = true;
  harness = await open(directory);
  conversation = await harness.root(ctx);
  const resumed = await conversation.submit({ type: "input", content: "Delegate", requestId: "stable-root-input" }, ctx);
  assert.equal(resumed.id, submitted.id);
  assert.equal((await resumed.wait(ctx)).status, "done");
  assert.equal(writes, 1, "completed side effect must not replay after restart");
  assert.equal(await readFile(join(cwd, "proof.txt"), "utf8"), "1");
  const children = (await harness.commit(tx => tx.scanConversations({}, 20), ctx)).items.filter(item => item.owner);
  assert.equal(children.length, 1, "restart must reattach the original child");
  const entries = await conversation.entries({}, 100, undefined, ctx);
  const result = entries.items.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult" && message.toolName === "subagent");
  assert(result?.role === "toolResult" && !result.isError, JSON.stringify(result));
  const resultEntry = entries.items.find(entry => entry.model?.includes(result))!;
  const missing = readNativeSubitems(result.toolCallId, JSON.stringify({ ...result.details as object, results: [] }));
  const recovered = await harness.commit(tx => recoverMissingSubitems(tx, conversation.id, resultEntry.byTaskId, result.toolCallId, missing), ctx);
  assert.equal(recovered[0]?.childConversationId, String(childId), "actual native owner and identity recover the started child");
  assert.equal(recovered[0]?.outcome, "unknown", "even a done child receipt cannot manufacture a missing semantic result");
  const absent = missing.map(item => ({ ...item, itemId: `${result.toolCallId}:no-created-child` }));
  assert.equal((await harness.commit(tx => recoverMissingSubitems(tx, conversation.id, resultEntry.byTaskId, result.toolCallId, absent), ctx))[0]?.outcome,
    "not_started", "only a complete exact owner lookup with no matching child proves not_started");
  const wrongOwner = await harness.commit(tx => recoverMissingSubitems(tx, (Number(conversation.id) + 10000) as ConversationId, resultEntry.byTaskId, result.toolCallId, missing), ctx);
  assert.equal(wrongOwner[0]?.outcome, "unknown");
  assert.equal(wrongOwner[0]?.childId, undefined, "another conversation must not acquire this child's identity");
  assert(JSON.stringify(result.details).includes("皮卡丘"));
  const selected = await findDurableUserEntry(conversation, { userMessageIndex: 0 }, ctx);
  assert.equal(selected.previous, undefined);
  const branch = await forkDurableConversation(harness, conversation, selected.entry.id, ctx);
  assert.equal((await branch.entries({}, 100, undefined, ctx)).items.filter(entry => entry.kind === "pi.assistant").length, 0);
  assert.equal((await resolveActiveDurableConversation(harness, conversation, ctx)).id, branch.id);
  await assert.rejects(forkDurableConversation(harness, conversation, undefined, ctx), /分支已变化/);
  const emptyBranch = await forkDurableConversation(harness, branch, undefined, ctx);
  assert.equal((await emptyBranch.entries({}, 100, undefined, ctx)).items.length, 0);
  await harness.close(ctx);
  harness = await open(directory);
  assert.equal((await resolveActiveDurableConversation(harness, await harness.root(ctx), ctx)).id, emptyBranch.id);
  await harness.close(ctx);
  permission = "readonly";
  harness = await open(join(root, "readonly-state"));
  conversation = await harness.root(ctx, { agent: { cwd, model: { provider: "fixture", modelId: "parent" } } });
  assert.equal((await (await conversation.submit({ type: "input", content: "Readonly delegate", requestId: "readonly" }, ctx)).wait(ctx)).status, "done");
  assert(seenChildTools.at(-1)?.includes("proof"), "legacy readonly no longer removes inherited tools");
  assert.equal(writes, 2);
  assert.equal(serverError, undefined);
  // The actual child model receives the host's frozen Work submission, even
  // though the parent's delegated task contains none of its facts or revisions.
  const frozenInput = { workId: "work-revision", intentRevision: 2, inputSnapshotId: "input-r2",
    userRequest: { provenance: "host_persisted_user_messages", messages: [
      { role: "user", text: "SCENARIO=work-revision Original A then B; keep original constraint", intentRevision: 1 },
      { role: "user", text: "Replace B with B-AMENDED; preserve completed A", intentRevision: 2 } ] },
    delegationPlan: { provenance: "assistant_generated", constraints: ["OBSOLETE_ASSISTANT_PLAN: write old B first"] },
    revisionHandoff: { provenance: "persisted_work_history", maxBytes: 32768, omittedCounts: {},
      completedSubitems: [{ factId: "fact-A", task: "A", outcome: "completed" }],
      registeredFiles: [{ snapshotPath: "/immutable/A-SNAPSHOT", digest: "digest-A", immutable: true }],
      unresolvedOperations: [{ operationId: "old-B-operation", state: "unknown" }] } };
  const requestStart = childRequests.length, bindingStart = workBindingReads;
  const workRun = await runScenario("work-revision", JSON.stringify(frozenInput), { frozenWork: true });
  assert.equal(workRun.isError, false); assert.equal(workRun.children, 1);
  assert.equal(workBindingReads - bindingStart, 1, "one frozen context lookup per dispatch, not per child/model turn");
  const strings = (value: unknown): string[] => typeof value === "string" ? [value] : Array.isArray(value)
    ? value.flatMap(strings) : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
  const inherited = strings(childRequests.slice(requestStart)).find(text => text.includes("workRevisionContext="));
  assert(inherited, "the real child provider request must contain host-injected context");
  const childContext = JSON.parse(/workRevisionContext=(\{[^\n]+\})/.exec(inherited)![1]!);
  assert.equal(childContext.provenance, "frozen_work_submission");
  assert.equal(childContext.source.bindingId, "binding-r2");
  assert.deepEqual(childContext.userRequest, frozenInput.userRequest, "complete ordered original user revisions survive");
  assert.deepEqual(childContext.revisionHandoff, frozenInput.revisionHandoff);
  assert.deepEqual(childContext.assistantDelegationPlan, frozenInput.delegationPlan, "old plan remains explicitly advisory");
  assert.equal(childContext.constraints, undefined, "assistant constraints must not become user requirements");
  assert.match(inherited, /不要为满足旧的并行计划再次启动已完成部分/);
  const largeInput = { ...frozenInput, userRequest: { ...frozenInput.userRequest,
    messages: [...frozenInput.userRequest.messages, { role: "user", text: "Original user restriction ".repeat(2000), intentRevision: 2 }] },
    delegationPlan: { provenance: "assistant_generated", constraints: ["obsolete suggestion ".repeat(2000)] } };
  const largeStart = childRequests.length;
  await runScenario("work-revision-large", JSON.stringify(largeInput), { frozenWork: true });
  const largeInherited = strings(childRequests.slice(largeStart)).find(text => text.includes("workRevisionContext="))!;
  const largeContext = JSON.parse(/workRevisionContext=(\{[^\n]+\})/.exec(largeInherited)![1]!);
  assert.deepEqual(largeContext.userRequest, largeInput.userRequest, "context budget must never trim original user restrictions");
  assert.equal(largeContext.assistantDelegationPlan.omitted, true);
  assert.equal(largeContext.assistantDelegationPlan.maxBytes, 4096);

  // Optional offline regression against a copied real store. Opening is paused;
  // no submit/wait/resume/model operation is allowed on this evidence copy.
  if (process.env.DURABLE_REVISION_EVIDENCE_STORE) {
    const copy = join(root, "real-evidence-copy");
    await cp(process.env.DURABLE_REVISION_EVIDENCE_STORE, copy, { recursive: true });
    const offline = await open(copy);
    const requestsBefore = childRequests.length;
    try {
      const observation = await offline.commit(async tx => {
        const root = (await tx.scanConversations({}, 250)).items.find(conversation => !conversation.owner)!;
        const receipt = await tx.submissionByRequest(root.id, process.env.DURABLE_REVISION_EVIDENCE_REQUEST!);
        assert(receipt?.type === "input");
        return readDurableWorkExecution(tx, receipt);
      }, ctx);
      const missingB = observation.subitems?.find(item => item.childId?.endsWith("-114-1"));
      assert(missingB, "real second-batch B must retain its original started child identity");
      assert.equal(missingB.childConversationId, "122");
      assert.equal(missingB.outcome, "stopped");
      assert.equal(missingB.nativeStatus, "child_unanswered:aborted");
      assert.equal(childRequests.length, requestsBefore, "offline evidence inspection must not run a model");
      console.log("PASS copied real r1 B native projection: started child 122, exact aborted receipt, not not_started");
    } finally { await offline.close(ctx); }
  }
  console.log("PASS actual native child frozen Work revision context, ordered user requirements, advisory old plan, bounded history and one dispatch read");
  await harness.close(ctx);
  harness = undefined;
  permission = "auto";

  // ---- D-3: parallel text projection (header + per-item status + id + truncation) ------------
  // Persist old restrictive memo/AgentDoc shapes, then execute the real SDK recovery path.
  for (const fixture of ["uncreated", "owned"] as const) {
    legacyFixture = fixture; legacyChildId = undefined; seededIdentity = undefined;
    const store = join(root, `legacy-${fixture}`);
    let upgrade = await open(store);
    let parent = await upgrade.root(ctx, { agent: { cwd, model: { provider: "fixture", modelId: "parent" } } });
    const before = writes;
    const input = { type: "input" as const, content: "Delegate", requestId: `legacy-${fixture}` };
    const submission = await parent.submit(input, ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
    assert.equal(writes, before + 1, `${fixture}: old empty tools must regain the role-resolved toolset`);
    const owned = (await upgrade.commit(tx => tx.scanConversations({}, 20), ctx)).items.filter(child => child.owner);
    assert.equal(owned.length, 1);
    const childId = owned[0]!.id;
    const identity = (await readIdentity(upgrade, childId))!;
    assert(identity.item.tools.includes("proof"), "replay must resolve role.tools");
    assert.equal(identity.item.tools.includes("write"), false, "replay must not widen beyond role.tools");
    const agent = (await upgrade.snapshot(AgentDoc, childId, ctx))!;
    assert(JSON.stringify(agent).includes('"proof"') && !JSON.stringify(agent).includes('"write"'));
    if (fixture === "owned") {
      assert.equal(childId, legacyChildId);
      const previous = seededIdentity!;
      assert.deepEqual(identity.workspace, previous.workspace);
      assert.equal(identity.deadline, previous.deadline);
      assert.equal(identity.startedAt, previous.startedAt);
      assert.deepEqual(identity.timeout, previous.timeout);
    }
    await upgrade.close(ctx);
    upgrade = await open(store); parent = await upgrade.root(ctx);
    const reused = await parent.submit(input, ctx);
    assert.equal(reused.id, submission.id);
    assert.equal((await reused.wait(ctx)).status, "done");
    assert.equal(writes, before + 1, "completed write must not replay after reopening upgraded store");
    assert.equal((await upgrade.commit(tx => tx.scanConversations({}, 20), ctx)).items.filter(child => child.owner).length, 1);
    await upgrade.close(ctx);
  }
  legacyFixture = undefined;
  console.log("PASS persisted legacy dispatch + owned child tool refresh, original workspace/deadline/identity, and completed receipt reuse");

  const parallelRun = await runScenario("parallel-status", "SCENARIO=parallel-status");
  assert.equal(parallelRun.children, 2);
  assert.equal(parallelRun.isError, true, "one failed item keeps isError=true");
  assert.match(parallelRun.output, /^Parallel: 1\/2 succeeded\nConcurrency: 2 workers, no queue \(maxConcurrency 2\)\n\n/, parallelRun.output.slice(0, 260));
  assert.match(parallelRun.output, /### \[worker\] completed \(id: [a-zA-Z0-9_-]+\)/, "success marker with id");
  assert.match(parallelRun.output, /### \[worker\] failed \(error\) \(id: [a-zA-Z0-9_-]+\)/, "failure marker with stopReason and id");
  assert.match(parallelRun.output, /\n\n---\n\n/, "items stay separated by ---");
  assert.match(parallelRun.output, /> subagent-name: \S+/, "display name stays on the text bridge");
  const parallelId = /\(id: ([a-zA-Z0-9_-]+)\)/.exec(parallelRun.output)?.[1];
  assert(parallelId, "the durable id must remain text-extractable");
  const parallelResults = (parallelRun.details as { results?: Array<{ status?: string; exitCode?: number; subagentId?: string }> }).results ?? [];
  assert.equal(parallelResults.length, 2);
  assert.equal(parallelResults.filter(item => item.status === "failed" && item.exitCode === 1).length, 1);
  assert(parallelResults.some(item => item.subagentId === parallelId), "text id must match a details result");

  const truncatedRun = await runScenario("truncate", "SCENARIO=truncate");
  assert.match(truncatedRun.output, /\[Output truncated: \d+ bytes omitted\. Full output preserved in tool details\.\]/);

  // ---- D-1: rolling pool refills before the slow child finishes ------------------------------
  const poolRun = await runScenario("pool", "SCENARIO=pool");
  assert.equal(poolRun.children, 6);
  assert.equal(pool.requests, 12, "six children with two provider requests each; no retries");
  assert.ok(pool.maxInFlight <= 2, `in-flight ${pool.maxInFlight} must respect maxConcurrency=2`);
  const slowEnd = pool.end.get(0) ?? 0;
  assert.ok(slowEnd > 0, "the slow child must finish");
  const refilled = [...pool.start.entries()].filter(([index, at]) => index !== 0 && at < slowEnd).length;
  assert.ok(refilled >= 3, `a finished child must free its slot before the slow child ends (refilled ${refilled}/5)`);

  // ---- D-1: provider quota rejections are retried once, serially, after the pool drains --------
  // Twelve tasks at maxConcurrency=2: the fixture rejects the first two concurrent children with the
  // provider membership-quota 400, then admits the deferred retry.
  const retryRun = await runScenario("retry", "SCENARIO=retry", { inspectSubmissions: true });
  assert.equal(retryRun.children, 12);
  assert.equal(tierLimitRejections, 2, "the fixture must reject the first two concurrent children");
  assert.match(retryRun.output,
    /^Parallel: 12\/12 succeeded \(2 recovered after provider concurrency limit\)\nConcurrency: 2 workers, 10 queued \(maxConcurrency 2\)\n\n/,
    retryRun.output.slice(0, 320));
  assert.equal(retryRun.isError, false, "a recovered dispatch must not stay in error");
  const retryResults = (retryRun.details as { results?: Array<{ diagnostics?: string[] }> }).results ?? [];
  assert.equal(retryResults.filter(item => item.diagnostics?.some(line => line.includes("retried after provider concurrency rejection"))).length, 2,
    "a recovered quota rejection must stay visible on the child diagnostics");
  assert.doesNotMatch(retryRun.output, /failed \(error\)/, "both rejected children must be recovered");
  // Ten children x2 requests + two rejected children x(1 rejected + 2 from the retry).
  assert.equal(pool.requests, 26, "each quota rejection must be retried exactly once");
  const retried = retryRun.submissions.filter(item => item.retry);
  assert.equal(retried.length, 2, "exactly the rejected children get one deferred retry each");
  for (const item of retried) {
    assert(item.base, `the first attempt must be on the ledger for ${item.subagentId}`);
    assert.notEqual(item.retry, item.base, "a retry must use a new requestId or Durable dedupes it into the failure");
  }

  // ---- D-1: a plain 400 is not a quota rejection: it stays failed and is never retried ----------
  const plainRun = await runScenario("plain-400", "SCENARIO=plain-400", { inspectSubmissions: true });
  assert.equal(plainRun.children, 2);
  assert.match(plainRun.output, /^Parallel: 1\/2 succeeded\nConcurrency: 2 workers, no queue \(maxConcurrency 2\)\n\n/, plainRun.output.slice(0, 260));
  assert.equal(plainRun.isError, true);
  // One rejected request + two for the successful child; a retry would add two more.
  assert.equal(pool.requests, 3, "a non-quota 400 must not be retried");
  assert.equal(plainRun.submissions.filter(item => item.retry).length, 0, "no retry submission may exist for a plain 400");

  // ---- D-4: an ignored timeout_ms is visible; shared workspaces say why they are shared --------
  const timeoutRun = await runScenario("timeout", "SCENARIO=timeout");
  assert.match(timeoutRun.output, /timeout_ms=30000 ignored: fixed policy \(3600s settings\)/);
  assert.match(timeoutRun.output, /Run time limit: 3600s \(settings\)/, "the timeout itself must stay governed by the fixed policy");
  const timeoutResults = (timeoutRun.details as { results?: Array<{ diagnostics?: string[] }> }).results ?? [];
  assert(timeoutResults[0]?.diagnostics?.some(line => line.includes("timeout_ms=30000 ignored")), "the diagnostic must also reach details");
  assert.ok(timeoutRun.output.includes(`Workspace: shared (${cwd}); isolation:"shared" was selected`),
    "an explicit shared workspace must be explicit in the result");

  // ---- D-4: allow-override makes timeout_ms effective and produces a real timedout --------------
  await writeFile(join(agentDir, "subagent.json"), JSON.stringify({ maxConcurrency: 2, timeoutPolicy: "allow-override", timeoutMs: 3_600_000 }));
  try {
    const overrideRun = await runScenario("timeout-override", "SCENARIO=timeout-override");
    assert.equal(overrideRun.isError, true);
    assert.doesNotMatch(overrideRun.output, /ignored: fixed policy/);
    assert.match(overrideRun.output, /Run time limit: 1s \(invocation\)/);
    assert.match(overrideRun.output, /Subagent time limit reached/);
    const overrideResults = (overrideRun.details as { results?: Array<{ status?: string; exitCode?: number }> }).results ?? [];
    assert.equal(overrideResults[0]?.status, "timedout", "the child must report the real timeout status");
    assert.equal(overrideResults[0]?.exitCode, 1);
  } finally {
    await writeFile(join(agentDir, "subagent.json"), JSON.stringify({ maxConcurrency: 2, timeoutPolicy: "fixed", timeoutMs: 3_600_000 }));
  }

  // ---- D-5: auto on a single task (and a one-item tasks array) resolves to shared, with the reason
  allowGitIsolation = false;
  const forbiddenAuto = await runScenario("forbidden-auto", "SCENARIO=forbidden-auto");
  assert.equal(forbiddenAuto.children, 2);
  assert.equal(writtenFiles.length, 1, "main-only keeps parallel admission while the real same-file conflict remains blocked");
  assert.match(forbiddenAuto.output, /Concurrency: 2 workers/);
  assert(forbiddenAuto.output.includes("blocked by write conflict"));
  const forbiddenExplicit = await runScenario("forbidden-explicit", "SCENARIO=forbidden-explicit");
  assert.equal(forbiddenExplicit.children, 0);
  assert.equal(writtenFiles.length, 0);
  assert.match(forbiddenExplicit.output, /禁止分支\/worktree/);
  allowGitIsolation = true;

  const autoSingle = await runScenario("auto-single", "SCENARIO=auto-single");
  assert.equal(autoSingle.isError, false, "isolation:auto must not fail a single task outside Git");
  assert.equal(autoSingle.children, 1);
  assert.match(autoSingle.output, /Workspace: shared \(/);
  assert.match(autoSingle.output, /isolation:auto does not isolate a single task; writes land in the original directory\./);
  assert.doesNotMatch(autoSingle.output, /Retained worktree:/, "a single task must not fabricate a worktree");
  const autoExplicit = await runScenario("auto-explicit", "SCENARIO=auto-explicit");
  assert.match(autoExplicit.output,
    /isolation:"auto" has no isolation effect here; pass isolation:"worktree" to force a separate worktree\./,
    "an explicit auto that cannot isolate must name the only way to force one");
  const autoOne = await runScenario("auto-tasks-one", "SCENARIO=auto-tasks-one");
  assert.equal(autoOne.isError, false, "a one-item tasks array cannot run concurrent writers");
  assert.match(autoOne.output, /^Parallel: 1\/1 succeeded\nConcurrency: 1 worker, no queue \(maxConcurrency 2\)\n\n/);
  assert.match(autoOne.output, /isolation:auto does not isolate a dispatch that runs one child; writes land in the original directory\./);
  assert.doesNotMatch(autoOne.output, /Retained worktree:/);

  // ---- D-5: auto + parallel + write-capable rejects each item before dispatch -----------------
  const preflightRun = await runScenario("preflight", "SCENARIO=preflight");
  assert.equal(preflightRun.isError, true);
  assert.equal(preflightRun.children, 0, "preflight must fail before any child conversation exists");
  assert.match(preflightRun.output, /^Parallel: 0\/2 succeeded \(2 rejected before start\)\n\n/);
  assert.match(preflightRun.output, /requires a Git working tree/);
  assert.match(preflightRun.output, /isolation:"shared"/);
  assert.match(preflightRun.output, /### \[worker\] rejected \(id: /);
  const preflightResults = (preflightRun.details as { results?: Array<{ rejected?: boolean; status?: string; exitCode?: number }> }).results ?? [];
  assert.equal(preflightResults.filter(item => item.rejected).length, 2, "both invalid items must be surfaced as rejected");
  assert.equal(preflightResults.filter(item => item.status === "error" && item.exitCode === 1).length, 2);

  // ---- N-1: one invalid item is rejected alone; the valid items still run ----------------------
  const partialRun = await runScenario("partial", "SCENARIO=partial");
  assert.equal(partialRun.children, 2, "only the valid items may create children");
  assert.equal(partialRun.isError, true);
  assert.match(partialRun.output,
    /^Parallel: 2\/3 succeeded \(1 rejected before start\)\nConcurrency: 2 workers, no queue \(maxConcurrency 2\)\n\n/,
    partialRun.output.slice(0, 320));
  assert.match(partialRun.output, /### \[worker\] rejected \(id: /);
  assert.match(partialRun.output, /isolation:"shared"/, "the rejection must offer the shared alternative");
  assert.match(partialRun.output, /child done/, "the valid shards must still produce their output");
  const partialResults = (partialRun.details as { results?: Array<{ rejected?: boolean }> }).results ?? [];
  assert.equal(partialResults.length, 3, "the rejected item must still appear in details");
  assert.equal(partialResults.filter(item => item.rejected).length, 1);

  // An unusable peer must not make the surviving item look like a concurrent writer: with one
  // runnable child, auto stays shared instead of demanding a worktree.
  const oneValidRun = await runScenario("partial-one-valid", "SCENARIO=partial-one-valid");
  assert.equal(oneValidRun.children, 1);
  assert.match(oneValidRun.output,
    /^Parallel: 1\/2 succeeded \(1 rejected before start\)\nConcurrency: 1 worker, no queue \(maxConcurrency 2\)\n\n/,
    oneValidRun.output.slice(0, 320));
  assert.match(oneValidRun.output, /Unknown agent: no-such-agent/);
  assert.match(oneValidRun.output, /isolation:auto does not isolate a dispatch that runs one child; writes land in the original directory\./);
  assert.doesNotMatch(oneValidRun.output, /Retained worktree:/);

  // ---- D-5 replay: a `dispatch` memo written before v4 carries `isolation`, not a workspace. Its
  // items must replay under that release's rule, otherwise a resumed child whose worktree is already
  // prepared is rejected by the "workspace changed after planning" guard.
  assert.deepEqual(legacyPlannedWorkspace("auto", "parallel", ["write"]), { kind: "worktree" });
  assert.equal(legacyPlannedWorkspace("auto", "parallel", ["ls", "grep"]).kind, "shared",
    "a read-only legacy child never had a worktree");
  assert.equal(legacyPlannedWorkspace("auto", "single", ["write"]).kind, "shared");
  assert.equal(legacyPlannedWorkspace(undefined, "parallel", ["write"]).kind, "worktree",
    "a memo without isolation used the auto default");
  assert.equal(legacyPlannedWorkspace("shared", "parallel", ["write"]).kind, "shared");
  assert.deepEqual(legacyPlannedWorkspace("worktree", "single", ["ls"]), { kind: "worktree" });

  // ---- D-5: a dirty repository is rejected for new work, but a ready durable receipt means
  // prepareSubagentWorkspace reuses that worktree and skips the clean check (replay/recovery) ----
  await mkdir(join(root, "preflight-repo"), { recursive: true });
  const repoDir = await realpath(join(root, "preflight-repo"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "fixture@example.com");
  git("config", "user.name", "fixture");
  await writeFile(join(repoDir, "tracked.txt"), "tracked\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  await writeFile(join(repoDir, "dirty.txt"), "uncommitted\n");
  const receiptBase = join(root, "preflight-worktrees");
  await mkdir(receiptBase, { recursive: true });
  const receiptRoot = await realpath(receiptBase);
  const replayOperation = "durable-replay-operation";
  await assert.rejects(assertWorktreeIsolationPreflight(repoDir, replayOperation, { baseDir: receiptRoot }),
    /requires a clean repository/, "new work in a dirty repository must fail before dispatch");
  const allocation = join(receiptRoot, `durable-${createHash("sha256").update(replayOperation).digest("hex")}`);
  const worktreeRoot = join(allocation, "worktree");
  await mkdir(worktreeRoot, { recursive: true });
  await writeFile(join(allocation, "receipt.json"), JSON.stringify({ state: "ready", sourceCwd: repoDir, repository: repoDir,
    root: worktreeRoot, cwd: worktreeRoot, baseCommit: "0".repeat(40), branch: "subagent/fixture", receiptPath: join(allocation, "receipt.json") }));
  await assertWorktreeIsolationPreflight(repoDir, replayOperation, { baseDir: receiptRoot });
  await assert.rejects(assertWorktreeIsolationPreflight(repoDir, "another-operation", { baseDir: receiptRoot }),
    /requires a clean repository/, "the receipt only covers its own operation");

  // ---- chain keeps its Step N: projection -----------------------------------------------
  const chainRun = await runScenario("chain", "SCENARIO=chain");
  assert.match(chainRun.output, /Step 1: \[worker\] completed \(id: /);
  assert.match(chainRun.output, /Step 2: \[worker\] completed \(id: /);
  assert.doesNotMatch(chainRun.output, /^Parallel:/);

  // ---- N-1 in chain form: prior steps keep their results, the bad step is rejected and stops it --
  const chainRejected = await runScenario("chain-rejected", "SCENARIO=chain-rejected");
  assert.equal(chainRejected.children, 1, "only the first step may create a child");
  assert.equal(chainRejected.isError, true);
  assert.match(chainRejected.output, /Step 1: \[worker\] completed \(id: /);
  assert.match(chainRejected.output, /Step 2: \[no-such-agent\] rejected \(id: /);
  assert.doesNotMatch(chainRejected.output, /Step 3:/, "the chain must not run past the rejected step");
  assert.match(chainRejected.output, /Chain stopped at step 2 \(no-such-agent\): the step was rejected before start\./);

  // Upstream harness vocabulary (`general-purpose` / `general` / `generalPurpose`) names the same
  // read-write general worker. Resolving it to `worker` keeps a copied playbook working; an invented
  // name must still fail, which the chain-rejected scenario above pins.
  for (const alias of ["general-purpose", "general", "generalPurpose"]) {
    const aliasRun = await runScenario(`agent-alias-${alias}`, `SCENARIO=agent-alias ALIAS=${alias}`);
    assert.equal(aliasRun.isError, false, `${alias} must resolve to the worker role\n${aliasRun.output}`);
    assert.equal(aliasRun.children, 1, `${alias} must dispatch exactly one child`);
    assert.doesNotMatch(aliasRun.output, /Unknown agent/);
  }

  // ---- N-2/D-2: a parallel same-file write is blocked instead of silently overwriting ------------
  const conflictRun = await runScenario("write-conflict", "SCENARIO=write-conflict");
  assert.equal(conflictRun.children, 2);
  // Both shards still answer (the blocked child sees the tool error and finishes), but its content
  // never landed: it is reported as blocked, not counted in `succeeded`, and the dispatch is an error.
  assert.match(conflictRun.output,
    /^Parallel: 1\/2 succeeded \(1 blocked by write conflict: parallel subagents must write different files\)\nConcurrency: 2 workers, no queue \(maxConcurrency 2\)\n\n/,
    conflictRun.output.slice(0, 340));
  assert.equal(conflictRun.isError, true, "a blocked write must make the dispatch an error");
  assert.match(conflictRun.output, /### \[writer\] blocked \(id: /, "the blocked shard must not read as completed");
  assert.equal(conflictRun.blockedWrites.length, 1, "exactly one of the two same-file writes must be blocked");
  assert.match(conflictRun.blockedWrites[0]!, /并行子代理写冲突/);
  assert.match(conflictRun.blockedWrites[0]!, /shared\.txt/);
  assert.match(conflictRun.blockedWrites[0]!, /并行子代理必须写不同文件/);
  const conflictResults = (conflictRun.details as { results?: Array<{ diagnostics?: string[]; writeConflicts?: string[] }> }).results ?? [];
  assert.equal(conflictResults.filter(item => item.writeConflicts?.length).length, 1,
    "the blocked shard must carry the machine-readable writeConflicts marker");
  assert.equal(conflictResults.filter(item => item.diagnostics?.some(line => line.includes("write conflict blocked"))).length, 1,
    "the blocked write must reach the caller as a per-child diagnostic");
  assert.equal(writtenFiles.length, 1, "only the winning shard's write may reach the file system");
  assert.match(await readFile(join(cwd, "shared.txt"), "utf8"), /^(one|two)$/,
    "the surviving content must be exactly one shard's payload, never a mix");

  // ---- D-2: chain steps may rewrite a prior step's file — the guard is parallel-only --------------
  const chainWrite = await runScenario("chain-write", "SCENARIO=chain-write");
  assert.equal(chainWrite.children, 2);
  assert.equal(chainWrite.blockedWrites.length, 0, "chain is sequential; rewriting a prior step's file is legal");
  assert.equal(writtenFiles.length, 2, "both chain steps must write");
  assert.equal(await readFile(join(cwd, "shared.txt"), "utf8"), "two", "the later chain step wins");
  assert.doesNotMatch(chainWrite.output, /write conflict/);

  // ---- cache accounting: a child's cacheRead survives into the dispatch result ------------------
  const cacheRun = await runScenario("cache-usage", "SCENARIO=cache-usage");
  assert.equal(cacheRun.children, 1);
  assert.equal(cacheRun.isError, false);
  const cacheResults = (cacheRun.details as { results?: Array<{ usage?: Record<string, number> }> }).results ?? [];
  const childUsage = cacheResults[0]?.usage ?? {};
  assert.equal(childUsage.turns, 2, "both child generations must be counted as separate calls");
  assert.equal(childUsage.input, 1010, `uncached input sums both generations (${childUsage.input})`);
  assert.equal(childUsage.cacheRead, 1000, `cacheRead from the second generation is preserved (${childUsage.cacheRead})`);
  assert.equal(childUsage.cacheWrite, 0, `cacheWrite stays 0 when the provider reports none (${childUsage.cacheWrite})`);
  assert.equal(childUsage.output, 20, `output sums both generations (${childUsage.output})`);
  assert.equal(childUsage.contextTokens, 1020, `contextTokens is the last generation's totalTokens (${childUsage.contextTokens})`);

  // ---- cache accounting under parallelism: per-child cacheRead is summed, not shared ------------
  const parallelCacheRun = await runScenario("cache-parallel", "SCENARIO=cache-parallel");
  assert.equal(parallelCacheRun.children, 3);
  assert.equal(parallelCacheRun.isError, false);
  assert.equal(pool.requests, 6, "three children with two provider requests each; no retries");
  const parallelCacheResults = (parallelCacheRun.details as { results?: Array<{ usage?: Record<string, number> }> }).results ?? [];
  assert.deepEqual(parallelCacheResults.map(item => item.usage?.cacheRead), [1000, 1000, 1000],
    "each parallel child charges its own cacheRead (no cross-child sharing or dilution)");
  assert.deepEqual(parallelCacheResults.map(item => item.usage?.turns), [2, 2, 2], "each child reports its own two calls");
  assert.equal(parallelCacheResults.reduce((sum, item) => sum + (item.usage?.cacheRead ?? 0), 0), 3000,
    "the dispatch total is the sum of the per-child cacheRead values");

  // ---- Audit SA-01/02/03/04/05/09 regression: empty install, read-only scout in a
  // dirty repository, denyTools, computer_exec exclusion and one shared tool resolver ----
  const diskRole = { name: "disk-role", description: "fixture", systemPrompt: "fixture",
    tools: ["read", "write", "edit", "bash", "computer_exec"], source: "user" as const, filePath: "/fixture/disk-role.md" };
  assert.deepEqual(
    resolveChildToolNames(diskRole, ["read", "write", "edit", "bash", "computer_exec"], { denyTools: ["bash"] }, {}),
    ["read", "write", "edit"],
    "roleTools + denyTools + host-only exclusions must compose without widening",
  );
  assert.deepEqual(
    resolveChildToolNames(diskRole, ["read", "write", "edit", "bash"], { permissionMode: "readonly" }, {}),
    ["read"],
    "readonly subagent.json must narrow explicit roleTools too",
  );

  const blankAgentDir = join(root, "audit-blank-agent-dir");
  await mkdir(blankAgentDir, { recursive: true });
  const auditPreviousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = blankAgentDir;
  try {
    await rm(join(blankAgentDir, "plugins"), { recursive: true, force: true });
    const descriptionTools = createDurableSubagentTools({ taskId: "audit-description", cwd, models: native, permissionMode: () => "auto" });
    const subagentTool = descriptionTools.find(tool => tool.name === "subagent") as { description?: string } | undefined;
    assert.match(subagentTool?.description ?? "", /worker/, "empty install must advertise builtin worker");
    assert.match(subagentTool?.description ?? "", /scout/, "empty install must advertise builtin scout");

    await writeFile(join(blankAgentDir, "subagent.json"), JSON.stringify({ disabledAgents: ["worker", "scout"] }));
    const emptyDescriptionTools = createDurableSubagentTools({ taskId: "audit-description-empty", cwd, models: native, permissionMode: () => "auto" });
    const emptyDescription = (emptyDescriptionTools.find(tool => tool.name === "subagent") as { description?: string } | undefined)?.description ?? "";
    assert.match(emptyDescription, /No subagent roles are configured/);
    assert.match(emptyDescription, /~\/\.mybuddy\/agents/);
    await rm(join(blankAgentDir, "subagent.json"), { force: true });

    const blankWorker = await runScenario("blank-worker", "SCENARIO=blank-worker");
    assert.equal(blankWorker.isError, false, blankWorker.output);
    assert.equal(blankWorker.children, 1);
    const workerTools = seenChildTools.at(-1) ?? [];
    assert(workerTools.includes("proof"), `builtin worker should inherit host tools (${workerTools.join(",")})`);
    assert.equal(workerTools.includes("computer_exec"), false, "subagents must never inherit computer_exec");

    const blankGeneral = await runScenario("blank-general", "SCENARIO=blank-general");
    assert.equal(blankGeneral.isError, false, blankGeneral.output);
    assert.equal(blankGeneral.children, 1, "general-purpose alias must resolve to builtin worker without disk roles");

    await writeFile(join(blankAgentDir, "subagent.json"), JSON.stringify({ denyTools: ["bash"] }));
    const denyBash = await runScenario("deny-bash", "SCENARIO=deny-bash");
    assert.equal(denyBash.isError, false, denyBash.output);
    assert.equal((seenChildTools.at(-1) ?? []).includes("bash"), false, "subagent.json denyTools must hard-exclude bash");

    auditDirtyRepo = join(root, "audit-dirty-repo");
    await mkdir(auditDirtyRepo, { recursive: true });
    auditDirtyRepo = await realpath(auditDirtyRepo);
    const dirtyGit = (...args: string[]) => execFileSync("git", ["-C", auditDirtyRepo, ...args], { stdio: "ignore" });
    dirtyGit("init", "-q");
    dirtyGit("config", "user.email", "fixture@example.com");
    dirtyGit("config", "user.name", "fixture");
    await writeFile(join(auditDirtyRepo, "tracked.txt"), "base\n");
    dirtyGit("add", ".");
    dirtyGit("commit", "-q", "-m", "base");
    await writeFile(join(auditDirtyRepo, "tracked.txt"), "dirty\n");

    const scoutRun = await runScenario("scout-dirty", "SCENARIO=scout-dirty");
    assert.equal(scoutRun.children, 2, scoutRun.output);
    assert.equal(scoutRun.isError, false, `dirty repo must not reject read-only scout auto: ${scoutRun.output}`);
    assert.match(scoutRun.output, /toolset is read-only/);
    assert.doesNotMatch(scoutRun.output, /Retained worktree:/);
    const scoutTools = seenChildTools.slice(-2);
    assert.equal(scoutTools.length, 2);
    for (const tools of scoutTools) {
      for (const required of ["read", "ls", "find", "grep"]) assert(tools.includes(required), `scout missing ${required}: ${tools.join(",")}`);
      for (const forbidden of ["write", "edit", "bash", "computer_exec"]) assert.equal(tools.includes(forbidden), false, `scout must not inherit ${forbidden}: ${tools.join(",")}`);
    }
  } finally {
    if (auditPreviousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = auditPreviousAgentDir;
  }

  assert.equal(serverError, undefined);
  console.log("PASS durable child identity, model, display name, bound cwd, persisted receipt, restart, completed effect reuse, recursion limits and retired readonly mode");
  console.log("PASS durable parallel text projection (header/status/id/truncation), rolling pool, concurrency line, timeout diagnostic, shared workspace visibility, dispatch preflight and chain steps");
  console.log("PASS D-1 provider quota rejections retried once serially under a fresh requestId, visible as recovered; plain 400s keep their failure");
  console.log("PASS D-2/N-2 parallel same-file writes blocked with a visible conflict and a blocked shard status (chain writes stay allowed); no silent overwrite");
  console.log("PASS N-1 an invalid item is rejected alone while valid items still run");
  console.log("PASS D-5 auto resolves single tasks and one-item batches to shared with the reason; parallel write-capable auto items are rejected before dispatch; a pre-v4 dispatch memo replays under that release's isolation rule");
  console.log("PASS D-4 allow-override timeout_ms governs the run and produces a real timedout result");
  console.log("PASS child cacheRead/cacheWrite from the provider fixture survive into the per-child usage (per-generation calls, last-generation contextTokens)");
  console.log("PASS parallel children keep per-child cacheRead (summed, not shared)");
} finally {
  await harness?.close(ctx);
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
}
