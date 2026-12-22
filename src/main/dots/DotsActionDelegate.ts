import { dotsDeferredDelegationAuthorized, dotsDeferredInstruction, dotsInstructionText, dotsOriginalTaskFollowUp, dotsReferencesDeferred, dotsSteerAuthorized } from "./DotsFollowUpInput";
import { DotsCapabilityUnavailable, dotsCapabilityRequirements, dotsExecutionConfiguration, type DotsExecutionConfiguration } from "./DotsCapabilityRequirements";
import { dotsDeliveryInstruction, followupInstructions } from "./DotsFollowup";
import { dotsCalendarContext } from "./DotsCalendar";
import { DotsForegroundUnavailable } from "./DotsForegroundReads";
import { DotsIntentChanged } from "./DotsNativeIntent";
import { dotsDelegationScopeMatches } from "./DotsDelegations";
import { dotsOperationEnabled } from "../../shared/dots-settings";
import { DOTS_TASK_ID, isDotsAutomaticInput, type DotsDelegation, type DotsReplyOrigin } from "../../shared/dots";
import type { AgentPromptRequest, SpaceDto, TaskDto } from "../../shared/agent-ipc";
import { limitTaskTitle } from "../../shared/task-title";
import { assertSafeEntryName } from "../workspace/WorkspaceService";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { resolvedPathKey } from "../platform/paths";
import { isGitRepositoryRoot } from "../task/GitRepository";
import { decideDotsWorktree, isGitRepositoryDirectory } from "./DotsWorktreePolicy";
import { normalizeTaskTargetSubdir } from "../task/TaskWorkspaceResolver";
import { isPathInsideOrEqual } from "../task/TaskExecutionWorkspace";
import { recordDotsMetric } from "./DotsMetrics";
import { DotsActionHost, dotsRequestDigest, required, singleChoice, spaceLink, userAnswer, type Agent, type DotsActionCore, type DotsActionInput } from "./DotsActionShared";

export class DotsActionDelegate extends DotsActionHost {
  constructor(core: DotsActionCore) { super(core); }

  /** Host-side workspace guard rejection: count and fail closed. */
  private guard(message: string): Error {
    recordDotsMetric(this.db, "dots.workspace.guard_reject", message.slice(0, 40));
    return new Error(message);
  }

  private resolveDelegateSpace(input: DotsActionInput): { space: SpaceDto; inferredSubdir?: string } {
    let spaceId = input.spaceId;
    let inferredSubdir = input.targetSubdir;
    const resolved = input.path && isAbsolute(input.path) ? this.resolveSpaceByPath(input.path) : undefined;
    if (resolved) {
      if (!spaceId) {
        spaceId = resolved.space.id;
        inferredSubdir ??= resolved.targetSubdir;
      } else if (resolved.space.id === spaceId) {
        inferredSubdir ??= resolved.targetSubdir;
      } else {
        // The model often passes both the space id and the user's pasted absolute path.
        // Parent and inherited child spaces share the same effective root, so accept the
        // inferred subdirectory whenever both resolve to the same workspace directory.
        const targetRoot = this.db.resolveWorkspaceExecutionPath(this.space(spaceId).id);
        const resolvedRoot = this.db.resolveWorkspaceExecutionPath(resolved.space.id);
        if (targetRoot && resolvedRoot && resolvedPathKey(targetRoot) === resolvedPathKey(resolvedRoot))
          inferredSubdir ??= resolved.targetSubdir;
      }
    }
    return { space: this.space(spaceId), ...(inferredSubdir ? { inferredSubdir } : {}) };
  }

