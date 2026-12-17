import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ExecutionFailureRepository } from "../src/main/agent/ExecutionFailureRepository";
import { classifyMcpToolCall } from "../src/main/security/McpSideEffectPolicy";
import { createMcpSideEffectExtension } from "../src/main/agent/mcp-side-effect-extension";

const db = new Database(":memory:");
db.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY); INSERT INTO tasks VALUES ('task');");
const failures = new ExecutionFailureRepository(db);
const active = { taskId: "task", executionId: "execution", assistantMessageId: "assistant" };

try {
  const readonly = classifyMcpToolCall("mcp__freecad_get_document", {}, ["freecad"]);
  assert(readonly && !readonly.sideEffect, "readonly MCP must stay outside side-effect evidence");
  const exact = classifyMcpToolCall("mcp__my_server_update_file", { path: "secret.txt" }, ["my-server"]);
  assert.equal(exact?.identity.providerId, "my-server");
  assert.equal(exact?.identity.shortToolName, "update_file");
  assert.equal(exact?.sideEffect, true);

  let toolCallHook: ((event: any) => Promise<any>) | undefined;
  let runtimeReady = false;
  createMcpSideEffectExtension({ taskId: "task", taskRoot: process.cwd(), providerIds: ["penpot"],
    getPermissionMode: () => "auto", requestApproval: async () => true,
    resolveExecutionContext: () => active,
    executionFailures: failures, ensureRuntimeReady: async () => { if (!runtimeReady) throw new Error("runtime offline"); }
  })({ on(type: string, callback: any) { if (type === "tool_call") toolCallHook = callback; } } as any);
  assert(toolCallHook);
  const runtimeBlocked = await toolCallHook({ toolCallId: "runtime-fail", toolName: "mcp__penpot_update_file", input: {} });
  assert.equal(runtimeBlocked?.block, true);
  const runtimeFailure = failures.list("task").find((item) => item.causeCode === "mcp-runtime-not-ready");
  assert(runtimeFailure);
  assert.equal(runtimeFailure.phase, "prepare");
  assert.equal(runtimeFailure.sideEffects, "none");
  runtimeReady = true;
  const runtimeAllowed = await toolCallHook({ toolCallId: "runtime-ok", toolName: "mcp__penpot_update_file", input: {} });
  assert.equal(runtimeAllowed, undefined);
  assert(failures.list("task").find((item) => item.id === runtimeFailure.id)?.resolvedAt, "runtime readiness success resolves prior prepare failure");

  console.log("MCP execution evidence: PASS (single classifier, readonly exclusion, runtime failure evidence, recovery)");
} finally {
  db.close();
}
