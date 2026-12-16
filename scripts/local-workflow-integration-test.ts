import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "@babel/parser";
import { traverseFast } from "@babel/types";
import { POTATO_TAG_ID } from "../src/shared/mode-profile";
import { normalizePstackSettings } from "../src/shared/pstack";
import { checkProviderRecovery, providerFixtureResponse } from "./pstack-provider-recovery-fixture";
import { assertTagCase, seedTagCase, tagCases, tagFixtureReply } from "./coding-tag-fixture";

// Persisted sessions require both domain services and window-backed tools before opening.
const bootstrap = parse(readFileSync("src/main/index.ts", "utf8"), { sourceType: "module", plugins: ["typescript"] });
const startupBodies: import("@babel/types").Node[] = [];
traverseFast(bootstrap, node => {
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression" || node.callee.computed
    || node.callee.property.type !== "Identifier" || node.callee.property.name !== "then") return;
  const ready = node.callee.object;
  if (ready.type !== "CallExpression" || ready.callee.type !== "MemberExpression" || ready.callee.computed
    || ready.callee.object.type !== "Identifier" || ready.callee.object.name !== "app"
    || ready.callee.property.type !== "Identifier" || ready.callee.property.name !== "whenReady") return;
  const callback = node.arguments[0];
  if (callback?.type === "ArrowFunctionExpression" || callback?.type === "FunctionExpression") startupBodies.push(callback.body);
});
assert.equal(startupBodies.length, 1, "one app-ready composition owns service startup");
const startupCalls = new Map<string, number[]>();
// GatewayService 现在按需懒加载：恢复通道发生在 getGatewayService().then(gw => gw.restoreChannels())，
// 接收者不再是名为 gatewayService 的变量，所以再按方法名记录一份位置。
const startupMethods = new Map<string, number[]>();
traverseFast(startupBodies[0]!, node => {
  if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "createWindow") {
    assert(typeof node.start === "number");
    startupCalls.set("createWindow", [...(startupCalls.get("createWindow") ?? []), node.start]);
  }
  if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed
    && node.callee.object.type === "Identifier" && node.callee.property.type === "Identifier") {
    const key = `${node.callee.object.name}.${node.callee.property.name}`;
    assert.equal(typeof node.start, "number");
    startupCalls.set(key, [...(startupCalls.get(key) ?? []), node.start!]);
    const method = node.callee.property.name;
    startupMethods.set(method, [...(startupMethods.get(method) ?? []), node.start!]);
  }
});
function startupPosition(call: string): number {
  const positions = startupCalls.get(call) ?? [];
  assert.equal(positions.length, 1, `bootstrap must call ${call} exactly once`);
  return positions[0]!;
}
const initialization = startupPosition("agentService.init");
const recoveryStart = startupPosition("agentService.resumePersistedTasks");
const windowCreation = startupCalls.get("createWindow")?.[0];
assert(typeof windowCreation === "number", "bootstrap must create the window-backed tool hosts");
assert(initialization < windowCreation && windowCreation < recoveryStart,
  "initialize AgentService, attach the browser/UI hosts, then resume persisted tasks");
for (const retired of ["workNotificationHost.start", "agentService.setWorkNotificationWake", "agentService.setBotContinuationDelivery"]) {
  assert.equal(startupCalls.has(retired), false, `${retired} must not boot standalone Bot background services`);
}
for (const dependency of ["setSelectionContextResolver", "setArtifactDomain", "setGadgetDomain", "setLocalWorkflowServices"]) {
  assert(startupPosition(`agentService.${dependency}`) < initialization,
    `install ${dependency} before agentService.init()`);
}
for (const producer of ["cronService.start", "restoreChannels", "memoryGatewayController.start", "remoteAccessController.start"]) {
  // Memory Gateway may also be started later by an IPC handler; the last call is bootstrap.
  const position = producer.includes(".") ? startupCalls.get(producer)?.at(-1) : startupMethods.get(producer)?.at(-1);
  assert(typeof position === "number" && position > recoveryStart, `${producer} must wait for persisted task recovery`);
}

const root = mkdtempSync(join(tmpdir(), "mybuddy-local-workflow-"));
process.env.HOME = root;
process.env.USERPROFILE = root;
const config = join(root, ".mybuddy");
process.env.PI_CODING_AGENT_DIR = config;
mkdirSync(config, { recursive: true });
const requests: string[] = [];
// pstack 配置外置在 <mybuddyDir>/pstack.json；每个新任务装配 potato 时读取一次。
const writePstackSettings = (settings?: unknown) =>
  writeFileSync(join(config, "pstack.json"), JSON.stringify(normalizePstackSettings(settings)));
/**
 * DurableLoopGuard appends runtime notices (`[PROGRESS]`, `[LOOP_GUARD]`, budget lines) as extra
 * text blocks, so a `function_call_output` is the tool's JSON payload followed by those notes.
 * Scan the leading complete JSON value (respecting strings and nesting) and ignore the tail.
 */
function parseToolOutputJson<T = any>(output: unknown): T | undefined {
  const text = String(output);
  const start = text.search(/\S/u);
  if (start < 0 || (text[start] !== "{" && text[start] !== "[")) return undefined;
  let depth = 0, inString = false, escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, index + 1)) as T; } catch { return undefined; }
      }
    }
  }
  return undefined;
}
const toolOutputs = (body: { input?: { type?: string; output?: unknown }[] }) =>
  (body.input ?? []).filter(item => item.type === "function_call_output").map(item => String(item.output));