  private async prepareDelegateTarget(space: SpaceDto, requested: string | undefined, createTargetDir: boolean, allowPrivateWorkspace: boolean) {
    const summary = this.spaceBinding(space);
    if (summary.bindingKind === "unbound" || !summary.effectivePath) {
      if (!allowPrivateWorkspace)
        throw this.guard("目标工作空间未绑定目录，拒绝静默落入私有任务区。请先绑定空间目录，或在明确允许临时目录时传 allowPrivateWorkspace=true。");
      if (requested?.trim())
        throw this.guard("未绑定目录的空间不能指定 targetSubdir；请先绑定空间目录。");
      return { subdir: undefined as string | undefined };
    }
    let subdir: string | undefined;
    try { subdir = normalizeTaskTargetSubdir(requested); }
    catch (error) { throw this.guard(error instanceof Error ? error.message : String(error)); }
    if (!subdir) return { subdir: undefined as string | undefined };
    const root = await realpath(summary.effectivePath);
    const target = resolve(root, subdir);
    const lexical = relative(root, target);
    if (lexical === ".." || lexical.startsWith(".." + sep) || isAbsolute(lexical))
      throw this.guard(`目标子目录超出空间绑定目录：${subdir}`);
    const exists = await lstat(target).then(() => true).catch(() => false);
    if (!exists) {
      if (!createTargetDir) {
        const candidates = await this.nearbySubdirs(root, target);
        throw this.guard(`目标子目录不存在：${subdir}。父目录已有相近目录：${candidates.length ? candidates.join("、") : "（无）"}。确认后请传 createTargetDir=true。`);
      }
      // Find the nearest existing ancestor and ensure it is inside the bound root before mkdir.
      let parent = dirname(target);
      while (parent !== root && !(await stat(parent).then(() => true).catch(() => false))) parent = dirname(parent);
      const canonicalParent = await realpath(parent);
      if (!isPathInsideOrEqual(root, canonicalParent)) throw this.guard("目标子目录的上级目录通过链接逃逸出空间绑定目录");
      await mkdir(target, { recursive: true });
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try { info = await stat(target); } catch { throw this.guard(`目标子目录无法访问或链接已失效：${subdir}`); }
    if (!info.isDirectory()) throw this.guard(`目标子目录不是目录：${subdir}`);
    const canonicalTarget = await realpath(target);
    if (!isPathInsideOrEqual(root, canonicalTarget))
      throw this.guard(`目标子目录通过链接逃逸出空间绑定目录：${subdir}`);
    return { subdir };
  }

  private async nearbySubdirs(root: string, target: string): Promise<string[]> {
    let parent = dirname(target);
    while (parent !== root && !(await stat(parent).then(() => true).catch(() => false))) parent = dirname(parent);
    const leaf = relative(parent, target).split(sep)[0] ?? "";
    const entries = await readdir(parent, { withFileTypes: true }).catch((): import("node:fs").Dirent[] => []);
    const prefix = leaf.slice(0, 2).toLowerCase();
    return entries.filter(entry => entry.isDirectory() && entry.name !== leaf)
      .map(entry => entry.name)
      .filter(name => !prefix || name.toLowerCase().startsWith(prefix) || name.toLowerCase().includes(prefix))
      .slice(0, 5)
      .map(name => relative(root, resolve(parent, name)).split(sep).join("/"));
  }

  private assertForegroundEvidenceSpace(sourceId: string, space: SpaceDto, originalText?: string) {
    if (isDotsAutomaticInput(sourceId)) return;
    const sources = this.db.connection.prepare("SELECT source FROM dots_foreground_reads WHERE input_id=? AND source LIKE 'file:%'").pluck().all(sourceId) as string[];
    if (!sources.length) return;
    const targetRoot = this.db.resolveWorkspaceExecutionPath(space.id);
    let canonicalTarget: string | undefined;
    try { canonicalTarget = targetRoot ? realpathSync(targetRoot) : undefined; } catch { canonicalTarget = undefined; }
    const owners = new Set<string>();
    for (const source of sources) {
      const resolved = this.resolveSpaceByPath(source.slice(5));
      if (!resolved) return;
      if (resolved.space.id === space.id) return;
      if (canonicalTarget) {
        const ownerRoot = this.db.resolveWorkspaceExecutionPath(resolved.space.id);
        try {
          // Inherited child and parent share one effective workspace; reading a file there
          // is not a cross-space handoff.
          if (ownerRoot && realpathSync(ownerRoot) === canonicalTarget) return;
        } catch { /* Fall through to the owner-id comparison. */ }
      }
      owners.add(resolved.space.id);
    }
    if (owners.size !== 1 || owners.has(space.id)) return;
    const evidenceSpaceId = [...owners][0]!;
    const evidenceSpace = this.db.getSpace(evidenceSpaceId);
    const text = originalText ?? "";
    const names = [space.name, this.spaceBinding(space).breadcrumb.split(" / ").at(-1) ?? ""].filter(Boolean);
    if (names.some(name => text.includes(name))) return;
    if (/(?:(?:另一个|别的|其他|其它)(?:工作)?空间|跨(?:工作)?空间|换个(?:工作)?空间|(?:输出|放|移|写|保存|存)到(?:别的|其他|其它|另一个)(?:工作)?空间)/u.test(text)) return;
    throw this.guard(`本轮前台读取的文件都属于空间「${evidenceSpace?.name ?? evidenceSpaceId}」，但委派目标是「${space.name}」，且用户原话没有提到目标空间或跨空间输出意图。请核对是否看 A 派 B。`);
  }

  private answerAcpPermission(target: TaskDto, input: DotsActionInput, sourceId: string, originalText?: string) {
    if (!target.externalAgentPin || !this.core.externalAgent) return undefined;
    const runtime = this.core.externalAgent;
    if (typeof runtime.resolvePermission !== "function") return undefined;
    const pending = runtime.active(target.id).flatMap(run => run.pendingPermissions.map(permission => ({ runId: run.runId, ...permission })));
    if (!pending.length) return undefined;
    if (isDotsAutomaticInput(sourceId)) throw new Error("此 ACP 授权需要用户直接回答");
    const chosen = input.interactionId
      ? pending.find(permission => permission.toolCallId === input.interactionId)
      : pending.length === 1 ? pending[0] : undefined;
    if (!chosen) throw new Error("当前有多个 ACP 授权请求，请用 interactionId 指定 toolCallId。");
    const reply = required(originalText, "用户原话").normalize("NFKC").trim();
    const normalized = (value: string) => value.normalize("NFKC").trim();
    let option = chosen.options.find(candidate => candidate.optionId === reply || normalized(candidate.name) === reply || candidate.kind === reply);
    if (!option) {
      const cleaned = reply.replace(/[。.!！?？~～]+$/u, "").replace(/[，,、\s]+$/u, "").trim();
      const allow = /^(?:(?:好的|好|嗯|那|行|请)[，,、\s]*)?(?:允许|同意|可以|确认|是|yes|true|ok)(?:[，,、\s]*(?:继续|执行|批准|授权|吧|的|了))*$/iu.test(cleaned);
      const deny = /^(?:(?:好的|好|嗯|那|行|请)[，,、\s]*)?(?:拒绝|不同意|不允许|不可以|取消|否|no|false)(?:[，,、\s]*(?:继续|执行|停止|吧|的|了))*$/iu.test(cleaned);
      if (allow) option = chosen.options.find(candidate => candidate.kind.startsWith("allow_once")) ?? chosen.options.find(candidate => candidate.kind.startsWith("allow"));
      if (deny) option = chosen.options.find(candidate => candidate.kind.startsWith("reject_once")) ?? chosen.options.find(candidate => candidate.kind.startsWith("reject"));
    }
    if (!option) throw new Error("请明确选择允许或拒绝该 ACP 工具授权。");
    const resolved = runtime.resolvePermission({ runId: chosen.runId, toolCallId: chosen.toolCallId, optionId: option.optionId });
    if (!resolved.ok) throw new Error(resolved.message);
    return { ...this.summary(target), operationId: input.operationId, interactionId: chosen.toolCallId, answered: true,
      permission: { runId: chosen.runId, toolCallId: chosen.toolCallId, optionId: option.optionId, name: option.name, message: resolved.message } };
  }

  /**
   * 同一轮消息里刚由 create_expert 建成的专家 id，按消息来源索引。
   * 用户只说「建个审校专家来核对表格」时，本轮 delegate 的 executionConfiguration
   * 传的是模型刚起的专家 id，原话里当然不存在这个名字；只对这批 id 放行字面匹配。
   * 不落库、不跨消息生效，并限制条数，避免长会话里无限累积。
   */
  private readonly createdExpertsBySource = new Map<string, Set<string>>();
  private static readonly createdExpertsSourceLimit = 64;

  private rememberCreatedExpert(source: string | undefined, expertId: string): void {
    if (!source) return;
    const set = this.createdExpertsBySource.get(source) ?? new Set<string>();
    set.add(expertId);
    this.createdExpertsBySource.delete(source);
    this.createdExpertsBySource.set(source, set);
    while (this.createdExpertsBySource.size > DotsActionDelegate.createdExpertsSourceLimit) {
      const oldest = this.createdExpertsBySource.keys().next().value;
      if (oldest === undefined) break;
      this.createdExpertsBySource.delete(oldest);
    }
  }

  private trustedExpertIds(source: string | undefined): ReadonlySet<string> | undefined {
    return source ? this.createdExpertsBySource.get(source) : undefined;
  }

  scheduleScope(source: string, taskId?: string, spaceId?: string) {
    if (!taskId && !spaceId) {
      const links = this.db.connection.prepare("SELECT DISTINCT task_id FROM dots_delegations WHERE source_message_id=? LIMIT 2")
        .pluck().all(source) as string[];
      if (links.length > 1) throw new Error("这条交办包含多个任务，请指定定时跟进的任务或空间");
      taskId = links[0];
    }
    if (taskId) {
      const task = this.task(taskId, spaceId);
      if (this.control(taskId)) throw new Error("事项已暂停或停止");
      return { taskId, spaceId: task.spaceId ?? undefined };
    }
    return spaceId ? { spaceId: this.space(spaceId).id } : undefined;
  }

  private assertScheduleSource(source?: string) {
    if (!source || !source.startsWith("cron-") || !isDotsAutomaticInput(source)) return;
    this.agent.assertDotsScheduleInput(source);
  }

  public link(request: AgentPromptRequest, source: string, supersedes = false) {
    // Resolve and snapshot the authoritative execution directory before linking the delegation.
    const task = this.db.getTask(request.taskId);
    if (task) this.agent.resolveTaskExecutionWorkspaceCwd(request.taskId);
    this.hooks.link(request.taskId, request.userMessageId, source, supersedes, request);
  }

  assertAdmission(request: AgentPromptRequest) {
    if (!request.userMessageId.startsWith("dots-input-")) return;
    const delegation = this.db.connection.prepare(`SELECT d.source_message_id, (${dotsDelegationScopeMatches}) AS same_scope,
      (d.status='pending' AND d.cwd IS NULL AND d.space_path IS NULL AND s.path IS NULL AND t.space_id IS d.space_id) AS first_workspace
      FROM dots_delegations d JOIN tasks t ON t.id=d.task_id LEFT JOIN spaces s ON s.id=t.space_id
      WHERE d.operation_id=? AND d.task_id=?`).get(request.userMessageId, request.taskId) as
      { source_message_id: string; same_scope: number; first_workspace: number } | undefined;
    this.assertScheduleSource(delegation?.source_message_id);
    for (const inputId of request.dotsForegroundInputs ?? []) this.foreground.state(inputId);
    if (request.dotsForegroundInputs && !dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "delegate"))
      throw new DotsIntentChanged("自动移交授权已撤销");
    const task = this.task(request.taskId, request.spaceId);
    const initialCwd = delegation?.same_scope === 0 && delegation.first_workspace && task.cwd &&
      this.agent.matchesDotsInitialPrivateWorkspace(task.id, task.cwd) ? task.cwd : undefined;
    if (delegation?.same_scope === 0 && !initialCwd) throw new DotsIntentChanged("原任务或工作空间已变化，请核对后重新交办");
    if (this.agent.getConversationRuntimeSnapshot(request.taskId).interactions.some(row => row.status === "pending"))
      throw new DotsIntentChanged("原任务正在等待答复，请通过原问题继续");
    this.watches.validate(request);
    this.followups.validate(request);
    for (const ref of request.dotsMemoryRefs ?? []) {
      if (!this.agent.dotsMemoryReferenceCurrent(request.taskId, ref.id, ref.revision)) throw new DotsIntentChanged("记忆引用已更新、已停用或超出共享范围");
    }
    const control = this.control(request.taskId);
    if (control && control.operation_id !== request.userMessageId) throw new DotsIntentChanged("Dots 已暂停或停止此事项，请明确恢复后再派发");
    if (initialCwd) this.db.connection.prepare("UPDATE dots_delegations SET cwd=? WHERE operation_id=? AND task_id=? AND status='pending' AND cwd IS NULL")
      .run(initialCwd, request.userMessageId, request.taskId);
  }

