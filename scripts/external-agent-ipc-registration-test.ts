/**
 * 外部 Agent（ACP）IPC 注册面 + handler 行为。
 *
 * 这一组断言存在的理由：`5178b71` 删终端 IPC 时带走了 9 个 `ExternalAgentIpc` handler，
 * typecheck 完全绿灯（字符串 channel 只在运行时解析），于是整条 ACP 设置面静默失效。
 * 所以这里不 grep 源码，而是拿 fake `ipcMain` 调真实注册函数，再看每个 channel 拿到什么回执。
 */
import assert from "node:assert/strict";
import { EXTERNAL_AGENT_HANDLED_CHANNELS, registerExternalAgentIpc } from "../src/main/external-agent/registerIpc";
import { ExternalAgentIpc, type ExternalAgentId } from "../src/shared/external-agent";
import type { ExternalAgentRuntime } from "../src/main/external-agent/ExternalAgentRuntime";

let passed = 0;
const ok = (label: string): void => { passed += 1; console.log(`  ✓ ${label}`); };

type Handler = (event: unknown, ...args: unknown[]) => unknown;

function harness(options: { runtime?: boolean } = {}) {
  const handlers = new Map<string, Handler>();
  const writes: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const appSettings: {
    disabledExternalAgentIds?: string[];
    externalAgentConfigSelections?: Record<string, Record<string, string | boolean>>;
  } = {};
  const runtime = {
    listAgents: (refresh?: boolean) => { calls.push(`listAgents:${String(refresh)}`); return [{ agentId: "claude", enabled: true }]; },
    testAgent: async (agentId: ExternalAgentId) => { calls.push(`testAgent:${agentId}`); return { ok: true }; },
    active: (taskId?: string) => { calls.push(`active:${String(taskId)}`); return [{ runId: "r1" }]; },
    history: (taskId: string) => { calls.push(`history:${taskId}`); return { messages: [{ id: 1 }], runs: [] }; },
    prompt: (req: { taskId: string }) => { calls.push(`prompt:${req.taskId}`); return { ok: true, runId: "run-1" }; },
    cancel: (runId?: string, taskId?: string) => { calls.push(`cancel:${String(runId)}:${String(taskId)}`); return { ok: true, message: "cancelled" }; },
    resolvePermission: (req: { runId: string }) => { calls.push(`resolvePermission:${req.runId}`); return { ok: true, message: "approved" }; },
  };
  registerExternalAgentIpc({
    ipcMain: {
      handle: (channel: string, handler: Handler) => { handlers.set(channel, handler); return undefined as never; },
    } as never,
    getRuntime: () => (options.runtime === false ? undefined : runtime as unknown as ExternalAgentRuntime),
    settings: {
      getAppSettings: () => appSettings,
      updateAppSettings: async (partial) => { writes.push(partial as Record<string, unknown>); Object.assign(appSettings, partial); return appSettings; },
    },
  });
  return { handlers, writes, calls, appSettings };
}

const invoke = async (h: { handlers: Map<string, Handler> }, channel: string, ...args: unknown[]): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  assert.ok(handler, `channel ${channel} 必须已注册 handler`);
  return await handler({}, ...args);
};

// ---------- 1. 注册面 ----------
const base = harness();
assert.deepEqual([...base.handlers.keys()].sort(), [...EXTERNAL_AGENT_HANDLED_CHANNELS].sort());
assert.equal(base.handlers.size, 9);
assert.equal(base.handlers.has(ExternalAgentIpc.event), false, "推送 channel 不能注册成 handle");
for (const channel of EXTERNAL_AGENT_HANDLED_CHANNELS) {
  assert.equal(typeof base.handlers.get(channel), "function");
}
ok("9 个 ExternalAgentIpc channel 全部挂载 handler，event 推送不注册");

// ---------- 2. listAgents ----------
assert.deepEqual(await invoke(base, ExternalAgentIpc.listAgents), [{ agentId: "claude", enabled: true }]);
assert.ok(base.calls.includes("listAgents:false"), "缺省 refresh 必须是 false");
await invoke(base, ExternalAgentIpc.listAgents, true);
assert.ok(base.calls.includes("listAgents:true"), "refresh=true 要透传");
ok("listAgents 透传 refresh 并返回列表");

const noRuntime = harness({ runtime: false });
assert.deepEqual(await invoke(noRuntime, ExternalAgentIpc.listAgents), []);
ok("Runtime 未就绪时 listAgents 返回空列表而不是抛错");

