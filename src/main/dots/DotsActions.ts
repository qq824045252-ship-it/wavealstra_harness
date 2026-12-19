import { DotsForegroundReads } from "./DotsForegroundReads";
import { DotsDeferredRequirements } from "./DotsDeferredRequirements";
import type { ToolDiagnosticEvent } from "../../shared/task-diagnostics";
import { DotsFollowup } from "./DotsFollowup";
import { TodoInboxService } from "../todo/TodoInboxService";
import { normalizeDotsTodoSettings } from "../../shared/todo-domain";
import { DotsFileWatches } from "./DotsFileWatches";
import { DotsIntentChanged } from "./DotsNativeIntent";
import type { AppDatabase } from "../db/AppDatabase";
import type { AgentPromptRequest } from "../../shared/agent-ipc";
import { type DotsDelegation } from "../../shared/dots";
import { resolvedPathKey } from "../platform/paths";
import { resolve } from "node:path";
import { normalizeTaskTargetSubdir } from "../task/TaskWorkspaceResolver";
import { isPathInsideOrEqual } from "../task/TaskExecutionWorkspace";
import { isGitRepositoryDirectory } from "./DotsWorktreePolicy";
import { DotsActionHost, type DotsActionCore, type DotsActionHooks, type DotsActionInput, type Agent, type DiagnosticAgent, type DotsExternalAgent } from "./DotsActionShared";
import { DotsActionReads } from "./DotsActionReads";
import { DotsActionControls } from "./DotsActionControls";
import { DotsActionDelegate } from "./DotsActionDelegate";

export type { DotsActionHooks, DotsActionInput } from "./DotsActionShared";

export class DotsActions extends DotsActionHost {
  private controlRecovery?: Promise<void>;

