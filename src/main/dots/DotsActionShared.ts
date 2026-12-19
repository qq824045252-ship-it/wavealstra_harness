import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import type { AgentService } from "../agent/AgentService";
import type { ToolDiagnosticEvent } from "../../shared/task-diagnostics";
import type { AgentPromptRequest, SpaceDto, TaskDto } from "../../shared/agent-ipc";
import type { ConversationInteractionDto } from "../../shared/conversation-interaction";
import { DOTS_TASK_ID, dotsLocalSpacePath, isDotsAutomaticInput, type DotsAssistantReply, type DotsDelegation, type DotsReplyOrigin } from "../../shared/dots";
import { gatewayChannelForSpace, isGatewayConversation } from "../../shared/gateway-task";
import { dotsInstructionText } from "./DotsFollowUpInput";
import { dotsDeliveryText, readDotsWorkerOutcome } from "./DotsWorkerOutcome";
import { dotsResultExcerpt } from "./DotsNativeResults";
import { dotsTextCall, type DotsTextReference } from "./DotsTaskEvidence";
import { formatDotsTodoTitle, type DotsTodoDto } from "../../shared/todo-domain";
import type { DotsFollowup } from "./DotsFollowup";
import type { DotsDeferredRequirements } from "./DotsDeferredRequirements";
import type { DotsFileWatches } from "./DotsFileWatches";
import type { DotsForegroundReads } from "./DotsForegroundReads";
import type { DotsActionReads } from "./DotsActionReads";
import type { DotsActionControls } from "./DotsActionControls";
import type { DotsActionDelegate } from "./DotsActionDelegate";
import type { TodoInboxService } from "../todo/TodoInboxService";
import type { AppDatabase } from "../db/AppDatabase";
import type { DotsExecutionSelection } from "./DotsCapabilityRequirements";
import type { ExternalAgentRuntime } from "../external-agent/ExternalAgentRuntime";
import { describeDotsSpace } from "./DotsSpaceSummary";

/** P3：Dots 只注入 ACP Runtime 的这几个稳定入口。 */
export type DotsExternalAgent = Pick<ExternalAgentRuntime, "listAgents" | "prompt" | "cancel" | "history" | "active" | "resolvePermission">;

export type Agent = Pick<AgentService, "dotsLibrary" | "dotsAnswerEvidenceAllowed" | "isTaskBusy" | "findSubmission" | "prompt" | "assertDelegationAdmissible" | "listDotsExecutionConfigurations" | "stopDotsTarget" | "loadTaskHistory" | "isDotsOrdinaryTask" | "dotsSubmission" | "getConversationRuntimeSnapshot" | "respondConversationInteraction" | "dotsMemoryReferenceCurrent" | "dotsInputVersion" | "getAppSettings" | "dotsScheduleIds" | "dotsScheduleOwnerTask" | "controlDotsSchedule" | "holdDotsSchedule" | "assertDotsScheduleInput" | "resolveTaskExecutionWorkspaceCwd" | "matchesDotsInitialPrivateWorkspace" | "listExperts" | "authorExpert">;
export type DiagnosticAgent = Pick<AgentService, "getTaskDiagnostics" | "getTaskFailuresForDiagnosis">;

export interface DotsActionHooks {
  observeProgress?(taskId: string, operationId: string, identity: string, at: number): void;
  observeTool?(event: ToolDiagnosticEvent): void;
  preferences?: () => { followupMode: "continue" | "notify" | "paused"; spaceIds: readonly string[] | null };
  /** 用户本轮明确要求把普通任务加入或移出「所有任务」追踪。 */
  trackTask?(taskId: string, tracked: boolean): boolean;
  fileNotice?: (event: { id: string; revision: string; taskId: string; file: string }) => void;
  progressNotice?: (event: { operationId: string; taskId: string; text: string }) => void;
  failedTask?: (event: { taskId: string; title: string; reason: string }) => void;
  rememberOrigin?(sourceId:string, origin:DotsReplyOrigin):void;
  link(targetTaskId: string, operationId: string, sourceMessageId: string, supersedes: boolean, request: AgentPromptRequest): void;
  list?(): DotsDelegation[];
  changed?(): void;
  failed?(targetTaskId: string, operationId: string, reason: string): void;
}

