/**
 * P3 回归：Dots 最小编排 pinned ACP 任务
 * - execution_configs 暴露 externalAgents
 * - delegate 带 executor: { kind: "acp", agentId } 创建 pinned ACP 任务（pin + cwd）
 * - follow_up 走 strictResume: true；steer 诚实返回不支持；stop_all 调 externalAgent.cancel
 * - waiting_permission 与 usage/context token 投影
 * - Worktree 并发规则
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(realpathSync.native(tmpdir()), "dots-acp-"));
process.env.USERPROFILE = root;
process.env.HOME = root;
mkdirSync(join(root, ".mybuddy", "plugins", "mcp"), { recursive: true });
const spaceDir = join(root, "repo");
mkdirSync(spaceDir);

const { DOTS_TASK_ID } = await import("../src/shared/dots");
const { AppDatabase } = await import("../src/main/db/AppDatabase");
const { DotsActions } = await import("../src/main/dots/DotsActions");
const { DotsDelegations } = await import("../src/main/dots/DotsDelegations");
const { createAgentDurableFixture } = await import("./agent-durable-fixture");
const { decideDotsWorktree, isGitRepositoryDirectory } = await import("../src/main/dots/DotsWorktreePolicy");

const db = new AppDatabase(join(root, "app.db"));
new (await import("../src/main/artifact/ArtifactRepository")).ArtifactRepository(db.connection);
db.openDots();
const fixture = await createAgentDurableFixture(root, db, () => [{ type: "text", text: "已收到。" }]);
const agent = fixture.agent;

type FakeRun = Record<string, any>;
const runsByTask = new Map<string, FakeRun[]>();
const activeByTask = new Map<string, FakeRun[]>();
const promptCalls: Array<Record<string, any>> = [];
const cancelledTasks: Array<string | undefined> = [];

const fakeRuntime = {
  listAgents: () => [{
    id: "claude", name: "Claude", protocol: "acp", available: true, availability: "ready",
    commandLabel: "claude-agent-acp", enabled: true,
  }],
  prompt: (request: Record<string, any>) => {
    promptCalls.push(request);
    const run: FakeRun = {
      runId: `run-${promptCalls.length}`,
      taskId: request.taskId,
      agentId: request.agentId,
      agentName: "Claude",
      agent: { id: "claude", name: "Claude" },
      protocol: "acp",
      status: "working",
      cwd: spaceDir,
      sessionId: "sess-1",
      userMessageId: request.userMessageId,
      assistantMessageId: request.assistantMessageId,
      startedAt: Date.now(),
      completedAt: Date.now(),
      outputCursor: 0,
      artifactRefs: [],
      pendingPermissions: [],
      capabilities: { cancelSupported: true, resumeSupported: true },
      verification: { status: "not_verified", message: "" },
      recovery: { state: "none" },
      diagnostics: { protocol: "acp", commandLabel: "claude-agent-acp" },
      continuationMode: request.continueFromRunId ? "resume" : "new",
    };
    const list = runsByTask.get(request.taskId) ?? [];
    list.push(run);
    runsByTask.set(request.taskId, list);
    activeByTask.set(request.taskId, [run]);
    return { runId: run.runId, queued: true };
  },
  cancel: async (_runId?: string, taskId?: string) => {
    cancelledTasks.push(taskId);
    return { ok: true, message: "已请求停止" };
  },
  history: (taskId: string) => ({ messages: [], runs: runsByTask.get(taskId) ?? [] }),
  active: (taskId?: string) => taskId ? (activeByTask.get(taskId) ?? []) : [...activeByTask.values()].flat(),
};

agent.setExternalAgentRuntime(fakeRuntime as never);
const journal = new DotsDelegations(db.connection, (...args) => agent.dotsSubmission(...args), () => {});
const actions = new DotsActions(db, agent, {
  link: (...args) => journal.link(...args),
  list: () => journal.list(),
  changed: () => journal.refresh(),
  failed: (...args) => journal.failed(...args),
}, undefined, fakeRuntime as never);
agent.setDotsActions(actions);
const space = db.createSpace({ name: "ACP 空间", path: spaceDir });
const source = "dots-user-acp-1";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDelegationStatus(taskId: string, statuses: string[], label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const status = db.connection.prepare("SELECT status FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
      .pluck().get(taskId) as string | undefined;
    if (status && statuses.includes(status)) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for delegation ${label} on ${taskId}`);
}

let passed = 0;
function check(label: string, condition: unknown): void {
  assert.ok(condition, label);
  passed += 1;
  console.log(`  ✓ ${label}`);
}

try {
  // ── 1) execution_configs 暴露 externalAgents ────────────────────────────────
  const catalog = await actions.execute(DOTS_TASK_ID, source, { action: "execution_configs", spaceId: space.id }) as {
    externalAgents?: Array<{ id: string; label: string; enabled: boolean; available: boolean; resumeSupported: boolean }>;
  };
  check("execution_configs 返回可用 ACP 列表",
    catalog.externalAgents?.some((agent) => agent.id === "claude" && agent.enabled && agent.available));

  // ── 2) delegate 带 executor acp 创建 pinned 任务（pin + cwd） ───────────────
  const quote = "用 Claude 帮我写个脚本";
  const originalText = quote;
  const delegated = await actions.execute(DOTS_TASK_ID, source, {
    action: "delegate", spaceId: space.id, text: "写一个统计脚本", assignmentQuote: quote,
    executionConfiguration: { executor: { kind: "acp", agentId: "claude" }, authorizationQuote: quote },
  }, originalText) as { id: string; receipt?: unknown };
  const task = db.getTask(delegated.id);
  check("delegate 创建 pinned ACP 任务（externalAgentPin 落库）",
    task?.externalAgentPin?.id === "claude" && task?.externalAgentPin?.name === "Claude");
  check("创建时定死 cwd", Boolean(task?.cwd) && realpathSync(task!.cwd!) === realpathSync(spaceDir));
  const firstPrompt = promptCalls[0];
  check("delegate 直接走 externalAgent.prompt 且 strictResume: true",
    firstPrompt?.agentId === "claude" && firstPrompt?.strictResume === true && firstPrompt?.taskId === delegated.id);

  // 真实回传：DotsDelegations.refresh → AgentService.dotsSubmission 读取 ACP run 状态（不手写 SQL）
  journal.refresh(delegated.id);
  await waitForDelegationStatus(delegated.id, ["running"], "running from working ACP run");
  check("ACP run working → Dots 委派自动更新为 running（不再卡 pending）", true);

  // ── 3) steer 对 ACP 诚实返回不支持运行中插话 ────────────────────────────────
  await assert.rejects(() => actions.execute(DOTS_TASK_ID, "dots-user-acp-steer", {
    action: "steer", targetTaskId: delegated.id, text: "只做检查",
  }, "立即改向，只做检查"), /不支持运行中插话/);
  check("steer 对 pinned ACP 诚实返回不支持", true);

  // ── 4) ACP run 完成后自动 settle → follow_up 走 strictResume: true ──────────
  const latestOperation = db.connection.prepare(
    "SELECT operation_id FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1",
  ).pluck().get(delegated.id) as string;
  const firstRun = runsByTask.get(delegated.id)![0]!;
  firstRun.status = "completed";
  // 即使历史 run 的 resumeSupported=false，调用方也不能省略 continueFromRunId，
  // 必须交给 Runtime 的 strictResume 统一拦截（避免静默开新会话）。
  firstRun.capabilities.resumeSupported = false;
  activeByTask.delete(delegated.id);
  journal.refresh(delegated.id);
  await waitForDelegationStatus(delegated.id, ["completed"], "completed from ACP run");
  check("ACP run completed → Dots 委派自动 settle 为 completed", true);
  const promptCountBeforeFollowUp = promptCalls.length;
  await actions.execute(DOTS_TASK_ID, "dots-user-acp-followup", {
    action: "follow_up", targetTaskId: delegated.id, operationId: latestOperation,
  }, "继续检查脚本", undefined, undefined, {
    followUp: { attachments: [], captions: [], checkCurrent: async () => {} },
  });
  const followUpPrompt = promptCalls[promptCountBeforeFollowUp];
  check("follow_up 走 externalAgent.prompt({ strictResume: true }) 并续接 session（不因 resumeSupported=false 绕过）",
    followUpPrompt?.strictResume === true && Boolean(followUpPrompt?.continueFromRunId));

  // ── 5) stop_all 包含 pinned ACP 任务并调用 externalAgent.cancel ─────────────
  const quote2 = "用 Claude 帮我写另一个脚本";
  const secondDelegated = await actions.execute(DOTS_TASK_ID, "dots-user-acp-2", {
    action: "delegate", spaceId: space.id, text: "再写一个统计脚本", assignmentQuote: quote2,
    executionConfiguration: { executor: { kind: "acp", agentId: "claude" }, authorizationQuote: quote2 },
  }, quote2) as { id: string };
  journal.refresh(secondDelegated.id);
  await waitForDelegationStatus(secondDelegated.id, ["running"], "second task running");
  await actions.execute(DOTS_TASK_ID, "dots-user-acp-stop", { action: "stop_all" }, "全部停止");
  check("stop_all 不再跳过 pinned ACP 任务", cancelledTasks.includes(secondDelegated.id));

  // ── 6) waiting_permission + usage/context 投影 ──────────────────────────────
  const baseRun = runsByTask.get(delegated.id)![0]!;
  activeByTask.set(delegated.id, [{
    ...baseRun,
    status: "blocked",
    pendingPermissions: [{
      toolCallId: "t1", tool: "bash", summary: "执行命令需要授权",
      options: [{ optionId: "allow", name: "允许一次", kind: "allow_once" }],
    }],
    usage: { inputTokens: 100, cachedReadTokens: 10, outputTokens: 20, reasoningTokens: 0, totalTokens: 120 },
    contextUsedTokens: 1234,
    contextWindowTokens: 200000,
  }]);
  const inspected = await actions.execute(DOTS_TASK_ID, source, { action: "task", targetTaskId: delegated.id }) as Record<string, any>;
  check("task 投影 waiting_permission 状态", inspected.status === "waiting_permission" && inspected.waitingPermission === true);
  check("task 投影 pendingPermissions 摘要",
    Array.isArray(inspected.pendingPermissions) && inspected.pendingPermissions[0]?.tool === "bash");
  check("task 投影 usage / contextUsedTokens / contextWindowTokens",
    inspected.usage?.totalTokens === 120 && inspected.contextUsedTokens === 1234 && inspected.contextWindowTokens === 200000);
  activeByTask.delete(delegated.id);

  // ── 7) Worktree 并发规则 ────────────────────────────────────────────────────
  const activeTasks = [{ taskId: "other", cwd: spaceDir, active: true }];
  check("非 git 目录：直连原 cwd",
    decideDotsWorktree({ taskId: "self", cwd: spaceDir, isGitRepo: false, activeTasks }).useWorktree === false);
  check("git 仓库但无并发写入：直连原 cwd",
    decideDotsWorktree({ taskId: "self", cwd: spaceDir, isGitRepo: true, activeTasks: [] }).useWorktree === false);
  check("git 仓库且同目录已有活跃写入任务：触发 worktree",
    decideDotsWorktree({ taskId: "self", cwd: spaceDir, isGitRepo: true, activeTasks }).useWorktree === true);
  check("单任务（排除自身）不算并发冲突",
    decideDotsWorktree({
      taskId: "self", cwd: spaceDir, isGitRepo: true,
      activeTasks: [{ taskId: "self", cwd: spaceDir, active: true }],
    }).useWorktree === false);
  mkdirSync(join(spaceDir, ".git"));
  check("isGitRepositoryDirectory 识别 .git", isGitRepositoryDirectory(spaceDir) === true);

  console.log(`\ndots-acp: ${passed} checks PASS`);
} finally {
  await actions.closeFileWatches();
  journal.close();
  await journal.drain();
  await fixture.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