  constructor(db: AppDatabase, agent: Agent & DiagnosticAgent, hooks: DotsActionHooks,
    todos?: TodoInboxService, externalAgent?: DotsExternalAgent) {
    const core = { db, agent, externalAgent, hooks, todos: todos ?? new TodoInboxService({ fixture: db.connection }, {
      read: () => ({ dotsTodoSettings: normalizeDotsTodoSettings(agent.getAppSettings().dotsTodoSettings) }),
      write: () => { throw new Error("请从设置页保存待办设置"); },
    }) } as unknown as DotsActionCore;
    super(core);
    core.foreground = new DotsForegroundReads(db.connection);
    core.deferred = new DotsDeferredRequirements(db.connection);
    db.connection.exec(`CREATE TABLE IF NOT EXISTS dots_control_batches(id TEXT PRIMARY KEY, selection TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dots_proactive_pauses(scope TEXT PRIMARY KEY,timer_ids TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dots_continuation_targets(source TEXT NOT NULL,task_id TEXT NOT NULL,
        prior_operation_id TEXT,assignment_quote TEXT,PRIMARY KEY(source,task_id));
      CREATE TABLE IF NOT EXISTS dots_route_metrics(metric TEXT NOT NULL,label TEXT NOT NULL DEFAULT '',
        count INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(metric,label))`);
    core.followups = new DotsFollowup(db.connection, {
      allowed: taskId => {
        try {
          this.task(taskId);
          return !this.control(taskId);
        } catch { return false; }
      },
      proactive: taskId => this.autonomousForTask(taskId),
      link: (request, source) => {
        this.link(request, source);
        this.hooks.changed?.();
      },
      version: taskId => agent.dotsInputVersion(taskId),
      receipt: async (taskId, operationId) => (await agent.findSubmission(taskId, operationId))?.receipt?.submissionId,
      prerequisite: (taskId, operationId, prerequisiteId) => this.controls.workerPrerequisite(taskId, operationId, prerequisiteId),
      send: async (request, source) => {
        this.assertAdmission(request);
        this.link(request, source);
        const result = await agent.prompt(request, { durableAdmissionOnly: true });
        if (result.error || result.cancelled) {
          this.hooks.failed?.(request.taskId, request.userMessageId, result.error?.message ?? "执行已取消");
          return false;
        }
        this.hooks.changed?.();
        return Boolean(result.receipt);
      },
    });
    core.watches = new DotsFileWatches(db, {
      root: (taskId, spaceId) => {
        const task = this.db.getTask(taskId);
        if (!task || !this.ordinary(task) || task.spaceId !== spaceId || this.db.isTaskEffectiveArchived(taskId) ||
          this.db.getTaskExecutionWorkspaceState(taskId)?.state === "trashed") throw new DotsIntentChanged("原任务或工作空间已变化");
        if (this.control(taskId)) throw new DotsIntentChanged("原任务已暂停或停止");
        this.space(spaceId);
        const root = this.db.resolveWorkspaceExecutionPath(spaceId, { requireExisting: true });
        if (!root) throw new DotsIntentChanged("任务的执行目录与订阅空间不一致");
        const subdir = task.targetSubdir ? normalizeTaskTargetSubdir(task.targetSubdir) : undefined;
        const expected = subdir
          ? (isGitRepositoryDirectory(root) ? root : resolve(root, subdir))
          : root;
        if (task.cwd && (resolvedPathKey(task.cwd) !== resolvedPathKey(expected) || !isPathInsideOrEqual(root, task.cwd)))
          throw new DotsIntentChanged("任务的执行目录与订阅空间不一致");
        return root;
      },
      inputVersion: id => agent.dotsInputVersion(id), find: (id, operation) => agent.findSubmission(id, operation),
      send: (request, source) => {
        this.assertAdmission(request);
        this.followups.remember(request,source,request.displayText??request.text);
        this.link(request, source);
        const task = this.db.getTask(request.taskId);
        // P3：pinned ACP 任务的 watch_file 回调走 externalAgent.prompt({ strictResume: true })。
        if (task?.externalAgentPin && externalAgent) {
          const pin = task.externalAgentPin;
          const descriptor = externalAgent.listAgents().find(item => item.id === pin.id);
          if (!descriptor?.available || descriptor.enabled === false) {
            return Promise.resolve({ queued: false, error: { code: "acp_unavailable", message: descriptor?.detail || `ACP Agent ${pin.name} 不可用` } });
          }
          // 只按 agentId + sessionId 找上一轮；恢复能力由 strictResume 在 Runtime 内统一拦截。
          const latestRun = [...externalAgent.history(task.id).runs].reverse()
            .find(run => run.agentId === pin.id && run.sessionId);
          try {
            externalAgent.prompt({
              taskId: task.id,
              agentId: pin.id,
              text: request.text,
              displayText: request.displayText ?? request.text,
              userMessageId: request.userMessageId,
              assistantMessageId: request.assistantMessageId,
              ...(latestRun ? { continueFromRunId: latestRun.runId } : {}),
              strictResume: true,
              ...(request.attachments?.length ? { attachments: request.attachments } : {}),
            });
            return Promise.resolve({ queued: true, receipt: { taskId: task.id, operationId: request.userMessageId, submissionId: 0, status: "placed" } });
          } catch (error) {
            return Promise.resolve({ queued: false, error: { code: "acp_prompt_failed", message: error instanceof Error ? error.message : String(error) } });
          }
        }
        return agent.prompt(request, { durableAdmissionOnly: true });
      },
      proactivePaused: spaceId => !this.autonomousIn(spaceId),
      pathAllowed: path => agent.dotsAnswerEvidenceAllowed({kind:"file",path}),
      mayNotify: spaceId => this.preferences.followupMode === "notify" && this.allowsSpace(spaceId) && !this.manuallyHeld(spaceId),
      notify: this.hooks.fileNotice,
      failed: (...args) => this.hooks.failed?.(...args), changed: () => this.hooks.changed?.(),
    });
    core.reads = new DotsActionReads(core);
    core.controls = new DotsActionControls(core);
    core.delegate = new DotsActionDelegate(core);
    core.execute = (...args) => this.delegate.execute(...args);
  }

