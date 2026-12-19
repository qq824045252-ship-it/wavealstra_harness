/**
 * P3 回归：Dots 最小编排 pinned ACP 任务
 * - execution_configs 暴露 externalAgents
 * - delegate 带 executor: { kind: "acp", agentId } 创建 pinned ACP 任务（pin + cwd）
 * - follow_up 走 strictResume: true；steer 诚实返回不支持；stop_all 调 externalAgent.cancel
 * - waiting_permission 与 usage/context token 投影
 * - Worktree 并发规则
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const { DotsDelegations, dotsDelegationScopeMatches } = await import("../src/main/dots/DotsDelegations");
const { defaultDotsSchedulingPolicy } = await import("../src/shared/answer-routing");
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
const resolvedPermissions: Array<{ runId: string; toolCallId: string; optionId: string }> = [];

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
  resolvePermission: (request: { runId: string; toolCallId: string; optionId: string }) => {
    resolvedPermissions.push(request);
    return { ok: true, message: "允许一次" };
  },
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

  // ── 8) 空间归属与目录落点解耦（T1-T11） ────────────────────────────────
  const parentDir = join(root, "workspace-parent");
  mkdirSync(parentDir);
  const parentSpace = db.createSpace({ name: "客户项目", path: parentDir });
  const childSpace = db.createSpace({ name: "方案", parentId: parentSpace.id });
  const unboundSpace = db.createSpace({ name: "临时未绑定" });
  const summaries = await actions.execute(DOTS_TASK_ID, source, { action: "spaces" }) as Array<Record<string, any>>;
  const parentSummary = summaries.find(item => item.id === parentSpace.id)!;
  const childSummary = summaries.find(item => item.id === childSpace.id)!;
  const unboundSummary = summaries.find(item => item.id === unboundSpace.id)!;
  check("T1 spaces 返回 breadcrumb/effectivePath/bindingKind",
    parentSummary.breadcrumb === "客户项目" && parentSummary.bindingKind === "own"
    && realpathSync(parentSummary.effectivePath) === realpathSync(parentDir)
    && childSummary.breadcrumb === "客户项目 / 方案" && childSummary.bindingKind === "inherited"
    && childSummary.inheritedFromSpaceId === parentSpace.id
    && unboundSummary.bindingKind === "unbound" && unboundSummary.effectivePath === null);

  const gitRepo = join(root, "git-repo");
  mkdirSync(join(gitRepo, "packages", "app"), { recursive: true });
  mkdirSync(join(gitRepo, ".git"));
  check("T6 Git 仓库子目录向上识别 .git", isGitRepositoryDirectory(join(gitRepo, "packages", "app")) === true);

  const targetRoot = join(root, "deliverable");
  mkdirSync(join(targetRoot, "reports", "2026"), { recursive: true });
  mkdirSync(join(targetRoot, "reports", "2025"));
  const targetSpace = db.createSpace({ name: "项目交付", path: targetRoot });
  const t2Quote = "把交付报告写到 reports/2026";
  const t2 = await actions.execute(DOTS_TASK_ID, "dots-user-t2", {
    action: "delegate", spaceId: targetSpace.id, targetSubdir: "reports/2026", text: "整理交付报告", assignmentQuote: t2Quote,
  }, t2Quote) as { id: string; resolvedCwd?: string; targetSubdir?: string };
  const t2Task = db.getTask(t2.id)!;
  check("T2 非 Git 空间 targetSubdir 锁定 Pi task.cwd 并返回 resolvedCwd",
    realpathSync(t2Task.cwd!) === realpathSync(join(targetRoot, "reports", "2026"))
    && t2Task.targetSubdir === "reports/2026" && t2.resolvedCwd === t2Task.cwd && t2.targetSubdir === "reports/2026");
  check("T2 重启/再次解析不覆写回空间根目录",
    realpathSync(agent.resolveTaskExecutionWorkspaceCwd(t2.id)) === realpathSync(join(targetRoot, "reports", "2026")));
  const t2AcpQuote = "用 Claude 把报告放到 reports/2026";
  const t2Acp = await actions.execute(DOTS_TASK_ID, "dots-user-t2-acp", {
    action: "delegate", spaceId: targetSpace.id, targetSubdir: "reports/2026", text: "用 Claude 整理报告", assignmentQuote: t2AcpQuote,
    executionConfiguration: { executor: { kind: "acp", agentId: "claude" }, authorizationQuote: t2AcpQuote },
  }, t2AcpQuote) as { id: string };
  check("T2 pinned ACP 同样锁定 targetSubdir cwd",
    realpathSync(db.getTask(t2Acp.id)!.cwd!) === realpathSync(join(targetRoot, "reports", "2026")));
  const t3Watch = await actions.execute(DOTS_TASK_ID, source, {
    action: "watch_file", targetTaskId: t2.id, path: "reports/2026/report.md", text: "检查报告变化",
  }, "订阅报告变化") as { id: string };
  check("T3 targetSubdir 任务注册 watch_file 不误报目录不一致", Boolean(t3Watch.id));
  await actions.execute(DOTS_TASK_ID, source, { action: "cancel_watch", targetTaskId: t2.id, watchId: t3Watch.id }, "取消订阅");

  const t4ParentDir = join(root, "t4-parent"); const t4NewDir = join(root, "t4-new");
  mkdirSync(t4ParentDir); mkdirSync(t4NewDir);
  const t4Parent = db.createSpace({ name: "T4 父空间", path: t4ParentDir });
  const t4Child = db.createSpace({ name: "T4 继承子空间", parentId: t4Parent.id });
  const t4Quote = "在继承空间整理资料";
  const t4 = await actions.execute(DOTS_TASK_ID, "dots-user-t4", {
    action: "delegate", spaceId: t4Child.id, text: "整理资料", assignmentQuote: t4Quote,
  }, t4Quote) as { operationId: string };
  const scopeQuery = `SELECT (${dotsDelegationScopeMatches}) AS matches FROM dots_delegations d
    JOIN tasks t ON t.id=d.task_id LEFT JOIN spaces s ON s.id=t.space_id WHERE d.operation_id=?`;
  check("T4 子空间继承父路径时委派快照匹配", db.connection.prepare(scopeQuery).pluck().get(t4.operationId) === 1);
  db.upsertSpace({ ...db.getSpace(t4Parent.id)!, path: t4NewDir });
  check("T4 父空间改绑后旧续办被 scope 拦截", db.connection.prepare(scopeQuery).pluck().get(t4.operationId) === 0);

  await assert.rejects(actions.execute(DOTS_TASK_ID, "dots-user-t5-missing", {
    action: "delegate", spaceId: targetSpace.id, targetSubdir: "reports/2027", text: "整理报告", assignmentQuote: "整理报告",
  }, "整理报告"), /目标子目录不存在.*2025/s);
  await assert.rejects(actions.execute(DOTS_TASK_ID, "dots-user-t5-escape", {
    action: "delegate", spaceId: targetSpace.id, targetSubdir: "../outside", text: "越界写入", assignmentQuote: "越界写入",
  }, "越界写入"), /不能包含|\.\.|超出/);
  const outsideDir = join(root, "outside-dir"); mkdirSync(outsideDir);
  symlinkSync(outsideDir, join(targetRoot, "link-out"));
  await assert.rejects(actions.execute(DOTS_TASK_ID, "dots-user-t5-link", {
    action: "delegate", spaceId: targetSpace.id, targetSubdir: "link-out", text: "通过链接写入", assignmentQuote: "通过链接写入",
  }, "通过链接写入"), /逃逸|超出/);
  const t5Quote = "新建 reports/2027 并整理";
  const t5 = await actions.execute(DOTS_TASK_ID, "dots-user-t5-create", {
    action: "delegate", spaceId: targetSpace.id, targetSubdir: "reports/2027", createTargetDir: true, text: "整理报告", assignmentQuote: t5Quote,
  }, t5Quote) as { id: string };
  check("T5 createTargetDir 显式创建并锁定目录",
    realpathSync(db.getTask(t5.id)!.cwd!) === realpathSync(join(targetRoot, "reports", "2027")));

  await assert.rejects(actions.execute(DOTS_TASK_ID, "dots-user-t7", {
    action: "delegate", spaceId: unboundSpace.id, text: "做临时任务", assignmentQuote: "做临时任务",
  }, "做临时任务"), /未绑定目录|allowPrivateWorkspace/);

  const evidenceFile = join(parentDir, "evidence.txt"); writeFileSync(evidenceFile, "evidence");
  db.connection.prepare("INSERT INTO dots_foreground_reads(input_id,call_id,source,description,characters) VALUES(?,?,?,?,?)")
    .run("dots-user-t8", "call-t8", "file:" + realpathSync(evidenceFile), "evidence.txt", 8);
  await assert.rejects(actions.execute(DOTS_TASK_ID, "dots-user-t8", {
    action: "delegate", spaceId: targetSpace.id, text: "整理", assignmentQuote: "做这个",
  }, "做这个"), /看 A 派 B/);

  const bindDir1 = join(root, "bind-1"); const bindDir2 = join(root, "bind-2");
  mkdirSync(bindDir1); mkdirSync(bindDir2);
  const bindSpace = db.createSpace({ name: "T9 绑定空间", path: bindDir1 });
  await assert.rejects(actions.execute(DOTS_TASK_ID, "dots-user-t9", {
    action: "bind", spaceId: bindSpace.id, path: bindDir2,
  }, "把空间改绑到新目录"), /拒绝静默改绑/);
  await actions.execute(DOTS_TASK_ID, "dots-user-t9-overwrite", {
    action: "bind", spaceId: bindSpace.id, path: bindDir2, overwriteBinding: true,
  }, "把空间改绑到新目录");
  check("T9 bind 显式 overwriteBinding 才改绑", realpathSync(db.getSpace(bindSpace.id)!.path!) === realpathSync(bindDir2));

  const pathBase = join(root, "path-base"); const pathChild = join(pathBase, "reports");
  mkdirSync(join(pathChild, "2026"), { recursive: true });
  writeFileSync(join(pathChild, "2026", "q.xlsx"), "x");
  const pathRootSpace = db.createSpace({ name: "T10 根空间", path: pathBase });
  const pathChildSpace = db.createSpace({ name: "T10 报告子空间", path: pathChild });
  const located = actions.resolveSpaceByPath(join(pathChild, "2026", "q.xlsx"));
  check("T10 路径最长前缀反查命中深层子空间并拆分 targetSubdir",
    located?.space.id === pathChildSpace.id && located?.targetSubdir === "2026"
    && located?.relativeFile === "q.xlsx" && located.space.id !== pathRootSpace.id);
  const t10Quote = "把这份文件整理成报告";
  const t10 = await actions.execute(DOTS_TASK_ID, "dots-user-t10", {
    action: "delegate", path: join(pathChild, "2026", "q.xlsx"), text: "整理报告", assignmentQuote: t10Quote,
  }, t10Quote) as { id: string };
  const t10Task = db.getTask(t10.id)!;
  check("T10 传入文件路径给 delegate 自动落到其父目录",
    realpathSync(t10Task.cwd!) === realpathSync(join(pathChild, "2026")) && t10Task.targetSubdir === "2026");

  const baseRunT11 = runsByTask.get(delegated.id)![0]!;
  activeByTask.set(delegated.id, [{
    ...baseRunT11, status: "blocked",
    pendingPermissions: [{ toolCallId: "perm-1", tool: "bash", summary: "执行命令需要授权",
      options: [{ optionId: "allow", name: "允许一次", kind: "allow_once" }, { optionId: "reject", name: "拒绝", kind: "reject_once" }] }],
  }]);
  const answered = await actions.execute(DOTS_TASK_ID, "dots-user-t11", {
    action: "answer", targetTaskId: delegated.id, operationId: latestOperation, interactionId: "perm-1",
  }, "允许") as { answered?: boolean; permission?: { optionId?: string } };
  check("T11 Dots answer 桥接 pinned ACP resolvePermission",
    answered.answered === true && answered.permission?.optionId === "allow"
    && resolvedPermissions.some(item => item.runId === baseRunT11.runId && item.toolCallId === "perm-1" && item.optionId === "allow"));
  activeByTask.delete(delegated.id);
  check("T12 默认调度策略为 answer_then_handoff", defaultDotsSchedulingPolicy().limitBehavior === "answer_then_handoff");

  // ── 13) 祖先 .git 不误判非 Git 空间，DotsMetrics 不误记越界 ─────────────────
  const nonGitParent = join(root, "dotfiles-home");
  const nonGitSpaceDir = join(nonGitParent, "notes");
  mkdirSync(join(nonGitParent, ".git"), { recursive: true });
  mkdirSync(join(nonGitSpaceDir, "reports", "2026"), { recursive: true });
  const nonGitSpace = db.createSpace({ name: "T13 非 Git 空间", path: nonGitSpaceDir });
  const t13Quote = "整理非 Git 空间报告";
  const t13 = await actions.execute(DOTS_TASK_ID, "dots-user-t13", {
    action: "delegate", spaceId: nonGitSpace.id, targetSubdir: "reports/2026", text: "整理报告", assignmentQuote: t13Quote,
  }, t13Quote) as { id: string };
  const t13Task = db.getTask(t13.id)!;
  check("T13 祖先 .git 不把非 Git 空间的 targetSubdir cwd 降级到空间根目录",
    realpathSync(t13Task.cwd!) === realpathSync(join(nonGitSpaceDir, "reports", "2026")));
  const t13Written = join(nonGitSpaceDir, "reports", "2026", "report.md");
  writeFileSync(t13Written, "ok");
  const { recordDotsOutOfScopeWrites } = await import("../src/main/dots/DotsMetrics");
  check("T13 非 Git 空间目标子目录内写入不误记越界",
    recordDotsOutOfScopeWrites(db, t13.id, t13Task.cwd!, [t13Written]) === 0);

  // ── 14) 继承空间共享目录时前台证据放行，同空间输出指令不绕过跨空间拦截 ────
  const inheritedEvidence = join(parentDir, "inherited.txt");
  writeFileSync(inheritedEvidence, "inherited");
  db.connection.prepare("INSERT INTO dots_foreground_reads(input_id,call_id,source,description,characters) VALUES(?,?,?,?,?)")
    .run("dots-user-t14", "call-t14", "file:" + realpathSync(inheritedEvidence), "inherited.txt", 9);
  const t14Quote = "基于资料整理";
  const t14 = await actions.execute(DOTS_TASK_ID, "dots-user-t14", {
    action: "delegate", spaceId: childSpace.id, text: "整理资料", assignmentQuote: t14Quote,
  }, t14Quote) as { id?: string };
  check("T14 继承子空间与父空间共享目录时前台证据不误报看 A 派 B", Boolean(t14.id));
  db.connection.prepare("INSERT INTO dots_foreground_reads(input_id,call_id,source,description,characters) VALUES(?,?,?,?,?)")
    .run("dots-user-t14b", "call-t14b", "file:" + realpathSync(evidenceFile), "evidence.txt", 8);
  await assert.rejects(actions.execute(DOTS_TASK_ID, "dots-user-t14b", {
    action: "delegate", spaceId: targetSpace.id, text: "整理报告", assignmentQuote: "把报告写到 reports/2026",
  }, "把报告写到 reports/2026"), /看 A 派 B/);
  check("T14 同空间「写到 reports/2026」不绕过跨空间拦截", true);

  // ── 15) ACP 授权接受标点与礼貌语 ─────────────────────────────────────────
  for (const [index, reply] of ["好的，允许。", "可以，继续", "ok!"].entries()) {
    const toolCallId = "perm-polite-" + index;
    activeByTask.set(delegated.id, [{
      ...baseRunT11, status: "blocked",
      pendingPermissions: [{ toolCallId, tool: "bash", summary: "执行命令需要授权",
        options: [{ optionId: "allow", name: "允许一次", kind: "allow_once" }, { optionId: "reject", name: "拒绝", kind: "reject_once" }] }],
    }]);
    const result = await actions.execute(DOTS_TASK_ID, "dots-user-t15-" + index, {
      action: "answer", targetTaskId: delegated.id, operationId: latestOperation, interactionId: toolCallId,
    }, reply) as { answered?: boolean; permission?: { optionId?: string } };
    check(`T15 ACP 授权接受「${reply}」`, result.answered === true && result.permission?.optionId === "allow");
  }
  activeByTask.delete(delegated.id);

  // ── 16) running progress 快照字段与 30s/重复节流 ───────────────────────────
  const progressTaskId = "dots-progress-task";
  const progressOperationId = "dots-input-progress-test";
  const progressNow = Date.now();
  const progressResult = "正在整理第一批数据";
  const progressText = JSON.stringify({ dotsState: "progress", result: progressResult, remainingQuote: "继续整理剩余数据" });
  db.upsertTask({ id: progressTaskId, title: "进度任务", spaceId: space.id, updatedAt: progressNow });
  db.bindTaskExecutionWorkspaceCwd(progressTaskId, spaceDir);
  db.connection.prepare(`INSERT INTO dots_delegations(operation_id,task_id,source_message_id,title,status,text,files,created_at,updated_at,space_id,space_path,cwd)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(progressOperationId, progressTaskId, "dots-user-progress", "进度任务", "running", progressText, "[]",
    progressNow, progressNow, space.id, db.resolveWorkspaceExecutionPath(space.id), spaceDir);
  const progressRow = { id: progressOperationId, taskId: progressTaskId, title: "进度任务", sourceMessageId: "dots-user-progress",
    status: "running", text: progressText, artifacts: [], createdAt: progressNow, updatedAt: progressNow };
  const { DotsReplyOutbox } = await import("../src/main/dots/DotsReplyOutbox");
  const outbox = new DotsReplyOutbox(db.connection);
  outbox.connect(async () => ({ kind: "progress" as const, text: progressResult, artifacts: [] }),
    async reply => ({ status: "appended" as const, reply, deliveredAt: Date.now() }), () => true, () => true);
  outbox.observe(progressRow as never);
  await outbox.flush(progressTaskId, () => true);
  const progressSnapshot = db.connection.prepare(`SELECT snapshot FROM dots_reply_events
    WHERE operation_id=? AND status='running' AND settled=1`).pluck().get(progressOperationId) as string | undefined;
  const parsedProgress = progressSnapshot ? JSON.parse(progressSnapshot) : {};
  check("T16 running progress 快照写入 summary/deliveredAt/fileCount",
    typeof parsedProgress.summary === "string" && parsedProgress.summary === progressResult
    && typeof parsedProgress.deliveredAt === "number" && parsedProgress.fileCount === 0);
  check("T16 重复 progress 被静默", (await actions.followup(progressRow as never)).kind === "quiet");
  const secondText = JSON.stringify({ dotsState: "progress", result: "正在整理第二批数据", remainingQuote: "继续" });
  check("T16 30 秒内同文件数 progress 被合并静默",
    (await actions.followup({ ...progressRow, text: secondText } as never)).kind === "quiet");
  check("T16 新文件 progress 正常推送",
    (await actions.followup({ ...progressRow, text: secondText, artifacts: [{ id: "a1", name: "report.md" }] } as never)).kind === "progress");

  console.log(`\ndots-acp: ${passed} checks PASS`);
} finally {
  await actions.closeFileWatches();
  journal.close();
  await journal.drain();
  await fixture.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