export interface DotsActionInput {
  assignmentQuote?: string;
  allowHandoff?: boolean;
  handoffOperationId?: string;
  previousAssignmentQuote?: string;
  steps?: string[];
  itemId?: string;
  version?: number;
  action: "materials" | "read_material" | "find_tasks" | "task" | "execution_configs" | "experts" | "create_expert" | "spaces" | "files" | "read_file" | "bind" | "create_space" | "rename" | "defer" | "delegate" | "steer" | "pause" | "stop" | "resume" | "follow_up" | "answer" | "deliveries" | "watch_file" | "file_watches" | "cancel_watch" | "pause_all" | "stop_all" | "pause_proactive" | "resume_proactive"
    | "todos" | "todo_get" | "todo_create" | "todo_update" | "todo_complete" | "todo_reopen" | "todo_snooze" | "todo_archive"
    | "track" | "untrack";
  /** create_expert 的专家描述（必填） */
  expertDescription?: string;
  /** create_expert 的角色提示词（必填） */
  expertInstructions?: string;
  /** create_expert 复制进专家包的已安装技能 id */
  expertSkillIds?: string[];
  /** create_expert 绑定的已安装 MCP 服务 id */
  expertMcpIds?: string[];
  /** create_expert 绑定的连接器 id */
  expertConnectorIds?: string[];
  todoId?: string;
  todoFilter?: "inbox" | "today" | "overdue" | "done" | "archive";
  todoTitle?: string;
  todoNote?: string;
  todoDueAt?: number;
  todoSnoozeUntil?: number;
  deferredId?: string;
  memoryRefs?: AgentPromptRequest["dotsMemoryRefs"];
  requiredCapabilities?: AgentPromptRequest["dotsRequiredCapabilities"];
  executionConfiguration?: DotsExecutionSelection;
  /** Relative POSIX subdirectory under the target space root. */
  targetSubdir?: string;
  /** Allow creating a missing targetSubdir under the bound space root. */
  createTargetDir?: boolean;
  /** Explicitly allow an unbound space to use the private task workspace. */
  allowPrivateWorkspace?: boolean;
  /** Explicitly allow bind to overwrite an existing non-empty space path. */
  overwriteBinding?: boolean;
  deliveryInstruction?: string;
  watchId?: string;
  operationId?: string;
  interactionId?: string;
  targetTaskId?: string;
  detail?: "history" | "execution" | "message";
  textRef?: DotsTextReference;
  textVersion?: string;
  beforeEntryId?: number;
  spaceId?: string;
  name?: string;
  path?: string;
  text?: string;
  query?: string;
  cursor?: { rank: number; at: number; id: string };
  offset?: number;
}

export interface DotsExecuteForeground {
  read?: true;
  revisions?: string[];
  priorOperationId?: string;
  validateEvidence?: () => void;
  offerFollowUp?: boolean;
  followUp?: { attachments: NonNullable<AgentPromptRequest["attachments"]>; captions: readonly string[]; checkCurrent: () => Promise<void> };
  checkCurrentInstruction?: () => Promise<void>;
  deferredSource?: string;
}

export type DotsExecuteFn = (caller: string, source: string | undefined, input: DotsActionInput, originalText?: string,
  origin?: DotsReplyOrigin, receivedAt?: number, foreground?: DotsExecuteForeground) => Promise<any>;

/** Shared, mutable wiring; modules receive the same object and never import each other's classes. */
export interface DotsActionCore {
  db: AppDatabase;
  agent: Agent & DiagnosticAgent;
  externalAgent?: DotsExternalAgent;
  hooks: DotsActionHooks;
  todos: TodoInboxService;
  followups: DotsFollowup;
  deferred: DotsDeferredRequirements;
  watches: DotsFileWatches;
  foreground: DotsForegroundReads;
  reads: DotsActionReads;
  controls: DotsActionControls;
  delegate: DotsActionDelegate;
  execute: DotsExecuteFn;
}