  startFileWatches() {
    this.watches.start();
    const rows = this.db.connection.prepare("SELECT task_id,operation_id FROM dots_target_controls WHERE operation_id LIKE 'dots-input-%'").all() as
      Array<{task_id:string;operation_id:string}>;
    this.controlRecovery = Promise.all([this.reads.recoverForegroundHandoffs(),...rows.map(async row => {
      try {
        const receipt = (await this.agent.findSubmission(row.task_id, row.operation_id))?.receipt;
        if (receipt) await this.accepted({ taskId:row.task_id, userMessageId:row.operation_id }, receipt.submissionId);
      } catch (error) { console.warn("[Dots] 恢复暂停控制回执失败", row.task_id, error); }
    })]).then(() => {});
  }

  async closeFileWatches() { await Promise.all([this.watches.close(), this.controlRecovery]); }

  observeProgress(taskId: string, operationId: string, identity: string, at: number) {
    this.hooks.observeProgress?.(taskId, operationId, identity, at);
  }

  observeTool(event: ToolDiagnosticEvent) { this.hooks.observeTool?.(event); }

  preferencesChanged() {
    this.watches.refresh();
    this.hooks.changed?.();
  }

  requestedFilename(taskId: string, operationId: string) {
    return this.followups.requestedFilename(taskId, operationId);
  }

  captureCommitBase(taskId: string, operationId: string, readStart: Parameters<DotsFollowup["captureCommitBase"]>[2]) {
    return this.followups.captureCommitBase(taskId, operationId, readStart);
  }

  async followup(row: DotsDelegation, original?: AgentPromptRequest) {
    if (!this.allowsResult(row.taskId)) return {kind:"deferred"} as const;
    const decision = await this.followups.handle(row, original);
    if (!this.allowsResult(row.taskId)) return {kind:"deferred"} as const;
    if (decision.kind === "deferred" && decision.text && this.preferences.followupMode === "notify")
      this.hooks.progressNotice?.({operationId:row.id,taskId:row.taskId,text:decision.text});
    if (decision.kind === "progress" && !this.allowsReply("progress")) return {kind:"quiet"} as const;
    return decision;
  }

  inspectTask(input: Parameters<DotsActionReads["inspectTask"]>[0], offerFollowUp = false) {
    return this.reads.inspectTask(input, offerFollowUp);
  }

  executeForegroundRead(...args: Parameters<DotsActionReads["executeForegroundRead"]>) {
    return this.reads.executeForegroundRead(...args);
  }

  recoverForegroundHandoffs(...args: Parameters<DotsActionReads["recoverForegroundHandoffs"]>) {
    return this.reads.recoverForegroundHandoffs(...args);
  }

  isActiveWorkerOperation(...args: Parameters<DotsActionControls["isActiveWorkerOperation"]>) {
    return this.controls.isActiveWorkerOperation(...args);
  }

  validateWorkerDependency(...args: Parameters<DotsActionControls["validateWorkerDependency"]>) {
    return this.controls.validateWorkerDependency(...args);
  }

  isRetryApprovalQuestion(...args: Parameters<DotsActionControls["isRetryApprovalQuestion"]>) {
    return this.controls.isRetryApprovalQuestion(...args);
  }

  requiresResumeInstruction(...args: Parameters<DotsActionControls["requiresResumeInstruction"]>) {
    return this.controls.requiresResumeInstruction(...args);
  }

  execute(...args: Parameters<DotsActionDelegate["execute"]>) {
    return this.delegate.execute(...args);
  }

  assertAdmission(request: AgentPromptRequest) {
    return this.delegate.assertAdmission(request);
  }

  /** 「所有任务」列出的普通任务：Dots 读得到，也就能追踪用户自己发布的活。 */
  tracksTask(taskId: string): boolean {
    const task = this.db.getTask(taskId);
    return Boolean(task && this.visibleOrdinaryTask(task));
  }

  async accepted(request: Pick<AgentPromptRequest, "taskId" | "userMessageId">, submissionId: number) {
    return this.delegate.accepted(request, submissionId);
  }

  scheduleScope(...args: Parameters<DotsActionDelegate["scheduleScope"]>) {
    return this.delegate.scheduleScope(...args);
  }

  private link(...args: Parameters<DotsActionDelegate["link"]>) {
    return this.delegate.link(...args);
  }

}
