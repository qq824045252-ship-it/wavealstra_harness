import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { DOTS_TASK_ID } from "../src/shared/dots";
import { ExternalAgentRuntime } from "../src/main/external-agent/ExternalAgentRuntime";
import { classifyExternalAgentError } from "../src/main/external-agent/ExternalAgentErrorClassifier";
import type { ExternalAgentConfigOptionDto, ExternalAgentConfigSelections, ExternalAgentUiEvent } from "../src/shared/external-agent";

const root = mkdtempSync(join(tmpdir(), "mybuddy-acp-runtime-test-"));
const cwd = join(root, "workspace");
mkdirSync(cwd);
const db = new AppDatabase(join(root, "app.db"));
db.upsertTask({ id: "task-1", title: "ACP Runtime Test", updatedAt: Date.now() });
const fixture = join(process.cwd(), "scripts", "fixtures", "mock-acp-agent.mjs");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(probe: () => T | undefined, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await sleep(25);
  }
  throw new Error(`timeout waiting for ${label}`);
}

try {
  const events: ExternalAgentUiEvent[] = [];
  const runtime = new ExternalAgentRuntime(db, () => cwd, async () => []);
  runtime.setSend((event) => events.push(event));

  // Dots 会话禁止 ACP：历史不可见、活动不可见、prompt 直接拒绝，残留记录在启动时清理。
  db.upsertTask({ id: DOTS_TASK_ID, title: "Dots", updatedAt: Date.now() });
  db.connection.prepare(`
    INSERT INTO external_agent_runs (
      id, task_id, agent_id, agent_name, protocol, status, cwd,
      user_message_id, assistant_message_id, prompt, started_at
    ) VALUES ('dots-legacy', 'mybuddy-dots', 'devin', 'Devin', 'acp', 'completed', ?, 'u', 'a', '旧 ACP 对话', 1)
  `).run(cwd);
  assert.deepEqual(runtime.history(DOTS_TASK_ID), { messages: [], runs: [] }, "Dots history 必须为空");
  assert.deepEqual(runtime.active(DOTS_TASK_ID), [], "Dots active 必须为空");
  assert.equal(runtime.hasLiveTaskRun(DOTS_TASK_ID), false, "Dots 无 ACP 活动运行");
  assert.throws(() => runtime.prompt({
    taskId: DOTS_TASK_ID, agentId: "devin", text: "hi",
    userMessageId: "dots-prompt-u", assistantMessageId: "dots-prompt-a",
  } as never), /Dots 会话禁止调用 ACP/);
  new ExternalAgentRuntime(db, () => cwd, async () => []);
  assert.equal(db.connection.prepare("SELECT COUNT(*) FROM external_agent_runs WHERE task_id=?").pluck().get(DOTS_TASK_ID), 0,
    "残留 Dots ACP 运行记录必须被清理");

  // --- catalog manifest: DeepSeek Harness 通过 `dsh --profile acp` 原生接入 ----
  // 这里真实探测本机 PATH：CI 上没有 dsh 时 availability=missing，但条目与命令契约必须稳定。
  const catalog = runtime.listAgents();
  const dshAgent = catalog.find((item) => item.id === "dsh");
  assert.ok(dshAgent, "ACP 目录必须列出 DeepSeek Harness");
  assert.equal(dshAgent.name, "DeepSeek Harness");
  assert.equal(dshAgent.commandLabel, "dsh --profile acp", "ACP 会话由 dsh 的 acp profile 提供（不是独立 bin）");
  assert.equal(dshAgent.protocol, "acp");
  assert.ok(
    dshAgent.availability === "ready" || dshAgent.availability === "missing",
    "dsh 走原生命令探测，不挂 MyBuddy 适配器包",
  );
  if (dshAgent.availability === "missing") {
    assert.match(dshAgent.detail ?? "", /@deepseek-ai\/dsh/, "缺少 CLI 时 detail 给出安装命令");
  }
  assert.equal(new Set(catalog.map((item) => item.id)).size, catalog.length, "ACP 目录 id 唯一");

  // Keep this test independent from whatever ACP CLIs happen to be installed locally.
  (runtime as any).probeAgents = () => [{
    id: "devin",
    name: "Devin",
    protocol: "acp",
    available: true,
    availability: "ready",
    commandLabel: "mock-acp",
    detail: "mock", enabled: true,
  }];
  let currentBehavior = "default";
  let runtimeVersion = "1.0.0";
  (runtime as any).runtimeKey = () => `fixture-path:${runtimeVersion}`;
  const evidence = (refresh = false) => runtime.listAgents(refresh).find(item => item.id === "devin")?.capabilityEvidence;
  assert.equal(evidence(true), undefined, "before handshake, executor capability evidence is unknown");
  // 进程生命周期观测：排队用例要证明「下一个进程只在上一进程退出后才启动」。
  let spawnCount = 0;
  const spawnAt: number[] = [];
  const exitAt: number[] = [];
  (runtime as any).launch = (_manifest: unknown, runCwd: string) => {
    spawnCount += 1;
    spawnAt.push(Date.now());
    const child = spawn(process.execPath, [fixture], {
      cwd: runCwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, MOCK_ACP_BEHAVIOR: currentBehavior, MOCK_ACP_VERSION: runtimeVersion },
    });
    child.once("exit", () => exitAt.push(Date.now()));
    if (currentBehavior === "hang") {
      const kill = child.kill.bind(child);
      child.kill = (signal) => { setTimeout(() => kill(signal), 250).unref(); return true; };
    }
    return child;
  };

  // --- Phase 3: structured error classification (pure function) --------------
  const lockedFailure = classifyExternalAgentError({ message: "Workspace already has an open SourceHarness session: locked", agentName: "SourceHarness" });
  assert.equal(lockedFailure.kind, "workspace_locked");
  assert.match(lockedFailure.message, /工作目录正被另一个会话占用/);
  assert.match(lockedFailure.diagnostic ?? "", /already has an open/);
  assert.equal(lockedFailure.retryable, true);
  const authFailure = classifyExternalAgentError({ message: "Authentication required", agentName: "Codex", authMethods: ["ChatGPT Login"] });
  assert.equal(authFailure.kind, "auth_required");
  assert.match(authFailure.hint ?? "", /ChatGPT Login/);
  const crashFailure = classifyExternalAgentError({
    message: "ACP connection closed while waiting for session/prompt",
    stderr: "\u001b[31msource_harness acp: ACP v1 over stdio\u001b[0m\nboom\nboom",
    agentName: "SourceHarness",
  });
  assert.equal(crashFailure.kind, "process_crashed");
  assert.match(crashFailure.diagnostic ?? "", /boom/);
  assert.doesNotMatch(crashFailure.diagnostic ?? "", /ACP v1 over stdio/, "harmless startup banner is filtered");
  assert.doesNotMatch(crashFailure.diagnostic ?? "", /\u001b\[/, "ANSI colour codes are stripped");
  assert.equal((crashFailure.diagnostic ?? "").split("\n").filter((line) => line === "boom").length, 1, "repeated stderr lines are collapsed");
  assert.equal(classifyExternalAgentError({ message: "request timed out after 30s", agentName: "Claude" }).kind, "upstream_error");
  assert.equal(classifyExternalAgentError({ message: "something odd", agentName: "Devin" }).kind, "unknown");

  const first = runtime.prompt({
    taskId: "task-1",
    agentId: "devin",
    text: "first prompt",
    userMessageId: "u-1",
    assistantMessageId: "a-1",
  });

  const permission1 = await waitFor(
    () => events.find((event) => event.runId === first.runId && event.patch.type === "tool_start" && event.patch.status === "pending_approval"),
    "first permission request",
  );
  assert.equal(permission1.patch.type, "tool_start");
  if (permission1.patch.type !== "tool_start") throw new Error("unexpected patch type");
  assert.equal(permission1.patch.toolCallId, "permission-tool");
  const allow = runtime.resolvePermission({ runId: first.runId, toolCallId: "permission-tool", optionId: "allow" });
  assert.equal(allow.ok, true);

  const firstRun = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === first.runId && run.status === "completed"),
    "first ACP completion",
  );
  assert.equal(firstRun.sessionId, "mock-session-1");
  assert.equal(firstRun.capabilities.resumeSupported, true);
  assert.equal(firstRun.continuationMode, "new");
  assert.equal(spawnCount, 1, "the first run cold-starts exactly one ACP process");
  const firstMessage = runtime.history("task-1").messages.find((message) => message.id === "a-1")!;
  assert.match(firstMessage.text, /mock-chunk/);
  assert.match(firstMessage.text, /diag-ok/, "Devin diagnostics shim answers the extension request end-to-end");
  assert.match(firstMessage.text, /permission-selected-allow/);

  events.length = 0;
  const second = runtime.prompt({
    taskId: "task-1",
    agentId: "devin",
    text: "second prompt",
    userMessageId: "u-2",
    assistantMessageId: "a-2",
    continueFromRunId: first.runId,
  });

  await waitFor(
    () => events.find((event) => event.runId === second.runId && event.patch.type === "tool_start" && event.patch.status === "pending_approval"),
    "resume permission request",
  );
  const reject = runtime.resolvePermission({ runId: second.runId, toolCallId: "permission-tool", optionId: "reject" });
  assert.equal(reject.ok, true);

  const secondRun = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === second.runId && run.status === "completed"),
    "resumed ACP completion",
  );
  assert.equal(secondRun.sessionId, "mock-session-1");
  assert.equal(secondRun.continuationMode, "resume");
  assert.equal(spawnCount, 1, "a continued run reuses the resident ACP process (no respawn)");
  const secondMessage = runtime.history("task-1").messages.find((message) => message.id === "a-2")!;
  assert.match(secondMessage.text, /permission-selected-reject/);

  // --- tool_call / tool_call_update stream -----------------------------------
  events.length = 0;
  currentBehavior = "toolcall";
  await (runtime as any).resetPooledProcesses();
  const toolRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "tool run",
    userMessageId: "u-3", assistantMessageId: "a-3",
  });
  await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === toolRun.runId && run.status === "completed"),
    "tool_call run completion",
  );
  assert.ok(events.some((event) => event.patch.type === "tool_start" && event.patch.toolCallId === "tc-1"), "tool_start emitted");
  assert.ok(events.some((event) => event.patch.type === "tool_update" && event.patch.toolCallId === "tc-1" && event.patch.status === "success"), "tool_update success emitted");
  const toolMessage = runtime.history("task-1").messages.find((message) => message.id === "a-3")!;
  assert.equal(toolMessage.tools?.[0]?.status, "success");
  assert.equal(evidence()?.runtimeVersion, "1.0.0");
  assert.equal(evidence()?.midRunSteer, "unavailable-in-host");
  assert.equal(evidence()?.toolEvents, "observed");
  assert.equal(evidence()?.usage, "context-and-turn");

  // --- session/load continuation (no resume capability) ----------------------
  currentBehavior = "load";
  // 冷启路径：摘掉常驻进程，逼出「新进程 + session/load」分支。
  await (runtime as any).resetPooledProcesses();
  const loadRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "load run",
    userMessageId: "u-4", assistantMessageId: "a-4",
    continueFromRunId: first.runId,
  });
  const loadDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === loadRun.runId && run.status === "completed"),
    "load continuation completion",
  );
  assert.equal(loadDone.continuationMode, "load");
  assert.equal(loadDone.sessionId, "mock-session-1");
  assert.equal(evidence()?.sessionRecovery, "load-observed");

  // --- fallback_new when agent supports neither resume nor load ---------------
  currentBehavior = "neither";
  await (runtime as any).resetPooledProcesses();
  const fallbackRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "fallback run",
    userMessageId: "u-5", assistantMessageId: "a-5",
    continueFromRunId: first.runId,
  });
  const fallbackDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === fallbackRun.runId && run.status === "completed"),
    "fallback continuation completion",
  );
  assert.equal(fallbackDone.continuationMode, "fallback_new");
  assert.equal(fallbackDone.sessionId, "mock-session-1");
  assert.equal(evidence()?.sessionRecovery, "not-advertised");

  // --- strictResume refuses fallback_new (pinned tasks must expose failure) ---
  currentBehavior = "neither";
  await (runtime as any).resetPooledProcesses();
  const strictRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "strict resume run",
    userMessageId: "u-5s", assistantMessageId: "a-5s",
    continueFromRunId: first.runId, strictResume: true,
  });
  const strictDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === strictRun.runId && ["completed", "failed"].includes(run.status)),
    "strict resume settles",
  );
  assert.equal(strictDone.status, "failed", "strictResume must not silently fall back to a new session");
  assert.match(strictDone.error ?? "", /不支持会话恢复/);
  assert.notEqual(strictDone.continuationMode, "fallback_new");
  assert.equal(strictDone.sessionId, "mock-session-1", "strictResume keeps the original session id on failure");
  assert.equal(strictDone.recovery.state, "resume-available");

  // --- authenticate retry: session/new rejects once, then succeeds ------------
  events.length = 0;
  currentBehavior = "auth";
  await (runtime as any).resetPooledProcesses();
  const authRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "auth run",
    userMessageId: "u-6", assistantMessageId: "a-6",
  });
  await waitFor(
    () => events.find((event) => event.runId === authRun.runId && event.patch.type === "tool_start" && event.patch.status === "pending_approval"),
    "auth permission request",
  );
  runtime.resolvePermission({ runId: authRun.runId, toolCallId: "permission-tool", optionId: "allow" });
  const authDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === authRun.runId && run.status === "completed"),
    "auth retry completion",
  );
  assert.equal(authDone.status, "completed");
  const authMessage = runtime.history("task-1").messages.find((message) => message.id === "a-6")!;
  assert.match(authMessage.text, /authed-via-mock/, "authenticate request ran before the session retry");

  // --- cancel a hung prompt ---------------------------------------------------
  currentBehavior = "hang";
  await (runtime as any).resetPooledProcesses();
  const hangRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "hang run",
    userMessageId: "u-7", assistantMessageId: "a-7",
  });
  await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === hangRun.runId && run.status === "working"),
    "hung run reaching working",
  );
  const concurrentHandshake = await runtime.testAgent("devin");
  assert(concurrentHandshake.ok);
  assert.equal(concurrentHandshake.capabilityEvidence?.cancellation, undefined, "a second handshake reports no stop by itself");
  const cancelResult = await runtime.cancel(hangRun.runId);
  assert.equal(cancelResult.ok, true);
  assert.equal(runtime.active("task-1").some((run) => run.runId === hangRun.runId), false, "cancelled run is hidden immediately");
  assert.equal(runtime.hasLiveTaskRun("task-1"), true, "permanent delete remains blocked until cancelled process closes");
  const hangDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === hangRun.runId && run.status === "cancelled"),
    "cancelled run settling",
  );
  assert.equal(hangDone.capabilities.cancelSupported, false);
  await waitFor(() => !runtime.hasLiveTaskRun("task-1") ? true : undefined, "cancelled process ownership released after close");
  assert.equal(runtime.history("task-1").runs.find(run => run.runId === hangRun.runId)?.cancellationEvidence, "agent-confirmed");
  assert.equal(evidence()?.cancellation, "agent-confirmed", "the working process can update evidence after a concurrent handshake");

  currentBehavior = "ignore-cancel";
  await (runtime as any).resetPooledProcesses();
  const ignored = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "ignore cancel",
    userMessageId: "u-ignore", assistantMessageId: "a-ignore",
  });
  await waitFor(() => runtime.active("task-1").find(run => run.runId === ignored.runId && run.status === "working"), "noncooperative ACP prompt");
  await runtime.cancel(ignored.runId);
  assert.equal(runtime.history("task-1").runs.find(run => run.runId === ignored.runId)?.cancellationEvidence, "requested");
  await waitFor(() => !runtime.hasLiveTaskRun("task-1") ? true : undefined, "local process termination");
  assert.equal(runtime.history("task-1").runs.find(run => run.runId === ignored.runId)?.cancellationEvidence, "process-terminated");
  assert.equal(evidence()?.cancellation, "process-terminated");

  runtimeVersion = "2.0.0";
  assert.equal(evidence(), undefined, "a changed command fingerprint invalidates behavioral evidence");
  const nextProbe = await runtime.testAgent("devin");
  assert.equal(nextProbe.capabilityEvidence?.runtimeVersion, "2.0.0");
  assert.equal(evidence()?.toolEvents, undefined);
  assert.equal(evidence()?.usage, undefined);
  assert.equal(evidence()?.cancellation, undefined);

  // --- process crash becomes a failed run with recovery state -----------------
  currentBehavior = "crash";
  await (runtime as any).resetPooledProcesses();
  const crashRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "crash run",
    userMessageId: "u-8", assistantMessageId: "a-8",
  });
  const crashDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === crashRun.runId && run.status === "failed"),
    "crashed run settling",
  );
  assert.equal(crashDone.errorKind, "process_crashed", "a lost ACP connection is classified as process crash");
  assert.match(crashDone.errorDiagnostic ?? "", /mock-crash-signal/, "the raw stderr is preserved in the folded diagnostic");
  assert.doesNotMatch(crashDone.error ?? "", /mock-crash-signal/, "stderr no longer leaks into the main bubble");
  assert.equal(crashDone.recovery.state, "resume-available", "failed run with session + resume capability offers recovery");

  // 常驻进程自愈：崩溃的池项被摘除，下一轮冷启并把原 session 接回来。
  currentBehavior = "toolcall";
  const healRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "heal after crash",
    userMessageId: "u-heal", assistantMessageId: "a-heal",
    continueFromRunId: crashRun.runId,
  });
  const healDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === healRun.runId && run.status === "completed"),
    "crashed pool entry self-heals",
  );
  assert.equal(healDone.sessionId, "mock-session-1");
  assert.equal(healDone.continuationMode, "resume", "the replacement process resumes the original session");

  // --- Phase 1: workspace serialization + exit barrier ----------------------
  events.length = 0;
  currentBehavior = "slow";
  await (runtime as any).resetPooledProcesses();
  const spawnBeforeQueue = spawnCount;
  const exitBeforeQueue = exitAt.length;
  const queuedA = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "queue a",
    userMessageId: "u-q1", assistantMessageId: "a-q1",
  });
  const queuedB = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "queue b",
    userMessageId: "u-q2", assistantMessageId: "a-q2",
  });
  const waitingB = await waitFor(
    () => runtime.active("task-1").find((run) => run.runId === queuedB.runId && run.queueInfo),
    "second run queued behind the workspace gate",
  );
  assert.equal(waitingB.status, "starting", "queued run stays starting until the gate frees");
  assert.equal(waitingB.queueInfo?.blockingRunId, queuedA.runId, "queue names the blocking run");
  assert.equal(waitingB.queueInfo?.position, 1, "first waiter is next in line");
  await waitFor(
    () => spawnCount >= spawnBeforeQueue + 1 ? true : undefined,
    "first workspace process spawned",
  );
  assert.equal(spawnCount, spawnBeforeQueue + 1, "the queued run must not spawn a second ACP process");
  const queueNotice = await waitFor(
    () => events.find((event) => event.runId === queuedB.runId && event.patch.type === "thinking_delta"
      && typeof event.patch.delta === "string" && event.patch.delta.includes("正在等待同工作区会话")),
    "queue wait notice",
  );
  assert.ok(queueNotice, "queued run tells the user why it is waiting");
  await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === queuedB.runId && run.status === "completed"),
    "queued run completion",
  );
  const completedA = runtime.history("task-1").runs.find((run) => run.runId === queuedA.runId)!;
  assert.equal(completedA.status, "completed");
  assert.equal(spawnCount, spawnBeforeQueue + 1, "the queued run reuses the resident process instead of spawning a second one");
  assert.equal(exitAt.length, exitBeforeQueue, "the resident process is not torn down between queued runs");
  assert.equal(
    runtime.history("task-1").runs.find((run) => run.runId === queuedB.runId)?.queueInfo,
    undefined,
    "queue info is dropped once the run starts",
  );

  // --- Phase 1: cancelling a queued run leaves the blocking run alone --------
  events.length = 0;
  const holdRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "queue holder",
    userMessageId: "u-q3", assistantMessageId: "a-q3",
  });
  const cancelledWhileQueued = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "queued cancel",
    userMessageId: "u-q4", assistantMessageId: "a-q4",
  });
  await waitFor(
    () => runtime.active("task-1").find((run) => run.runId === cancelledWhileQueued.runId && run.queueInfo),
    "third run queued",
  );
  const queuedCancel = await runtime.cancel(cancelledWhileQueued.runId);
  assert.equal(queuedCancel.ok, true);
  assert.equal(
    runtime.history("task-1").runs.find((run) => run.runId === cancelledWhileQueued.runId)?.status,
    "cancelled",
    "a queued run cancels immediately, without waiting for its turn",
  );
  await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === holdRun.runId && run.status === "completed"),
    "blocking run still completes",
  );

  // --- Phase 1: controlled auto-continue on a per-turn budget stop ----------
  currentBehavior = "auto-continue";
  await (runtime as any).resetPooledProcesses();
  const spawnBeforeAuto = spawnCount;
  const autoRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "auto continue",
    userMessageId: "u-auto", assistantMessageId: "a-auto",
  });
  const autoDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === autoRun.runId && run.status === "completed"),
    "auto-continued run completion",
  );
  assert.equal(autoDone.stopReason, "end_turn", "the final prompt ends normally");
  assert.equal(autoDone.autoContinueCount, 2, "two budget stops are continued inside one run");
  assert.equal(spawnCount, spawnBeforeAuto + 1, "auto-continue reuses the same ACP process");
  const autoMessage = runtime.history("task-1").messages.find((message) => message.id === "a-auto")!;
  assert.match(autoMessage.text, /continuation-chunk-1/);
  assert.match(autoMessage.text, /continuation-chunk-3/, "all continuation segments land in one reply");
  assert.equal(autoMessage.externalAgent?.autoContinueCount, 2, "history exposes the continuation count");
  assert.equal(autoMessage.externalAgent?.stopReason, "end_turn");

  // --- Phase 1: no progress + budget stop must not loop ---------------------
  currentBehavior = "max-turns-silent";
  await (runtime as any).resetPooledProcesses();
  const spawnBeforeSilent = spawnCount;
  const silentRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "silent budget stop",
    userMessageId: "u-silent", assistantMessageId: "a-silent",
  });
  const silentDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === silentRun.runId && run.status === "completed"),
    "no-progress budget stop settles",
  );
  assert.equal(silentDone.stopReason, "max_turn_requests", "the budget stop is recorded for the badge");
  assert.equal(silentDone.autoContinueCount, undefined, "a stop with no new output is never continued");
  assert.equal(spawnCount, spawnBeforeSilent + 1, "no-progress stop must not re-prompt or respawn");

  // --- Phase 1: an empty end_turn after tool calls gets one closing prompt ---
  currentBehavior = "empty-final";
  await (runtime as any).resetPooledProcesses();
  const emptyRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "empty final",
    userMessageId: "u-empty", assistantMessageId: "a-empty",
  });
  const emptyDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === emptyRun.runId && run.status === "completed"),
    "empty reply closing prompt",
  );
  assert.equal(emptyDone.stopReason, "end_turn");
  const emptyMessage = runtime.history("task-1").messages.find((message) => message.id === "a-empty")!;
  assert.match(emptyMessage.text, /nudged-summary-text/, "the closing prompt produces a real summary");

  // --- Phase 1: resume failure keeps the session (no more new-run-required) --
  currentBehavior = "toolcall";
  await (runtime as any).resetPooledProcesses();
  const seedRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "seed session",
    userMessageId: "u-seed", assistantMessageId: "a-seed",
  });
  await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === seedRun.runId && run.status === "completed"),
    "seed run completion",
  );
  currentBehavior = "resume-lock";
  await (runtime as any).resetPooledProcesses();
  const lockRun = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "resume under lock",
    userMessageId: "u-lock", assistantMessageId: "a-lock",
    continueFromRunId: seedRun.runId,
  });
  const lockDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === lockRun.runId && run.status === "failed"),
    "locked resume failure",
    30_000,
  );
  assert.equal(lockDone.errorKind, "workspace_locked", "a locked workspace gets its own error class");
  assert.match(lockDone.error ?? "", /工作目录正被另一个会话占用/, "the main bubble shows a one-line Chinese reason");
  assert.match(lockDone.errorDiagnostic ?? "", /already has an open SourceHarness session/, "the raw agent error stays in the folded diagnostic");
  assert.equal(lockDone.sessionId, "mock-session-1", "the original session id survives a failed resume");
  assert.equal(lockDone.capabilities.resumeSupported, true);
  assert.equal(lockDone.recovery.state, "resume-available", "a failed resume is resumable, never new-run-required");
  const lockMessage = runtime.history("task-1").messages.find((message) => message.id === "a-lock")!;
  assert.equal(lockMessage.externalAgent?.sessionReady, true, "history keeps the run resumable from the UI");
  assert.equal(lockMessage.externalAgent?.resumeSupported, true);

  // --- Phase 2: LRU eviction by maxPooledProcesses + lazy resume -------------
  // 同一 taskId 独占一个槽位；超过上限时只回收最久未用的空闲进程，且保留 session_id，
  // 被回收任务下次发消息时懒拉起新进程并 session/resume 成功。
  (runtime as any).setMaxPooledProcesses(1);
  currentBehavior = "toolcall";
  await (runtime as any).resetPooledProcesses();
  db.upsertTask({ id: "task-2", title: "ACP second task", updatedAt: Date.now() });
  const beforeLru = spawnCount;
  const idleSeed = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "lru seed",
    userMessageId: "u-lru-1", assistantMessageId: "a-lru-1",
  });
  await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === idleSeed.runId && run.status === "completed"),
    "lru seed completion",
  );
  assert.equal((runtime as any).pooledProcesses.size, 1, "the finished run leaves one resident ACP process");
  assert.ok((runtime as any).pooledProcesses.has("devin:task-1"), "pool slots are keyed by agentId:taskId");
  const secondTask = runtime.prompt({
    taskId: "task-2", agentId: "devin", text: "lru second task",
    userMessageId: "u-lru-2", assistantMessageId: "a-lru-2",
  });
  await waitFor(
    () => runtime.history("task-2").runs.find((run) => run.runId === secondTask.runId && run.status === "completed"),
    "lru second task completion",
  );
  assert.equal(spawnCount, beforeLru + 2, "a second slot spawns its own process");
  assert.equal((runtime as any).pooledProcesses.size, 1, "LRU evicts the idle slot beyond maxPooledProcesses");
  assert.ok((runtime as any).pooledProcesses.has("devin:task-2"), "the newest slot survives");
  const lazyResume = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "lru resume", continueFromRunId: idleSeed.runId,
    strictResume: true,
    userMessageId: "u-lru-3", assistantMessageId: "a-lru-3",
  });
  const lazyResumeDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === lazyResume.runId && ["completed", "failed"].includes(run.status)),
    "lazy resume after eviction",
  );
  assert.equal(lazyResumeDone.status, "completed", "evicted task lazily respawns and resumes its original session");
  assert.equal(lazyResumeDone.continuationMode, "resume");
  assert.equal(spawnCount, beforeLru + 3, "lazy resume cold-starts one new process for the evicted task");
  (runtime as any).setMaxPooledProcesses(4);

  // --- Phase 2: a rejected session/close cold-starts instead of failing ------
  currentBehavior = "close-fails";
  await (runtime as any).resetPooledProcesses();
  const closeSeed = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "close seed",
    userMessageId: "u-close-1", assistantMessageId: "a-close-1",
  });
  await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === closeSeed.runId && run.status === "completed"),
    "close-fail seed completion",
  );
  const spawnBeforeCloseFail = spawnCount;
  const closeNext = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "close switch",
    userMessageId: "u-close-2", assistantMessageId: "a-close-2",
  });
  const closeNextDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === closeNext.runId && ["completed", "failed"].includes(run.status)),
    "close-fail switch settles",
  );
  assert.equal(closeNextDone.status, "completed", "a rejected session/close must not fail the run");
  assert.equal(spawnCount, spawnBeforeCloseFail + 1, "the rejected close is replaced by a cold-started process");
  assert.equal((runtime as any).pooledProcesses.size, 1, "the replacement process stays resident for the next run");

  // --- Phase 2: stderr is scoped per run, not per resident process -----------
  currentBehavior = "noise-then-crash";
  await (runtime as any).resetPooledProcesses();
  const noiseSeed = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "noise seed",
    userMessageId: "u-noise-1", assistantMessageId: "a-noise-1",
  });
  await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === noiseSeed.runId && run.status === "completed"),
    "noise seed completion",
  );
  const noiseCrash = runtime.prompt({
    taskId: "task-1", agentId: "devin", text: "noise crash",
    userMessageId: "u-noise-2", assistantMessageId: "a-noise-2",
  });
  const noiseCrashDone = await waitFor(
    () => runtime.history("task-1").runs.find((run) => run.runId === noiseCrash.runId && run.status === "failed"),
    "noise crash failure",
  );
  assert.equal(
    noiseCrashDone.errorKind,
    "process_crashed",
    "stale lock/auth stderr from the previous run must not reclassify this failure",
  );
  assert.doesNotMatch(
    noiseCrashDone.errorDiagnostic ?? "",
    /stale transient warning|stale login banner/,
    "reused process stderr is reset at the start of each run",
  );
  assert.match(noiseCrashDone.errorDiagnostic ?? "", /mock-crash-signal/);

  // --- ACP management: testAgent connectivity check --------------------------
  currentBehavior = "default";
  const testResult = await runtime.testAgent("devin");
  assert.equal(testResult.ok, true);
  assert.equal(testResult.sessionId, "mock-session-1");
  assert.equal(testResult.resumeSupported, true);
  assert.deepEqual(testResult.steps.map((step) => step.id), ["launch", "initialize", "session"]);
  assert.ok(testResult.steps.every((step) => step.ok));

  currentBehavior = "auth";
  const authTest = await runtime.testAgent("devin");
  assert.equal(authTest.ok, true);
  assert.deepEqual(authTest.authMethods, ["Mock OAuth"]);
  assert.equal(authTest.sessionId, "mock-session-1");

  // --- ACP management: disabled agent is rejected + failed launch surfaces ---
  const disabledRuntime = new ExternalAgentRuntime(db, () => cwd, async () => [], () => ["devin"]);
  try {
    assert.throws(
      () => disabledRuntime.prompt({
        taskId: "task-1",
        agentId: "devin",
        text: "blocked prompt",
        userMessageId: "u-9",
        assistantMessageId: "a-9",
      }),
      /停用/,
    );
    let probeCount = 0;
    const originalProbe = (disabledRuntime as any).probeAgents.bind(disabledRuntime);
    (disabledRuntime as any).probeAgents = () => { probeCount += 1; return originalProbe(); };
    const managed = disabledRuntime.listAgents();
    const originalNow = Date.now;
    const detectedAt = Date.now();
    try {
      Date.now = () => detectedAt + 60_000;
      disabledRuntime.listAgents();
      assert.equal(probeCount, 1, "normal catalog reads must not expire and re-probe CLIs");
      disabledRuntime.listAgents(true);
      assert.equal(probeCount, 2, "explicit re-detection must re-probe CLIs");
    } finally {
      Date.now = originalNow;
    }
    assert.equal(managed.find((item) => item.id === "devin")?.enabled, false);
    assert.ok(managed.filter((item) => item.id !== "devin").every((item) => item.enabled === true));

    (disabledRuntime as any).launch = () => { throw new Error("no-cli-signal"); };
    const launchFail = await disabledRuntime.testAgent("devin");
    assert.equal(launchFail.ok, false);
    assert.equal(launchFail.steps[0]?.id, "launch");
    assert.equal(launchFail.steps[0]?.ok, false);
    assert.match(launchFail.error ?? "", /no-cli-signal/);
  } finally {
    disabledRuntime.dispose();
  }

  // --- session config options: capture, persist, apply before prompt ---------
  currentBehavior = "default";
  const storedOptions: Record<string, ExternalAgentConfigOptionDto[]> = {};
  const storedSelections: Record<string, ExternalAgentConfigSelections> = {
    devin: { model: "mock/model-b", fast: true },
  };
  const configRuntime = new ExternalAgentRuntime(db, () => cwd, async () => [], () => [], {
    readSelections: (id) => storedSelections[id] ?? {},
    readOptions: (id) => storedOptions[id] ?? [],
    writeOptions: (id, options) => { storedOptions[id] = options; },
  });
  try {
    // Stub the probe (not listAgents) so the real merge of config fields is exercised.
    (configRuntime as any).probeAgents = () => [{
      id: "devin", name: "Devin", protocol: "acp", available: true,
      availability: "ready", commandLabel: "mock-acp", detail: "mock", enabled: true,
    }];
    (configRuntime as any).launch = (_manifest: unknown, runCwd: string) => spawn(process.execPath, [fixture], {
      cwd: runCwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, MOCK_ACP_BEHAVIOR: currentBehavior },
    });

    // testAgent captures configOptions, applies saved selections, persists snapshot.
    const cfgTest = await configRuntime.testAgent("devin");
    assert.equal(cfgTest.ok, true);
    const modelOption = cfgTest.configOptions?.find((item) => item.id === "model");
    assert.equal(modelOption?.currentValue, "mock/model-b", "saved model selection applied inside the test session");
    assert.equal(modelOption?.options?.length, 2);
    const tierOption = cfgTest.configOptions?.find((item) => item.id === "tier");
    assert.equal(tierOption?.options?.length, 2, "select group flattened into the flat value list");
    assert.equal(tierOption?.options?.[0]?.group, "Group One");
    const fastOption = cfgTest.configOptions?.find((item) => item.id === "fast");
    assert.equal(fastOption?.currentValue, true, "boolean selection applied");
    assert.equal(storedOptions["devin"]?.length, 3, "options snapshot persisted to the store");

    // listAgents merges stored options + selections onto the descriptor.
    const merged = configRuntime.listAgents().find((item) => item.id === "devin");
    assert.equal(merged?.configOptions?.length, 3);
    assert.equal(merged?.configSelections?.["model"], "mock/model-b");
    assert.equal(merged?.configSelections?.["fast"], true);

    // prompt path applies the selection via session/set_config_option before session/prompt.
    // "toolcall" behavior skips the permission request so the run completes unattended.
    currentBehavior = "toolcall";
    const cfgRun = configRuntime.prompt({
      taskId: "task-1", agentId: "devin", text: "config run",
      userMessageId: "u-10", assistantMessageId: "a-10",
    });
    await waitFor(
      () => configRuntime.history("task-1").runs.find((run) => run.runId === cfgRun.runId && run.status === "completed"),
      "config run completion",
    );
    const cfgMessage = configRuntime.history("task-1").messages.find((message) => message.id === "a-10")!;
    assert.match(cfgMessage.text, /model=mock\/model-b/, "set_config_option reached the agent before prompt");
    assert.match(cfgMessage.text, /fast=true/, "boolean session option applied before prompt");
  } finally {
    configRuntime.dispose();
  }

  runtime.dispose();
  console.log("ACP runtime integration: PASS (initialize/new/prompt, permission, resume, load, fallback_new, auth retry, cancel, crash, testAgent, disabled, session config options; workspace queue + exit barrier, controlled auto-continue, resume-session survival, pool reuse/idle/heal)");
} finally {
  db.close();
  // Windows 上被中止的 ACP 子进程可能还持有 workspace 里的句柄，rmSync 会 EBUSY。
  // maxRetries 只退避 10×100ms（1s 量级），实测仍会偶发失败（CI 上 71fb651 那次就红在这里，
  // 此时重试已经生效）。清理临时目录失败不构成用例失败，所以重试加长后按 best-effort 吞掉：
  // 留一个残留临时目录，比让门禁随机变红要好。
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch (error) {
    console.warn(`[acp-runtime] 临时目录清理失败（忽略，不影响断言）: ${(error as Error).message}`);
  }
}