const TODO_SOURCE_NAMES: Record<DotsTodoDto["sourceKind"], string> = {
  reminder: "提醒", digest: "订阅", task: "任务", manual: "随手记",
};

export function required(value: string | undefined, field: string) {
  if (!value?.trim()) throw new Error("缺少" + field);
  return value.trim();
}

export function todoLine(todo: DotsTodoDto, now = Date.now()) {
  const overdue = todo.dueAt != null && todo.dueAt < now && (todo.status === "inbox" || todo.status === "doing");
  return {
    id: todo.id,
    title: formatDotsTodoTitle(todo),
    source: TODO_SOURCE_NAMES[todo.sourceKind],
    status: todo.status,
    ...(todo.body ? { body: todo.body.length > 400 ? todo.body.slice(0, 399) + "…" : todo.body } : {}),
    ...(todo.dueAt != null ? { dueAt: todo.dueAt } : {}),
    ...(todo.mergedCount > 1 ? { mergedCount: todo.mergedCount } : {}),
    ...(overdue ? { overdue: true } : {}),
    unread: todo.readAt == null,
    updatedAt: todo.updatedAt,
  };
}

export function sameLocalDay(at: number, now: number): boolean {
  const a = new Date(at);
  const b = new Date(now);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function dotsRequestDigest(sourceId: string, value: string) {
  return createHash("sha256").update(JSON.stringify([sourceId, value])).digest("hex");
}

export function taskLink(task: Pick<TaskDto, "id" | "title">) {
  return "[" + task.title.replace(/[\\[\]]/g, "\\$&") + "](mybuddy://task/" + encodeURIComponent(task.id) + ")";
}

export function normalizeTaskTitle(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function taskSearchSpaceName(originalText: string): string | undefined {
  const instruction = dotsInstructionText(originalText);
  const mentions = [...instruction.matchAll(/((?:工作)?空间[ \t]*[:：]?[ \t]*)?(?:「([^」\r\n]+)」|『([^』\r\n]+)』|“([^”\r\n]+)”|"([^"\r\n]+)"|\x60([^\x60\r\n]+)\x60)([ \t]*(?:的[ \t]*)?(?:工作)?空间)?/gu)];
  const listConnector = /^\s*(?:[、和与及或/／]|以及|或者)\s*$/u;
  const names = new Set<string>();
  for (const [index, match] of mentions.entries()) {
    const [whole, before, corner, doubleCorner, curly, straight, inline, after] = match;
    if (!before && !after) continue;
    const start = match.index ?? 0;
    const end = start + whole.length;
    const previous = mentions[index - 1];
    const next = mentions[index + 1];
    const followsList = previous && listConnector.test(instruction.slice((previous.index ?? 0) + previous[0].length, start));
    const startsList = next && listConnector.test(instruction.slice(end, next.index));
    if (followsList || startsList) throw new Error("本轮提到多个工作空间，请指明要查哪个空间");
    if (/(?:不在|排除|除了|(?:不要|别|禁止)[ \t]*(?:在|去|查找?|搜索|浏览|打开|访问))[ \t]*$/u.test(instruction.slice(Math.max(0, start - 24), start))
      || /^[ \t]*(?:以外|之外|除外)/u.test(instruction.slice(end)))
      throw new Error("请指明要查的工作空间");
    names.add(normalizeTaskTitle(corner ?? doubleCorner ?? curly ?? straight ?? inline ?? whole));
    if (names.size > 1) throw new Error("本轮提到多个工作空间，请指明要查哪个空间");
  }
  return names.values().next().value;
}

export function spaceLink(space: SpaceDto) {
  return { ...space, link: "[" + space.name.replace(/[\\\[\]]/g, "\\$&") + "](mybuddy://space/" + encodeURIComponent(space.id) + ")" };
}

export function singleChoice(question: ConversationInteractionDto, userText: string): string | undefined {
  const normalized = (value: string) => value.normalize("NFKC").replace(/\s+/gu, "");
  const reply = normalized(userText);
  const choices = [...reply.matchAll(/(?=(?:选择|采用|选|用)([^。！？；，,!?.;]+))/gu)];
  const options = question.options.filter(option => !option.disabled);
  const labels = (option: ConversationInteractionDto["options"][number]) => {
    const label = normalized(option.label);
    return [normalized(option.id), label, label.replace(/\([^()]+\)$/u, "")];
  };
  const exact = options.filter(option => labels(option).includes(reply));
  if (exact.length === 1) return exact[0].id;
  if (/(?:如果|若是|假如|是否|要不要)|(?:不是|不要|不能|别|避免|不)(?:选择|采用|选|用|继续)/u.test(reply)) return;
  const mentioned = options.filter(option => choices.some(([, value]) => labels(option).includes(value)));
  return mentioned.length === 1 ? mentioned[0].id : undefined;
}

export function userAnswer(question: ConversationInteractionDto, userText: string) {
  const answer = required(userText, "用户原话");
  if (question.kind === "short_text" || question.kind === "long_text") return userText;
  if (question.kind === "confirm") {
    const reply = answer.normalize("NFKC").replace(/[。!.]+$/u, "").trim();
    if (/^(是|确认|同意|可以|yes|true)$/i.test(reply)) return true;
    if (/^(否|不确认|不同意|取消|no|false)$/i.test(reply)) return false;
    throw new Error("请用户直接回答确认或取消");
  }
  const select = (value: string) => {
    const matching = question.options.filter(option => !option.disabled && (option.label === value || option.id === value));
    if (matching.length === 1) return matching[0]!.id;
    if (!matching.length && question.allowCustom) return value;
    throw new Error("请用户给出题目中的明确选项");
  };
  return question.kind === "multi_select" ? answer.split(/[,，、\n]/).map(value => select(value.trim())) : singleChoice(question, answer) ?? select(answer);
}

export abstract class DotsActionHost {

  /**
   * 专家名按 id 缓存：summary 在 find_tasks 列表里逐条调用，不能每次都扫一遍专家目录。
   * create_expert 建完就让缓存过期，下一轮就能查到新名字。
   */
  private expertNameCache: Map<string, string> | null = null;

  protected expertName(id: string): string | undefined {
    this.expertNameCache ??= new Map(this.agent.listExperts().map(expert => [expert.id, expert.name] as const));
    return this.expertNameCache.get(id);
  }

  protected forgetExpertNames(): void {
    this.expertNameCache = null;
  }
  protected constructor(protected readonly core: DotsActionCore) {}

  protected get db() { return this.core.db; }
  protected get agent() { return this.core.agent; }
  protected get hooks() { return this.core.hooks; }
  protected get todos() { return this.core.todos; }
  protected get followups() { return this.core.followups; }
  protected get deferred() { return this.core.deferred; }
  protected get watches() { return this.core.watches; }
  protected get foreground() { return this.core.foreground; }
  protected get reads() { return this.core.reads; }
  protected get controls() { return this.core.controls; }
  protected get delegate() { return this.core.delegate; }

  allowsSpace(id?: string | null) {
    const { spaceIds } = this.preferences;
    return spaceIds === null || Boolean(id && spaceIds.includes(id));
  }

  allowsResult(taskId: string) {
    const task = this.db.getTask(taskId);
    return Boolean(task && this.allowsSpace(task.spaceId));
  }

  allowsReply(kind: import("../../shared/dots").DotsAssistantReply["kind"]) {
    return kind !== "progress" || this.preferences.followupMode !== "paused";
  }

  autonomousForTask(taskId: string) {
    const task = this.db.getTask(taskId);
    return Boolean(task && this.autonomousIn(task.spaceId));
  }

  mayRecover(request: AgentPromptRequest, source: string) {
    if (!this.allowsResult(request.taskId)) return false;
    if (request.dotsFileWatch || request.userMessageId.startsWith("dots-input-auto-") || source.startsWith("cron-") && isDotsAutomaticInput(source))
      return this.autonomousForTask(request.taskId);
    return true;
  }

  protected autonomousIn(spaceId?: string | null) {
    return this.preferences.followupMode === "continue" && this.allowsSpace(spaceId) && !this.manuallyHeld(spaceId);
  }

  protected manuallyHeld(spaceId?: string | null) {
    return Boolean(this.db.connection.prepare("SELECT 1 FROM dots_proactive_pauses WHERE scope IN ('',?) LIMIT 1").get(spaceId ?? ""));
  }

  protected get preferences() {
    return this.hooks.preferences?.() ?? { followupMode: "continue" as const, spaceIds: null };
  }

  protected space(id?: string, controlOnly = false) {
    const space = this.db.getSpace(required(id, "工作空间 ID"));
    if (!space || space.effectiveArchived || !this.isLocalSpace(space) || !controlOnly && !this.allowsSpace(space.id))
      throw new Error("工作空间不存在或未授权给 Dots");
    return space;
  }

  previewWorkspace(spaceId: string): string {
    return required(this.db.resolveWorkspaceExecutionPath(this.space(spaceId).id, { requireExisting: true }) ?? undefined, "已绑定的空间目录");
  }

  protected isLocalSpace(space: SpaceDto) {
    return Boolean(dotsLocalSpacePath(space, id => this.db.getSpace(id)));
  }

  /** Longest directory-prefix lookup: map an absolute path to the deepest authorized bound space. */
  public resolveSpaceByPath(absPath: string): { space: SpaceDto; targetSubdir?: string; relativeFile?: string } | undefined {
    let canonical: string;
    try { canonical = realpathSync(absPath); } catch { return undefined; }
    let isFile = false;
    try { isFile = statSync(canonical).isFile(); } catch { return undefined; }
    // A dragged/pasted file path means "delegate inside its parent directory"; the filename
    // itself is exposed separately so callers never mistake a file for a subdirectory.
    const directory = isFile ? dirname(canonical) : canonical;
    let best: { space: SpaceDto; root: string; own: boolean; targetSubdir?: string; relativeFile?: string } | undefined;
    for (const space of this.db.listSpaces()) {
      if (space.effectiveArchived || !this.isLocalSpace(space) || !this.allowsSpace(space.id)) continue;
      const effective = this.db.resolveWorkspaceExecutionPath(space.id);
      if (!effective) continue;
      let root: string;
      try { root = realpathSync(effective); } catch { continue; }
      const rel = relative(root, directory);
      if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) continue;
      const own = Boolean(space.path?.trim());
      if (best) {
        if (root.length < best.root.length) continue;
        // Parent (own) and inherited child spaces share the same effective root.
        // Prefer the space that actually owns the binding on a tie.
        if (root.length === best.root.length && !own && best.own) continue;
      }
      const relativeFile = isFile ? relative(directory, canonical).split(sep).join("/") : undefined;
      best = { space, root, own, ...(rel ? { targetSubdir: rel.split(sep).join("/") } : {}),
        ...(relativeFile ? { relativeFile } : {}) };
    }
    return best ? { space: best.space, ...(best.targetSubdir ? { targetSubdir: best.targetSubdir } : {}),
      ...(best.relativeFile ? { relativeFile: best.relativeFile } : {}) } : undefined;
  }

  protected spaceBinding(space: SpaceDto) {
    return describeDotsSpace(this.db, space);
  }

  protected ordinary(task: TaskDto) {
    // P3：pinned ACP 任务同样是 Dots 可读/可调度的普通任务（按 task.externalAgentPin 分发）。
    return task.id !== DOTS_TASK_ID && !task.id.startsWith("gw-") && !isGatewayConversation(task.id)
      && !task.gatewaySidebarChannelId && !gatewayChannelForSpace(task.spaceId ?? "") && this.agent.isDotsOrdinaryTask(task.id)
      && (!task.spaceId || this.isLocalSpace(this.db.getSpace(task.spaceId) ?? {id: task.spaceId, name: ""}));
  }

  protected visibleOrdinaryTask(task: TaskDto, controlOnly = false) {
    return (controlOnly || this.allowsSpace(task.spaceId)) && this.ordinary(task)
      && !this.db.isTaskEffectiveArchived(task.id) && this.db.getTaskExecutionWorkspaceState(task.id)?.state !== "trashed";
  }

  protected task(id?: string, spaceId?: string, controlOnly = false) {
    const task = this.db.getTask(required(id, "原任务 ID"));
    if (!task || !this.visibleOrdinaryTask(task, controlOnly))
      throw new Error("普通任务不存在或未授权给 Dots");
    if (spaceId && task.spaceId !== spaceId) throw new Error("原任务属于另一个空间");
    return task;
  }

  protected findTaskSpace(requestedSpace: string | undefined, originalText?: string) {
    const name = originalText ? taskSearchSpaceName(originalText) : undefined;
    const requested = requestedSpace === undefined ? undefined : this.space(requestedSpace);
    if (name === undefined) return requested;
    const spaces = this.db.connection.prepare("SELECT id,name,parent_id AS parentId FROM spaces").all() as
      Pick<SpaceDto, "id" | "name" | "parentId">[];
    const byId = new Map(spaces.map(space => [space.id, space]));
    const matching = spaces.filter(space => normalizeTaskTitle(space.name) === name
      && !this.db.isSpaceEffectiveArchived(space.id) && dotsLocalSpacePath(space, id => byId.get(id)));
    if (matching.length !== 1) throw new Error("无法唯一定位用户指定的工作空间，请核对空间名称");
    const named = this.space(matching[0]!.id);
    if (requested && requested.id !== named.id) throw new Error("查找范围与用户指定的工作空间不一致");
    return named;
  }

  protected control(taskId: string) {
    return this.db.connection.prepare("SELECT state,operation_id FROM dots_target_controls WHERE task_id=?").get(taskId) as
      { state: "paused" | "stopped"; operation_id: string } | undefined;
  }

  protected latestOperation(taskId: string): string | null {
    return (this.db.connection.prepare("SELECT operation_id FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
      .pluck().get(taskId) as string | undefined) ?? null;
  }

  protected summary(task: TaskDto) {
    const acpRuns = this.core.externalAgent?.active(task.id) ?? [];
    const acpHistory = task.externalAgentPin && !acpRuns.length
      ? [...(this.core.externalAgent?.history(task.id).runs ?? [])].reverse()
      : [];
    const acpLatest = acpRuns.at(-1) ?? acpHistory[0];
    const waitingPermission = acpRuns.some(run => run.status === "blocked" || run.pendingPermissions.length > 0);
    const running = this.agent.isTaskBusy(task.id) || acpRuns.length > 0;
    const latest = this.db.connection.prepare(`SELECT d.status,EXISTS(SELECT 1 FROM dots_dependency_waits w
      JOIN dots_reply_events e ON e.operation_id=w.operation_id AND e.status='blocked' AND e.settled=0
      WHERE w.operation_id=d.operation_id) AS dependency FROM dots_delegations d WHERE d.task_id=? ORDER BY d.seq DESC LIMIT 1`)
      .get(task.id) as { status: string; dependency: number } | undefined;
    const status = waitingPermission ? "waiting_permission"
      : latest?.status === "blocked" ? latest.dependency ? "waiting_dependency" : "waiting_input" : running ? "in_progress" : task.status;
    const pendingPermissions = waitingPermission
      ? acpRuns.flatMap(run => run.pendingPermissions).map(permission => ({
          toolCallId: permission.toolCallId,
          tool: permission.tool,
          summary: permission.summary,
          ...(permission.detail ? { detail: permission.detail } : {}),
          options: permission.options.map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind })),
        }))
      : [];
    return { id: task.id, title: task.title, link: taskLink(task), spaceId: task.spaceId, status, dotsState: this.control(task.id)?.state,
      running, updatedAt: task.updatedAt,
      ...(waitingPermission ? { waitingPermission: true, pendingPermissions } : {}),
      ...(acpLatest ? {
        ...(acpLatest.usage ? { usage: acpLatest.usage } : {}),
        ...(acpLatest.contextUsedTokens != null ? { contextUsedTokens: acpLatest.contextUsedTokens } : {}),
        ...(acpLatest.contextWindowTokens != null ? { contextWindowTokens: acpLatest.contextWindowTokens } : {}),
      } : {}),
      ...(task.expertId ? { expertId: task.expertId, expertName: this.expertName(task.expertId) ?? null } : {}) };
  }

  protected deliveries(task: TaskDto) {
    return (this.hooks.list?.() ?? []).filter(item => item.taskId === task.id).sort((a,b) => b.updatedAt - a.updatedAt).slice(0, 5)
      .map(item => {
        const result = this.delegationResult(item);
        return { operationId: item.id, status: result.status, interactionId: item.interactionId,
          ...this.delegationExcerpt(task.id, item.id, result.text, 900), artifacts: (("artifacts" in result ? result.artifacts : undefined) ?? item.artifacts).slice(0, 10),
          updatedAt: item.updatedAt, activity: item.activity, dependencyWait: item.dependencyWait };
      });
  }

  protected delegationResult(row: DotsDelegation): { status: "waiting_dependency" | "awaiting_outcome" | "completed" | "failed" | "pending" | "running" | "superseded" | "blocked" | "progress"; text: string;
    artifacts?: DotsDelegation["artifacts"] } {
    if (row.dependencyWait) return { status: "waiting_dependency" as const, text: row.text };
    const outcome = readDotsWorkerOutcome(row.text);
    const terminal = row.status === "completed" || row.status === "failed";
    const receipt = terminal ? this.db.connection.prepare(`SELECT json_extract(snapshot,'$.delivered') AS kind,
      json_extract(snapshot,'$.summary') AS summary FROM dots_reply_events
      WHERE operation_id=? AND task_id=? AND status=? AND settled=1 AND json_valid(snapshot)
      ORDER BY rowid DESC LIMIT 1`).get(row.id, row.taskId, row.status) as { kind: string; summary?: string | null } | undefined : undefined;
    if (receipt?.kind === "conclusion" && row.status === "completed")
      return { status: "completed" as const, text: outcome ? dotsDeliveryText(outcome) : row.text };
    if (row.status !== "completed") return { status: row.status, text: receipt?.summary ?? outcome?.result ?? row.text };
    if (receipt?.kind === "question") return { status: "blocked" as const, text: receipt.summary ?? "交付尚缺条件，待用户回应。" };
    if (receipt?.kind === "progress" || outcome?.dotsState === "progress")
      return { status: "progress" as const, text: receipt?.summary ?? (outcome?.dotsState === "progress" ? outcome.result : "本次交办尚未完成。") };
    return { status: "awaiting_outcome" as const, text: "交付尚未确认。" };
  }

  protected delegationExcerpt(taskId: string, operationId: string, text: string, limit: number, query = "") {
    const start = query ? Math.max(0, text.toLowerCase().indexOf(query) - 150) : 0;
    const excerpt = dotsResultExcerpt(text, limit, start);
    return { ...excerpt, ...(excerpt.textTruncated && { readTextCall: dotsTextCall(taskId, { operationId }, text) }) };
  }

  protected separateAssignments(source: string, first: string, second: string) {
    const a = source.indexOf(first);
    const b = source.indexOf(second);
    return a >= 0 && b >= 0 && a === source.lastIndexOf(first) && b === source.lastIndexOf(second)
      && (a + first.length <= b || b + second.length <= a);
  }
}