type FixtureStep = [string, Record<string, unknown>] | null;
type OrchestrationBoard = { order: string[]; units: { id: string; status: string }[]; inbox: unknown[] };
type BlockedView = { phase?: string; block?: string; steps?: string[]; completed?: unknown[]; current?: { id?: string } };
type DelegateReceipt = { models?: string[]; children?: string[] };
type VerifyReceipt = { command?: string; passed?: boolean; exitCode?: number; outcome?: string };
const verifyShell = process.platform === "win32" ? "powershell" : "bash";
let parentRounds = 0;
const workflowCalls: [string, Record<string, unknown>][] = [
  ["pstack_workflow", { action: "status" }],
  // preferredPlaybook 的出厂值是 auto，只作提示；start 必须显式点名可用剧本或技能。
  ["pstack_workflow", { action: "start" }],
  ["pstack_workflow", { action: "start", playbook: "runtime-forensics" }],
  ["read", { path: "check.cjs" }],
  ["write", { path: "tested.txt", content: "verified\n" }],
  ...["capture", "reduce", "experiment", "source", "report"].map(stage =>
    ["pstack_workflow", { action: "advance", stage, note: "Inspected the isolated fixture and its check." }] as [string, Record<string, unknown>]),
  ["pstack_workflow", { action: "verify", shell: process.platform === "win32" ? "powershell" : "bash", command: "node --test check.cjs" }],
  ["pstack_workflow", { action: "complete" }],
];
let orchRound = 0;
const orchestrationCalls: [string, Record<string, unknown>][] = [
  ["pstack_workflow", { action: "start", playbook: "orchestrate" }],
  ["pstack_orchestrate", { action: "unit", id: "parser", track: "core", brief: "Read tested.txt" }],
  ["pstack_orchestrate", { action: "unit", id: "client", brief: "Inspect a caller", dependencies: ["parser"] }],
  ["pstack_orchestrate", { action: "dispatch", id: "client", role: "how-explorer" }],
  ["pstack_orchestrate", { action: "dispatch", id: "parser", role: "how-explorer" }],
  ["pstack_workflow", { action: "verify", shell: process.platform === "win32" ? "powershell" : "bash", command: "node --test check.cjs" }],
  ["pstack_orchestrate", { action: "verify", id: "parser" }],
  ["pstack_orchestrate", { action: "drain" }],
  ["pstack_orchestrate", { action: "frontier", order: ["parser", "client"] }],
  ["pstack_orchestrate", { action: "status" }],
  ["pstack_workflow", { action: "block", note: "Waiting for the caller specification" }],
];
// 零配置全链路：pstack.json 与 subagent.json 都不存在，bug-fix 剧本在同一个 prompt 里一次跑通。
const zeroConfigSteps: FixtureStep[] = [
  ["pstack_workflow", { action: "start", playbook: "bug-fix" }],
  ["pstack_workflow", { action: "advance", stage: "reproduce", note: "Reproduced the missing receipt in the isolated fixture." }],
  ["pstack_delegate", { role: "how-explorer", tasks: ["Inspect check.cjs and tested.txt for the missing receipt."] }],
  ["pstack_workflow", { action: "advance", stage: "diagnose", note: "The explorer traced the missing receipt to tested.txt." }],
  ["pstack_delegate", { role: "bug-fix", tasks: ["Record verified in tested.txt."] }],
  ["write", { path: "tested.txt", content: "verified\n" }],
  ["pstack_workflow", { action: "advance", stage: "fix", note: "Recorded the verified receipt." }],
  ["pstack_workflow", { action: "verify", shell: verifyShell, command: "node --test check.cjs" }],
  ["pstack_workflow", { action: "advance", stage: "verify", note: "The focused check passed on the current workspace." }],
  ["pstack_workflow", { action: "advance", stage: "sequence", note: "The change is one independently verifiable unit." }],
  ["pstack_workflow", { action: "advance", stage: "handoff", note: "Delivered the receipt and the check result." }],
  ["pstack_workflow", { action: "complete" }],
];
let zeroConfigRound = 0;
// 进行中热重载：第一轮 prompt 在 block 之后用 null 结束本轮；第二轮 prompt 从 resume 继续。
const reloadSteps: FixtureStep[] = [
  ["pstack_workflow", { action: "start", playbook: "bug-fix" }],
  ["pstack_workflow", { action: "advance", stage: "reproduce", note: "Reproduced the missing receipt in the isolated fixture." }],
  ["pstack_workflow", { action: "verify", shell: verifyShell, command: "sh check.sh" }],
  ["pstack_delegate", { role: "how-explorer", tasks: ["Inspect check.cjs and tested.txt for the missing receipt."] }],
  ["pstack_workflow", { action: "block", note: "Waiting for the configured check command and role models." }],
  null,
  ["pstack_workflow", { action: "resume" }],
  ["pstack_delegate", { role: "how-explorer", tasks: ["Inspect check.cjs and tested.txt for the missing receipt."] }],
  ["pstack_workflow", { action: "advance", stage: "diagnose", note: "The explorer traced the missing receipt to tested.txt." }],
  ["pstack_delegate", { role: "bug-fix", tasks: ["Record verified in tested.txt."] }],
  ["write", { path: "tested.txt", content: "verified\n" }],
  ["pstack_workflow", { action: "advance", stage: "fix", note: "Recorded the verified receipt." }],
  ["pstack_workflow", { action: "verify", shell: verifyShell, command: "sh check.sh" }],
  ["pstack_workflow", { action: "advance", stage: "verify", note: "The configured check passed on the current workspace." }],
  ["pstack_workflow", { action: "advance", stage: "sequence", note: "The change is one independently verifiable unit." }],
  ["pstack_workflow", { action: "advance", stage: "handoff", note: "Delivered the receipt and the check result." }],
  ["pstack_workflow", { action: "complete" }],
];
let reloadRound = 0;
const childRounds = new Map<string, number>();
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString();
  requests.push(raw);
  const body = JSON.parse(raw);
  let call: [string, Record<string, unknown>] | undefined;
  let answer = "CRON_ACTUAL_OK";
  // pstack 工具只挂在 potato 父会话上；子代理请求没有 pstack_workflow，继续走下面的子代理/默认分支。
  const parentTools = Array.isArray(body.tools) && body.tools.some((tool: { name?: string }) => tool.name === "pstack_workflow");
  const fixture = providerFixtureResponse(raw, body.model);
  const tagCase = /CODING_TAG_CASE_([a-z-]+)/.exec(raw)?.[1];
  if (tagCase) {
    const reply = tagFixtureReply(tagCase, body);
    call = reply.call; answer = reply.answer;
  } else if (fixture) {
    if (fixture.quota) {
      response.writeHead(402,{"content-type":"application/json"});
      response.end(JSON.stringify({error:{code:"insufficient_balance",message:'Worker account exhausted: {"reset_at":"2026-12-01T00:00:00Z"}'}}));
      return;
    }
    call=fixture.call; answer=fixture.answer ?? "";
  } else if (parentTools && raw.includes("PSTACK_ZERO_CONFIG")) {
    const step = zeroConfigSteps[zeroConfigRound++];
    if (step) { call = step; answer = "Zero-config workflow step recorded."; }
    else answer = "Zero-config workflow finished.";
  } else if (parentTools && raw.includes("PSTACK_RELOAD")) {
    const step = reloadSteps[reloadRound++];
    if (step) { call = step; answer = "Reload workflow step recorded."; }
    else answer = "Reload workflow paused.";
  } else if (body.model !== "cron") {
    // pstack 子代理：读一次真实文件，然后给出返回。
    const round = (childRounds.get(body.model) ?? 0) + 1;
    childRounds.set(body.model, round);
    if (round === 1) call = ["read", { path: "tested.txt" }];
    answer = "Inspected tested.txt and the relevant caller.";
  } else if (raw.includes("PSTACK_ORCH_RUN")) {
    call = orchestrationCalls[orchRound++];
    answer = "Waiting for the caller specification.";
  } else if (raw.includes("PSTACK_REQUIRED_GITHUB")) {
    const index = body.input.findLastIndex((item: { role?: string }) => item.role === "user" && JSON.stringify(item).includes("PSTACK_REQUIRED_GITHUB"));
    if (!body.input.slice(index + 1).some((item: { type?: string }) => item.type === "function_call_output"))
      call = ["pstack_workflow", { action: "start", playbook: "investigation" }];
  } else if (raw.includes("PSTACK_NATIVE_RUN")) {
    // 在第 3 轮提前给出纯文本回答，验证 pstack hook 会继续到真实完成。
    const round = parentRounds++;
    const step = round === 3 ? undefined : workflowCalls[round < 3 ? round : round - 1];
    if (step) { call = step; answer = "PSTACK_VERIFIED"; }
    else answer = "已经完成。";
  }
  const item = call
    ? { type: "function_call", id: `fc_${requests.length}`, call_id: `call_${requests.length}`, name: call[0], arguments: JSON.stringify(call[1]) }
    : { type: "message", id: `msg_${requests.length}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: answer, annotations: [] }] };
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const type of ["response.output_item.added", "response.output_item.done"]) response.write(`data: ${JSON.stringify({ type, output_index: 0, item })}\n\n`);
  response.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${requests.length}`, model: body.model, status: "completed", output: [item], usage: { input_tokens: 20, output_tokens: 10 } } })}\n\n`);
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");
const modelIds = ["cron", "observer", "gpt-author", "claude-observer"];
writeFileSync(join(config, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-responses", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-fixture-only", models: modelIds.map(id => ({ id, name: id, reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })) } } }));
writeFileSync(join(config, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "cron", enabledModels: modelIds.map(id => "fixture/" + id), permissionMode: "auto", memoryEnabled: false, conversationGoalContinuationEnabled: false, retry: { enabled: false }, compaction: { enabled: false } }));
writeFileSync(join(config, "auth.json"), "{}");
const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { AgentService } = await import("../src/main/agent/AgentService");
const { AppDatabase } = await import("../src/main/db/AppDatabase");
const { TaskExecutionWorkspace } = await import("../src/main/task/TaskExecutionWorkspace");
const { CronService } = await import("../src/main/cron/CronService");
const { TerminalHost } = await import("../src/main/terminal/TerminalHost");
const { TaskTerminalService } = await import("../src/main/terminal/TaskTerminalService");
const { registerLocalWorkflowTools } = await import("../src/main/capabilities/local-workflow-extension");
type ExtensionAPI = import("@earendil-works/pi-coding-agent").ExtensionAPI;
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
const db = new AppDatabase(join(root, "app.db"));
const workspaces = new TaskExecutionWorkspace(join(root, "workspaces"));
const taskRoot = workspaces.ensureTaskExecutionWorkspace("scheduled");
const runtime = await ModelRuntime.create({ authPath: join(config, "auth.json"), modelsPath: join(config, "models.json"), allowModelNetwork: false, refreshOnCreate: false });
const agent = new AgentService(db, workspaces, { models: runtime });
const host = new TerminalHost({ resolveCwd: () => root });
const terminal = new TaskTerminalService(host);
const cron = new CronService(db, agent);
agent.setLocalWorkflowServices({ cron, terminal });
await agent.init();
await agent.resumePersistedTasks();
let permission: "auto" | "readonly" = "auto";
const tools = new Map<string, Tool>();
const api: Pick<ExtensionAPI, "registerTool"> = { registerTool: tool => { tools.set(tool.name, tool); } };
registerLocalWorkflowTools(api, { taskId: "scheduled", taskRoot, services: { cron, terminal, getPermissionMode: () => permission }, terminalEnabled: true });
const invoke = async (action: Record<string, unknown>) => tools.get("automation_exec")!.execute("fixture", action, new AbortController().signal, undefined, {} as never);
try {
  assert.deepEqual([...tools.keys()], ["automation_exec", "terminal_exec"]);
  db.upsertTask({ id: "scheduled", title: "Preserved task", cwd: taskRoot, modelId: "fixture/cron", permissionMode: "auto", welcomeMode: "working", updatedAt: 1 });
  const create = { action: "create", name: "Actual AgentService", prompt: "CRON_INTEGRATION_REQUEST", schedule_type: "at", schedule_expr: new Date(Date.now() + 800).toISOString(), target: "current-task", max_runs: 1 };
  permission = "readonly";
  const created = await invoke(create);
  assert.notEqual(created.isError, true, JSON.stringify(created));
  const deadline = Date.now() + 25000;
  let run = db.listCronRuns()[0];
  while (!run || run.status === "running") {
    assert.ok(Date.now() < deadline, "real scheduled AgentService did not finish");
    await delay(50);
    run = db.listCronRuns()[0];
  }
  assert.equal(run.status, "success", JSON.stringify(run));
  assert.equal(run.taskId, "scheduled");
  assert.equal(requests.length, 1);
  assert.ok(requests[0].includes("CRON_INTEGRATION_REQUEST"));
  assert.ok(requests[0].includes("automation_exec"), "real session must advertise scheduler tool");
  assert.ok(requests[0].includes("terminal_exec"), "real session must advertise terminal tool");
  const history = await agent.loadTaskHistory("scheduled");
  assert.ok(history.messages.some(message => message.role === "assistant" && message.text.includes("CRON_ACTUAL_OK")));
  assert.equal(db.getTask("scheduled")?.cwd, taskRoot);
  assert.equal(db.getTask("scheduled")?.permissionMode, "auto");
  assert.equal(db.getCronJob(run.jobId)?.enabled, false);
  assert.equal((await invoke({ action: "runs" })).isError, undefined);
  console.log("PASS registered workflow tools + real timer + AgentService + Pi session + local HTTP model + persisted task output; no production credentials");

  const coding = agent.getModeProfile("coding");
  assert(coding.policy.presets?.some(tag => tag.id === POTATO_TAG_ID), "potato is a shipped coding tag");
  assert(!requests[0].includes("pstack_workflow"));
  const modePrompt = (mode: "coding" | "working" | "general", tag?: string) =>
    agent.assembleModePreview({ welcomeMode: mode, modePresetId: tag }).appendParts.join("\n");
  const legacy = { id: "personal-flow", label: "个人流程", promptAddon: "personal recipe" };
  agent.saveModePolicy("coding", { ...coding.policy, presets: [...coding.policy.presets ?? [], legacy] });
  assert.equal(agent.getModeProfile("coding").policy.presets?.find(tag => tag.id === legacy.id)?.promptAddon, legacy.promptAddon);
  for (const tag of [undefined, ...agent.getModeProfile("coding").policy.presets!.filter(p => p.id !== POTATO_TAG_ID).map(p => p.id)]) {
    assert(!modePrompt("coding", tag).includes("pstack_workflow"), "Only potato prescribes pstack: " + tag);
  }
  assert.match(modePrompt("coding", POTATO_TAG_ID), /本会话固定运行 pstack 原生工作流/);
  assert(modePrompt("coding", legacy.id).includes(legacy.promptAddon));
  assert(!modePrompt("working", POTATO_TAG_ID).includes("pstack_workflow"));
  assert(!modePrompt("general", "native").includes("pstack_workflow"));

  const selected = { welcomeMode: "coding" as const, modePresetId: POTATO_TAG_ID };
  const request = { ...selected, taskId: "pstack", modelId: "fixture/cron", text: "PSTACK_NATIVE_RUN 修复本地测试样例，严格看下质量，先不要合并",
    userMessageId: "pstack-input", assistantMessageId: "pstack-output" };
  db.upsertTask({ id: request.taskId, title: "Workflow", ...selected, modelId: request.modelId, updatedAt: 1 });
  const workflowRoot = workspaces.ensureTaskExecutionWorkspace(request.taskId);
  writeFileSync(join(workflowRoot, "check.cjs"), "const assert = require('node:assert/strict'); assert.equal(require('fs').readFileSync('tested.txt','utf8'), 'verified\\n'); console.log('HOST_RECEIPT_CHECK_PASSED');");
  const firstCodingRequest = requests.length;
  await agent.prompt(request, { durableAdmissionOnly: false });
  const firstBody = JSON.parse(requests[firstCodingRequest]);
  assert(firstBody.tools.some((tool: { name: string }) => tool.name === "pstack_workflow"), "potato must mount the pstack tools");
  assert(requests[firstCodingRequest].includes("The pstack native workflow for this session."), "potato must advertise the native workflow");
  assert(requests[firstCodingRequest].includes("本会话固定运行 pstack 原生工作流"), "potato mode prompt must prescribe the native workflow");
  assert(!requests[firstCodingRequest].includes("Optional pstack workflow"));
  assert.equal(parentRounds, workflowCalls.length + 2, "premature answer must trigger a continuation, then complete once");
  const codingResults = requests.slice(firstCodingRequest).flatMap(raw => JSON.parse(raw).input ?? [])
    .filter(item => item.type === "function_call_output").map(item => String(item.output));
  assert(codingResults.some(text => text.includes('"phase": "idle"') && text.includes('"preferredPlaybook": "auto"')),
    "status must come from the factory-default pstack.json");
  assert(codingResults.some(text => text.includes('"runtime-forensics"')), "status must list the enabled playbooks");
  assert(codingResults.some(text => text.includes("Select an enabled playbook or skill from status for this tag.")),
    "start must name an enabled playbook or skill instead of trusting preferredPlaybook=auto");
  assert(codingResults.some(text => text.includes('"phase": "complete"')), "the real workflow must complete");
  assert(codingResults.some(text => text.includes('"outcome": "passed"') && text.includes("HOST_RECEIPT_CHECK_PASSED")),
    "verification must record the real shell output");
  assert.equal(readFileSync(join(workflowRoot, "tested.txt"), "utf8"), "verified\n");
  console.log("PASS potato native workflow: status → explicit start → read → verify → complete with the real shell receipt");

  // pstack.json 外置配置：把 how-explorer 指向 fixture 模型后，编排派发的真实子代理必须使用它。
  writePstackSettings({ roles: { "how-explorer": { model: "fixture/observer", count: 1, isolation: "shared" } } });
  const orchRoot = workspaces.ensureTaskExecutionWorkspace("pstack-orch");
  writeFileSync(join(orchRoot, "tested.txt"), "verified\n");
  writeFileSync(join(orchRoot, "check.cjs"), readFileSync(join(workflowRoot, "check.cjs")));
  db.upsertTask({ id: "pstack-orch", title: "Orchestration", ...selected, modelId: request.modelId, updatedAt: 1 });
  const git = (...args: string[]) => execFileSync("git", ["-C", orchRoot, ...args], { encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q", "-b", "goal-board");
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@invalid", "commit", "-qm", "orchestration baseline");
  const boardSha = git("rev-parse", "HEAD");
  const verifyUnit = orchestrationCalls.find(([tool, args]) => tool === "pstack_orchestrate" && args.action === "verify");
  assert(verifyUnit);
  Object.assign(verifyUnit[1], { sha: boardSha, branch: "goal-board" });
  const goal = await agent.createConversationGoal({ taskId: "pstack-orch", title: "Verify the parser work unit", criteria: [{ text: "A native project check verified the parser." }] });
  assert(goal.ok, JSON.stringify(goal));
  const startOrch = requests.length;
  await agent.prompt({ ...request, taskId: "pstack-orch", text: "PSTACK_ORCH_RUN 编排两个任务", userMessageId: "orch-input", assistantMessageId: "orch-output" }, { durableAdmissionOnly: false });
  const orchResults: string[] = requests.slice(startOrch).flatMap(raw => JSON.parse(raw).input ?? [])
    .filter(item => item.type === "function_call_output").map(item => item.output);
  assert(orchResults.some(s => s.includes("Unit prerequisites are unverified")), "dependent unit must not start early");
  const board = orchResults.map(s => parseToolOutputJson<Partial<OrchestrationBoard>>(s))
    .find((value): value is OrchestrationBoard => !!value && !!value.order?.length && Array.isArray(value.units) && Array.isArray(value.inbox));
  assert.ok(board, orchResults.map(s => String(s).slice(0, 180)).join("\n"));
  assert.deepEqual(board.units.map((u: { id: string; status: string }) => [u.id, u.status]), [["parser", "verified"], ["client", "pending"]]);
  assert.deepEqual(board.order, ["parser", "client"]); assert.deepEqual(board.inbox, []);
  assert(requests.slice(startOrch).some(raw => JSON.parse(raw).model === "observer"), "pstack.json must configure the dispatched worker model");
  assert.equal(childRounds.get("observer"), 2, "the dispatched worker reads the real file before returning");
  const beforeClose = (await agent.getConversationGoalEvidence("pstack-orch", goal.goal.id))?.activity?.nativeEvidence;
  assert(beforeClose, "Goal's exact generation owns native orchestration evidence");
  const units = beforeClose.filter(row => row.kind === "unit");
  assert.deepEqual(units.map(row => [row.unitId, row.state]), [["parser", "running"], ["parser", "returned"], ["parser", "verified"]]);
  const verified = units.at(-1);
  assert.equal(verified?.branch, "goal-board");
  assert.equal(verified?.sha, boardSha);
  assert.equal(verified?.command, "node --test check.cjs");
  assert.equal(verified?.fingerprint, beforeClose.find(row => row.kind === "check")?.fingerprint);
  assert.equal(agent.cancelConversationGoal(goal.goal.id, "pstack-orch").ok, true);
  const replacement = await agent.createConversationGoal({ taskId: "pstack-orch", title: "An unrelated future goal" });
  assert(replacement.ok);
  await agent.releaseDurableTask("pstack-orch");
  assert.deepEqual((await agent.getConversationGoalEvidence("pstack-orch", goal.goal.id))?.activity?.nativeEvidence, beforeClose);
  assert.deepEqual((await agent.getConversationGoalEvidence("pstack-orch", replacement.goal.id))?.activity?.nativeEvidence, []);
  console.log("PASS native orchestration dependency, real nested child, unit verification, inbox drain and ordered frontier");

  // 阶段/决策轨迹的 provider 失败仍要记录真实依赖并支持恢复。
  writePstackSettings({
    roles: {
      "how-explorer": { model: "fixture/observer", count: 1 },
      "how-explainer": { model: "fixture/observer", count: 1 },
      judgment: { model: "fixture/claude-observer", count: 1 },
    },
    playbooks: { orchestrate: { parameters: { retryLimit: 0 } } },
  });
  await checkProviderRecovery(async (taskId,text,initial)=>{
    const modelId=taskId==="UNIT_PROVIDER_DECISIONS" ? "fixture/gpt-author" : request.modelId;
    if (initial) {
      const cwd=workspaces.ensureTaskExecutionWorkspace(taskId);
      writeFileSync(join(cwd,"tested.txt"),"verified\n");
      db.upsertTask({id:taskId,title:taskId,cwd,...selected,modelId,updatedAt:1});
    }
    const begin=requests.length;
    await agent.prompt({...request,taskId,text,modelId,userMessageId:taskId+"-in-"+initial,assistantMessageId:taskId+"-out-"+initial},{durableAdmissionOnly:false});
    return requests.slice(begin).filter(raw=>JSON.parse(raw).model===modelId.split("/").at(-1)).flatMap(raw=>JSON.parse(raw).input ?? [])
      .filter(item=>item.type==="function_call_output").flatMap(item=>{const parsed=parseToolOutputJson(item.output);return parsed===undefined?[]:[parsed];});
  },async()=>{await agent.releaseDurableTask("UNIT_PROVIDER_BOARD");});
  console.log("PASS stage and decision provider failures, atomic owner failure receipt, durable reopen and same-unit retry with zero internal retry budget");

  // Tag 矩阵：只有 potato 挂 pstack 并跑真实剧本，其余 Tag 普通回合不出现 pstack。
  writePstackSettings({});
  for (const id of tagCases) {
    const taskId = "tag-" + id, cwd = workspaces.ensureTaskExecutionWorkspace(taskId);
    seedTagCase(cwd);
    db.upsertTask({ id:taskId, title:id, cwd, welcomeMode:"coding", modePresetId:id, modelId:request.modelId, updatedAt:1 });
    const begin = requests.length;
    await agent.prompt({...request,modePresetId:id,taskId,text:"CODING_TAG_CASE_" + id,userMessageId:taskId+"-in",assistantMessageId:taskId+"-out"},{durableAdmissionOnly:false});
    assertTagCase(id,cwd,requests.slice(begin));
    const tagHistory = await agent.loadTaskHistory(taskId);
    assert(tagHistory.messages.some(message => message.role === "assistant" && message.text.includes("TAG_CASE_FINISHED")),
      id + " must persist its ordinary reply");
    await agent.releaseDurableTask(taskId);
  }
  assert.equal(agent.getModeProfile("coding").policy.presets?.find(tag => tag.id === legacy.id)?.promptAddon, legacy.promptAddon);
  assert(!modePrompt("coding", "minimal").includes("pstack_workflow"));

  // GitHub 绑定只在真正 start/resume pstack 时生效；普通对话不受影响。
  writePstackSettings({ skills: { "poteto-mode": { parameters: { githubBinding: "required" } } } });
  db.upsertTask({ id: "github-ordinary", title: "Optional workflow", ...selected, modelId: request.modelId, updatedAt: 1 });
  const ordinaryStart = requests.length;
  await agent.prompt({ ...request, taskId: "github-ordinary", text: "ORDINARY_AFTER_PSTACK Hello.", userMessageId: "github-ordinary-in",
    assistantMessageId: "github-ordinary-out" }, { durableAdmissionOnly: false });
  assert.equal(requests.length, ordinaryStart + 1, "GitHub is only required if the model calls pstack");
  assert(JSON.parse(requests.at(-1)!).tools.some((tool: {name: string}) => tool.name === "pstack_workflow"));
  db.upsertTask({ id: "github-required", title: "Required workflow", ...selected, modelId: request.modelId, updatedAt: 1 });
  const requiredStart = requests.length;
  await agent.prompt({ ...request, taskId: "github-required", text: "PSTACK_REQUIRED_GITHUB Start an investigation.",
    userMessageId: "github-required-in", assistantMessageId: "github-required-out" }, { durableAdmissionOnly: false });
  assert.equal(requests.length, requiredStart + 2, "one start call plus its error output");
  const requiredBody = JSON.parse(requests.at(-1)!);
  assert(requiredBody.input.some((item: {type: string; name?: string}) => item.type === "function_call" && item.name === "pstack_workflow"));
  assert(requiredBody.input.some((item: {type: string; output?: unknown}) =>
    item.type === "function_call_output" && String(item.output).includes("要求 GitHub MCP")));

  // 零配置全链路：pstack.json 与 subagent.json 都不存在时，potato 的 bug-fix 剧本仍应端到端跑通，
  // 两组 pstack_delegate 真实派发，子代理模型走 subagent 原生默认链（宿主默认 fixture/cron）。
  rmSync(join(config, "pstack.json"), { force: true });
  rmSync(join(config, "subagent.json"), { force: true });
  assert(!existsSync(join(config, "pstack.json")) && !existsSync(join(config, "subagent.json")),
    "zero-config run starts without pstack.json or subagent.json");
  const zeroRoot = workspaces.ensureTaskExecutionWorkspace("pstack-zero-config");
  writeFileSync(join(zeroRoot, "check.cjs"), "const assert = require('node:assert/strict'); assert.equal(require('fs').readFileSync('tested.txt','utf8'), 'verified\\n'); console.log('HOST_RECEIPT_CHECK_PASSED');");
  db.upsertTask({ id: "pstack-zero-config", title: "Zero-config bug fix", cwd: zeroRoot, ...selected, modelId: request.modelId, updatedAt: 1 });
  const zeroBegin = requests.length;
  await agent.prompt({ ...request, taskId: "pstack-zero-config", text: "PSTACK_ZERO_CONFIG 修复本地测试样例里的回执错误。",
    userMessageId: "zero-config-input", assistantMessageId: "zero-config-output" }, { durableAdmissionOnly: false });
  const zeroBodies = requests.slice(zeroBegin).map(raw => JSON.parse(raw));
  const hasPstackTools = (body: { tools?: { name?: string }[] }) => !!body.tools?.some(tool => tool.name === "pstack_workflow");
  const zeroParents = zeroBodies.filter(hasPstackTools), zeroChildren = zeroBodies.filter(body => !hasPstackTools(body));
  assert.equal(zeroParents.length, zeroConfigSteps.length + 1, "the parent runs every scripted call then answers once");
  assert.deepEqual(zeroParents.map(body => body.model), Array.from({ length: zeroParents.length }, () => "cron"));
  assert.equal(zeroChildren.length, 2, "both pstack_delegate calls dispatch a real child conversation");
  assert.deepEqual(zeroChildren.map(body => body.model), ["cron", "cron"], "children resolve through the native default chain without subagent.json");
  const zeroFinalOutputs = toolOutputs(zeroParents.at(-1)!);
  assert(zeroFinalOutputs.some(text => text.includes('"phase": "complete"')), "the zero-config workflow reaches completion");
  assert(zeroFinalOutputs.some(text => text.includes('"outcome": "passed"') && text.includes("HOST_RECEIPT_CHECK_PASSED")),
    "verification records the real shell receipt");
  const zeroDelegates = zeroFinalOutputs.map(s => parseToolOutputJson<DelegateReceipt>(s))
    .filter((value): value is { models: string[]; children: string[] } => Array.isArray(value?.models) && Array.isArray(value?.children));
  assert.equal(zeroDelegates.length, 2, "each delegate call returns a child receipt");
  assert.deepEqual(zeroDelegates.map(receipt => receipt.models), [["fixture/cron"], ["fixture/cron"]],
    "delegate receipts record the native default model");
  assert.equal(new Set(zeroDelegates.flatMap(receipt => receipt.children)).size, 2, "each dispatch owns an independent child conversation");
  assert.equal(readFileSync(join(zeroRoot, "tested.txt"), "utf8"), "verified\n");
  assert(!existsSync(join(config, "pstack.json")) && !existsSync(join(config, "subagent.json")),
    "a zero-config run creates no configuration files");
  await agent.releaseDurableTask("pstack-zero-config");
  console.log("PASS zero-config bug-fix workflow without pstack.json or subagent.json: real native-default children, verify passed and complete");

  // 进行中热重载：先写入把 how-explorer/bug-fix 指向未定义别名 fast 且没有 verificationCommands 的
  // pstack.json；工作流进入 blocked 后更新配置，同一进程的同一运行无需重启即可恢复并完成。
  writePstackSettings({ roles: { "how-explorer": { model: "fast", count: 1 }, "bug-fix": { model: "fast", count: 1 } } });
  const reloadRoot = workspaces.ensureTaskExecutionWorkspace("pstack-reload");
  writeFileSync(join(reloadRoot, "check.sh"), "#!/bin/sh\nset -eu\n[ \"$(cat tested.txt)\" = \"verified\" ]\n");
  writeFileSync(join(reloadRoot, "tested.txt"), "old\n");
  db.upsertTask({ id: "pstack-reload", title: "Hot reload bug fix", cwd: reloadRoot, ...selected, modelId: request.modelId, updatedAt: 1 });
  const reloadFirstBegin = requests.length;
  await agent.prompt({ ...request, taskId: "pstack-reload", text: "PSTACK_RELOAD 修复回执并复核验收命令。",
    userMessageId: "reload-input-1", assistantMessageId: "reload-output-1" }, { durableAdmissionOnly: false });
  const reloadFirstBodies = requests.slice(reloadFirstBegin).map(raw => JSON.parse(raw));
  const reloadFirstParents = reloadFirstBodies.filter(hasPstackTools), reloadFirstChildren = reloadFirstBodies.filter(body => !hasPstackTools(body));
  assert.equal(reloadFirstParents.length, 6, "five scripted calls plus the answer that ends the blocked prompt");
  assert.equal(reloadFirstChildren.length, 0, "both initial dispatches are rejected before a child starts");
  const reloadFirstOutputs = toolOutputs(reloadFirstParents.at(-1)!);
  assert(reloadFirstOutputs.some(text => text.includes("verificationCommands")),
    "verify rejects the unconfigured custom command with the verificationCommands hint");
  assert(reloadFirstOutputs.some(text => text.includes("未在 subagent.json 定义角色别名 fast")),
    "delegate rejects the undefined model alias fast");
  const blocked = reloadFirstOutputs.map(s => parseToolOutputJson<BlockedView>(s)).find(value => value?.phase === "blocked");
  assert.ok(blocked, "the workflow records a blocked phase");
  assert.equal(blocked.block, "Waiting for the configured check command and role models.");
  assert.equal(blocked.steps?.indexOf(blocked.current?.id ?? ""), 1, "the run is blocked at stage 1 (diagnose)");
  assert.equal(blocked.completed?.length, 1, "only reproduce was recorded before the block");

  writePstackSettings({
    roles: { "how-explorer": { model: "fixture/observer", count: 1 }, "bug-fix": { model: "fixture/observer", count: 1 } },
    skills: { "poteto-mode": { parameters: { verificationCommands: "sh check.sh" } } },
  });
  const reloadSecondBegin = requests.length;
  await agent.prompt({ ...request, taskId: "pstack-reload", text: "PSTACK_RELOAD 配置已更新，继续完成修复。",
    userMessageId: "reload-input-2", assistantMessageId: "reload-output-2" }, { durableAdmissionOnly: false });
  const reloadSecondBodies = requests.slice(reloadSecondBegin).map(raw => JSON.parse(raw));
  const reloadSecondParents = reloadSecondBodies.filter(hasPstackTools), reloadSecondChildren = reloadSecondBodies.filter(body => !hasPstackTools(body));
  assert.equal(reloadSecondParents.length, 12, "resume plus ten more scripted calls and the final answer");
  assert.equal(reloadSecondChildren.length, 2, "both roles dispatch after the in-flight config update");
  assert.deepEqual(reloadSecondChildren.map(body => body.model), ["observer", "observer"], "children use the updated fixture/observer model");
  const reloadSecondOutputs = toolOutputs(reloadSecondParents.at(-1)!);
  assert(reloadSecondOutputs.some(text => text.includes('"phase": "complete"')), "the same run completes without a restart");
  const verifyReceipt = reloadSecondOutputs.map(s => parseToolOutputJson<VerifyReceipt>(s)).find(value => value?.command === "sh check.sh");
  assert.ok(verifyReceipt, "the configured custom command returns a real verification receipt");
  assert.equal(verifyReceipt.passed, true);
  assert.equal(verifyReceipt.outcome, "passed");
  assert.equal(verifyReceipt.exitCode, 0);
  const reloadDelegates = reloadSecondOutputs.map(s => parseToolOutputJson<DelegateReceipt>(s))
    .filter((value): value is { models: string[]; children: string[] } => Array.isArray(value?.models) && Array.isArray(value?.children));
  assert.equal(reloadDelegates.length, 2, "both stages return a child receipt after the hot reload");
  assert.deepEqual(reloadDelegates.map(receipt => receipt.models), [["fixture/observer"], ["fixture/observer"]]);
  assert.equal(readFileSync(join(reloadRoot, "tested.txt"), "utf8"), "verified\n");
  await agent.releaseDurableTask("pstack-reload");
  console.log("PASS in-flight pstack.json hot reload: blocked run resumes without restart, live roles and verificationCommands complete it");
  console.log("PASS potato-only pstack activation, real status→start→read→verify→complete loop, orchestration evidence, provider recovery, tag matrix, and GitHub binding only after opt-in");
} finally {
  cron.stop();
  await agent.abort("scheduled");
  await agent.closeDurableBots();
  agent.dispose();
  host.dispose();
  db.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