  async accepted(request: Pick<AgentPromptRequest,"taskId"|"userMessageId">, submissionId: number) {
    if (!request.userMessageId.startsWith("dots-input-")) return;
    this.deferred.accepted(request.userMessageId);
    const control = this.control(request.taskId);
    if (!control || control.operation_id !== request.userMessageId) return;
    const version = await this.agent.dotsInputVersion(request.taskId);
    this.db.connection.transaction(() => {
      const changed = this.db.connection.prepare("DELETE FROM dots_target_controls WHERE task_id=? AND operation_id=?").run(request.taskId, request.userMessageId);
      if (changed.changes && control.state === "paused") {
        if (JSON.parse(version)[1] === submissionId) this.controls.releaseTaskHolds(request.taskId, version);
        else this.watches.controlTarget(request.taskId, "stop");
      }
    })();
  }

  private delegationAdmission(task: TaskDto, operationId: string, result?: Awaited<ReturnType<Agent["prompt"]>>) {
    if (result?.error || result?.cancelled) {
      const reason = result.error?.message ?? "执行已取消";
      this.hooks.failed?.(task.id, operationId, reason);
      throw new Error(reason);
    }
    this.hooks.changed?.();
    const fresh = this.db.getTask(task.id) ?? task;
    const location = { resolvedCwd: fresh.cwd ?? task.cwd ?? "", ...(fresh.targetSubdir ? { targetSubdir: fresh.targetSubdir } : {}) };
    if (!result?.receipt) return { operationId, taskId: task.id, admission: "pending" as const,
      ...location,
      message: "普通任务的持久受理尚未确认。继续核对同一操作后才能报告交办成功。" };
    this.deferred.accepted(operationId);
    const spaceName = fresh.spaceId ? this.db.getSpace(fresh.spaceId)?.name : undefined;
    return { ...this.summary(fresh), operationId, queued: result.queued, receipt: result.receipt, ...location,
      ...(spaceName ? { spaceName } : {}) };
  }