// ---------- 3. setEnabled ----------
const enabledHarness = harness();
await invoke(enabledHarness, ExternalAgentIpc.setEnabled, "claude", false);
assert.deepEqual(enabledHarness.appSettings.disabledExternalAgentIds, ["claude"]);
assert.equal(enabledHarness.writes.length, 1, "一次调用一次写");
await invoke(enabledHarness, ExternalAgentIpc.setEnabled, "claude", false);
assert.deepEqual(enabledHarness.appSettings.disabledExternalAgentIds, ["claude"], "重复禁用不得重复入列");
await invoke(enabledHarness, ExternalAgentIpc.setEnabled, "gemini", false);
assert.deepEqual(enabledHarness.appSettings.disabledExternalAgentIds, ["claude", "gemini"]);
await invoke(enabledHarness, ExternalAgentIpc.setEnabled, "claude", true);
assert.deepEqual(enabledHarness.appSettings.disabledExternalAgentIds, ["gemini"]);
assert.equal(enabledHarness.writes.length, 4);
assert.deepEqual(await invoke(enabledHarness, ExternalAgentIpc.setEnabled, "gemini", true), [{ agentId: "claude", enabled: true }]);
ok("setEnabled 幂等增删 disabledExternalAgentIds 并回列");

const enabledNoRuntime = harness({ runtime: false });
assert.deepEqual(await invoke(enabledNoRuntime, ExternalAgentIpc.setEnabled, "claude", false), []);
assert.equal(enabledNoRuntime.writes.length, 0, "Runtime 缺失时不得写设置");
ok("Runtime 缺失时 setEnabled 不写设置");

// ---------- 4. setConfigOption ----------
const cfg = harness();
await invoke(cfg, ExternalAgentIpc.setConfigOption, { agentId: "claude", configId: "  ", value: "x" });
assert.equal(cfg.writes.length, 0, "空 configId 不得写设置");
await invoke(cfg, ExternalAgentIpc.setConfigOption, { agentId: "claude", configId: "mode", value: "fast" });
assert.deepEqual(cfg.appSettings.externalAgentConfigSelections, { claude: { mode: "fast" } });
await invoke(cfg, ExternalAgentIpc.setConfigOption, { agentId: "claude", configId: "verbose", value: true });
assert.deepEqual(cfg.appSettings.externalAgentConfigSelections, { claude: { mode: "fast", verbose: true } });
await invoke(cfg, ExternalAgentIpc.setConfigOption, { agentId: "claude", configId: "mode", value: "" });
assert.deepEqual(cfg.appSettings.externalAgentConfigSelections, { claude: { verbose: true } }, "空值等于删除该项");
await invoke(cfg, ExternalAgentIpc.setConfigOption, { agentId: "claude", configId: "verbose", value: "" });
assert.equal("claude" in (cfg.appSettings.externalAgentConfigSelections ?? {}), false, "最后一项删掉时连 agent 键一起回收");
ok("setConfigOption 增删选项、空 configId 与空值都被正确处理");

// ---------- 5. test ----------
const testHarness = harness();
assert.deepEqual(await invoke(testHarness, ExternalAgentIpc.test, "claude"), { ok: true });
const testNoRuntime = harness({ runtime: false });
await assert.rejects(() => invoke(testNoRuntime, ExternalAgentIpc.test, "claude"), /未初始化/);
ok("test 透传 agentId，Runtime 缺失时报「未初始化」");

// ---------- 6. prompt（关键回归：不得再依赖已删除的 prepareExternalCliMemory） ----------
const promptHarness = harness();
assert.deepEqual(await invoke(promptHarness, ExternalAgentIpc.prompt, { taskId: "t-1" }), { ok: true, runId: "run-1" });
assert.ok(promptHarness.calls.includes("prompt:t-1"));
const promptNoRuntime = harness({ runtime: false });
await assert.rejects(() => invoke(promptNoRuntime, ExternalAgentIpc.prompt, { taskId: "t-1" }), /未初始化/);
assert.equal(promptNoRuntime.calls.length, 0);
ok("prompt 直接交给 Runtime（旧实现里的 prepareExternalCliMemory 已不存在）");

// ---------- 7. cancel / resolvePermission 降级 ----------
const cancelNoRuntime = harness({ runtime: false });
assert.deepEqual(await invoke(cancelNoRuntime, ExternalAgentIpc.cancel, "run-1", "t-1"), { ok: false, message: "External Agent Runtime 未初始化" });
assert.deepEqual(await invoke(cancelNoRuntime, ExternalAgentIpc.resolvePermission, { runId: "run-1" }), { ok: false, message: "External Agent Runtime 未初始化" });
const live = harness();
assert.deepEqual(await invoke(live, ExternalAgentIpc.cancel, "run-1", "t-1"), { ok: true, message: "cancelled" });
assert.deepEqual(await invoke(live, ExternalAgentIpc.resolvePermission, { runId: "run-1" }), { ok: true, message: "approved" });
ok("cancel / resolvePermission 缺失时返回 ok:false，存在时透传结果");

// ---------- 8. active / history 缺省形状 ----------
const empty = harness({ runtime: false });
assert.deepEqual(await invoke(empty, ExternalAgentIpc.active), []);
assert.deepEqual(await invoke(empty, ExternalAgentIpc.history, "t-1"), { messages: [], runs: [] });
ok("active 缺省 []、history 缺省空会话（渲染层不会因 undefined 崩）");

console.log(`\nexternal-agent-ipc-registration: ${passed} checks PASS`);