  async execute(caller: string, source: string | undefined, input: DotsActionInput, originalText?: string, origin?:DotsReplyOrigin, receivedAt?: number, foreground?: {
    read?: true;
    revisions?: string[];
    priorOperationId?: string;
    validateEvidence?: () => void;
    offerFollowUp?: boolean;
    followUp?: { attachments: NonNullable<AgentPromptRequest["attachments"]>; captions: readonly string[]; checkCurrent: () => Promise<void> };
    checkCurrentInstruction?: () => Promise<void>;
    deferredSource?: string;
  }) {
    if (caller !== DOTS_TASK_ID) throw new Error("只有 Dots 原生会话可以执行此操作");
    if (String(input.action) === "board") throw new Error("请用 find_tasks 查找普通任务");
    const followUp = input.action === "follow_up";
    const requestedCapabilities = dotsCapabilityRequirements(input.requiredCapabilities);
    const workActions = ["delegate", "steer", "resume", "follow_up"];
    if ([...workActions, "answer"].includes(input.action) && dotsDeferredInstruction(originalText))
      throw new Error("用户要求把内容留到下次交办。请用 defer 保存待追加要求。");
    if (input.action === "delegate" && !input.targetTaskId && dotsOriginalTaskFollowUp(originalText))
      throw new Error("用户指向原任务，请核对原交办并使用 follow_up。");
    if (input.action === "steer" && (!source || isDotsAutomaticInput(source) || !dotsSteerAuthorized(originalText)))
      throw new Error("本轮没有明确要求立即改向正在运行的任务。可用 task 查询进度。");
    if (requestedCapabilities.length && input.action !== "task" && !workActions.includes(input.action))
      throw new Error("必要能力只能随候选任务查询、委派、改向、恢复或追问指定。");
    if (input.executionConfiguration && (input.action !== "delegate" || input.targetTaskId || !source || isDotsAutomaticInput(source)))
      throw new Error("执行配置仅可按本轮用户明确授权用于新任务。");
    if (followUp && (!foreground?.followUp || !input.targetTaskId || !source || isDotsAutomaticInput(source)))
      throw new Error("追问需要本轮用户指令和原任务");
    this.assertScheduleSource(source);
    if (input.action === "find_tasks") return this.reads.findTasks(source, input.query, input.spaceId, originalText, foreground?.offerFollowUp);
    if (input.action === "execution_configs") {
      const space = this.space(input.spaceId);
      const catalog = await this.agent.listDotsExecutionConfigurations(space.id);
      this.space(space.id);
      return { spaceId: space.id, ...catalog };
    }
    if (input.action === "experts") {
      return { experts: this.agent.listExperts().filter(expert => expert.installed).map(({ id, name, description, emoji, enabled }) => ({
        id, name, description, emoji, enabled,
      })) };
    }
    if (input.action === "create_expert") {
      const name = required(input.name?.trim(), "专家名称");
      const description = required(input.expertDescription?.trim(), "专家描述");
      const instructions = required(input.expertInstructions?.trim(), "专家提示词");
      const created = this.agent.authorExpert({ name, description, instructions,
        ...(input.expertSkillIds?.length ? { skillIds: input.expertSkillIds } : {}),
        ...(input.expertMcpIds?.length ? { mcpIds: input.expertMcpIds } : {}),
        ...(input.expertConnectorIds?.length ? { connectorIds: input.expertConnectorIds } : {}),
      });
      this.rememberCreatedExpert(source, created.expert.id);
      this.forgetExpertNames();
      this.hooks.changed?.();
      return { expert: { id: created.expert.id, name: created.expert.name, description: created.expert.description,
        emoji: created.expert.emoji, enabled: created.expert.enabled, installed: created.expert.installed },
        packagePath: created.packagePath };
    }
    if (input.action === "task" && requestedCapabilities.length) {
      if (input.detail !== undefined || input.beforeEntryId !== undefined || input.offset !== undefined)
        throw new Error("任务能力受理检查请单独查询");
      const task = this.task(input.targetTaskId, input.spaceId);
      const summary = this.summary(task);
      try {
        await this.agent.assertDelegationAdmissible(task.spaceId ?? undefined, { taskId: task.id, requiredCapabilities: requestedCapabilities });
        return { ...summary, capabilityEligibility: { status: "policy_approved", requirements: requestedCapabilities } };
      } catch (error) {
        if (!(error instanceof DotsCapabilityUnavailable)) throw error;
        return { ...summary, capabilityEligibility: { status: "blocked", requirement: error.requirement, reason: error.message } };
      }
    }
    if (source && origin) this.hooks.rememberOrigin?.(source, origin);
    const offset = input.offset ?? 0;
    switch (input.action) {
      case "materials": case "read_material": return this.reads.materials(input);
      case "file_watches": return this.reads.fileWatches(input);
      case "deliveries": return this.reads.deliveriesPage(input, offset);
      case "task": return this.reads.taskDetail(input, origin, foreground);
      case "todos": case "todo_get": case "todo_create": case "todo_update": case "todo_complete":
      case "todo_reopen": case "todo_archive": case "todo_snooze": return this.reads.todosAction(input);
      case "spaces": return this.reads.spaces();
      case "files": case "read_file": return this.reads.filesAction(input, offset, foreground);
    }
    const sourceId = required(source, "唯一的原始 Dots 消息");
    if (input.action === "track" || input.action === "untrack") {
      if (isDotsAutomaticInput(sourceId)) throw new Error("交给 Dots 追踪只按用户本轮明确要求执行");
      const task = this.task(input.targetTaskId, input.spaceId);
      const tracked = this.hooks.trackTask?.(task.id, input.action === "track");
      if (tracked === undefined) throw new Error("当前环境不能交给 Dots 追踪");
      this.hooks.changed?.();
      return { ...this.summary(task), tracked, panel: "所有任务" };
    }
    if (input.action === "defer") {
      if (!origin || isDotsAutomaticInput(sourceId) || !dotsDeferredInstruction(originalText))
        throw new Error("请根据本轮用户原话确认下次交办时才追加的要求。");
      const text = required(input.text, "待追加的用户原话");
      if (text.length > 6000 || ![originalText, foreground?.deferredSource].some(value => value && dotsInstructionText(value).includes(text)))
        throw new Error("待办内容须逐字引用本轮或同一对话中已核对的用户原话。");
      await foreground?.checkCurrentInstruction?.();
      const task = this.task(input.targetTaskId, input.spaceId);
      const id = "dots-deferred-" + dotsRequestDigest(sourceId, task.id);
      const saved = this.deferred.get(id, origin.conversationId);
      if (saved) return { ...saved, status: saved.applied ? "applied" : "saved" };
      const prerequisiteId = required(this.latestOperation(task.id) ?? undefined, "原任务当前的交办");
      if (input.operationId && input.operationId !== prerequisiteId) throw new DotsIntentChanged("原交办已变化，请核对任务。");
      this.controls.assertContinuationScope(task, prerequisiteId);
      return { ...this.deferred.save({ id, conversationId: origin.conversationId, taskId: task.id, prerequisiteId, text }),
        status: "saved", trigger: "原交办完成且用户明确要求在后续交办带上此待办" };
    }
    if (input.action === "pause_proactive" || input.action === "resume_proactive")
      return this.controls.proactive(input, sourceId);
    if (input.action === "stop_all" || input.action === "pause_all")
      return this.controls.controlBatchAction(input, sourceId);
    if (input.action === "watch_file" || input.action === "cancel_watch")
      return this.controls.watchAction(input, sourceId);
    const digest = (value: string) => dotsRequestDigest(sourceId, value);
    if (input.action === "create_space") {
      const parent = this.space(input.spaceId);
      const name = assertSafeEntryName(required(input.name, "新空间名称"));
      const root = this.db.resolveWorkspaceExecutionPath(parent.id, { requireExisting: true });
      if (!root) throw new Error("请指定已经绑定目录的父空间");
      const canonicalRoot = await realpath(root);
      const folder = resolve(canonicalRoot, name);
      if (resolvedPathKey(dirname(folder)) !== resolvedPathKey(canonicalRoot)) throw new Error("新文件夹必须直接位于父空间内");
      const id = "sp-dots-" + digest(JSON.stringify(["create_space", parent.id, name]));
      const existing = () => this.db.getSpace(id) ?? this.db.findChildSpaceByName(parent.id, name);
      const checkSpace = (space: SpaceDto) => {
        if (space.parentId !== parent.id || !space.path || resolvedPathKey(space.path) !== resolvedPathKey(folder))
          throw new Error("同名空间已绑定其他目录");
        return this.space(space.id);
      };
      const prior = existing();
      if (prior) checkSpace(prior);
      else {
        if (!this.agent.dotsAnswerEvidenceAllowed({kind:"file",path:folder}))
          throw new Error("新文件夹属于未授权给 Dots 的空间");
        try { await mkdir(folder); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const canonicalFolder = await realpath(folder);
      if (!(await lstat(folder)).isDirectory() || resolvedPathKey(canonicalFolder) !== resolvedPathKey(folder))
        throw new Error("同名路径必须是父空间内的实际目录");
      this.space(parent.id);
      if (this.db.resolveWorkspaceExecutionPath(parent.id, { requireExisting: true }) !== root)
        throw new Error("创建期间父空间的绑定已更改");
      const current = existing();
      if (!this.agent.dotsAnswerEvidenceAllowed({kind:"file",path:canonicalFolder}))
        throw new Error("新文件夹属于未授权给 Dots 的空间");
      const child = current ? checkSpace(current) : this.db.createSpace({ id, name, path: folder, parentId: parent.id });
      this.hooks.changed?.();
      return spaceLink(child);
    }
    if (input.action === "bind") {
      if (this.preferences.spaceIds !== null) this.space(input.spaceId);
      const requested = required(input.path, "指定文件夹");
      if (!isAbsolute(requested)) throw new Error("请提供指定文件夹的绝对路径");
      const operation = digest(JSON.stringify(["bind", input.spaceId ?? input.name, resolve(requested)]));
      const previous = this.spaceReceipt(operation);
      if (previous) return previous;
      const path = await realpath(requested);
      if (!(await stat(path)).isDirectory()) throw new Error("指定路径不是文件夹");
      return this.changeSpaceOnce(operation, () => {
        if (!this.agent.dotsAnswerEvidenceAllowed({kind:"file",path}))
          throw new Error("目标目录属于未授权给 Dots 的空间");
        let space = input.spaceId ? this.space(input.spaceId) : undefined;
        if (!space) {
          const name = required(input.name, "空间名称");
          space = this.db.findRootSpaceByName(name);
          if (space) space = this.space(space.id);
          else space = this.db.createSpace({ id: "sp-dots-" + digest(name), name, path });
        }
        const samePath = Boolean(space.path) && resolvedPathKey(space.path!) === resolvedPathKey(path);
        if (space.path && !samePath) {
          if (!input.overwriteBinding) throw this.guard("目标空间已绑定其他目录，拒绝静默改绑。如用户明确要求改绑，请显式传 overwriteBinding=true。");
          const text = originalText ?? "";
          if (!text.includes(path) && !text.includes(space.path) && !/(?:改绑|重新绑|换到|改到|改回|换回|改指向|绑定到|改为)/u.test(text))
            throw this.guard("用户原话没有明确改绑该空间的要求，拒绝覆盖已有绑定。");
        }
        if (!samePath) this.db.upsertSpace({ ...space, path });
        return space.id;
      });
    }
    if (input.action === "rename") {
      const name = required(input.name, "新名称");
      return this.changeSpaceOnce(digest(JSON.stringify(["rename", input.spaceId, name])), () => {
        const space = this.space(input.spaceId);
        this.db.renameSpace(space.id, name);
        return space.id;
      });
    }
    const continuingTask = (!foreground || followUp || foreground.checkCurrentInstruction) && !isDotsAutomaticInput(sourceId) && input.targetTaskId
      && (input.action === "resume" || input.action === "delegate" || followUp) ? this.task(input.targetTaskId, input.spaceId) : undefined;
    // Retries of one user input read the first staged request, independent of the model's wording or tool alias.
    const continuationIdentity = continuingTask ? digest(JSON.stringify(["continue-task", continuingTask.id])) : undefined;
    let continuationBase: string | null | undefined;
    if (continuingTask && continuationIdentity) {
      const quote = input.assignmentQuote?.trim();
      continuationBase = this.controls.continuationTarget(sourceId, continuingTask.id, originalText, quote && originalText?.includes(quote) ? quote : undefined);
      const operationId = "dots-input-" + continuationIdentity;
      const replay = this.db.connection.prepare("SELECT status,request_json,text FROM dots_delegations WHERE operation_id=? AND task_id=?")
        .get(operationId, continuingTask.id) as {status: DotsDelegation["status"]; request_json: string | null; text: string} | undefined;
      if (replay) {
        const accepted = await this.agent.findSubmission(continuingTask.id, operationId);
        if (accepted?.receipt) return this.delegationAdmission(continuingTask, operationId, accepted);
        if (replay.status === "failed") throw new Error(replay.text || "原任务未接收本次重跑，请在确认后发送新的重跑请求");
        if (foreground?.followUp) await foreground.followUp.checkCurrent();
        if (foreground?.checkCurrentInstruction) await foreground.checkCurrentInstruction();
        const result = replay.status === "pending" && replay.request_json
          ? await this.agent.prompt(JSON.parse(replay.request_json) as AgentPromptRequest, { durableAdmissionOnly: true }) : undefined;
        return this.delegationAdmission(continuingTask, operationId, result);
      }
      const restored = followUp ? undefined : await this.controls.resumeFinishedTurn(continuingTask, operationId);
      if (restored) return restored;
      if ((input.operationId && input.operationId !== continuationBase) || this.latestOperation(continuingTask.id) !== continuationBase)
        throw new DotsIntentChanged("原任务的交办已变化，请核对当前进度后重跑");
      if (followUp) {
        const status = continuationBase && this.db.connection.prepare("SELECT status FROM dots_delegations WHERE operation_id=?")
          .pluck().get(continuationBase);
        if (continuingTask.status === "stopped" || status === "failed" || this.control(continuingTask.id))
          throw new Error("原任务已经暂停、停止或失败。若用户明确要求恢复或重跑，请使用 resume。");
        if (this.agent.isTaskBusy(continuingTask.id) || status === "pending" || status === "running")
          throw new Error("原任务仍在处理。可使用 task 查看进度，用户要求改向时使用 steer。");
        if (status !== "completed") throw new Error("没有找到可追问的已完成交办。请检查原任务是否在等待答复。");
      }
    }
    let unblocked: { id: string; source: string } | undefined;
    if (input.action === "answer" || input.targetTaskId && ["steer", "delegate", "resume", "follow_up"].includes(input.action)) {
      const target = this.task(input.targetTaskId, input.spaceId);
      if (input.action === "answer") {
        const acpAnswer = this.answerAcpPermission(target, input, sourceId, originalText);
        if (acpAnswer) return acpAnswer;
      }
      const latest = this.db.connection.prepare(`SELECT operation_id AS id, source_message_id AS source, status
        FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1`).get(target.id) as
        { id: string; source: string; status: DotsDelegation["status"] } | undefined;
      const explicitAnswer = input.action === "answer";
      const answerOp = explicitAnswer ? required(input.operationId, "委派操作 ID") : latest?.id;
      const priorAnswer = digest(JSON.stringify(["dots-answer-input", target.id, sourceId]));
      if (this.db.connection.prepare("SELECT 1 FROM dots_control_receipts WHERE operation_id=? AND outcome='answered'").get(priorAnswer))
        return { ...this.summary(target), operationId: answerOp, interactionId: input.interactionId, answered: true };
      const priorBlocked = explicitAnswer ? answerOp : this.followups.latestPlan(target.id)?.parent;
      if (priorBlocked) {
        const continuation = "dots-input-" + digest(JSON.stringify(["answer-blocked", priorBlocked, sourceId]));
        if (this.db.connection.prepare("SELECT 1 FROM dots_delegations WHERE operation_id=? AND task_id=? AND status NOT IN ('failed','superseded')")
          .get(continuation, target.id)) {
          const admission = await this.agent.findSubmission(target.id, continuation);
          return admission?.receipt ? { ...this.summary(target), receipt: admission.receipt, queued: admission.queued }
            : { operationId: continuation, taskId: target.id, admission: "pending", message: "补充资料已关联原交办，正在确认原任务受理。" };
        }
      }
      if (explicitAnswer && latest?.id !== answerOp) throw new Error("原问题不属于当前 Dots 委派");
      const pending = () => this.agent.getConversationRuntimeSnapshot(target.id).interactions.filter(row => row.status === "pending");
      if (latest && (explicitAnswer || latest.status === "blocked" || pending().length)) {
        const active = await this.agent.dotsSubmission(target.id, latest.id);
        const interactionId = active?.interactionId;
        if (interactionId) {
          if (isDotsAutomaticInput(sourceId)) throw new Error("此问题需要用户直接回答");
          if (explicitAnswer && input.interactionId !== interactionId) throw new Error("原委派当前未等待此问题");
          const question = pending().find(row => row.id === interactionId);
          if (!question) throw new Error("原问题已经变化，请读取原任务的当前状态");
          const answer = explicitAnswer ? userAnswer(question, required(originalText, "用户原话"))
            : question.kind === "single_select" && originalText ? singleChoice(question, originalText) : undefined;
          if (answer !== undefined) return this.controls.recordAnswer(target, sourceId, latest.id, question, answer);
          return { ...this.summary(target), operationId: latest.id, interactionId, answered: false, question,
            message: "原任务在等这个问题。若用户正在回答，请使用 answer 和原问题 ID，不能改向或重开。" };
        }
        if (active?.status === "blocked" && !pending().length && !isDotsAutomaticInput(sourceId)
          && (explicitAnswer || input.action === "resume" || input.action === "steer")) {
          unblocked = latest;
          input = { ...input, action: "resume", text: required(originalText, "用户补充的原话") };
        } else if (active?.status === "blocked") {
          return { ...this.summary(target), operationId: latest.id, answered: false,
            message: "原任务正在等补充资料。用户已补齐时，请对这个操作调用 answer 接续原交办。" };
        } else if (explicitAnswer || pending().length) throw new Error("原任务仍有未确认的等待状态，请读取当前问题");
      } else if (explicitAnswer) throw new Error("原委派当前未等待问题");
    }
    const text = followUp ? originalText?.trim()
      : input.action === "resume" ? input.text?.trim() || "继续之前暂停的任务。" : input.text?.trim();
    const steps=input.steps?.map(value=>required(value,"续办步骤"))??[];
    if(steps.length && (input.action!=="delegate"||steps.length<2||steps.length>8))throw new Error("单次委派可固定 2 至 8 个步骤");
    if(steps.length && (!originalText || steps.some(step=>!originalText.includes(step))))throw new Error("各步骤需引用本次用户交办中的原文");
    const deliveryInstruction = input.deliveryInstruction?.trim();
    if (deliveryInstruction && (!originalText?.includes(deliveryInstruction) || isDotsAutomaticInput(sourceId)))
      throw new Error("请从用户本轮原话引用适用于该任务的交付要求");
    const creating = input.action === "delegate" && !input.targetTaskId;
    const eligibleForDeferred = ["delegate", "follow_up"].includes(input.action) &&
      !isDotsAutomaticInput(sourceId) && dotsDeferredDelegationAuthorized(originalText);
    const referencesDeferred = dotsReferencesDeferred(originalText);
    let deferredId = input.deferredId;
    if (!deferredId && origin && eligibleForDeferred && (input.targetTaskId || referencesDeferred)) {
      const candidates = this.deferred.candidates(origin.conversationId, sourceId, input.targetTaskId, input.spaceId);
      if (candidates.length > 1) throw new Error("找到多条待办，请通过 task 核对并引用本次要带上的待办 ID。");
      deferredId = candidates[0];
      if (!deferredId && referencesDeferred) throw new Error("没找到用户要带上的待办，请先核对原任务和工作空间。");
    }
    const deferred = deferredId && origin ? this.deferred.get(deferredId, origin.conversationId) : undefined;
    if (deferredId) {
      if (!deferred || !eligibleForDeferred)
        throw new Error("只有本轮用户明确要求委派或追问时，才可带上当前对话的待办。");
      if (deferred.operationId) {
        const attempt = this.db.connection.prepare("SELECT source_message_id,status FROM dots_delegations WHERE operation_id=?")
          .get(deferred.operationId) as { source_message_id: string; status: string } | undefined;
        if (attempt?.source_message_id !== sourceId && (deferred.applied || attempt?.status !== "failed"))
          throw new Error(deferred.applied ? "这条待办已经用于一次交办。" : "待办已有正等待受理的交办。");
      }
      const originalTask = this.task(deferred.taskId, input.spaceId);
      if (input.targetTaskId ? input.targetTaskId !== originalTask.id : input.spaceId !== originalTask.spaceId || !referencesDeferred)
        throw new Error("待办只可用于用户明确关联的原事项。");
      this.controls.assertContinuationScope(originalTask, deferred.prerequisiteId);
      const prerequisite = this.db.connection.prepare("SELECT status FROM dots_delegations WHERE operation_id=?").pluck().get(deferred.prerequisiteId);
      if (prerequisite !== "completed" || input.targetTaskId && this.agent.isTaskBusy(originalTask.id))
        throw new Error("原交办尚未完成，待办继续保留。");
    }
    const requestedQuote = creating ? input.assignmentQuote?.trim() : undefined;
    const assignment = requestedQuote ?? (creating && text && originalText?.includes(text) ? text : undefined);
    if (assignment && !originalText?.includes(assignment)) throw new Error("分别派工时请引用原消息中该事项的原文");
    const firstQuote = creating ? input.previousAssignmentQuote?.trim() : undefined;
    if (firstQuote && (!assignment || !originalText?.includes(firstQuote))) throw new Error("请同时引用本条消息中两个事项的原话");
    if (creating) this.controls.assertSeparateContinuation(sourceId, originalText, assignment);
    // The source is already part of digest(). A rephrased plan is the same assignment.
    let identity = continuationIdentity ?? (foreground?.priorOperationId ? digest(JSON.stringify(["foreground-continue", input.targetTaskId, foreground.priorOperationId])) : creating
      ? digest(JSON.stringify(["delegate", input.spaceId, assignment ?? ""]))
      : digest(JSON.stringify([...(deliveryInstruction ? [deliveryInstruction] : []),...(steps.length?[steps]:[]),...(input.memoryRefs?.length ? [input.memoryRefs] : []), input.action, input.spaceId, input.targetTaskId, undefined, text])));
    let task: TaskDto;
    let newTask = false;
    const splitAnchors: Array<{ operationId: string; quote: string }> = [];
    let executionConfiguration: DotsExecutionConfiguration | undefined;
    let worktreeHint: string | undefined;
    let delegateTarget: { subdir?: string } = {};
    if (input.action === "delegate" && !input.targetTaskId) {
      const resolved = this.resolveDelegateSpace(input);
      const space = resolved.space;
      this.assertForegroundEvidenceSpace(sourceId, space, originalText);
      delegateTarget = await this.prepareDelegateTarget(space, resolved.inferredSubdir,
        input.createTargetDir === true, input.allowPrivateWorkspace === true);
      const prior = this.db.connection.prepare(`SELECT d.operation_id, json_extract(p.plan,'$.assignment') AS assignment,
        json_extract(p.plan,'$.assignmentQuote') AS quote
        FROM dots_delegations d LEFT JOIN dots_followup_plans p ON p.operation_id=d.operation_id
        WHERE d.source_message_id=? AND d.space_id=? AND d.task_id='dots-job-' || substr(d.operation_id,12) ORDER BY d.seq`)
        .all(sourceId, space.id) as Array<{operation_id: string; assignment?: string; quote?: string}>;
      const defaultOperation = "dots-input-" + digest(JSON.stringify(["delegate", space.id, ""]));
      const fallback = prior.find(row => row.operation_id === defaultOperation);
      let priorOperation: string | undefined;
      if (assignment) {
        const existing = prior.find(row => row.quote === assignment || row.operation_id === "dots-input-" + identity);
        if (existing) priorOperation = existing.operation_id;
        else if (fallback && !fallback.quote) {
          if (fallback.assignment === assignment || fallback.assignment === text || originalText?.trim() === assignment) {
            this.followups.anchorAssignment(defaultOperation, assignment);
            priorOperation = defaultOperation;
          } else if (firstQuote && originalText && this.separateAssignments(originalText, firstQuote, assignment)) {
            splitAnchors.push({ operationId: defaultOperation, quote: firstQuote });
          } else {
            throw new Error("同一条消息已有委派「" + fallback.assignment + "」。若为重试，请沿用原任务；若要分别派工，请同时给出 previousAssignmentQuote（已有事项原文）和 assignmentQuote（另一事项原文）。");
          }
        } else if (originalText) {
          for (const row of prior) {
            if (!row.quote) continue;
            if (!this.separateAssignments(originalText, row.quote, assignment))
              throw new Error("事项原文重叠或出现多次，请使用原任务或引用可唯一定位的独立事项");
            splitAnchors.push({ operationId: row.operation_id, quote: row.quote });
          }
        }
      } else {
        const exact = prior.filter(row => row.assignment === text);
        if (prior.length > 1 && exact.length !== 1) throw new Error("这条交办已有多个普通任务，请引用对应事项的原话");
        priorOperation = (exact[0] ?? prior[0])?.operation_id;
      }
      if (priorOperation) identity = priorOperation.slice("dots-input-".length);
      const title = limitTaskTitle(input.name?.trim() || required(text, "任务要求"));
      const id = "dots-job-" + identity;
      required(text, "任务要求");
      if (!this.db.getTask(id)) {
        if (this.db.connection.prepare("SELECT 1 FROM dots_delegations WHERE task_id=?").get(id))
          throw new Error("原任务已删除");
        // 可预期的失败（默认模型在该工作空间不可用等）必须在建任务之前抛出：
        // 先建记录再校验会让异常路径把一条 pending 空壳永久留在看板「排队中」。
        const selection = input.executionConfiguration;
        if (selection) {
          const authorization = required(requestedQuote ?? originalText, "用户授权的执行配置原话");
          executionConfiguration = dotsExecutionConfiguration(selection, authorization,
            await this.agent.listDotsExecutionConfigurations(space.id), { trustedExpertIds: this.trustedExpertIds(source) });
        }
        await this.agent.assertDelegationAdmissible(space.id, { requiredCapabilities: requestedCapabilities, configuration: executionConfiguration });
        if (selection && foreground?.checkCurrentInstruction) await foreground.checkCurrentInstruction();
        this.space(space.id);
        if (!this.db.getTask(id)) {
          const executor = executionConfiguration?.executor;
          const acpExecutor = executor?.kind === "acp" ? executor : undefined;
          if (acpExecutor) {
            const runtime = this.core.externalAgent;
            if (!runtime) throw new Error("当前电脑端未初始化 ACP Runtime");
            const descriptor = runtime.listAgents().find((agent) => agent.id === acpExecutor.agentId);
            if (!descriptor) throw new Error(`ACP Agent「${acpExecutor.agentId}」在当前电脑端不存在`);
            if (descriptor.enabled === false) throw new Error(`${descriptor.name} 已在电脑端「ACP 管理」中停用`);
            if (!descriptor.available) throw new Error(descriptor.detail || `${descriptor.name} ACP Runtime 不可用`);
          }
          this.db.upsertTask({ id, spaceId: space.id, title, updatedAt: Date.now(),
            targetSubdir: delegateTarget.subdir ?? null,
            welcomeMode: executionConfiguration?.welcomeMode, modePresetId: executionConfiguration?.modePresetId, expertId: executionConfiguration?.expertId,
            // P3：新建时一次性写入 externalAgentPin（执行器生命周期内不可切换）。
            ...(acpExecutor ? {
              externalAgentPin: {
                id: acpExecutor.agentId as import("../../shared/external-agent").ExternalAgentId,
                name: this.core.externalAgent?.listAgents().find((agent) => agent.id === acpExecutor.agentId)?.name ?? acpExecutor.agentId,
                pinnedAt: Date.now(),
              },
            } : {}) });
          newTask = true;
          recordDotsMetric(this.db, "dots.route.direct_vs_delegate", "delegate");
          // Unified cwd persistence for both Pi Durable and pinned ACP tasks.
          try {
            const cwd = this.agent.resolveTaskExecutionWorkspaceCwd(id);
            if (cwd) this.db.upsertTask({ id, title, updatedAt: Date.now(), cwd });
            if (cwd) {
              // Worktree rule: direct root by default; warn when a Git repo already has active writers.
              const activeTasks = this.db.listTasks()
                .filter((candidate) => candidate.id !== id && candidate.cwd && resolvedPathKey(candidate.cwd) === resolvedPathKey(cwd))
                .map((candidate) => ({
                  taskId: candidate.id,
                  cwd: candidate.cwd!,
                  active: this.agent.isTaskBusy(candidate.id)
                    || Boolean(this.core.externalAgent?.active(candidate.id).length),
                }));
              const decision = decideDotsWorktree({
                taskId: id,
                cwd,
                isGitRepo: isGitRepositoryDirectory(cwd),
                activeTasks,
              });
              if (decision.useWorktree) {
                worktreeHint = decision.reason;
                console.warn(`[Dots] ${id}: ${decision.reason}`);
              }
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.failUndelegatedTask(id, reason);
            throw error;
          }
        }
      }
      task = this.task(id, space.id);
    } else task = this.task(input.targetTaskId, input.spaceId, input.action === "stop" || input.action === "pause");
    if (input.action === "stop" || input.action === "pause") return this.controls.controlTask(task, input.action, identity);
    // P3：向已有任务传不匹配的 executor 时直接报错（禁止中途切换执行器）。
    const requestedExecutor = input.executionConfiguration?.executor;
    if (requestedExecutor && !creating) {
      const current = task.externalAgentPin ? { kind: "acp" as const, agentId: task.externalAgentPin.id } : { kind: "pi" as const };
      const mismatch = requestedExecutor.kind !== current.kind
        || (requestedExecutor.kind === "acp" && current.kind === "acp" && requestedExecutor.agentId !== current.agentId);
      if (mismatch) throw new Error("原任务执行器已固定，不能中途切换；请新建任务。");
    }
    // P3：steer 对 ACP 诚实返回不支持运行中插话。
    if (input.action === "steer" && task.externalAgentPin) {
      throw new Error("当前 ACP 执行器不支持运行中插话，请等待本轮结束或先 stop");
    }
    const continuePlan = followUp || input.action === "resume" || Boolean(continuingTask && !steps.length && !this.agent.isTaskBusy(task.id));
    if (continuePlan && continuationBase) this.controls.assertContinuationScope(task, continuationBase);
    const message = required(text, "任务要求");
    const priorPlan = continuePlan || input.action === "steer" ? this.followups.latestPlan(task.id) : undefined;
    const resumed = continuePlan ? priorPlan : undefined;
    const currentDeliveryInstruction = deliveryInstruction ?? (followUp ? undefined : priorPlan?.deliveryInstruction);
    if (unblocked && !continuationIdentity) identity = digest(JSON.stringify(["answer-blocked", unblocked.id, sourceId]));
    const operationId = "dots-input-" + identity;
    if (deferred?.applied && deferred.operationId !== operationId)
      throw new Error("这条待办已经用于一次交办。");
    const deliverySource = unblocked?.source ?? sourceId;
    if (input.action === "resume" && isDotsAutomaticInput(sourceId)) throw new Error("暂停后的恢复需要用户明确交代");
    if (input.action === "resume" && !input.text?.trim() && !deliveryInstruction && !input.memoryRefs?.length) {
      const restored = await this.controls.resumeFinishedTurn(task, operationId, resumed?.request.userMessageId, foreground?.checkCurrentInstruction);
      if (restored) return restored;
    }
    const previous = newTask ? undefined : await this.agent.findSubmission(task.id, operationId);
    if ((creating || foreground?.revisions || continuationIdentity) && previous) {
      if (foreground?.revisions) this.foreground.linked(sourceId);
      return { ...this.summary(task), queued: previous.queued, receipt: previous.receipt,
        existingAssignment: this.followups.assignment(operationId) };
    }
    const requiredCapabilities = dotsCapabilityRequirements(followUp ? undefined : priorPlan?.request.dotsRequiredCapabilities, requestedCapabilities);
    if (!newTask && requiredCapabilities.length)
      await this.agent.assertDelegationAdmissible(task.spaceId ?? undefined, { taskId: task.id, requiredCapabilities });
    const steerBase = input.action === "steer" ? this.latestOperation(task.id) : undefined;
    if (!previous && input.action === "steer") {
      if (!this.agent.isTaskBusy(task.id)) throw new Error("原任务已空闲，请读取最新进度后接续原任务");
      if (input.operationId && input.operationId !== steerBase)
        throw new DotsIntentChanged("原任务的交办已变化，请先核对原任务状态。");
    }
    if (!previous && input.action === "resume" && this.agent.isTaskBusy(task.id)) throw new Error("原任务仍在运行");
    const instructions = [message];
    if (deferred) instructions.push("用户已确认本次交办追加以下先前留存的要求：\n" + deferred.text);
    if (requiredCapabilities.length) instructions.push("本次执行必须使用已授权的必要能力：" + JSON.stringify(requiredCapabilities)
      + "。若调用时不可用，明确报告具体阻塞，不替换用户指定的执行方式。");
    if (foreground?.followUp?.captions.length) instructions.push("用户给截图附带的说明（用于理解画面）：\n" + JSON.stringify(foreground.followUp.captions));
    if (resumed) {
      instructions.push((followUp ? "回应这次追问，沿用原交办的事实记录和成果。只做本次明确要求的新工作。原交办："
        : "恢复原交办。保留已完成的操作和成果：") + resumed.goal);
      if (!followUp && resumed.steps.length) instructions.push("剩余步骤：" + JSON.stringify(resumed.steps.slice(resumed.step))
        + "。本轮只执行当前步骤：" + resumed.steps[resumed.step]);
      if (resumed.lastProgress) instructions.push("上次已完成：" + resumed.lastProgress);
    }
    const calendar = receivedAt !== undefined && dotsCalendarContext(assignment ?? originalText ?? "", receivedAt);
    if (calendar) instructions.push(calendar);
    if (currentDeliveryInstruction) instructions.push(dotsDeliveryInstruction(currentDeliveryInstruction));
    if (steps.length) instructions.push("本次依次完成："+JSON.stringify(steps)+"。本轮只做第一步："+steps[0]);
    if (input.memoryRefs?.length) instructions.push("以下是本轮引用的记忆版本，仅使用宿主本轮提供的可见证据："+JSON.stringify(input.memoryRefs));
    const writeScopeTask = this.db.getTask(task.id) ?? task;
    if (writeScopeTask.targetSubdir) {
      const spaceRoot = this.db.resolveWorkspaceExecutionPath(writeScopeTask.spaceId ?? null, { requireExisting: true });
      if (spaceRoot && isGitRepositoryRoot(spaceRoot)) {
        instructions.push(`本次修改与产物范围限定在相对目录：${writeScopeTask.targetSubdir}（位于工作空间根目录下）。不要修改该目录之外的文件。`);
      }
    }
    instructions.push(followupInstructions);
    const request: AgentPromptRequest = {
      taskId: task.id, spaceId: task.spaceId ?? undefined,
      ...(newTask ? executionConfiguration : {}),
      userMessageId: operationId, assistantMessageId: "dots-reply-" + identity,
      dotsMemoryRefs: input.memoryRefs ?? (followUp ? undefined : resumed?.request.dotsMemoryRefs?.filter(ref => this.agent.dotsMemoryReferenceCurrent(task.id, ref.id, ref.revision))),
      dotsForegroundInputs: foreground?.revisions,
      ...(requiredCapabilities.length ? { dotsRequiredCapabilities: requiredCapabilities } : {}),
      ...(foreground?.followUp?.attachments.length ? { attachments: foreground.followUp.attachments } : {}),
      text: instructions.join("\n\n"), displayText: message,
      streamingBehavior: input.action === "steer" ? "steer" : "followUp",
      ...(input.action === "steer" ? { requireActiveRun: true, dotsSteerInputVersion: await this.agent.dotsInputVersion(task.id) }
        : continuePlan || unblocked ? { dotsSteerInputVersion: await this.agent.dotsInputVersion(task.id) } : {}),
    };
    let result: Awaited<ReturnType<Agent["prompt"]>> | undefined;
    try {
      if (foreground?.followUp) await foreground.followUp.checkCurrent();
      if ((!newTask || deferred) && foreground?.checkCurrentInstruction) await foreground.checkCurrentInstruction();
      // 任务记录（upsertTask）已在前面落库：此后的任何失败都必须给委派和任务一个终态。
      const alreadyLinked = this.db.connection.transaction(() => {
        if (foreground?.priorOperationId) {
          const latestOperation = this.db.connection.prepare("SELECT operation_id FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
            .pluck().get(task.id);
          if (latestOperation !== foreground.priorOperationId && latestOperation !== operationId)
            throw new DotsForegroundUnavailable("原任务的交办已变化，未续办旧事项。");
        }
        foreground?.validateEvidence?.();
        if ((creating || foreground?.revisions || continuationIdentity) && this.db.connection.prepare("SELECT 1 FROM dots_delegations WHERE operation_id=?").get(operationId)) {
          if (foreground?.revisions) this.foreground.linked(sourceId);
          return true;
        }
        if (continuationIdentity && this.latestOperation(task.id) !== continuationBase)
          throw new DotsIntentChanged("接续期间原任务已有更新，请读取当前进度");
        if (!previous && input.action === "steer" && this.latestOperation(task.id) !== steerBase)
          throw new DotsIntentChanged("改向期间原任务已有更新，请读取当前进度");
        if (continuePlan && continuationBase) this.controls.assertContinuationScope(this.task(task.id, task.spaceId ?? undefined), continuationBase);
        if (!previous && input.action === "resume") {
          if (this.followups.latestPlan(task.id)?.request.userMessageId !== resumed?.request.userMessageId)
            throw new DotsIntentChanged("接续期间原任务已有更新，请读取当前进度");
          if (unblocked && resumed?.request.userMessageId !== unblocked.id)
            throw new DotsIntentChanged("待补资料的原交办已变化，请读取当前问题");
          if (sourceId.startsWith("cron-")) throw new Error("暂停后的恢复需要用户明确交代");
          this.db.connection.prepare("UPDATE dots_target_controls SET operation_id=? WHERE task_id=?").run(operationId, task.id);
        }
        if (!previous) {
          this.assertScheduleSource(sourceId);
          this.assertAdmission(request);
        }
        if (deferred) this.deferred.reserve(deferred.id, operationId);
        if (resumed && !followUp) this.followups.rememberResume(request, deliverySource, resumed,
          [input.text?.trim(), calendar].filter(Boolean).join("\n"), currentDeliveryInstruction, Boolean(unblocked));
        else this.followups.remember(request, sourceId, [message, calendar].filter(Boolean).join("\n"), steps,
          currentDeliveryInstruction);
        for (const anchor of splitAnchors) this.followups.anchorAssignment(anchor.operationId, anchor.quote, true);
        if (creating && assignment) this.followups.anchorAssignment(operationId, assignment, splitAnchors.length > 0);
        this.link(request, deliverySource, input.action === "steer" || continuePlan || Boolean(foreground?.priorOperationId));
        if (foreground?.revisions) this.foreground.linked(sourceId);
        return false;
      })();
      const persisted = alreadyLinked && (foreground?.revisions || continuationIdentity) ? this.db.connection.prepare(
        "SELECT request_json FROM dots_delegations WHERE operation_id=? AND status='pending'"
      ).pluck().get(operationId) as string | undefined : undefined;
      if (!previous && task.externalAgentPin) {
        // P3：pinned ACP 任务的 follow_up / resume / delegate 走 externalAgent.prompt({ strictResume: true })。
        result = await this.promptPinnedAcp(task, request);
      } else {
        result = previous ?? await (alreadyLinked
          ? (async () => await this.agent.findSubmission(task.id, operationId) ??
              (persisted ? this.agent.prompt(JSON.parse(persisted) as AgentPromptRequest, { durableAdmissionOnly: true }) : undefined))()
          : this.agent.prompt(request, { durableAdmissionOnly: true }));
      }
    } catch (error) {
      this.abandonDelegation(task.id, operationId, error, newTask);
      throw error;
    }
    const admission = this.delegationAdmission(task, operationId, result);
    return worktreeHint ? { ...admission, worktreeHint } : admission;
  }

  /**
   * 建任务之后才发生的失败（模型解析、运行时缺失、执行目录不可用等）：
   * 给这条委派写下失败原因，并把「本次刚建、从未开始执行」的空壳任务移出排队。
   * 已有内容的原任务只记本次失败，不改它自己的状态。
   */
  private abandonDelegation(taskId: string, operationId: string, error: unknown, createdTask: boolean): void {
    const reason = (error instanceof Error ? error.message : String(error ?? "")).trim() || "委派未受理";
    this.hooks.failed?.(taskId, operationId, reason);
    if (createdTask) this.failUndelegatedTask(taskId, reason);
    this.hooks.changed?.();
  }

  /** 从未开始执行的任务直接进终态：看板离开 pending，失败原因随卡片与通知可见；重跑时仍可复用同一任务。 */
  private failUndelegatedTask(taskId: string, reason: string): void {
    const task = this.db.getTask(taskId);
    if (!task) return;
    const updated = this.db.connection.prepare("UPDATE tasks SET status='failed',updated_at=? WHERE id=? AND (status IS NULL OR status IN ('planning','pending'))")
      .run(Date.now(), taskId);
    if (!updated.changes) return;
    this.hooks.failedTask?.({ taskId, title: task.title, reason });
  }

  /** P3：把 pinned ACP 任务的执行交给 ExternalAgentRuntime（默认 strictResume: true）。 */
  private async promptPinnedAcp(task: TaskDto, request: AgentPromptRequest): Promise<Awaited<ReturnType<Agent["prompt"]>>> {
    const runtime = this.core.externalAgent;
    const pin = task.externalAgentPin;
    if (!runtime || !pin) throw new Error("ACP 执行器尚未就绪");
    const descriptor = runtime.listAgents().find((agent) => agent.id === pin.id);
    if (!descriptor) throw new Error(`ACP Agent「${pin.id}」在当前电脑端不存在`);
    if (descriptor.enabled === false) throw new Error(`${descriptor.name} 已在电脑端「ACP 管理」中停用`);
    if (!descriptor.available) throw new Error(descriptor.detail || `${descriptor.name} ACP Runtime 不可用`);
    // 只按 agentId + sessionId 找上一轮；是否支持恢复交给 strictResume 在 Runtime 内统一拦截，
    // 避免 resumeSupported=false 时省略 continueFromRunId 而静默开新会话。
    const latestRun = [...runtime.history(task.id).runs].reverse()
      .find((run) => run.agentId === pin.id && run.sessionId);
    try {
      runtime.prompt({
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
      return { queued: true, receipt: { taskId: task.id, operationId: request.userMessageId, submissionId: 0, status: "placed" as const } };
    } catch (error) {
      return Promise.resolve({ queued: false, error: { code: "acp_prompt_failed", message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private spaceReceipt(operation: string) {
    const id = this.db.connection.prepare("SELECT target_task_id FROM dots_control_receipts WHERE operation_id=? AND outcome='space_changed'").pluck().get(operation) as string | undefined;
    return id ? spaceLink(this.space(id)) : undefined;
  }

  private changeSpaceOnce(operation: string, mutate: () => string) {
    const space = this.db.connection.transaction(() => {
      const saved = this.spaceReceipt(operation);
      if (saved) return saved;
      const id = mutate();
      this.db.connection.prepare("INSERT INTO dots_control_receipts VALUES(?,?,'space_changed')").run(operation, id);
      return spaceLink(this.space(id));
    })();
    this.hooks.changed?.();
    return space;
  }
}
