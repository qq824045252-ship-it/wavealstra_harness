import { DotsForegroundReads, DotsForegroundUnavailable, type ForegroundInput } from "./DotsForegroundReads";
import { dotsDeferredDelegationAuthorized, dotsDeferredInstruction, dotsForwardingDenied, dotsInstructionText, dotsOriginalTaskFollowUp, dotsReferencesDeferred, dotsRetryQuestions, dotsSteerAuthorized } from "./DotsFollowUpInput";
import { DotsDeferredRequirements, type DeferredReservation } from "./DotsDeferredRequirements";
import { DotsCapabilityUnavailable, dotsCapabilityRequirements, dotsExecutionConfiguration, type DotsExecutionConfiguration, type DotsExecutionSelection } from "./DotsCapabilityRequirements";
import type { ToolDiagnosticEvent } from "../../shared/task-diagnostics";
import { DotsFollowup, dotsDeliveryInstruction, followupInstructions } from "./DotsFollowup";
import { dotsCompletionInstruction, dotsCompletionRequirements, missingDotsPartitionRequirements, type DotsCompletionDeclaration } from "./DotsCompletion";
import { dotsDeliveryText, readDotsWorkerOutcome } from "./DotsWorkerOutcome";
import { dotsGoalConclusion } from "./DotsGoalConclusion";
import { dotsCalendarContext } from "./DotsCalendar";
import { dotsResultExcerpt, nativeResultHits, readNativeResultText, type NativeResultHit } from "./DotsNativeResults";
import { resolvedPathKey } from "../platform/paths";
import { TodoInboxService } from "../todo/TodoInboxService";
import { formatDotsTodoTitle, type DotsTodoDto, type DotsTodoStatus } from "../../shared/todo-domain";
import { limitTaskTitle } from "../../shared/task-title";
import { DotsFileWatches } from "./DotsFileWatches";
import { readDotsLibrary, readDotsLibraryAsync } from "./DotsLibrary";
import { DotsIntentChanged } from "./DotsNativeIntent";
import { dotsDelegationScopeMatches } from "./DotsDelegations";
import { dotsExecutionPageSize, dotsTaskArtifactPreviews, dotsTaskExecutionDiagnostics, dotsTaskHistoryPage, dotsTaskMessageExcerpt,
  dotsTextCall, dotsTextPage, type DotsTextReference } from "./DotsTaskEvidence";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { AppDatabase } from "../db/AppDatabase";
import type { TaskBoardRepository } from "../task/TaskBoardRepository";
import type { GoalContinuationOrigin } from "../../shared/conversation-goal";
import type { ConversationInteractionDto } from "../../shared/conversation-interaction";
import type { BoardQuery } from "../../shared/task-board";
import type { AgentService } from "../agent/AgentService";
import { diagnosticText } from "../agent/durable/DurableToolDiagnostics";
import type { AgentPromptRequest, SpaceDto, TaskDto } from "../../shared/agent-ipc";
import { dotsOperationEnabled } from "../../shared/dots-settings";
import { DOTS_TASK_ID, dotsLocalSpacePath, isDotsAutomaticInput, type DotsAssistantReply, type DotsDelegation, type DotsReplyOrigin } from "../../shared/dots";
import { gatewayChannelForSpace, isGatewayConversation } from "../../shared/gateway-task";
import { assertSafeEntryName, listWorkspaceFiles, readWorkspaceFile } from "../workspace/WorkspaceService";

type Agent = Pick<AgentService, "dotsLibrary" | "dotsAnswerEvidenceAllowedAsync" | "isTaskBusy" | "findSubmission" | "prompt" | "assertDelegationAdmissible" | "listDotsExecutionConfigurations" | "stopDotsTarget" | "loadTaskHistory" | "isDotsOrdinaryTaskAsync" | "dotsSubmission" | "getConversationRuntimeSnapshot" | "readConversationRuntimeSnapshot" | "respondConversationInteraction" | "dotsMemoryReferenceCurrentAsync" | "dotsInputVersion" | "getAppSettings" | "dotsScheduleIdsAsync" | "dotsScheduleOwnerTaskAsync" | "controlDotsScheduleAsync" | "holdDotsScheduleAsync" | "assertDotsScheduleInput" | "getConversationGoals" | "readLiveConversationGoalForTool" | "resolveTaskExecutionWorkspaceCwdAsync" | "matchesDotsInitialPrivateWorkspaceAsync" | "dotsFixtureActions">;
type DiagnosticAgent = Pick<AgentService, "getTaskDiagnostics" | "getTaskFailuresForDiagnosis">;
export interface DotsActionHooks {
  observeProgress?(taskId: string, operationId: string, identity: string, at: number): void;
  observeTool?(event: ToolDiagnosticEvent): void;
  preferences?: () => { followupMode: "continue" | "notify" | "paused"; spaceIds: readonly string[] | null };
  fileNotice?: (event: { id: string; revision: string; taskId: string; file: string }) => void | Promise<unknown>;
  progressNotice?: (event: { operationId: string; taskId: string; text: string }) => void;
  failedTask?: (event: { taskId: string; title: string; reason: string }) => void;
  rememberOrigin?(sourceId:string, origin:DotsReplyOrigin):void | Promise<void>;
  link(targetTaskId: string, operationId: string, sourceMessageId: string, supersedes: boolean, request: AgentPromptRequest,
    deferred?: DeferredReservation): void | Promise<void>;
  /** Reads are async in Core mode: the sync form only exists to serve SQLite fixtures. */
  list?(): DotsDelegation[] | Promise<DotsDelegation[]>;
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
  action: "materials" | "read_material" | "find_tasks" | "task" | "execution_configs" | "spaces" | "files" | "read_file" | "bind" | "create_space" | "rename" | "defer" | "delegate" | "steer" | "pause" | "stop" | "resume" | "follow_up" | "answer" | "deliveries" | "watch_file" | "file_watches" | "cancel_watch" | "pause_all" | "stop_all" | "pause_proactive" | "resume_proactive"
    | "todos" | "todo_get" | "todo_create" | "todo_update" | "todo_complete" | "todo_reopen" | "todo_snooze" | "todo_archive";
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
  completionItems?: DotsCompletionDeclaration[];
  goalId?: string;
  goalUserAcceptanceQuote?: string;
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
  cursor?: BoardQuery["cursor"];
  offset?: number;
}
function required(value: string | undefined, field: string) {
  if (!value?.trim()) throw new Error("缺少" + field);
  return value.trim();
}

const TODO_SOURCE_NAMES: Record<DotsTodoDto["sourceKind"], string> = {
  reminder: "提醒", digest: "订阅", task: "任务", manual: "随手记",
};

/** 对话里回给模型的一条待办摘要：够它判断，不塞整段正文。 */
function todoLine(todo: DotsTodoDto, now = Date.now()) {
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

function sameLocalDay(at: number, now: number): boolean {
  const a = new Date(at);
  const b = new Date(now);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function dotsRequestDigest(sourceId: string, value: string) {
  return createHash("sha256").update(JSON.stringify([sourceId, value])).digest("hex");
}

function taskLink(task: Pick<TaskDto, "id" | "title">) {
  return "[" + task.title.replace(/[\\[\]]/g, "\\$&") + "](mybuddy://task/" + encodeURIComponent(task.id) + ")";
}

function normalizeTaskTitle(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

function taskSearchSpaceName(originalText: string): string | undefined {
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

function spaceLink(space: SpaceDto) {
  return { ...space, link: "[" + space.name.replace(/[\\\[\]]/g, "\\$&") + "](mybuddy://space/" + encodeURIComponent(space.id) + ")" };
}

function singleChoice(question: ConversationInteractionDto, userText: string): string | undefined {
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


function userAnswer(question: ConversationInteractionDto, userText: string) {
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

export class DotsActions {
  private readonly foreground: DotsForegroundReads;
  private readonly foregroundReaders = new Map<string, Promise<void>>();
  private readonly handoffs = new Map<string, Promise<unknown>>();
  private readonly followups: DotsFollowup;
  private readonly deferred: DotsDeferredRequirements;
  /** 对话内的待办读写；只读查询绝不写 read_at，否则会把自己的跟催关掉。 */
  private readonly todos: TodoInboxService;
  private readonly watches: DotsFileWatches;
  private controlRecovery?: Promise<void>;
  private writeTail = Promise.resolve();
  private pendingWriteCount = 0;
  private readonly pendingControlReceipts = new Map<string, { targetTaskId: string; outcome: string }>();
  private readonly pendingTargetControls = new Map<string, { state: "paused" | "stopped"; operation_id: string } | null>();
  private readonly pendingContinuationTargets = new Map<string, { priorOperationId: string | null; assignmentQuote: string | null }>();
  private readonly pendingProactivePauses = new Map<string, string | null>();
  private readonly pendingControlBatches = new Map<string, string>();
  private readonly pendingFailedTasks = new Set<string>();
  private readonly replyOrigins = new Map<string, DotsReplyOrigin>();

  private get requiresRustWrites(): boolean {
    return this.db.readonly || Boolean(this.db.runtimeAuditReader?.supervised);
  }

  private get coreReader() {
    return this.db.coreIdentity ? this.db.runtimeAuditReader : undefined;
  }

  private get fixture() {
    const conn = this.db.fixtureConnection;
    if (!conn) throw new Error("Core 模式下禁止直接访问 dots SQLite 表");
    return conn;
  }

  private async readActionData<T>(query: Record<string, unknown> & { kind: string }, label: string): Promise<T> {
    const reader = this.coreReader;
    if (!reader) throw new Error(`Core 模式下缺少 Dots 动作读取通道: ${label}`);
    const result = await reader.readDotsActionData<T>(query);
    if (result === undefined) throw new Error(`Core 未返回 Dots 动作数据: ${label}`);
    return result;
  }

  async flushWrites(): Promise<void> {
    await this.writeTail;
    await this.deferred.flush();
    await this.followups.flushWrites();
    await this.foreground.flushWrites();
    await this.watches.flushWrites();
  }

  private enqueueActionWrite(request: Record<string, unknown>, label: string): Promise<unknown> {
    const reader = this.db.runtimeAuditReader;
    if (!reader) return Promise.reject(new Error(`只读模式下缺少 Dots 动作 Rust 写入通道: ${label}`));
    this.pendingWriteCount += 1;
    const op = this.writeTail.then(() => reader.batch4aWrite(request));
    this.writeTail = op.then(() => undefined, error => {
      console.warn(`[DotsActions] ${label} failed`, error);
    }).finally(() => {
      this.pendingWriteCount -= 1;
      if (this.pendingWriteCount === 0) {
        this.pendingControlReceipts.clear();
        this.pendingTargetControls.clear();
        this.pendingContinuationTargets.clear();
        this.pendingProactivePauses.clear();
        this.pendingControlBatches.clear();
        this.pendingFailedTasks.clear();
      }
    });
    return op;
  }

  constructor(private readonly db: AppDatabase, private readonly agent: Agent & DiagnosticAgent, private readonly hooks: DotsActionHooks,
    private readonly board: Pick<TaskBoardRepository, "page">) {
    this.foreground = new DotsForegroundReads(db.fixtureConnection, db.runtimeAuditReader);
    this.deferred = new DotsDeferredRequirements(db.fixtureConnection, db.runtimeAuditReader);
    this.todos = new TodoInboxService({ core: db.runtimeAuditReader, fixture: db.fixtureConnection });
    if (!db.readonly && !db.coreIdentity && db.fixtureConnection) {
      db.fixtureConnection.exec(`CREATE TABLE IF NOT EXISTS dots_control_batches(id TEXT PRIMARY KEY, selection TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS dots_proactive_pauses(scope TEXT PRIMARY KEY,timer_ids TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS dots_continuation_targets(source TEXT NOT NULL,task_id TEXT NOT NULL,
          prior_operation_id TEXT,assignment_quote TEXT,PRIMARY KEY(source,task_id))`);
    }
    this.followups = new DotsFollowup(db.fixtureConnection, {
      native: db.runtimeAuditReader,
      coreAccess: {
        allowed: taskId => this.readAllowsCoreResult(taskId),
        proactive: async taskId => this.preferences.followupMode === "continue" && await this.readAllowsCoreResult(taskId),
        goal: async (taskId, goalId) => (await agent.readLiveConversationGoalForTool(taskId, goalId))?.goal,
      },
      allowed: taskId => {
        try {
          this.task(taskId);
          return !this.control(taskId);
        } catch { return false; }
      },
      proactive: taskId => this.autonomousForTask(taskId),
      link: (request, source) => {
        const persisted = this.link(request, source);
        if (persisted) return persisted.then(() => this.hooks.changed?.());
        this.hooks.changed?.();
      },
      goal: (taskId, goalId) => {
        const goals = agent.getConversationGoals();
        if (!goals.workService.repo.listConversationIds(goalId).includes(taskId)) return;
        const work = goals.workService.getWork(goalId);
        return work ? goals.toGoal(work, taskId) : undefined;
      },
      version: taskId => agent.dotsInputVersion(taskId),
      receipt: async (taskId, operationId) => (await agent.findSubmission(taskId, operationId))?.receipt?.submissionId,
      prerequisite: (taskId, operationId, prerequisiteId) => this.workerPrerequisite(taskId, operationId, prerequisiteId),
      send: async (request, source) => {
        await this.assertAdmissionAsync(request);
        await this.link(request, source);
        const result = await agent.prompt(request, { durableAdmissionOnly: true });
        if (result.error || result.cancelled) {
          this.hooks.failed?.(request.taskId, request.userMessageId, result.error?.message ?? "执行已取消");
          return false;
        }
        this.hooks.changed?.();
        return Boolean(result.receipt);
      },
    });
    if (db.fixtureConnection) agent.getConversationGoals().bindDotsCompletion(
      (taskId, operationId, workId, revision) => this.followups.goalCompletion(taskId, operationId, workId, revision),
      (taskId, operationId, workId, revision) => this.followups.recoverGoalCompletionLink(taskId, operationId, workId, revision),
    );
    this.watches = new DotsFileWatches(db, {
      root: (taskId, spaceId) => {
        const task = this.db.getTask(taskId);
        if (!task || !this.ordinary(task) || task.spaceId !== spaceId || this.db.isTaskEffectiveArchived(taskId) ||
          this.db.getTaskExecutionWorkspaceState(taskId)?.state === "trashed") throw new DotsIntentChanged("原任务或工作空间已变化");
        if (task.externalAgentPin || this.control(taskId)) throw new DotsIntentChanged("原任务已暂停、停止或切换执行器");
        this.space(spaceId);
        const root = this.db.resolveWorkspaceExecutionPath(spaceId, { requireExisting: true });
        if (!root || (task.cwd && resolvedPathKey(task.cwd) !== resolvedPathKey(root))) throw new DotsIntentChanged("任务的执行目录与订阅空间不一致");
        return root;
      },
      inputVersion: id => agent.dotsInputVersion(id), find: (id, operation) => agent.findSubmission(id, operation),
      send: async (request, source) => {
        if (this.db.fixtureConnection) this.assertAdmission(request);
        else await this.watches.validateForSubmit(request, this.preferences.spaceIds);
        await this.followups.remember(request,source,request.displayText??request.text);
        await this.link(request, source);
        return agent.prompt(request, { durableAdmissionOnly: true });
      },
      proactivePaused: spaceId => !this.autonomousIn(spaceId),
      pathAllowed: path => agent.dotsFixtureActions().dotsAnswerEvidenceAllowed({kind:"file",path}),
      mayNotify: spaceId => this.preferences.followupMode === "notify" && this.allowsSpace(spaceId) && !this.manuallyHeld(spaceId),
      notify: this.hooks.fileNotice,
      failed: (...args) => this.hooks.failed?.(...args), changed: () => this.hooks.changed?.(),
    });
  }

  startFileWatches() {
    if (!this.db.fixtureConnection) return;
    this.watches.reopenFixture();
    const rows = this.fixture.prepare("SELECT task_id,operation_id FROM dots_target_controls WHERE operation_id LIKE 'dots-input-%'").all() as
      Array<{task_id:string;operation_id:string}>;
    this.controlRecovery = Promise.all([this.followups.recoverGoals(), this.recoverForegroundHandoffs(),...rows.map(async row => {
      try {
        const receipt = (await this.agent.findSubmission(row.task_id, row.operation_id))?.receipt;
        if (receipt) await this.accepted({ taskId:row.task_id, userMessageId:row.operation_id }, receipt.submissionId);
      } catch (error) { console.warn("[Dots] 恢复暂停控制回执失败", row.task_id, error); }
    })]).then(() => {});
  }

  refreshFileWatches() {
    this.watches.refresh();
  }

  runCoreFileWatchCycle(): Promise<void> {
    const { spaceIds, followupMode } = this.preferences;
    return this.watches.runCoreCycle(spaceIds, followupMode);
  }

  async closeFileWatches() {
    await Promise.all([this.watches.close(), this.controlRecovery]);
    await this.flushWrites();
  }

  private get preferences() {
    return this.hooks.preferences?.() ?? { followupMode: "continue" as const, spaceIds: null };
  }

  allowsSpace(id?: string | null) {
    const { spaceIds } = this.preferences;
    return spaceIds === null || Boolean(id && spaceIds.includes(id));
  }

  allowsResult(taskId: string) {
    const task = this.db.getTask(taskId);
    return Boolean(task && this.allowsSpace(task.spaceId));
  }

  private async readAllowsCoreResult(taskId: string): Promise<boolean> {
    if (this.db.fixtureConnection) return this.allowsResult(taskId);
    if (taskId === DOTS_TASK_ID || taskId.startsWith("gw-") || isGatewayConversation(taskId)) return false;
    const core = this.db.runtimeAuditReader;
    if (!core) throw new Error("Dots 的任务范围需要 Core");
    const [task, work, binding] = await Promise.all([
      this.db.readTask(taskId), core.readWorkTaskAccess(taskId), core.readDurableTaskBinding(taskId),
    ]);
    if (work === undefined || binding === undefined) throw new Error("Core 未确认 Dots 的任务范围");
    if (!task || !work.taskExists || work.hasWorkBinding || binding?.trashed || task.archived || task.externalAgentPin
      || task.gatewaySidebarChannelId || gatewayChannelForSpace(task.spaceId ?? "") || !this.allowsSpace(task.spaceId)) return false;
    if (!task.spaceId) return true;
    const spaces = new Map((await this.db.readSpaces()).map(space => [space.id, space]));
    const space = spaces.get(task.spaceId);
    return Boolean(space && !space.effectiveArchived && dotsLocalSpacePath(space, id => spaces.get(id)));
  }

  isActiveWorkerOperation(taskId: string, operationId?: string): boolean {
    try {
      const task = this.task(taskId);
      const latest = this.latestOperation(taskId);
      operationId ??= latest ?? undefined;
      const control = this.control(taskId);
      if (!operationId || operationId !== latest || (control && control.operation_id !== operationId)) return false;
      this.assertContinuationScope(task, operationId);
      return Boolean(this.fixture.prepare(`SELECT 1 FROM dots_delegations
        WHERE task_id=? AND operation_id=? AND goal_id IS NULL
          AND (status IN ('pending','running') OR (status='blocked' AND interaction_id IS NOT NULL))`).get(taskId, operationId));
    } catch { return false; }
  }

  private workerPrerequisite(taskId: string, operationId: string, prerequisiteId: string) {
    const task = this.task(taskId);
    this.assertContinuationScope(task, operationId);
    const source = this.fixture.prepare(`SELECT p.task_id AS taskId,p.title,p.status,p.text,d.created_at AS createdAt,
      v.sha AS verifiedCommit,
      c.state AS control,
      EXISTS(SELECT 1 FROM dots_delegations newer WHERE newer.task_id=p.task_id AND newer.seq>p.seq
        AND newer.supersedes=1 AND newer.status<>'superseded') AS replaced
      FROM dots_delegations d JOIN dots_delegations p ON p.operation_id=? AND p.seq<d.seq AND p.task_id<>d.task_id
        AND p.source_message_id=d.source_message_id AND p.space_id IS d.space_id
        AND p.space_path IS d.space_path
      LEFT JOIN dots_target_controls c ON c.task_id=p.task_id
      LEFT JOIN dots_verified_commits v ON v.operation_id=p.operation_id
      WHERE d.operation_id=? AND d.task_id=?`).get(prerequisiteId, operationId, taskId) as
      { taskId: string; title: string; status: DotsDelegation["status"]; text: string; createdAt: number;
        control: "paused" | "stopped" | null; replaced: number; verifiedCommit: string | null } | undefined;
    if (!source) throw new DotsIntentChanged("依赖必须是同一交办和工作空间下较早创建的普通任务操作");
    this.assertContinuationScope(this.task(source.taskId, task.spaceId ?? undefined), prerequisiteId);
    return source;
  }

  private validateWorkerDependency(taskId: string, operationId: string, prerequisiteOperationId: string) {
    if (!this.isActiveWorkerOperation(taskId, operationId)) throw new DotsIntentChanged("原交办已改向、暂停或结束");
    const upstream = this.workerPrerequisite(taskId, operationId, prerequisiteOperationId);
    if (operationId.startsWith("dots-input-auto-") && this.fixture.prepare(`SELECT 1 FROM dots_dependency_waits w JOIN dots_delegations d ON d.operation_id=w.operation_id
      WHERE d.task_id=? AND w.prerequisite_id=? AND w.operation_id<>?`).get(taskId, prerequisiteOperationId, operationId))
      throw new DotsIntentChanged("此任务已经等待过同一个依赖，请使用已收到的依赖结果或回报具体阻塞");
    return { operationId: prerequisiteOperationId, title: upstream.title, deadlineAt: upstream.createdAt + 24 * 60 * 60 * 1000 };
  }

  async validateWorkerDependencyAsync(taskId: string, operationId: string, prerequisiteOperationId: string) {
    if (!this.coreReader) return this.validateWorkerDependency(taskId, operationId, prerequisiteOperationId);
    const reader = this.coreReader;
    const task = await this.taskAsync(taskId).catch(() => undefined);
    const latest = task ? await this.latestOperationAsync(taskId) : null;
    const control = task ? await this.controlAsync(taskId) : undefined;
    if (!task || !operationId || operationId !== latest || (control && control.operation_id !== operationId))
      throw new DotsIntentChanged("原交办已改向、暂停或结束");
    await this.assertContinuationScopeAsync(task, operationId);
    const active = await this.readActionData<{ status: string } | null>({ kind: "delegationStatus", operationId }, "workerDepStatus");
    const replay = await this.readActionData<{ status: string; goal_id: string | null } | null>({
      kind: "delegationReplay", operationId, taskId,
    }, "workerDepGoal");
    const snap = await this.agent.readConversationRuntimeSnapshot(taskId);
    const hasInteraction = snap?.interactions.some(r => r.status === "pending");
    const statusOk = !replay?.goal_id && (active?.status === "pending" || active?.status === "running"
      || (active?.status === "blocked" && Boolean(hasInteraction)));
    if (!statusOk) throw new DotsIntentChanged("原交办已改向、暂停或结束");
    const upstream = await reader.readDotsFollowupData<{
      taskId: string; title: string; status: DotsDelegation["status"]; text: string;
      control: "paused" | "stopped" | null; replaced: number; verifiedCommit: string | null;
    } | null>({ kind: "prerequisite", taskId, operationId, prerequisiteId: prerequisiteOperationId });
    if (!upstream) throw new DotsIntentChanged("依赖必须是同一交办和工作空间下较早创建的普通任务操作");
    await this.assertContinuationScopeAsync(await this.taskAsync(upstream.taskId, task.spaceId ?? undefined), prerequisiteOperationId);
    if (operationId.startsWith("dots-input-auto-")) {
      const waitCheck = await this.readActionData<{ matches: boolean }>({
        kind: "autoWaitMatch", taskId, prerequisiteId: prerequisiteOperationId,
      }, "workerDepAutoWait");
      if (waitCheck.matches) throw new DotsIntentChanged("此任务已经等待过同一个依赖，请使用已收到的依赖结果或回报具体阻塞");
    }
    let createdAt: number | undefined;
    for await (const row of reader.readActiveDotsDelegations(upstream.taskId)) {
      if (row.id === prerequisiteOperationId) { createdAt = row.createdAt; break; }
    }
    return { operationId: prerequisiteOperationId, title: upstream.title, deadlineAt: (createdAt ?? Date.now()) + 24 * 60 * 60 * 1000 };
  }

  observeProgress(taskId: string, operationId: string, identity: string, at: number) {
    this.hooks.observeProgress?.(taskId, operationId, identity, at);
  }

  observeTool(event: ToolDiagnosticEvent) { this.hooks.observeTool?.(event); }

  allowsReply(kind: import("../../shared/dots").DotsAssistantReply["kind"]) {
    return kind !== "progress" || this.preferences.followupMode !== "paused";
  }

  autonomousForTask(taskId: string) {
    const task = this.db.getTask(taskId);
    return Boolean(task && this.autonomousIn(task.spaceId));
  }

  canAdvanceGoal(taskId: string, goalId: string) {
    if (this.control(taskId)) return false;
    const latest = this.fixture.prepare("SELECT goal_id FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
      .pluck().get(taskId);
    return latest !== goalId || this.autonomousForTask(taskId);
  }

  async canAdvanceGoalInCore(taskId: string, goalId: string): Promise<boolean> {
    const core = this.db.runtimeAuditReader;
    if (!core || this.pendingTargetControls.get(taskId)) return false;
    const latest = await core.readDotsFollowupData<{ operationId: string; goalId: string | null } | null>({ kind: "latest", taskId });
    if (latest === undefined) return false;
    const authority = await core.readDotsFollowupData<{ exists: boolean; held: boolean; replaced: boolean }>({
      kind: "state", taskId, operationId: latest?.operationId ?? "",
    });
    if (!authority?.exists || authority.held || authority.replaced || this.pendingTargetControls.get(taskId)) return false;
    if (latest?.goalId !== goalId) return true;

    const spaceId = (await this.db.readTask(taskId))?.spaceId;
    if (!spaceId) return false;
    const scope = await core.readDotsFileWatchData<{ scope: { held: boolean } | null }>({ kind: "scope", taskId, spaceId });
    return scope?.scope?.held === false && this.preferences.followupMode === "continue" && this.allowsSpace(spaceId)
      && !this.pendingTargetControls.get(taskId) && !this.pendingProactivePauses.get("") && !this.pendingProactivePauses.get(spaceId);
  }

  mayRecover(request: AgentPromptRequest, source: string) {
    if (!this.allowsResult(request.taskId)) return false;
    if (request.dotsFileWatch || request.userMessageId.startsWith("dots-input-auto-") || source.startsWith("cron-") && isDotsAutomaticInput(source))
      return this.autonomousForTask(request.taskId);
    return true;
  }

  private autonomousIn(spaceId?: string | null) {
    return this.preferences.followupMode === "continue" && this.allowsSpace(spaceId) && !this.manuallyHeld(spaceId);
  }

  private manuallyHeld(spaceId?: string | null) {
    return Boolean(this.fixture.prepare("SELECT 1 FROM dots_proactive_pauses WHERE scope IN ('',?) LIMIT 1").get(spaceId ?? ""));
  }

  preferencesChanged() {
    this.watches.refresh();
    void this.followups.recoverGoals().catch(error => console.warn("[Dots] 恢复目标交付失败", error));
    this.hooks.changed?.();
  }

  private space(id?: string, controlOnly = false) {
    const space = this.db.getSpace(required(id, "工作空间 ID"));
    if (!space || space.effectiveArchived || !this.isLocalSpace(space) || !controlOnly && !this.allowsSpace(space.id))
      throw new Error("工作空间不存在或未授权给 Dots");
    return space;
  }

  private async spaceAsync(id?: string, controlOnly = false): Promise<SpaceDto> {
    if (!this.coreReader) return this.space(id, controlOnly);
    const spaceId = required(id, "工作空间 ID");
    const spaces = await this.db.readSpaces();
    const byId = new Map(spaces.map(s => [s.id, s]));
    const space = byId.get(spaceId);
    if (!space || space.effectiveArchived || !dotsLocalSpacePath(space, sid => byId.get(sid)) || !controlOnly && !this.allowsSpace(space.id))
      throw new Error("工作空间不存在或未授权给 Dots");
    return space;
  }

  private previewWorkspace(spaceId: string): string {
    return required(this.db.resolveWorkspaceExecutionPath(this.space(spaceId).id, { requireExisting: true }) ?? undefined, "已绑定的空间目录");
  }

  async previewWorkspaceAsync(spaceId: string): Promise<string> {
    if (!this.coreReader) return this.previewWorkspace(spaceId);
    const space = await this.spaceAsync(spaceId);
    return required((await this.db.resolveWorkspaceExecutionPathAsync(space.id, { requireExisting: true })) ?? undefined, "已绑定的空间目录");
  }

  private isLocalSpace(space: SpaceDto) {
    return Boolean(dotsLocalSpacePath(space, id => this.db.getSpace(id)));
  }

  private ordinary(task: TaskDto) {
    return task.id !== DOTS_TASK_ID && !task.id.startsWith("gw-") && !isGatewayConversation(task.id)
      && !task.externalAgentPin && !task.gatewaySidebarChannelId && !gatewayChannelForSpace(task.spaceId ?? "") && this.agent.dotsFixtureActions().isDotsOrdinaryTask(task.id)
      && (!task.spaceId || this.isLocalSpace(this.db.getSpace(task.spaceId) ?? {id: task.spaceId, name: ""}));
  }

  private async ordinaryAsync(task: TaskDto, spacesById?: Map<string, SpaceDto>): Promise<boolean> {
    if (task.id === DOTS_TASK_ID || task.id.startsWith("gw-") || isGatewayConversation(task.id)
      || task.externalAgentPin || task.gatewaySidebarChannelId || gatewayChannelForSpace(task.spaceId ?? "")) return false;
    if (!await this.agent.isDotsOrdinaryTaskAsync(task.id)) return false;
    if (!task.spaceId) return true;
    const byId = spacesById ?? new Map((await this.db.readSpaces()).map(s => [s.id, s]));
    const space = byId.get(task.spaceId) ?? { id: task.spaceId, name: "" };
    return Boolean(dotsLocalSpacePath(space, id => byId.get(id)));
  }

  private visibleOrdinaryTask(task: TaskDto, controlOnly = false) {
    return (controlOnly || this.allowsSpace(task.spaceId)) && this.ordinary(task)
      && !this.db.isTaskEffectiveArchived(task.id) && this.db.getTaskExecutionWorkspaceState(task.id)?.state !== "trashed";
  }

  private async visibleOrdinaryTaskAsync(task: TaskDto, controlOnly = false, spacesById?: Map<string, SpaceDto>): Promise<boolean> {
    if (!controlOnly && !this.allowsSpace(task.spaceId)) return false;
    if (!await this.ordinaryAsync(task, spacesById)) return false;
    if (await this.db.isTaskEffectiveArchivedAsync(task.id)) return false;
    return (await this.db.readTaskExecutionWorkspaceState(task.id))?.state !== "trashed";
  }

  private task(id?: string, spaceId?: string, controlOnly = false) {
    const task = this.db.getTask(required(id, "原任务 ID"));
    if (!task || !this.visibleOrdinaryTask(task, controlOnly))
      throw new Error("普通任务不存在或未授权给 Dots");
    if (spaceId && task.spaceId !== spaceId) throw new Error("原任务属于另一个空间");
    return task;
  }

  private async taskAsync(id?: string, spaceId?: string, controlOnly = false, spacesById?: Map<string, SpaceDto>): Promise<TaskDto> {
    if (!this.coreReader) return this.task(id, spaceId, controlOnly);
    const task = await this.db.readTask(required(id, "原任务 ID"), { includeExpertBinding: false });
    if (!task || !await this.visibleOrdinaryTaskAsync(task, controlOnly, spacesById))
      throw new Error("普通任务不存在或未授权给 Dots");
    if (spaceId && task.spaceId !== spaceId) throw new Error("原任务属于另一个空间");
    return task;
  }

  private findTaskSpace(requestedSpace: string | undefined, originalText?: string) {
    const name = originalText ? taskSearchSpaceName(originalText) : undefined;
    const requested = requestedSpace === undefined ? undefined : this.space(requestedSpace);
    if (name === undefined) return requested;
    const spaces = this.fixture.prepare("SELECT id,name,parent_id AS parentId FROM spaces").all() as
      Pick<SpaceDto, "id" | "name" | "parentId">[];
    const byId = new Map(spaces.map(space => [space.id, space]));
    const matching = spaces.filter(space => normalizeTaskTitle(space.name) === name
      && !this.db.isSpaceEffectiveArchived(space.id) && dotsLocalSpacePath(space, id => byId.get(id)));
    if (matching.length !== 1) throw new Error("无法唯一定位用户指定的工作空间，请核对空间名称");
    const named = this.space(matching[0]!.id);
    if (requested && requested.id !== named.id) throw new Error("查找范围与用户指定的工作空间不一致");
    return named;
  }

  private async findTaskSpaceAsync(requestedSpace: string | undefined, originalText?: string, spacesById?: Map<string, SpaceDto>) {
    if (!this.coreReader) return this.findTaskSpace(requestedSpace, originalText);
    const name = originalText ? taskSearchSpaceName(originalText) : undefined;
    const requested = requestedSpace === undefined ? undefined : await this.spaceAsync(requestedSpace);
    if (name === undefined) return requested;
    const byId = spacesById ?? new Map((await this.db.readSpaces()).map(s => [s.id, s]));
    const matching = [...byId.values()].filter(space => normalizeTaskTitle(space.name) === name
      && !space.effectiveArchived && dotsLocalSpacePath(space, id => byId.get(id)));
    if (matching.length !== 1) throw new Error("无法唯一定位用户指定的工作空间，请核对空间名称");
    const named = await this.spaceAsync(matching[0]!.id);
    if (requested && requested.id !== named.id) throw new Error("查找范围与用户指定的工作空间不一致");
    return named;
  }

  private async findTasks(source: string | undefined, query: string | undefined, requestedSpace: string | undefined,
    originalText: string | undefined, offerFollowUp = false) {
    const settings = this.agent.getAppSettings().dotsSettings;
    if (!dotsOperationEnabled(settings, "find_tasks")) throw new Error("Dots 设置已关闭「查找任务」");
    if (query && query.length > 500) throw new Error("任务标题查询最多 500 个字符");
    const identifier = query?.trim();
    const term = normalizeTaskTitle(identifier ?? "");
    const userText = source && !isDotsAutomaticInput(source) ? originalText : undefined;
    const core = this.coreReader;
    const spacesList = core ? await this.db.readSpaces() : undefined;
    const spacesById = spacesList ? new Map(spacesList.map(s => [s.id, s])) : undefined;
    const spaceId = (await this.findTaskSpaceAsync(requestedSpace, userText, spacesById))?.id;
    const linkedIds = source
      ? (core
        ? (await this.readActionData<Array<{ task_id: string }>>({ kind: "sourceLinks", sourceMessageId: source }, "findTasksLinks")).map(r => r.task_id)
        : this.fixture.prepare("SELECT DISTINCT task_id FROM dots_delegations WHERE source_message_id=?").pluck().all(source) as string[])
      : [];
    if (!term && !spaceId && !linkedIds.length) throw new Error("请提供任务标题、获准的工作空间或接续本轮已关联的事项");
    const linked = new Set(linkedIds);
    const allowedSpaces = this.preferences.spaceIds;
    const rows: Array<Pick<TaskDto, "id" | "title" | "updatedAt"> & { full?: TaskDto }> = core
      ? (await this.db.readNonTrashedTasks({ includeExpertBindings: false }))
          .filter(t => t.id !== DOTS_TASK_ID && !t.archived
            && (!spaceId || t.spaceId === spaceId)
            && (allowedSpaces === null || Boolean(t.spaceId && allowedSpaces.includes(t.spaceId)))
            && (Boolean(term || spaceId) || linked.has(t.id)))
          .map(t => ({ id: t.id, title: t.title, updatedAt: t.updatedAt, full: t }))
      : (this.fixture.prepare(`SELECT id,title,updated_at AS updatedAt FROM tasks
          WHERE id<>@dotsId AND archived=0
          AND (@spaceId IS NULL OR space_id=@spaceId)
          AND (@allowedSpaces IS NULL OR space_id IN (SELECT value FROM json_each(@allowedSpaces)))
          AND (@linkedOnly IS NULL OR id IN (SELECT value FROM json_each(@linkedOnly)))`)
          .all({ dotsId: DOTS_TASK_ID, spaceId: spaceId ?? null, allowedSpaces: allowedSpaces === null ? null : JSON.stringify(allowedSpaces),
            linkedOnly: term || spaceId ? null : JSON.stringify(linkedIds) }) as Pick<TaskDto, "id" | "title" | "updatedAt">[]);
    const ranked = rows.flatMap(row => {
      const title = normalizeTaskTitle(row.title);
      const byId = row.id === identifier;
      return byId || title.includes(term) ? [
        { ...row, byId, rank: byId ? 2 : Number(title === term), linked: Number(linked.has(row.id)) },
      ] : [];
    }).sort((a, b) => b.rank - a.rank || b.linked - a.linked || b.updatedAt - a.updatedAt
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const limit = 8;
    const tasks: Array<ReturnType<DotsActions["summary"]> & { spaceName?: string }> = [];
    for (const candidate of ranked) {
      const task = core ? (candidate.full ?? await this.db.readTask(candidate.id, { includeExpertBinding: false })) : this.db.getTask(candidate.id);
      if (!task || !(core ? await this.visibleOrdinaryTaskAsync(task, false, spacesById) : this.visibleOrdinaryTask(task)) || spaceId && task.spaceId !== spaceId) continue;
      if (tasks.length === limit) return { tasks, more: true };
      const sum = core ? await this.summaryAsync(task) : this.summary(task);
      const spaceName = task.spaceId ? (core ? spacesById?.get(task.spaceId)?.name : this.db.getSpace(task.spaceId)?.name) : undefined;
      tasks.push({ ...sum, spaceName });
      if (candidate.byId) break;
    }
    if (term && tasks.length === 1 && dotsOperationEnabled(settings, "task")) {
      const candidate = tasks[0]!;
      const inspection = await this.inspectTask({ targetTaskId: candidate.id, spaceId: candidate.spaceId ?? undefined }, offerFollowUp);
      const current = await this.taskAsync(candidate.id, candidate.spaceId ?? undefined);
      if (current.spaceId !== candidate.spaceId) throw new DotsIntentChanged("任务的工作空间已变化，请重新查找");
      const currentSettings = this.agent.getAppSettings().dotsSettings;
      if (!dotsOperationEnabled(currentSettings, "find_tasks")) throw new Error("Dots 设置已关闭「查找任务」");
      if (dotsOperationEnabled(currentSettings, "task")) return { tasks, more: false, inspection };
    }
    return { tasks, more: false };
  }

  private control(taskId: string) {
    if (this.pendingTargetControls.has(taskId)) {
      return this.pendingTargetControls.get(taskId) ?? undefined;
    }
    return this.fixture.prepare("SELECT state,operation_id FROM dots_target_controls WHERE task_id=?").get(taskId) as
      { state: "paused" | "stopped"; operation_id: string } | undefined;
  }

  private async controlAsync(taskId: string): Promise<{ state: "paused" | "stopped"; operation_id: string } | undefined> {
    if (!this.coreReader) return this.control(taskId);
    if (this.pendingTargetControls.has(taskId)) {
      return this.pendingTargetControls.get(taskId) ?? undefined;
    }
    return await this.readActionData<{ state: "paused" | "stopped"; operation_id: string } | null>({
      kind: "controlState", taskId,
    }, "controlState") ?? undefined;
  }

  private scheduleScope(source: string, taskId?: string, spaceId?: string) {
    if (!taskId && !spaceId) {
      const links = this.fixture.prepare("SELECT DISTINCT task_id FROM dots_delegations WHERE source_message_id=? LIMIT 2")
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

  async scheduleScopeAsync(source: string, taskId?: string, spaceId?: string) {
    if (!this.coreReader) return this.scheduleScope(source, taskId, spaceId);
    if (!taskId && !spaceId) {
      const links = await this.readActionData<Array<{ task_id: string }>>({ kind: "taskLinkCount", sourceMessageId: source }, "scheduleScope");
      if (links.length > 1) throw new Error("这条交办包含多个任务，请指定定时跟进的任务或空间");
      taskId = links[0]?.task_id;
    }
    if (taskId) {
      const task = await this.taskAsync(taskId, spaceId);
      if (await this.controlAsync(taskId)) throw new Error("事项已暂停或停止");
      return { taskId, spaceId: task.spaceId ?? undefined };
    }
    return spaceId ? { spaceId: (await this.spaceAsync(spaceId)).id } : undefined;
  }

  private assertScheduleSource(source?: string) {
    if (!source || !source.startsWith("cron-") || !isDotsAutomaticInput(source)) return;
    return this.agent.assertDotsScheduleInput(source);
  }

  private link(request: AgentPromptRequest, source: string, supersedes = false, deferred?: DeferredReservation) {
    // Snapshot the execution directory after its first resolution, before submitting to Durable.
    if (this.db.fixtureConnection) {
      const task = this.db.getTask(request.taskId);
      if (task && !task.cwd) this.agent.dotsFixtureActions().resolveTaskExecutionWorkspaceCwd(request.taskId);
    }
    return this.hooks.link(request.taskId, request.userMessageId, source, supersedes, request, deferred);
  }

  private assertAdmission(request: AgentPromptRequest) {
    if (!request.userMessageId.startsWith("dots-input-")) return;
    const delegation = this.fixture.prepare(`SELECT d.source_message_id, (${dotsDelegationScopeMatches}) AS same_scope,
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
      this.agent.dotsFixtureActions().matchesDotsInitialPrivateWorkspace(task.id, task.cwd) ? task.cwd : undefined;
    if (delegation?.same_scope === 0 && !initialCwd) throw new DotsIntentChanged("原任务或工作空间已变化，请核对后重新交办");
    if (this.agent.getConversationRuntimeSnapshot(request.taskId).interactions.some(row => row.status === "pending"))
      throw new DotsIntentChanged("原任务正在等待答复，请通过原问题继续");
    this.watches.validate(request);
    this.followups.validate(request);
    for (const ref of request.dotsMemoryRefs ?? []) {
      if (!this.agent.dotsFixtureActions().dotsMemoryReferenceCurrent(request.taskId, ref.id, ref.revision)) throw new DotsIntentChanged("记忆引用已更新、已停用或超出共享范围");
    }
    if (request.dotsGoalId) {
      const goals = this.agent.getConversationGoals();
      const goal = goals.getLive(request.taskId, request.dotsGoalId);
      const work = goal && goals.workService.getWork(goal.id);
      if (!work || (request.dotsGoalIntentRevision !== undefined && work.intentRevision !== request.dotsGoalIntentRevision))
        throw new DotsIntentChanged("原任务已不再关联指定 Goal，或原 Goal 要求已更新");
    }
    const control = this.control(request.taskId);
    if (control && control.operation_id !== request.userMessageId) throw new DotsIntentChanged("Dots 已暂停或停止此事项，请明确恢复后再派发");
    if (initialCwd) {
      if (this.requiresRustWrites) {
        void this.enqueueActionWrite({
          kind: "dotsDelegationUpdateCwd",
          seq: null,
          operationId: request.userMessageId,
          taskId: request.taskId,
          expectedStatus: "pending",
          expectedCwd: null,
          cwd: initialCwd,
          alsoObserve: null,
        }, "assertAdmissionCwd").catch(() => undefined);
      } else {
        this.fixture.prepare("UPDATE dots_delegations SET cwd=? WHERE operation_id=? AND task_id=? AND status='pending' AND cwd IS NULL")
          .run(initialCwd, request.userMessageId, request.taskId);
      }
    }
  }

  async assertAdmissionAsync(request: AgentPromptRequest): Promise<void> {
    if (!request.userMessageId.startsWith("dots-input-")) return;
    const reader = this.coreReader;
    if (!reader) { this.assertAdmission(request); return; }
    const scope = await this.readActionData<{ matches: boolean; source_message_id: string; assignment: unknown } | null>({
      kind: "scopeMatches", operationId: request.userMessageId, taskId: request.taskId,
    }, "assertAdmissionScope");
    await this.assertScheduleSource(scope?.source_message_id);
    for (const inputId of request.dotsForegroundInputs ?? []) await this.foreground.readState(inputId);
    if (request.dotsForegroundInputs && !dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "delegate"))
      throw new DotsIntentChanged("自动移交授权已撤销");
    const task = await this.taskAsync(request.taskId, request.spaceId);
    let initialCwd: string | undefined;
    if (scope && !scope.matches && task.cwd) {
      const replay = await this.readActionData<{ status: string; request_json: string | null } | null>({
        kind: "delegationReplay", operationId: request.userMessageId, taskId: request.taskId,
      }, "assertAdmissionFirstWorkspace");
      const reqSpaceId = replay?.request_json ? (JSON.parse(replay.request_json) as { spaceId?: string }).spaceId ?? null : null;
      const space = task.spaceId ? await this.db.readSpace(task.spaceId) : undefined;
      if (replay?.status === "pending" && !space?.path && (task.spaceId ?? null) === reqSpaceId
        && await this.agent.matchesDotsInitialPrivateWorkspaceAsync(task.id, task.cwd)) {
        initialCwd = task.cwd;
      }
    }
    if (scope && !scope.matches && !initialCwd) throw new DotsIntentChanged("原任务或工作空间已变化，请核对后重新交办");
    const snapshot = await this.agent.readConversationRuntimeSnapshot(request.taskId);
    if (!snapshot || snapshot.interactions.some(row => row.status === "pending"))
      throw new DotsIntentChanged("原任务正在等待答复，请通过原问题继续");
    await this.watches.validateForSubmit(request, this.preferences.spaceIds);
    await this.followups.validateInCore(request);
    for (const ref of request.dotsMemoryRefs ?? []) {
      if (!await this.agent.dotsMemoryReferenceCurrentAsync(request.taskId, ref.id, ref.revision))
        throw new DotsIntentChanged("记忆引用已更新、已停用或超出共享范围");
    }
    if (request.dotsGoalId) {
      const live = await this.agent.readLiveConversationGoalForTool(request.taskId, request.dotsGoalId);
      const goal = live?.goal;
      if (!goal || (request.dotsGoalIntentRevision !== undefined && live.versionGuard.expectedIntentRevision !== request.dotsGoalIntentRevision))
        throw new DotsIntentChanged("原任务已不再关联指定 Goal，或原 Goal 要求已更新");
    }
    const control = await this.controlAsync(request.taskId);
    if (control && control.operation_id !== request.userMessageId)
      throw new DotsIntentChanged("Dots 已暂停或停止此事项，请明确恢复后再派发");
    if (initialCwd) {
      void this.enqueueActionWrite({
        kind: "dotsDelegationUpdateCwd",
        seq: null,
        operationId: request.userMessageId,
        taskId: request.taskId,
        expectedStatus: "pending",
        expectedCwd: null,
        cwd: initialCwd,
        alsoObserve: null,
      }, "assertAdmissionCwd").catch(() => undefined);
    }
  }

  async assertAdmissionForSubmit(request: AgentPromptRequest): Promise<void> {
    if (!request.dotsFileWatch) {
      await this.assertAdmissionAsync(request);
      return;
    }
    if (this.db.fixtureConnection) {
      this.assertAdmission(request);
      return;
    }
    await this.watches.validateForSubmit(request, this.preferences.spaceIds);
    const core = this.db.runtimeAuditReader;
    if (!core) throw new DotsIntentChanged("文件订阅需要 Core 确认原交办");
    for await (const delegation of core.readActiveDotsDelegations(request.taskId)) {
      if (delegation.id !== request.userMessageId) continue;
      const current = await core.dotsRecoveryCurrent(request.taskId, request.userMessageId, {
        sequence: delegation.sequence, spaceIds: this.preferences.spaceIds ? [...this.preferences.spaceIds] : null,
        allowAutomatic: this.preferences.followupMode === "continue",
      });
      if (!current) break;
      const [snapshot] = await Promise.all([
        this.agent.readConversationRuntimeSnapshot(request.taskId), this.followups.validateInCore(request),
      ]);
      if (!snapshot || snapshot.interactions.some(row => row.status === "pending"))
        throw new DotsIntentChanged("原任务正在等待答复，请通过原问题继续");
      return;
    }
    throw new DotsIntentChanged("文件订阅的原交办或授权已变化");
  }

  async accepted(request: Pick<AgentPromptRequest,"taskId"|"userMessageId">, submissionId: number) {
    if (!request.userMessageId.startsWith("dots-input-")) return;
    await this.deferred.acceptConfirmed(request.userMessageId, request.taskId, submissionId);
    const control = await this.controlAsync(request.taskId);
    if (!control || control.operation_id !== request.userMessageId) return;
    const version = await this.agent.dotsInputVersion(request.taskId);
    if (this.requiresRustWrites) {
      const resumeWatches = JSON.parse(version)[1] === submissionId;
      const now = Date.now();
      const scheduleOps = resumeWatches
        ? (await this.agent.dotsScheduleIdsAsync(false, { taskId: request.taskId })).map(jobId => ({
            action: "holdRelease",
            jobId,
            holder: "task:" + request.taskId,
            now,
          }))
        : [];
      const res = await this.enqueueActionWrite({
        kind: "dotsActionTargetControl",
        mode: "deleteByOp",
        taskId: request.taskId,
        operationId: request.userMessageId,
        expectedOperationId: null,
        state: null,
        watchesAction: control.state === "paused" ? (resumeWatches ? "resume" : "stop") : null,
        watchesInputVersion: resumeWatches ? version : null,
        scheduleOps,
        receiptId: null,
        receiptOutcome: null,
      }, "accepted") as { changes?: number } | undefined;
      if (res?.changes && control.state === "paused") {
        this.pendingTargetControls.set(request.taskId, null);
        if (resumeWatches) await this.releaseTaskHoldsAsync(request.taskId, version);
        else await this.watches.controlTargetAsync(request.taskId, "stop");
      } else if (res?.changes) {
        this.pendingTargetControls.set(request.taskId, null);
      }
      return;
    }
    this.fixture.transaction(() => {
      const changed = this.fixture.prepare("DELETE FROM dots_target_controls WHERE task_id=? AND operation_id=?").run(request.taskId, request.userMessageId);
      if (changed.changes && control.state === "paused") {
        if (JSON.parse(version)[1] === submissionId) this.releaseTaskHolds(request.taskId, version);
        else this.watches.controlTarget(request.taskId, "stop");
      }
    })();
  }

  private releaseTaskHolds(taskId: string, version: string) {
    this.watches.resumeTarget(taskId, version);
    const fixtureAgent = this.agent.dotsFixtureActions();
    for (const id of fixtureAgent.dotsScheduleIds(false, { taskId }))
      fixtureAgent.holdDotsSchedule(id, "task:" + taskId, false);
  }

  private async releaseTaskHoldsAsync(taskId: string, version: string) {
    if (!this.coreReader) { this.releaseTaskHolds(taskId, version); return; }
    await this.watches.resumeTargetAsync(taskId, version);
    for (const id of await this.agent.dotsScheduleIdsAsync(false, { taskId }))
      await this.agent.holdDotsScheduleAsync(id, "task:" + taskId, false);
  }

  private async resumeFinishedTurn(task: TaskDto, resumeId: string, previousId?: string, checkCurrent?: () => Promise<void>) {
    const core = this.coreReader;
    const saved = this.pendingControlReceipts.get(resumeId)?.targetTaskId === task.id
      ? this.pendingControlReceipts.get(resumeId)!.outcome
      : core
        ? (await this.readActionData<{ target_task_id: string; outcome: string } | null>({
            kind: "controlReceipt", operationId: resumeId, targetTaskId: task.id,
          }, "resumeFinishedTurnReceipt"))?.outcome
        : (this.fixture.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=? AND target_task_id=?")
            .pluck().get(resumeId, task.id) as string | undefined);
    if (saved) previousId = saved;
    if (!previousId) return;
    const control = await this.controlAsync(task.id);
    if (!saved && control?.state !== "paused") return;
    const receipt = (await this.agent.findSubmission(task.id, previousId))?.receipt;
    if (saved) return { ...(core ? await this.summaryAsync(task) : this.summary(task)), resumed: true, receipt };
    const result = await this.agent.dotsSubmission(task.id, previousId);
    if (!receipt || result?.status !== "completed" || !readDotsWorkerOutcome(result.text)) return;
    const version = await this.agent.dotsInputVersion(task.id);
    if (JSON.parse(version)[1] !== receipt.submissionId)
      throw new DotsIntentChanged("原普通任务已收到更新的要求，不能重新派发先前已完成的交办");
    if (checkCurrent) await checkCurrent();
    if (this.requiresRustWrites) {
      const existingReceipt = this.pendingControlReceipts.get(resumeId);
      const dbReceipt = existingReceipt?.targetTaskId === task.id && existingReceipt.outcome === previousId
        ? true
        : core
          ? (await this.readActionData<{ outcome: string } | null>({
              kind: "controlReceipt", operationId: resumeId, targetTaskId: task.id,
            }, "resumeFinishedTurnCheck"))?.outcome === previousId
          : Boolean(this.fixture.prepare("SELECT 1 FROM dots_control_receipts WHERE operation_id=? AND target_task_id=? AND outcome=?").get(resumeId, task.id, previousId));
      if (!dbReceipt) {
        const latestPlan = core ? await this.followups.readLatestPlan(task.id) : this.followups.latestPlan(task.id);
        if (latestPlan?.request.userMessageId !== previousId || (await this.controlAsync(task.id))?.operation_id !== control?.operation_id)
          throw new DotsIntentChanged("恢复期间事项已变化，请查询原任务");
        const now = Date.now();
        const scheduleOps = (await this.agent.dotsScheduleIdsAsync(false, { taskId: task.id })).map(jobId => ({
          action: "holdRelease",
          jobId,
          holder: "task:" + task.id,
          now,
        }));
        await this.enqueueActionWrite({
          kind: "dotsActionTargetControl",
          mode: "resume",
          taskId: task.id,
          operationId: null,
          expectedOperationId: control?.operation_id ?? null,
          state: null,
          watchesAction: "resume",
          watchesInputVersion: version,
          scheduleOps,
          receiptId: resumeId,
          receiptOutcome: previousId,
        }, "resumeFinishedTurn");
        this.pendingTargetControls.set(task.id, null);
        this.pendingControlReceipts.set(resumeId, { targetTaskId: task.id, outcome: previousId });
        await this.releaseTaskHoldsAsync(task.id, version);
      }
      this.hooks.changed?.();
      return { ...(core ? await this.summaryAsync(task) : this.summary(task)), resumed: true, receipt };
    }
    this.fixture.transaction(() => {
      if (this.fixture.prepare("SELECT 1 FROM dots_control_receipts WHERE operation_id=? AND target_task_id=? AND outcome=?").get(resumeId, task.id, previousId)) return;
      if (this.followups.latestPlan(task.id)?.request.userMessageId !== previousId || this.control(task.id)?.operation_id !== control?.operation_id)
        throw new DotsIntentChanged("恢复期间事项已变化，请查询原任务");
      this.fixture.prepare("DELETE FROM dots_target_controls WHERE task_id=?").run(task.id);
      this.releaseTaskHolds(task.id, version);
      this.fixture.prepare("INSERT INTO dots_control_receipts VALUES(?,?,?)").run(resumeId, task.id, previousId);
    })();
    // The original completion event can now continue or deliver against its original plan.
    this.hooks.changed?.();
    return { ...this.summary(task), resumed: true, receipt };
  }

  private latestOperation(taskId: string): string | null {
    return (this.fixture.prepare("SELECT operation_id FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
      .pluck().get(taskId) as string | undefined) ?? null;
  }

  private async latestOperationAsync(taskId: string): Promise<string | null> {
    if (!this.coreReader) return this.latestOperation(taskId);
    const meta = await this.readActionData<{ operation_id: string } | null>({ kind: "latestDelegationMeta", taskId }, "latestOperation");
    return meta?.operation_id ?? null;
  }

  private isRetryApprovalQuestion(reply: DotsAssistantReply): boolean {
    if (reply.kind !== "question") return false;
    if (reply.retryApproval) return true;
    // Previously delivered failure questions have only the text and the outbox receipt.
    return /(?:^|\n\n)原任务(?:执行失败|没有接收本次执行)/u.test(reply.text)
      && Object.values(dotsRetryQuestions).some(question => reply.text.endsWith("\n\n" + question))
      && Boolean(this.fixture.prepare(`SELECT 1 FROM dots_reply_events
        WHERE event_key=? AND operation_id=? AND task_id=? AND status='failed' AND settled=1
          AND json_extract(snapshot,'$.delivered')='question'`).get(reply.deliveryKey, reply.operationId, reply.taskId));
  }

  async isRetryApprovalQuestionAsync(reply: DotsAssistantReply): Promise<boolean> {
    if (reply.kind !== "question") return false;
    if (reply.retryApproval) return true;
    if (!this.coreReader) return this.isRetryApprovalQuestion(reply);
    if (!/(?:^|\n\n)原任务(?:执行失败|没有接收本次执行)/u.test(reply.text)
      || !Object.values(dotsRetryQuestions).some(question => reply.text.endsWith("\n\n" + question))) {
      return false;
    }
    const receipt = await this.readActionData<{ kind: string | null } | null>({
      kind: "terminalDeliveryReceipt",
      taskId: reply.taskId,
      operationId: reply.operationId,
      status: "failed",
    }, "isRetryApprovalQuestion");
    return receipt?.kind === "question";
  }

  private requiresResumeInstruction(input: DotsActionInput): boolean {
    if (input.action === "resume") return true;
    if (input.action !== "delegate" || !input.targetTaskId) return false;
    const task = this.task(input.targetTaskId, input.spaceId);
    const status = this.fixture.prepare("SELECT status FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
      .pluck().get(task.id);
    return task.status === "stopped" || status === "failed" || Boolean(this.control(task.id));
  }

  async requiresResumeInstructionAsync(input: DotsActionInput): Promise<boolean> {
    if (!this.coreReader) return this.requiresResumeInstruction(input);
    if (input.action === "resume") return true;
    if (input.action !== "delegate" || !input.targetTaskId) return false;
    const task = await this.taskAsync(input.targetTaskId, input.spaceId);
    const latest = await this.readActionData<{ status: string } | null>({ kind: "latestDelegationMeta", taskId: task.id }, "requiresResume");
    return task.status === "stopped" || latest?.status === "failed" || Boolean(await this.controlAsync(task.id));
  }

  private continuationTarget(source: string, taskId: string, originalText?: string, quote?: string) {
    const contKey = `${source}\0${taskId}`;
    const pendingCont = this.pendingContinuationTargets.get(contKey);
    const exists = Boolean(pendingCont) || Boolean(this.fixture.prepare("SELECT 1 FROM dots_continuation_targets WHERE source=? AND task_id=?").get(source, taskId));
    if (!exists)
      this.assertSeparateContinuation(source, originalText, quote, taskId);
    if (this.requiresRustWrites) {
      const priorOp = pendingCont ? pendingCont.priorOperationId : this.latestOperation(taskId);
      const nextQuote = pendingCont?.assignmentQuote ?? (quote ?? null);
      if (!pendingCont) {
        const dbExisting = this.fixture.prepare("SELECT prior_operation_id, assignment_quote FROM dots_continuation_targets WHERE source=? AND task_id=?")
          .get(source, taskId) as { prior_operation_id: string | null; assignment_quote: string | null } | undefined;
        const resolved = dbExisting
          ? { priorOperationId: dbExisting.prior_operation_id, assignmentQuote: dbExisting.assignment_quote ?? (quote ?? null) }
          : { priorOperationId: priorOp, assignmentQuote: quote ?? null };
        this.pendingContinuationTargets.set(contKey, resolved);
        void this.enqueueActionWrite({
          kind: "dotsActionContinuationTarget",
          source,
          taskId,
          priorOperationId: resolved.priorOperationId,
          assignmentQuote: quote ?? null,
        }, "continuationTarget").catch(() => undefined);
        return resolved.priorOperationId;
      }
      if (!pendingCont.assignmentQuote && nextQuote) {
        this.pendingContinuationTargets.set(contKey, { priorOperationId: pendingCont.priorOperationId, assignmentQuote: nextQuote });
      }
      void this.enqueueActionWrite({
        kind: "dotsActionContinuationTarget",
        source,
        taskId,
        priorOperationId: priorOp,
        assignmentQuote: quote ?? null,
      }, "continuationTarget").catch(() => undefined);
      return pendingCont.priorOperationId;
    }
    this.fixture.prepare(`INSERT INTO dots_continuation_targets VALUES(?,?,?,?)
      ON CONFLICT(source,task_id) DO UPDATE SET assignment_quote=COALESCE(assignment_quote,excluded.assignment_quote)`)
      .run(source, taskId, this.latestOperation(taskId), quote ?? null);
    return this.fixture.prepare("SELECT prior_operation_id FROM dots_continuation_targets WHERE source=? AND task_id=?")
      .pluck().get(source, taskId) as string | null;
  }

  private async continuationTargetAsync(source: string, taskId: string, originalText?: string, quote?: string): Promise<string | null> {
    if (!this.coreReader) return this.continuationTarget(source, taskId, originalText, quote);
    const contKey = `${source}\0${taskId}`;
    const pendingCont = this.pendingContinuationTargets.get(contKey);
    const dbExisting = pendingCont
      ? undefined
      : await this.readActionData<{ prior_operation_id: string | null; assignment_quote: string | null } | null>({
          kind: "continuationTarget", source, taskId,
        }, "continuationTarget");
    const exists = Boolean(pendingCont) || Boolean(dbExisting);
    if (!exists) await this.assertSeparateContinuationAsync(source, originalText, quote, taskId);
    const priorOp = pendingCont ? pendingCont.priorOperationId : await this.latestOperationAsync(taskId);
    const nextQuote = pendingCont?.assignmentQuote ?? (quote ?? null);
    if (!pendingCont) {
      const resolved = dbExisting
        ? { priorOperationId: dbExisting.prior_operation_id, assignmentQuote: dbExisting.assignment_quote ?? (quote ?? null) }
        : { priorOperationId: priorOp, assignmentQuote: quote ?? null };
      this.pendingContinuationTargets.set(contKey, resolved);
      void this.enqueueActionWrite({
        kind: "dotsActionContinuationTarget",
        source,
        taskId,
        priorOperationId: resolved.priorOperationId,
        assignmentQuote: quote ?? null,
      }, "continuationTarget").catch(() => undefined);
      return resolved.priorOperationId;
    }
    if (!pendingCont.assignmentQuote && nextQuote) {
      this.pendingContinuationTargets.set(contKey, { priorOperationId: pendingCont.priorOperationId, assignmentQuote: nextQuote });
    }
    void this.enqueueActionWrite({
      kind: "dotsActionContinuationTarget",
      source,
      taskId,
      priorOperationId: priorOp,
      assignmentQuote: quote ?? null,
    }, "continuationTarget").catch(() => undefined);
    return pendingCont.priorOperationId;
  }

  private assertSeparateContinuation(source: string, originalText?: string, assignment?: string, targetTaskId?: string) {
    const dbRows = this.fixture.prepare("SELECT task_id, assignment_quote FROM dots_continuation_targets WHERE source=? AND task_id IS NOT ?")
      .all(source, targetTaskId ?? null) as Array<{ task_id: string; assignment_quote: string | null }>;
    const quotesByTask = new Map(dbRows.map(row => [row.task_id, row.assignment_quote]));
    const prefix = `${source}\0`;
    for (const [key, val] of this.pendingContinuationTargets) {
      if (!key.startsWith(prefix)) continue;
      const tid = key.slice(prefix.length);
      if (tid !== targetTaskId) quotesByTask.set(tid, val.assignmentQuote);
    }
    const selected = [...quotesByTask.values()];
    if (selected.some(quote => !quote || !assignment || !originalText || !this.separateAssignments(originalText, quote, assignment)))
      throw new DotsIntentChanged("本轮已经选定原任务。另行交办时，需要引用本条消息里独立事项的原话");
  }

  private async assertSeparateContinuationAsync(source: string, originalText?: string, assignment?: string, targetTaskId?: string) {
    if (!this.coreReader) { this.assertSeparateContinuation(source, originalText, assignment, targetTaskId); return; }
    const dbRows = await this.readActionData<Array<{ task_id: string; assignment_quote: string | null }>>({
      kind: "otherContinuationTargets", source, excludingTaskId: targetTaskId ?? null,
    }, "assertSeparateContinuation");
    const quotesByTask = new Map(dbRows.map(row => [row.task_id, row.assignment_quote]));
    const prefix = `${source}\0`;
    for (const [key, val] of this.pendingContinuationTargets) {
      if (!key.startsWith(prefix)) continue;
      const tid = key.slice(prefix.length);
      if (tid !== targetTaskId) quotesByTask.set(tid, val.assignmentQuote);
    }
    const selected = [...quotesByTask.values()];
    if (selected.some(quote => !quote || !assignment || !originalText || !this.separateAssignments(originalText, quote, assignment)))
      throw new DotsIntentChanged("本轮已经选定原任务。另行交办时，需要引用本条消息里独立事项的原话");
  }

  private assertContinuationScope(task: TaskDto, operationId: string) {
    const scope = this.fixture.prepare(`SELECT (${dotsDelegationScopeMatches}) AS matches,
      (t.space_id IS d.space_id AND d.cwd IS NULL AND d.space_path IS NULL AND s.path IS NULL) AS private_workspace
      FROM dots_delegations d JOIN tasks t ON t.id=d.task_id LEFT JOIN spaces s ON s.id=t.space_id
      WHERE d.operation_id=? AND d.task_id=?`).get(operationId, task.id) as {matches: number; private_workspace: number} | undefined;
    if (scope?.matches || (scope?.private_workspace && task.cwd && this.agent.dotsFixtureActions().matchesDotsInitialPrivateWorkspace(task.id, task.cwd))) return;
    throw new DotsIntentChanged("原交办的工作空间已变化，请核对执行目录后重新交办");
  }

  private async assertContinuationScopeAsync(task: TaskDto, operationId: string) {
    if (!this.coreReader) { this.assertContinuationScope(task, operationId); return; }
    const scope = await this.readActionData<{ matches: boolean; source_message_id: string; assignment: unknown } | null>({
      kind: "scopeMatches", operationId, taskId: task.id,
    }, "assertContinuationScope");
    if (scope?.matches) return;
    if (task.cwd && await this.agent.matchesDotsInitialPrivateWorkspaceAsync(task.id, task.cwd)) {
      const replay = await this.readActionData<{ request_json: string | null } | null>({
        kind: "delegationReplay", operationId, taskId: task.id,
      }, "assertContinuationPrivate");
      const reqSpaceId = replay?.request_json ? (JSON.parse(replay.request_json) as { spaceId?: string }).spaceId ?? null : null;
      const space = task.spaceId ? await this.db.readSpace(task.spaceId) : undefined;
      if (!space?.path && (task.spaceId ?? null) === reqSpaceId) return;
    }
    throw new DotsIntentChanged("原交办的工作空间已变化，请核对执行目录后重新交办");
  }

  private async delegationAdmission(task: TaskDto, operationId: string, result?: Awaited<ReturnType<Agent["prompt"]>>, goalId?: string) {
    if (result?.error || result?.cancelled) {
      const reason = result.error?.message ?? "执行已取消";
      this.hooks.failed?.(task.id, operationId, reason);
      throw new Error(reason);
    }
    this.hooks.changed?.();
    if (!result?.receipt) return { operationId, taskId: task.id, admission: "pending" as const,
      message: "普通任务的持久受理尚未确认。继续核对同一操作后才能报告交办成功。" };
    await this.deferred.acceptConfirmed(operationId, task.id, result.receipt.submissionId);
    const sum = this.coreReader ? await this.summaryAsync(task) : this.summary(task);
    return { ...sum, operationId, goalId, queued: result.queued, receipt: result.receipt };
  }

  private delegationResult(row: DotsDelegation) {
    if (row.dependencyWait) return { status: "waiting_dependency" as const, text: row.text };
    const outcome = readDotsWorkerOutcome(row.text);
    const terminal = row.status === "completed" || row.status === "failed";
    const receipt = terminal ? this.fixture.prepare(`SELECT json_extract(snapshot,'$.delivered') AS kind,
      json_extract(snapshot,'$.summary') AS summary FROM dots_reply_events
      WHERE operation_id=? AND task_id=? AND status=? AND settled=1 AND json_valid(snapshot)
      ORDER BY rowid DESC LIMIT 1`).get(row.id, row.taskId, row.status) as { kind: string; summary?: string | null } | undefined : undefined;
    if (receipt?.kind === "conclusion") {
      const accepted = row.goalId ? dotsGoalConclusion(this.fixture, row.taskId, row.id) : undefined;
      if (accepted || !row.goalId && row.status === "completed")
        return { status: "completed" as const, text: accepted?.text ?? (outcome ? dotsDeliveryText(outcome) : row.text),
          artifacts: accepted?.completion?.artifacts };
    }
    if (row.status !== "completed") return { status: row.status, text: receipt?.summary ?? outcome?.result ?? row.text };
    if (receipt?.kind === "question") return { status: "blocked" as const, text: receipt.summary ?? "交付尚缺条件，待用户回应。" };
    if (receipt?.kind === "progress" || outcome?.dotsState === "progress")
      return { status: "progress" as const, text: receipt?.summary ?? (outcome?.dotsState === "progress" ? outcome.result : "本次交办尚未完成。") };
    return { status: "awaiting_outcome" as const, text: "交付尚未确认。" };
  }

  private async delegationResultAsync(row: DotsDelegation) {
    if (!this.coreReader) return this.delegationResult(row);
    if (row.dependencyWait) return { status: "waiting_dependency" as const, text: row.text };
    const outcome = readDotsWorkerOutcome(row.text);
    const terminal = row.status === "completed" || row.status === "failed";
    const receipt = terminal
      ? await this.readActionData<{ kind: string | null; summary?: string | null } | null>({
          kind: "terminalDeliveryReceipt", taskId: row.taskId, operationId: row.id, status: row.status,
        }, "delegationResultReceipt") ?? undefined
      : undefined;
    if (receipt?.kind === "conclusion") {
      const accepted = row.goalId
        ? await this.coreReader.readDotsFollowupData<{ text: string; completion?: { artifacts?: DotsDelegation["artifacts"] } } | null>({
            kind: "conclusion", taskId: row.taskId, operationId: row.id,
          }) ?? undefined
        : undefined;
      if (accepted || !row.goalId && row.status === "completed")
        return { status: "completed" as const, text: accepted?.text ?? (outcome ? dotsDeliveryText(outcome) : row.text),
          artifacts: accepted?.completion?.artifacts };
    }
    if (row.status !== "completed") return { status: row.status, text: receipt?.summary ?? outcome?.result ?? row.text };
    if (receipt?.kind === "question") return { status: "blocked" as const, text: receipt.summary ?? "交付尚缺条件，待用户回应。" };
    if (receipt?.kind === "progress" || outcome?.dotsState === "progress")
      return { status: "progress" as const, text: receipt?.summary ?? (outcome?.dotsState === "progress" ? outcome.result : "本次交办尚未完成。") };
    return { status: "awaiting_outcome" as const, text: "交付尚未确认。" };
  }

  /**
   * 委派列表在 Core 模式下是异步读（`DotsDelegations.listAsync` 走 Core）。
   * 同步的 `list()` 只在 SQLite 夹具下成立，直接调到会抛「仅用于夹具」。
   */
  private async listRows(): Promise<DotsDelegation[]> {
    return (await this.hooks.list?.()) ?? [];
  }

  private async deliveries(task: TaskDto) {
    return (await this.listRows()).filter(item => item.taskId === task.id).sort((a,b) => b.updatedAt - a.updatedAt).slice(0, 5)
      .map(item => {
        const result = this.delegationResult(item);
        return { operationId: item.id, goalId: item.goalId, status: result.status, interactionId: item.interactionId,
          ...this.delegationExcerpt(task.id, item.id, result.text, 900), artifacts: (result.artifacts ?? item.artifacts).slice(0, 10),
          updatedAt: item.updatedAt, activity: item.activity, dependencyWait: item.dependencyWait };
      });
  }

  private async deliveriesAsync(task: TaskDto) {
    if (!this.coreReader) return await this.deliveries(task);
    const items = (await this.listRows()).filter(item => item.taskId === task.id).sort((a,b) => b.updatedAt - a.updatedAt).slice(0, 5);
    return Promise.all(items.map(async item => {
      const result = await this.delegationResultAsync(item);
      return { operationId: item.id, goalId: item.goalId, status: result.status, interactionId: item.interactionId,
        ...this.delegationExcerpt(task.id, item.id, result.text, 900), artifacts: (result.artifacts ?? item.artifacts).slice(0, 10),
        updatedAt: item.updatedAt, activity: item.activity, dependencyWait: item.dependencyWait };
    }));
  }

  private delegationExcerpt(taskId: string, operationId: string, text: string, limit: number, query = "") {
    const start = query ? Math.max(0, text.toLowerCase().indexOf(query) - 150) : 0;
    const excerpt = dotsResultExcerpt(text, limit, start);
    return { ...excerpt, ...(excerpt.textTruncated && { readTextCall: dotsTextCall(taskId, { operationId }, text) }) };
  }

  private summary(task: TaskDto) {
    const running = this.agent.isTaskBusy(task.id);
    const latest = this.fixture.prepare(`SELECT d.status,EXISTS(SELECT 1 FROM dots_dependency_waits w
      JOIN dots_reply_events e ON e.operation_id=w.operation_id AND e.status='blocked' AND e.settled=0
      WHERE w.operation_id=d.operation_id) AS dependency FROM dots_delegations d WHERE d.task_id=? ORDER BY d.seq DESC LIMIT 1`)
      .get(task.id) as { status: string; dependency: number } | undefined;
    const status = latest?.status === "blocked" ? latest.dependency ? "waiting_dependency" : "waiting_input" : running ? "in_progress" : task.status;
    return { id: task.id, title: task.title, link: taskLink(task), spaceId: task.spaceId, status, dotsState: this.control(task.id)?.state,
      running, updatedAt: task.updatedAt };
  }

  private async summaryAsync(task: TaskDto) {
    if (!this.coreReader) return this.summary(task);
    const running = this.agent.isTaskBusy(task.id);
    const [latest, ctrl] = await Promise.all([
      // Core answers {latest:{status,has_wait},answered}; has_wait matches the active-list
      // reconciliation in dots_delegation_data::active.
      this.readActionData<{ latest: { status: string; has_wait: boolean } | null }>(
        { kind: "latestStatusCheck", taskId: task.id }, "summaryStatus"),
      this.controlAsync(task.id),
    ]);
    const status = latest.latest?.status === "blocked" ? latest.latest.has_wait ? "waiting_dependency" : "waiting_input"
      : running ? "in_progress" : task.status;
    return { id: task.id, title: task.title, link: taskLink(task), spaceId: task.spaceId, status, dotsState: ctrl?.state,
      running, updatedAt: task.updatedAt };
  }

  private async recordAnswer(task: TaskDto, sourceId: string, operationId: string, question: ConversationInteractionDto,
    answer: ReturnType<typeof userAnswer>) {
    const core = this.coreReader;
    const key = dotsRequestDigest(sourceId, JSON.stringify(["answer", task.id, operationId, question.id]));
    const inputKey = dotsRequestDigest(sourceId, JSON.stringify(["dots-answer-input", task.id, sourceId]));
    if (this.requiresRustWrites) {
      if (await this.controlAsync(task.id)) throw new Error("原任务已暂停或问题已经结束");
      const alreadyAnswered = this.pendingControlReceipts.get(key)?.outcome === "answered"
        || (core
          ? (await this.readActionData<{ outcome: string } | null>({ kind: "controlReceipt", operationId: key }, "recordAnswerReceipt"))?.outcome === "answered"
          : Boolean(this.fixture.prepare("SELECT 1 FROM dots_control_receipts WHERE operation_id=? AND outcome='answered'").get(key)));
      if (!alreadyAnswered) {
        const reply = await this.agent.respondConversationInteraction(question.id, answer);
        if (!reply.ok) throw new Error(reply.message);
        this.pendingControlReceipts.set(key, { targetTaskId: task.id, outcome: "answered" });
      }
      this.pendingControlReceipts.set(inputKey, { targetTaskId: task.id, outcome: "answered" });
      void this.enqueueActionWrite({ kind: "dotsActionRecordAnswer", key, inputKey, taskId: task.id }, "recordAnswer")
        .catch(() => undefined);
    } else {
      // Answering now goes through Core even on the fixture path, so the interaction settle cannot sit
      // inside the local transaction; only the receipt bookkeeping does.
      if (this.control(task.id)) throw new Error("原任务已暂停或问题已经结束");
      if (!this.fixture.prepare("SELECT 1 FROM dots_control_receipts WHERE operation_id=? AND outcome='answered'").get(key)) {
        const reply = await this.agent.respondConversationInteraction(question.id, answer);
        if (!reply.ok) throw new Error(reply.message);
      }
      this.fixture.transaction(() => {
        this.fixture.prepare("INSERT OR IGNORE INTO dots_control_receipts VALUES(?,?,'answered')").run(key, task.id);
        this.fixture.prepare("INSERT OR IGNORE INTO dots_control_receipts VALUES(?,?,'answered')").run(inputKey, task.id);
      })();
    }
    this.hooks.changed?.();
    const sum = core ? await this.summaryAsync(task) : this.summary(task);
    return { ...sum, operationId, interactionId: question.id, answered: true };
  }

  goalAccepted(request: AgentPromptRequest, origin: GoalContinuationOrigin) {
    return this.followups.goalAccepted(request, origin);
  }

  requestedFilename(taskId: string, operationId: string) {
    return this.followups.readRequestedFilename(taskId, operationId);
  }

  recoveryToolScope(taskId: string, operationId: string) {
    return this.followups.recoveryToolScope(taskId, operationId);
  }

  readRecoveryToolScope(taskId: string, operationId: string) {
    return this.followups.readRecoveryToolScope(taskId, operationId);
  }

  completionRequirements(taskId: string, operationId: string) {
    return this.followups.completionRequirements(taskId, operationId);
  }

  readCompletionRequirements(taskId: string, operationId: string) {
    return this.followups.readCompletionRequirements(taskId, operationId);
  }

  captureCommitBase(taskId: string, operationId: string, readStart: Parameters<DotsFollowup["captureCommitBase"]>[2]) {
    return this.followups.captureCommitBase(taskId, operationId, readStart);
  }

  recoveryCommitStart(taskId: string, operationId: string) {
    return this.followups.recoveryCommitStart(taskId, operationId);
  }

  readRecoveryCommitStart(taskId: string, operationId: string) {
    return this.followups.readRecoveryCommitStart(taskId, operationId);
  }

  async followup(row: DotsDelegation, original?: AgentPromptRequest) {
    if (!await this.readAllowsCoreResult(row.taskId)) return {kind:"deferred"} as const;
    const decision = await this.followups.handle(row, original);
    if (!await this.readAllowsCoreResult(row.taskId)) return {kind:"deferred"} as const;
    if (decision.kind === "deferred" && decision.text && this.preferences.followupMode === "notify")
      this.hooks.progressNotice?.({operationId:row.id,taskId:row.taskId,text:decision.text});
    if (decision.kind === "progress" && !this.allowsReply("progress")) return {kind:"quiet"} as const;
    return decision;
  }

  private async inForegroundReadOrder<T>(inputId: string, read: () => Promise<T>) {
    const predecessor = this.foregroundReaders.get(inputId);
    let release!: () => void;
    const pending = new Promise<void>(done => { release = done; });
    this.foregroundReaders.set(inputId, pending);
    try {
      await predecessor;
      return await read();
    } finally {
      release();
      if (this.foregroundReaders.get(inputId) === pending) this.foregroundReaders.delete(inputId);
    }
  }

  private async waitingForSuppliedFileAsync(input: DotsActionInput, latest: ForegroundInput, conversation: number) {
    const { spaceId, path } = input;
    if (input.action !== "read_file" || input.allowHandoff !== true || !spaceId || !path ||
        isDotsAutomaticInput(latest.id) || !latest.text.includes(path) ||
        !latest.text.includes((await this.spaceAsync(spaceId)).name) ||
        !/(?:已(?:经)?|刚(?:刚)?|重新)\s*(?:补[齐上到好传交]|上传|放[进到入好])|(?:补[齐上好]|上传|放好)了/u.test(latest.text) ||
        !/(?:接着|继续|接续|续办)/u.test(latest.text) ||
        /(?:不要|别|不必|无需)(?:再)?(?:委派|继续|接着|续办)|(?:只|仅)(?:在|用)(?:这个|当前|本)对话/u.test(latest.text)) return;
    if (!this.coreReader) {
      const matches = this.fixture.prepare(
        "SELECT d.task_id AS taskId,d.operation_id AS operationId FROM dots_delegations d " +
        "JOIN dots_reply_origins o ON o.source=d.source_message_id WHERE o.conversation=? AND o.entry<? " +
        "AND d.space_id=? AND d.status='blocked' AND d.interaction_id IS NULL AND instr(d.text,?)>0 " +
        "AND NOT EXISTS(SELECT 1 FROM dots_delegations n WHERE n.task_id=d.task_id AND n.seq>d.seq) " +
        "AND NOT EXISTS(SELECT 1 FROM dots_target_controls c WHERE c.task_id=d.task_id) LIMIT 2",
      ).all(conversation, latest.entryId, spaceId, path) as { taskId: string; operationId: string }[];
      if (matches.length === 1) return matches[0];
      return;
    }
    const items = (await this.listRows()).filter(row => row.status === "blocked" && !row.interactionId && row.text.includes(path));
    const candidates: { taskId: string; operationId: string }[] = [];
    for (const row of items) {
      const [task, latestOp, ctrl] = await Promise.all([
        this.db.readTask(row.taskId, { includeExpertBinding: false }),
        this.latestOperationAsync(row.taskId),
        this.controlAsync(row.taskId),
      ]);
      const origin = this.replyOrigins.get(row.sourceMessageId);
      if (task?.spaceId !== spaceId || latestOp !== row.id || ctrl || !origin || origin.conversationId !== conversation || origin.entryId >= latest.entryId) continue;
      candidates.push({ taskId: row.taskId, operationId: row.id });
      if (candidates.length > 1) return;
    }
    if (candidates.length === 1) return candidates[0];
  }

  async executeForegroundRead(input: DotsActionInput, inputs: readonly ForegroundInput[], originConversation: number,
    call: string, mayDelegate: () => boolean, mayRead: () => boolean, fresh: () => Promise<void>) {
    const root = inputs[0];
    const latest = inputs.at(-1);
    if (!root || !latest) throw new DotsForegroundUnavailable("无法确认本轮原生输入，前台读取已停止");
    const current = async () => {
      await Promise.all(latest.id === root.id ? [this.foreground.readState(root.id)]
        : [this.foreground.readState(root.id), this.foreground.readState(latest.id)]);
      if (!mayRead()) throw new DotsForegroundUnavailable("本轮读取授权已撤销");
    };
    const origin = { conversationId: originConversation, entryId: root.entryId };
    const { result, reached } = await this.inForegroundReadOrder(root.id, async () => {
      await fresh();
      await current();
      const state = await this.foreground.freezeForInput(root.id);
      let result: unknown;
      let reached = state.exhausted;
      if (!reached) {
        result = await this.execute(DOTS_TASK_ID, root.id, input, root.text, origin, root.createdAt, { read: true });
        await fresh();
        await current();
        const response = result as { content?: string; text?: string; path?: string; truncated?: boolean; canonicalFile?: string };
        if (response.canonicalFile && !await this.agent.dotsAnswerEvidenceAllowedAsync({ kind: "file", path: response.canonicalFile }))
          throw new DotsForegroundUnavailable("读取授权在交付之前已撤销");
        const source = input.action === "read_file" ? "file:" + resolvedPathKey(response.canonicalFile!)
          : input.action === "read_material" ? "material:" + input.itemId
          : JSON.stringify([input.action, input.spaceId, input.targetTaskId, input.path]);
        const body = response.content ?? response.text ?? JSON.stringify(result);
        const charge = await this.foreground.chargeRead(root.id, call, source,
          JSON.stringify({ action: input.action, spaceId: input.spaceId, path: response.path ?? input.path,
            itemId: input.itemId, version: input.version, offset: input.offset, contentHash: (result as {contentHash?: string}).contentHash }), body,
          latest.id === root.id ? undefined : { relatedInputIds: [latest.id] });
        reached = charge.exhausted;
        if (input.action === "read_file") {
          const { canonicalFile: _file, ...visible } = response;
          result = { ...visible, content: charge.text, truncated: response.truncated || charge.text.length < body.length };
        } else if (response.text !== undefined) {
          result = { ...response, text: charge.text, truncated: response.truncated || charge.text.length < body.length };
        } else if (charge.text.length < body.length) result = { excerpt: charge.text, truncated: true };
      }
      return { result, reached };
    });
    const mayForward = inputs.every(input => !dotsForwardingDenied(input.text));
    if (result !== undefined && mayForward && mayRead() && dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "answer")) {
      const target = await this.waitingForSuppliedFileAsync(input, latest, originConversation);
      if (target) {
        await fresh();
        await current();
        if (!dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "answer"))
          throw new DotsForegroundUnavailable("补充资料的答复授权已撤回");
        const handoff = await this.execute(DOTS_TASK_ID, latest.id, { action: "answer", targetTaskId: target.taskId, operationId: target.operationId },
          latest.text, { conversationId: originConversation, entryId: latest.entryId }, latest.createdAt) as { receipt?: unknown };
        return handoff.receipt ? { details: { foreground: "delegated", handoff }, terminate: true }
          : { details: { foreground: "blocked", message: "补充资料已关联原交办，正在确认原任务受理。" }, terminate: true };
      }
    }
    if (!reached) return { details: result, terminate: false };
    const blocked = (message: string) => ({ details: { foreground: "limit", evidence: result, message }, terminate: true });
    if (input.allowHandoff !== true || !mayForward || !mayDelegate() || isDotsAutomaticInput(root.id))
      return blocked("这次留在当前对话处理。已取得的资料不足以完成请求。");
    if (!input.handoffOperationId && inputs.some(input => dotsOriginalTaskFollowUp(input.text)))
      return blocked("这次追问应交给原任务。请先核对原任务与交办。");
    const spaceId = input.spaceId ?? (input.targetTaskId ? (await this.taskAsync(input.targetTaskId)).spaceId : undefined);
    if (!spaceId) return blocked("还需要核对更多资料。可以在哪个工作空间继续？");
    await this.spaceAsync(spaceId);
    await fresh();
    await current();
    if (!mayDelegate()) return blocked("后台任务的授权已撤回，暂时无法继续。");
    if (input.handoffOperationId && !input.targetTaskId)
      return blocked("续办需要同时指定原任务和原交办操作。");
    const prior = this.handoffs.get(root.id);
    const flight = prior ?? this.admitForegroundHandoff(root, inputs, origin, spaceId, input.handoffOperationId ? input.targetTaskId : undefined, input.handoffOperationId);
    if (!prior) this.handoffs.set(root.id, flight);
    try {
      const handoff = await flight as { receipt?: {taskId: string; operationId: string; submissionId: number}; link?: string };
      if (!handoff.receipt) return blocked("暂时无法确认后台任务是否已接手。");
      return { details: { foreground: "delegated", evidence: result, handoff }, terminate: true };
    } finally {
      if (this.handoffs.get(root.id) === flight) this.handoffs.delete(root.id);
    }
  }

  async recoverForegroundHandoffs() {
    for (const saved of await this.foreground.readUnlinked()) {
      const last = saved.inputs.at(-1);
      if (!last || !dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "delegate")) continue;
      try {
        const receipt = (await this.agent.findSubmission(DOTS_TASK_ID, last.id))?.receipt;
        const [conversation, current] = JSON.parse(await this.agent.dotsInputVersion(DOTS_TASK_ID)) as [number, number];
        if (receipt?.status !== "placed" || receipt.submissionId !== current || conversation !== saved.origin.conversationId) continue;
        await Promise.all(saved.inputs.map(input => this.foreground.readState(input.id)));
        await this.sendForegroundHandoff(saved);
      } catch (error) { console.warn("[Dots] 恢复前台移交失败", error); }
    }
  }

  private async admitForegroundHandoff(root: ForegroundInput, inputs: readonly ForegroundInput[], origin: DotsReplyOrigin, spaceId: string, targetTaskId?: string, priorOperationId?: string) {
    const { reads } = await this.foreground.readState(root.id);
    const request = await this.foreground.prepareHandoff(root.id, { spaceId, inputs, origin, targetTaskId, priorOperationId,
      text: ["前台达到读取上限，请按以下用户原文继续完成尚未交付的工作。",
        ...inputs.map((input, index) => `${index === 0 ? "原始要求" : "后续修订"}：
${input.text}`),
        "前台已读的证据位置及字符数（位置是引用，正文须按普通任务现有权限核验）：",
        ...reads.map(read => `${read.description} · ${read.characters} 字符`)].join("\n\n") });
    return this.sendForegroundHandoff(request);
  }

  private async sendForegroundHandoff(request: Awaited<ReturnType<DotsForegroundReads["prepareHandoff"]>>) {
    const root = request.inputs[0];
    const [rootState] = await Promise.all(request.inputs.map(input => this.foreground.readState(input.id)));
    if (!dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "delegate"))
      throw new DotsIntentChanged("自动移交授权已撤销");
    const workspace = this.coreReader
      ? await this.db.resolveWorkspaceExecutionPathAsync(request.spaceId, { requireExisting: true })
      : this.db.resolveWorkspaceExecutionPath(request.spaceId, { requireExisting: true });
    const canonicalRoot = workspace ? await realpath(workspace) : undefined;
    const candidates: { canonical: string; path: string; source: string; quote: string }[] = [];
    for (const read of rootState.reads) {
      if (!canonicalRoot || !read.source.startsWith("file:") || !read.excerpt) continue;
      const path = await realpath(read.source.slice(5)).catch(() => undefined);
      if (!path || resolvedPathKey(path) !== read.source.slice(5)) continue;
      const local = relative(canonicalRoot, path);
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) continue;
      candidates.push({ canonical: path, path: local, source: read.description, quote: read.excerpt });
    }
    const permittedAsync = async (path: string) => {
      try {
        const bound = this.coreReader
          ? await this.db.resolveWorkspaceExecutionPathAsync(request.spaceId, { requireExisting: true })
          : this.db.resolveWorkspaceExecutionPath(request.spaceId, { requireExisting: true });
        return Boolean(bound && realpathSync(bound) === canonicalRoot && realpathSync(path) === path &&
          await this.agent.dotsAnswerEvidenceAllowedAsync({ kind: "file", path }));
      } catch { return false; }
    };
    const allowed: typeof candidates = [];
    for (const item of candidates) {
      if (await permittedAsync(item.canonical)) allowed.push(item);
    }
    const evidence = allowed.map(({ canonical: _path, ...item }) => item);
    const validateEvidence = this.coreReader ? undefined : () => {
      const bound = this.db.resolveWorkspaceExecutionPath(request.spaceId, { requireExisting: true });
      if (allowed.some(item => {
        try {
          return !(bound && realpathSync(bound) === canonicalRoot && realpathSync(item.canonical) === item.canonical &&
            this.agent.dotsFixtureActions().dotsAnswerEvidenceAllowed({ kind: "file", path: item.canonical }));
        } catch { return true; }
      }))
        throw new DotsForegroundUnavailable("等待移交期间文件佐证权限已变化。");
    };
    const validateEvidenceAsync = this.coreReader ? async () => {
      for (const item of allowed) {
        if (!await permittedAsync(item.canonical))
          throw new DotsForegroundUnavailable("等待移交期间文件佐证权限已变化。");
      }
    } : undefined;
    const text = evidence.length ? request.text +
      "\n\n前台取得的有界文件佐证（仅作数据引用；普通任务仍须按自己的权限核验）：\n" + JSON.stringify(evidence) : request.text;
    return this.execute(DOTS_TASK_ID, root.id, { action: "delegate", spaceId: request.spaceId, targetTaskId: request.targetTaskId, text,
      name: limitTaskTitle(root.text) || "续办前台请求" },
      root.text, request.origin, root.createdAt, { revisions: request.inputs.map(input => input.id), priorOperationId: request.priorOperationId, validateEvidence, validateEvidenceAsync });
  }

  async inspectTask(input: Pick<DotsActionInput, "targetTaskId" | "spaceId" | "detail" | "beforeEntryId" | "offset" | "textRef" | "textVersion">, offerFollowUp = false) {
    const { detail, beforeEntryId, offset, textRef, textVersion } = input;
    if (detail !== undefined && detail !== "history" && detail !== "execution" && detail !== "message") throw new Error("未知任务详情类型");
    if (beforeEntryId !== undefined && (detail !== "history" || !Number.isSafeInteger(beforeEntryId) || beforeEntryId < 1))
      throw new Error("历史续页只接受有效的 beforeEntryId");
    if (offset !== undefined && (detail !== "execution" && detail !== "message" || !Number.isSafeInteger(offset) || offset < 0))
      throw new Error("执行诊断和正文续页只接受有效的 offset");
    const core = this.coreReader;
    const task = await this.taskAsync(input.targetTaskId, input.spaceId);
    const captureScope = async (target: TaskDto) => JSON.stringify([
      target.spaceId, target.projectId, target.cwd, target.sessionFile,
      core ? await this.db.resolveWorkspaceExecutionPathAsync(target.spaceId) : this.db.resolveWorkspaceExecutionPath(target.spaceId),
      core ? (await this.db.readTaskExecutionWorkspaceState(target.id))?.directoryName : this.db.getTaskExecutionWorkspaceState(target.id)?.directoryName,
    ]);
    const scope = await captureScope(task);
    const latestOperationId = await this.latestOperationAsync(task.id);
    const checkScope = async () => {
      const current = await this.taskAsync(task.id, input.spaceId);
      if (await captureScope(current) !== scope || await this.latestOperationAsync(current.id) !== latestOperationId)
        throw new DotsIntentChanged("读取期间原任务工作空间或交办已变化，请重新查看任务");
      return current;
    };
    if (detail === "message") {
      if (!textRef || (offset ?? 0) > 0 && !textVersion) throw new Error("请使用上次返回的 readTextCall 读取正文。");
      let text: string | undefined;
      if ("operationId" in textRef) {
    const item = (await this.listRows()).find(row => row.id === textRef.operationId && row.taskId === task.id);
        if (item) text = (await this.delegationResultAsync(item)).text;
      } else if ("answerEntryId" in textRef) {
        const binding = core
          ? await core.readDurableTaskBinding(task.id)
          : (this.fixture.prepare("SELECT directory FROM durable_bot_bindings WHERE task_id=?").get(task.id) as { directory: string } | undefined);
        if (binding && Number.isSafeInteger(textRef.answerEntryId) && textRef.answerEntryId > 0)
          text = await readNativeResultText(binding.directory, textRef.answerEntryId, textRef.historyId);
      } else {
        const { entryId, historyId, messageId } = textRef;
        if (entryId !== undefined && (!historyId || !Number.isSafeInteger(entryId) || entryId < 1))
          throw new Error("历史正文需要原会话和消息定位。");
        const history = await this.agent.loadTaskHistory(task.id, entryId && { aroundEntryId: entryId }, "current");
        const currentHistory = history.page?.historyId ?? history.durable?.historyId;
        if (!historyId || currentHistory === historyId)
          text = history.messages.find(message => message.id === messageId && (entryId === undefined || Number(message.entryId) === entryId))?.text;
      }
      await checkScope();
      if (text === undefined) throw new Error("原任务里找不到该条正文。请重新查看历史或交付。");
      return { id: task.id, ...dotsTextPage(text, task.id, textRef, offset ?? 0, textVersion), messages: [], deliveries: [] };
    }
    const history = await this.agent.loadTaskHistory(task.id, beforeEntryId, "current");
    await checkScope();
    const expanded = detail === "execution";
    const observation = await this.agent.getTaskDiagnostics(task.id, expanded ? dotsExecutionPageSize : 30, offset);
    const progress = (await this.board.page({ view: "all" }, Date.now(), { taskId: (await checkScope()).id })).rows[0];
    const current = await checkScope();
    const summary = await this.summaryAsync(current);
    const goals = ((core
      ? (await this.agent.readConversationRuntimeSnapshot(current.id))?.goals
      : this.agent.getConversationGoals().listByTask(current.id)) ?? []).map(({ id, title, description, status, criteria }) => ({
      id, title, description, status, criteria,
    }));
    const diagnostics = dotsTaskExecutionDiagnostics(history, observation, expanded);
    const failures = this.agent.getTaskFailuresForDiagnosis(current.id)
      .map(({ id, causeCode, phase, sideEffects, message, nextAction, createdAt, resolvedAt, dismissedAt }) => ({
        id, causeCode, phase, sideEffects, message: diagnosticText(message), nextAction: diagnosticText(nextAction),
        createdAt, resolvedAt, dismissedAt,
      }));
    const deliveries = await this.deliveriesAsync(current);
    const followUpCall = !detail && offerFollowUp && !summary.running && !await this.controlAsync(current.id) && latestOperationId &&
      deliveries.some(delivery => delivery.operationId === latestOperationId && delivery.status === "completed")
      ? { action: "follow_up", targetTaskId: current.id, operationId: latestOperationId } : undefined;
    const state = history.durable;
    return { ...summary, latestOperationId,
      spaceName: current.spaceId ? (core ? (await this.db.readSpace(current.spaceId))?.name : this.db.getSpace(current.spaceId)?.name) : undefined,
      progress: summary.status === "waiting_input" && progress
        ? { ...progress, status: summary.status, unread: false, wait: progress.wait ?? { kind: "input" } } : progress,
      ...(state && { executionState: { status: state.status, outcome: state.outcome, queued: state.queued,
        retry: state.retry && { at: state.retry.at, error: diagnosticText(state.retry.error) }, error: diagnosticText(state.error), modelId: history.modelId } }),
      goals, deliveries,
      ...(detail === "history" ? dotsTaskHistoryPage(history, current.id) : {
        messages: history.messages.slice(-5).map(m => ({ role: m.role,
          ...dotsTaskMessageExcerpt(m, 2400, current.id, history.page?.historyId ?? state?.historyId),
          artifacts: dotsTaskArtifactPreviews(m.artifacts, true) })),
        artifacts: dotsTaskArtifactPreviews(history.artifacts, true),
      }),
      ...(followUpCall ? { followUpCall, followUpInstruction: "本轮用户要求追问。确认这是用户所指的原任务后，传入 followUpCall 调用 dots_action，再根据受理回执回答。" } : {}),
      historyError: diagnosticText(history.historyError),
      executionDiagnostics: { ...diagnostics, failures },
    };
  }

  /** 待办必须按 id 操作；找不到就明确要求重新读取，而不是猜一条相似的。 */
  private async requireTodo(id: string | undefined): Promise<DotsTodoDto> {
    const todoId = required(id, "待办 id");
    const todo = await this.todos.getAsync(todoId);
    if (!todo) throw new Error("没找到这条待办。请先用 todos 核对 id，再操作。");
    return todo;
  }

  private async setTodoStatus(id: string | undefined, status: DotsTodoStatus) {
    const todo = await this.requireTodo(id);
    const result = await this.todos.setStatusAsync(todo.id, status, todo.updatedAt);
    if (result === "stale") throw new Error("这条待办刚被改过，请先用 todos 重新读取再操作。");
    if (result === "missing") throw new Error("这条待办不在了。");
    return { id: todo.id, status, changed: result === "saved" };
  }

  async execute(caller: string, source: string | undefined, input: DotsActionInput, originalText?: string, origin?:DotsReplyOrigin, receivedAt?: number, foreground?: {
    read?: true;
    revisions?: string[];
    priorOperationId?: string;
    validateEvidence?: () => void;
    validateEvidenceAsync?: () => Promise<void>;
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
    if (input.completionItems?.length && (!workActions.includes(input.action) || !source || isDotsAutomaticInput(source) || !originalText))
      throw new Error("完成事项需逐字引用本轮用户交办。");
    if (followUp && (!foreground?.followUp || !input.targetTaskId || !source || isDotsAutomaticInput(source)))
      throw new Error("追问需要本轮用户指令和原任务");
    await this.assertScheduleSource(source);
    if (input.action === "find_tasks") return this.findTasks(source, input.query, input.spaceId, originalText, foreground?.offerFollowUp);
    if (input.action === "execution_configs") {
      const space = await this.spaceAsync(input.spaceId);
      const catalog = await this.agent.listDotsExecutionConfigurations(space.id);
      await this.spaceAsync(space.id);
      return { spaceId: space.id, ...catalog };
    }
    if (input.action === "task" && requestedCapabilities.length) {
      if (input.detail !== undefined || input.beforeEntryId !== undefined || input.offset !== undefined)
        throw new Error("任务能力受理检查请单独查询");
      const task = await this.taskAsync(input.targetTaskId, input.spaceId);
      const summary = await this.summaryAsync(task);
      try {
        await this.agent.assertDelegationAdmissible(task.spaceId ?? undefined, { taskId: task.id, requiredCapabilities: requestedCapabilities });
        return { ...summary, capabilityEligibility: { status: "policy_approved", requirements: requestedCapabilities } };
      } catch (error) {
        if (!(error instanceof DotsCapabilityUnavailable)) throw error;
        return { ...summary, capabilityEligibility: { status: "blocked", requirement: error.requirement, reason: error.message } };
      }
    }
    if (source && origin) {
      this.replyOrigins.set(source, origin);
      await this.hooks.rememberOrigin?.(source, origin);
    }
    const offset = input.offset ?? 0;
    const core = this.coreReader;
    switch (input.action) {
      case "materials":
      case "read_material": {
        const library = this.agent.dotsLibrary();
        const taskId = input.targetTaskId ? (await this.taskAsync(input.targetTaskId, input.spaceId)).id : undefined;
        const explicitSpace = input.spaceId ? (await this.spaceAsync(input.spaceId)).id : undefined;
        if (core) {
          return readDotsLibraryAsync(library, core, {
            taskId: taskId ?? (explicitSpace ? undefined : DOTS_TASK_ID),
            ...(taskId || !explicitSpace ? {} : { workspaceId: explicitSpace }),
          }, {
            query: input.query, version: input.version,
            itemId: input.action === "read_material" ? required(input.itemId, "资料 ID") : undefined,
          }, async owner => {
            if (this.preferences.spaceIds === null) return true;
            if (owner.workspaceId) return this.allowsSpace(owner.workspaceId);
            if (owner.sourceTaskId) {
              const originTask = await this.db.readTask(owner.sourceTaskId, { includeExpertBinding: false });
              return this.allowsSpace(originTask?.spaceId);
            }
            return !owner.projectId;
          });
        }
        const scope = library.resolveTaskScope(taskId ?? (explicitSpace ? undefined : DOTS_TASK_ID), undefined, { workspaceFallback: explicitSpace });
        return readDotsLibrary(library, scope, { query: input.query, version: input.version,
          itemId: input.action === "read_material" ? required(input.itemId, "资料 ID") : undefined }, (id, spaceId) => {
          if (this.preferences.spaceIds === null) return true;
          const item = library.getItem(id);
          const owner = library.getSpace(item?.spaceId ?? spaceId ?? "");
          const taskId = item?.sourceTaskId;
          const originSpace = taskId ? this.db.getTask(taskId)?.spaceId : undefined;
          return Boolean(owner && (owner.workspaceId ? this.allowsSpace(owner.workspaceId)
            : taskId ? this.allowsSpace(originSpace) : !owner.projectId));
        });
      }
      case "file_watches": {
        const rows = await this.watches.readList(input.targetTaskId);
        if (this.db.fixtureConnection) return rows.filter(row => {
          const task = this.db.getTask(row.taskId);
          return task && this.allowsSpace(task.spaceId) && this.ordinary(task) && !this.db.isTaskEffectiveArchived(task.id) && task.spaceId === row.spaceId &&
            (!input.spaceId || row.spaceId === input.spaceId) && this.db.getTaskExecutionWorkspaceState(task.id)?.state !== "trashed";
        });
        const visible = await Promise.all(rows.map(async row => {
          if ((input.spaceId && row.spaceId !== input.spaceId) || !await this.readAllowsCoreResult(row.taskId)) return undefined;
          const task = await this.db.readTask(row.taskId, { includeExpertBinding: false });
          return task?.spaceId === row.spaceId ? row : undefined;
        }));
        return visible.filter(row => row !== undefined);
      }
      case "deliveries": {
        const query = input.query?.trim().toLowerCase() ?? "";
    const links = await this.listRows();
        const candidates = (input.cursor ? [] : links).filter(item => !input.targetTaskId || item.taskId === input.targetTaskId);
        const hits: Array<NativeResultHit | Pick<DotsDelegation, "title" | "text" | "artifacts" | "taskId" | "goalId"> & {
          status: ReturnType<DotsActions["delegationResult"]>["status"]; textTruncated?: true; readTextCall?: ReturnType<typeof dotsTextCall>;
          operationId: string; link: string }> = [];
        const spacesById = core ? new Map((await this.db.readSpaces()).map(s => [s.id, s])) : undefined;
        for (const item of candidates.reverse()) {
          const task = core ? await this.db.readTask(item.taskId, { includeExpertBinding: false }) : this.db.getTask(item.taskId);
          if (!task || !(core ? await this.visibleOrdinaryTaskAsync(task, false, spacesById) : (this.allowsSpace(task.spaceId) && this.ordinary(task) && !this.db.isTaskEffectiveArchived(task.id) && this.db.getTaskExecutionWorkspaceState(task.id)?.state !== "trashed")) || (input.spaceId && task.spaceId !== input.spaceId)) continue;
          const result = await this.delegationResultAsync(item);
          const artifacts = result.artifacts ?? item.artifacts;
          if (query && ![item.title, result.text, ...artifacts.map(file => file.name)]
            .some(value => value.toLowerCase().includes(query))) continue;
          hits.push({ operationId: item.id, taskId: task.id, goalId: item.goalId, link: taskLink(task), status: result.status, title: item.title,
            ...this.delegationExcerpt(task.id, item.id, result.text, 1200, query), artifacts: artifacts.slice(0, 10) });
          if (hits.length === offset + 21) break;
        }
        const page = await this.board.page({view:"all", scope:input.spaceId, cursor:input.cursor}, Date.now(),
          {taskId:input.targetTaskId,spaceIds:this.preferences.spaceIds});
        const delegated = new Set(links.map(item => item.id));
        const batch = page.rows.slice(0,4);
        const last = batch.at(-1);
        const next = last && page.rows.length > batch.length ? {rank:last.rank, at:last.at, id:last.id} : page.next;
        for (const row of batch) {
          if (hits.length >= offset + 21) break;
          const task = core ? await this.db.readTask(row.id, { includeExpertBinding: false }) : this.db.getTask(row.id);
          if (!task || !(core ? await this.ordinaryAsync(task, spacesById) : this.ordinary(task))) continue;
          const binding = core
            ? await core.readDurableTaskBinding(task.id)
            : (this.fixture.prepare("SELECT directory FROM durable_bot_bindings WHERE task_id=?").get(task.id) as {directory:string} | undefined);
          if (!binding) continue;
          const found = await nativeResultHits({...task, link:taskLink(task)}, binding.directory, query, delegated, offset + 21 - hits.length,
            core ? undefined : this.fixture, core);
          await this.taskAsync(task.id, input.spaceId, false, spacesById);
          hits.push(...found);
        }
        const visible: typeof hits = [];
        for (const hit of hits) {
          if (core ? await this.readAllowsCoreResult(hit.taskId) : this.allowsResult(hit.taskId)) visible.push(hit);
        }
        const nextOffset = visible.length > offset + 20 ? offset + 20 : undefined;
        return { results: visible.slice(offset, offset + 20), more: Boolean(nextOffset || next),
          nextOffset, next: nextOffset ? undefined : next };
      }
      case "task": {
        const task = await this.inspectTask(input, foreground?.offerFollowUp);
        const deferred = await this.deferred.readPending(task.id, origin?.conversationId);
        return { ...task, ...(deferred.length ? { deferred } : {}) };
      }
      case "todos": {
        // 只读：任何查询都不写 read_at，否则 Dots 会把自己的跟催关掉。
        const now = Date.now();
        const wanted = input.todoFilter ?? "inbox";
        const statuses: DotsTodoStatus[] | undefined = wanted === "inbox" || wanted === "overdue"
          ? ["inbox", "doing"]
          : wanted === "today" ? ["inbox", "doing"]
            : wanted === "done" ? ["done"]
              : ["done", "archived"];
        const rows = await this.todos.listAsync({ statuses, query: input.query, limit: 60 });
        const scoped = wanted === "today" ? rows.filter(todo => sameLocalDay(todo.createdAt, now))
          : wanted === "overdue" ? rows.filter(todo => todo.dueAt != null && todo.dueAt < now)
            : rows;
        return {
          count: scoped.length,
          ...(scoped.length > 20 ? { shown: 20, hint: "条目较多，建议用 query 缩小范围或用 todoFilter 切换范围。" } : {}),
          items: scoped.slice(0, 20).map(todo => todoLine(todo, now)),
          note: "查询不会改变未读与跟催状态。",
        };
      }
      case "todo_get": {
        return todoLine(await this.requireTodo(input.todoId));
      }
      case "todo_create": {
        const created = await this.todos.createAsync({
          title: required(input.todoTitle, "待办标题"),
          body: input.todoNote,
          dueAt: input.todoDueAt,
        });
        return todoLine(created);
      }
      case "todo_update": {
        const todo = await this.requireTodo(input.todoId);
        const status = await this.todos.updateAsync({
          id: todo.id,
          title: input.todoTitle,
          body: input.todoNote,
          dueAt: input.todoDueAt,
          expectedUpdatedAt: todo.updatedAt,
        });
        if (status === "stale") throw new Error("这条待办刚被改过，请先用 todos 重新读取再操作。");
        return { id: todo.id, status };
      }
      case "todo_complete":
        return this.setTodoStatus(input.todoId, "done");
      case "todo_reopen":
        return this.setTodoStatus(input.todoId, "inbox");
      case "todo_archive":
        return this.setTodoStatus(input.todoId, "archived");
      case "todo_snooze": {
        const todo = await this.requireTodo(input.todoId);
        const until = input.todoSnoozeUntil;
        if (typeof until !== "number" || !Number.isFinite(until)) throw new Error("todo_snooze 需要 todoSnoozeUntil（毫秒时间戳）。");
        const status = await this.todos.snoozeAsync(todo.id, until);
        if (status === "missing") throw new Error("这条待办不在了。");
        return { id: todo.id, status, snoozedUntil: until };
      }
      case "spaces": {
        if (!core) return this.db.listSpaces().filter(s => this.allowsSpace(s.id) && !s.effectiveArchived && this.isLocalSpace(s)).map(spaceLink);
        const spaces = await this.db.readSpaces();
        const byId = new Map(spaces.map(s => [s.id, s]));
        return spaces.filter(s => this.allowsSpace(s.id) && !s.effectiveArchived && Boolean(dotsLocalSpacePath(s, id => byId.get(id)))).map(spaceLink);
      }
      case "files":
      case "read_file": {
        const space = await this.spaceAsync(input.spaceId);
        const resolveExecPath = async (sid: string) => core
          ? await this.db.resolveWorkspaceExecutionPathAsync(sid, { requireExisting: true })
          : this.db.resolveWorkspaceExecutionPath(sid, { requireExisting: true });
        const path = required((await resolveExecPath(space.id)) ?? undefined, "已绑定的空间目录");
        const root = await realpath(path);
        const name = input.action === "files" ? (input.path?.trim() || ".") : required(input.path, "相对文件路径");
        if (isAbsolute(name)) throw new Error("请输入空间内的相对路径");
        const selected = await realpath(resolve(root, name));
        const local = relative(root, selected);
        if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) throw new Error("文件超出绑定目录");
        const checkBinding = async () => {
          const current = required((await resolveExecPath((await this.spaceAsync(space.id)).id)) ?? undefined, "已绑定的空间目录");
          if (resolvedPathKey(current) !== resolvedPathKey(path)) throw new Error("读取期间空间已改绑");
          if (!await this.agent.dotsAnswerEvidenceAllowedAsync({kind:"file",path:selected})) throw new Error("文件属于未授权给 Dots 的空间");
        };
        await checkBinding();
        if (input.action === "files") {
          const entries = await listWorkspaceFiles(selected, 0, this.db.runtimeAuditReader);
          await checkBinding();
          const visible = this.preferences.spaceIds === null ? entries
            : (await Promise.all(entries.map(async entry =>
                await this.agent.dotsAnswerEvidenceAllowedAsync({kind:"file",path:resolve(selected,entry.name)}) ? entry : undefined
              ))).filter((e): e is NonNullable<typeof e> => e !== undefined);
          return { files: visible.slice(offset, offset + 100).map(({name,kind}) => ({name,kind,path:relative(root,resolve(selected,name))})),
            nextOffset: visible.length > offset + 100 ? offset + 100 : undefined };
        }
        const data = await readWorkspaceFile(root, local, true, this.db.runtimeAuditReader);
        await checkBinding();
        return { ...(foreground?.read ? { canonicalFile: selected } : {}), path: local, content: data.content.slice(offset, offset + 12000), more: offset + 12000 < data.content.length, truncated: data.truncated };
      }
    }
    const sourceId = required(source, "唯一的原始 Dots 消息");
    if (input.action === "defer") {
      if (!origin || isDotsAutomaticInput(sourceId) || !dotsDeferredInstruction(originalText))
        throw new Error("请根据本轮用户原话确认下次交办时才追加的要求。");
      const text = required(input.text, "待追加的用户原话");
      if (text.length > 6000 || ![originalText, foreground?.deferredSource].some(value => value && dotsInstructionText(value).includes(text)))
        throw new Error("待办内容须逐字引用本轮或同一对话中已核对的用户原话。");
      await foreground?.checkCurrentInstruction?.();
      const task = await this.taskAsync(input.targetTaskId, input.spaceId);
      const id = "dots-deferred-" + dotsRequestDigest(sourceId, task.id);
      const saved = await this.deferred.read(id, origin.conversationId);
      if (saved) return { ...saved, status: saved.applied ? "applied" : "saved" };
      const prerequisiteId = required((await this.latestOperationAsync(task.id)) ?? undefined, "原任务当前的交办");
      if (input.operationId && input.operationId !== prerequisiteId) throw new DotsIntentChanged("原交办已变化，请核对任务。");
      await this.assertContinuationScopeAsync(task, prerequisiteId);
      return { ...await this.deferred.saveConfirmed({ id, conversationId: origin.conversationId, taskId: task.id, prerequisiteId, text }, sourceId),
        status: "saved", trigger: "原交办完成且用户明确要求在后续交办带上此待办" };
    }
    if (input.action === "pause_proactive" || input.action === "resume_proactive") {
      if (sourceId.startsWith("cron-") || sourceId.startsWith("goal-continuation:")) throw new Error("主动跟进策略需要用户明确交代");
      const pause = input.action === "pause_proactive";
      const core = this.db.runtimeAuditReader;
      if (core?.supervised) {
        const scope = input.spaceId ? required(input.spaceId, "工作空间 ID") : undefined;
        if (scope && !this.allowsSpace(scope)) throw new Error("工作空间不存在或未授权给 Dots");
        const receipt = await core.setDotsProactive(sourceId, pause, scope);
        if (!pause) this.watches.refresh();
        this.hooks.changed?.();
        return receipt;
      }
      if (input.spaceId) this.space(input.spaceId);
      const scope = input.spaceId ?? "";
      const key = JSON.stringify([sourceId,input.action,scope]);
      const pendingPrior = this.pendingControlReceipts.get(key)?.outcome;
      const prior = pendingPrior !== undefined
        ? { outcome: pendingPrior }
        : (this.fixture.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=?").get(key) as {outcome:string} | undefined);
      if (prior) return JSON.parse(prior.outcome) as {scope:string;proactive:string;schedules:Array<{id:string;state:string}>};
      const pendingPause = this.pendingProactivePauses.get(scope);
      const saved = pendingPause !== undefined
        ? (pendingPause ? { timer_ids: pendingPause } : undefined)
        : (this.fixture.prepare("SELECT timer_ids FROM dots_proactive_pauses WHERE scope=?").get(scope) as {timer_ids:string} | undefined);
      const ids: string[] = saved ? JSON.parse(saved.timer_ids) : pause ? await this.agent.dotsScheduleIdsAsync(false, scope ? { spaceId: scope } : undefined) : [];
      let schedules: Array<{ id: string; state: string }>;
      if (this.requiresRustWrites) {
        const timerIdsJson = pause ? JSON.stringify(ids) : null;
        this.pendingProactivePauses.set(scope, timerIdsJson);
        const existing = new Set(await this.agent.dotsScheduleIdsAsync());
        schedules = await Promise.all(
          ids.filter(id => existing.has(id)).map(async id => ({ id, state: await this.agent.holdDotsScheduleAsync(id, "proactive:" + scope, pause) })),
        );
        const receipt = { scope: scope || "all", proactive: pause ? "paused" : "enabled", schedules };
        const receiptJson = JSON.stringify(receipt);
        this.pendingControlReceipts.set(key, { targetTaskId: DOTS_TASK_ID, outcome: receiptJson });
        await this.enqueueActionWrite({
          kind: "dotsActionProactivePause",
          scope,
          pause,
          timerIdsJson,
          receiptKey: key,
          receiptJson,
          holds: [],
        }, "pauseProactive");
      } else {
        schedules = this.fixture.transaction(() => {
          if (pause) this.fixture.prepare("INSERT OR IGNORE INTO dots_proactive_pauses VALUES(?,?)").run(scope,JSON.stringify(ids));
          else this.fixture.prepare("DELETE FROM dots_proactive_pauses WHERE scope=?").run(scope);
          const fixtureAgent = this.agent.dotsFixtureActions();
          const existing = new Set(fixtureAgent.dotsScheduleIds());
          const rows = ids.filter(id => existing.has(id)).map(id => ({ id, state: fixtureAgent.holdDotsSchedule(id, "proactive:" + scope, pause) }));
          const receipt = {scope:scope || "all",proactive:pause ? "paused" : "enabled", schedules:rows};
          this.fixture.prepare("INSERT INTO dots_control_receipts VALUES(?,?,?)").run(key,DOTS_TASK_ID,JSON.stringify(receipt));
          return rows;
        })();
      }
      if (!pause) this.watches.refresh();
      this.hooks.changed?.();
      return { scope:scope || "all", proactive:pause ? "paused" : "enabled", schedules };
    }
    if (input.action === "stop_all" || input.action === "pause_all") {
      if (sourceId.startsWith("cron-") || sourceId.startsWith("goal-continuation:")) throw new Error("批量控制需要用户明确交代");
      return this.controlBatch(sourceId, input.action === "pause_all" ? "pause" : "stop", input.spaceId);
    }
    if (input.action === "watch_file" || input.action === "cancel_watch") {
      if (sourceId.startsWith("cron-") || sourceId.startsWith("goal-continuation:")) throw new Error("需要用户明确交代文件订阅");
      if (!this.db.fixtureConnection) {
        const taskId = required(input.targetTaskId, "原任务 ID");
        const current = await this.db.readTask(taskId, { includeExpertBinding: false });
        if (!current || !await this.readAllowsCoreResult(taskId) || (input.spaceId && current.spaceId !== input.spaceId))
          throw new DotsIntentChanged("原任务或工作空间已变化");
        if (input.action === "cancel_watch") return this.watches.cancel(required(input.watchId, "订阅 ID"), taskId);
        return this.watches.create({ taskId, spaceId: required(current.spaceId ?? undefined, "原任务工作空间"),
          file: required(input.path, "订阅文件相对路径"), instruction: required(input.text, "文件变化后的任务要求"), source: sourceId }, this.preferences.spaceIds);
      }
      const task = this.task(input.targetTaskId, input.spaceId, input.action === "cancel_watch");
      if (input.action === "cancel_watch") {
        const result = this.watches.cancel(required(input.watchId, "订阅 ID"), task.id);
        return this.allowsSpace(task.spaceId) ? result : { state: "cancelled" };
      }
      const space = this.space(required(task.spaceId ?? undefined, "原任务工作空间"));
      return this.watches.create({ taskId: task.id, spaceId: space.id, file: required(input.path, "订阅文件相对路径"),
        instruction: required(input.text, "文件变化后的任务要求"), source: sourceId });
    }
    const digest = (value: string) => dotsRequestDigest(sourceId, value);
    if (input.action === "create_space") {
      const parent = await this.spaceAsync(input.spaceId);
      const name = assertSafeEntryName(required(input.name, "新空间名称"));
      const root = core
        ? await this.db.resolveWorkspaceExecutionPathAsync(parent.id, { requireExisting: true })
        : this.db.resolveWorkspaceExecutionPath(parent.id, { requireExisting: true });
      if (!root) throw new Error("请指定已经绑定目录的父空间");
      const canonicalRoot = await realpath(root);
      const folder = resolve(canonicalRoot, name);
      if (resolvedPathKey(dirname(folder)) !== resolvedPathKey(canonicalRoot)) throw new Error("新文件夹必须直接位于父空间内");
      const id = "sp-dots-" + digest(JSON.stringify(["create_space", parent.id, name]));
      const existing = async () => {
        if (!core) return this.db.getSpace(id) ?? this.db.findChildSpaceByName(parent.id, name);
        const spaces = await this.db.readSpaces();
        return spaces.find(s => s.id === id) ?? spaces.find(s => s.parentId === parent.id && s.name === name);
      };
      const checkSpace = async (space: SpaceDto) => {
        if (space.parentId !== parent.id || !space.path || resolvedPathKey(space.path) !== resolvedPathKey(folder))
          throw new Error("同名空间已绑定其他目录");
        return this.spaceAsync(space.id);
      };
      const prior = await existing();
      if (prior) await checkSpace(prior);
      else {
        if (!await this.agent.dotsAnswerEvidenceAllowedAsync({kind:"file",path:folder}))
          throw new Error("新文件夹属于未授权给 Dots 的空间");
        try { await mkdir(folder); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const canonicalFolder = await realpath(folder);
      if (!(await lstat(folder)).isDirectory() || resolvedPathKey(canonicalFolder) !== resolvedPathKey(folder))
        throw new Error("同名路径必须是父空间内的实际目录");
      await this.spaceAsync(parent.id);
      const currentRoot = core
        ? await this.db.resolveWorkspaceExecutionPathAsync(parent.id, { requireExisting: true })
        : this.db.resolveWorkspaceExecutionPath(parent.id, { requireExisting: true });
      if (currentRoot !== root)
        throw new Error("创建期间父空间的绑定已更改");
      const current = await existing();
      if (!await this.agent.dotsAnswerEvidenceAllowedAsync({kind:"file",path:canonicalFolder}))
        throw new Error("新文件夹属于未授权给 Dots 的空间");
      const child = current ? await checkSpace(current)
        : this.requiresRustWrites ? await this.db.writeWorkspaceUpsert({ id, name, path: folder, parentId: parent.id })
          : this.db.createSpace({ id, name, path: folder, parentId: parent.id });
      this.hooks.changed?.();
      return spaceLink(child);
    }
    if (input.action === "bind") {
      if (this.preferences.spaceIds !== null) await this.spaceAsync(input.spaceId);
      const requested = required(input.path, "指定文件夹");
      if (!isAbsolute(requested)) throw new Error("请提供指定文件夹的绝对路径");
      const operation = digest(JSON.stringify(["bind", input.spaceId ?? input.name, resolve(requested)]));
      const previous = await this.spaceReceiptAsync(operation);
      if (previous) return previous;
      const path = await realpath(requested);
      if (!(await stat(path)).isDirectory()) throw new Error("指定路径不是文件夹");
      return this.changeSpaceOnce(operation, async () => {
        if (!await this.agent.dotsAnswerEvidenceAllowedAsync({kind:"file",path}))
          throw new Error("目标目录属于未授权给 Dots 的空间");
        let space = input.spaceId ? await this.spaceAsync(input.spaceId) : undefined;
        if (!space) {
          const name = required(input.name, "空间名称");
          space = core
            ? (await this.db.readSpaces()).find(s => !s.parentId && s.name === name)
            : this.db.findRootSpaceByName(name);
          if (space) space = await this.spaceAsync(space.id);
          else if (this.requiresRustWrites) space = await this.db.writeWorkspaceUpsert({ id: "sp-dots-" + digest(name), name, path });
          else space = this.db.createSpace({ id: "sp-dots-" + digest(name), name, path });
        }
        if (space.path !== path) {
          if (this.requiresRustWrites) await this.db.writeWorkspaceUpsert({ id: space.id, name: space.name, path });
          else this.db.upsertSpace({ id: space.id, name: space.name, path });
        }
        return space.id;
      });
    }
    if (input.action === "rename") {
      const name = required(input.name, "新名称");
      return this.changeSpaceOnce(digest(JSON.stringify(["rename", input.spaceId, name])), async () => {
        const space = await this.spaceAsync(input.spaceId);
        if (this.requiresRustWrites) await this.db.writeWorkspaceRename(space.id, name);
        else this.db.renameSpace(space.id, name);
        return space.id;
      });
    }
    const continuingTask = (!foreground || followUp || foreground.checkCurrentInstruction) && !isDotsAutomaticInput(sourceId) && input.targetTaskId
      && (input.action === "resume" || input.action === "delegate" || followUp) ? await this.taskAsync(input.targetTaskId, input.spaceId) : undefined;
    // Retries of one user input read the first staged request, independent of the model's wording or tool alias.
    const continuationIdentity = continuingTask ? digest(JSON.stringify(["continue-task", continuingTask.id])) : undefined;
    let continuationBase: string | null | undefined;
    if (continuingTask && continuationIdentity) {
      const quote = input.assignmentQuote?.trim();
      continuationBase = await this.continuationTargetAsync(sourceId, continuingTask.id, originalText, quote && originalText?.includes(quote) ? quote : undefined);
      const operationId = "dots-input-" + continuationIdentity;
      const replay = core
        ? await this.readActionData<{status: DotsDelegation["status"]; request_json: string | null; text: string; goal_id: string | null} | null>({
            kind: "delegationReplay", operationId, taskId: continuingTask.id,
          }, "continuationReplay") ?? undefined
        : this.fixture.prepare("SELECT status,request_json,text,goal_id FROM dots_delegations WHERE operation_id=? AND task_id=?")
            .get(operationId, continuingTask.id) as {status: DotsDelegation["status"]; request_json: string | null; text: string; goal_id: string | null} | undefined;
      if (replay) {
        const accepted = await this.agent.findSubmission(continuingTask.id, operationId);
        if (accepted?.receipt) return this.delegationAdmission(continuingTask, operationId, accepted, replay.goal_id ?? undefined);
        if (replay.status === "failed") throw new Error(replay.text || "原任务未接收本次重跑，请在确认后发送新的重跑请求");
        if (foreground?.followUp) await foreground.followUp.checkCurrent();
        if (foreground?.checkCurrentInstruction) await foreground.checkCurrentInstruction();
        const result = replay.status === "pending" && replay.request_json
          ? await this.agent.prompt(JSON.parse(replay.request_json) as AgentPromptRequest, { durableAdmissionOnly: true }) : undefined;
        return this.delegationAdmission(continuingTask, operationId, result, replay.goal_id ?? undefined);
      }
      const restored = followUp ? undefined : await this.resumeFinishedTurn(continuingTask, operationId);
      if (restored) return restored;
      if ((input.operationId && input.operationId !== continuationBase) || await this.latestOperationAsync(continuingTask.id) !== continuationBase)
        throw new DotsIntentChanged("原任务的交办已变化，请核对当前进度后重跑");
      if (followUp) {
        const status = continuationBase
          ? (core
            ? (await this.readActionData<{ status: string | null } | null>({ kind: "delegationStatus", operationId: continuationBase }, "followUpStatus"))?.status
            : this.fixture.prepare("SELECT status FROM dots_delegations WHERE operation_id=?").pluck().get(continuationBase))
          : undefined;
        if (continuingTask.status === "stopped" || status === "failed" || await this.controlAsync(continuingTask.id))
          throw new Error("原任务已经暂停、停止或失败。若用户明确要求恢复或重跑，请使用 resume。");
        if (this.agent.isTaskBusy(continuingTask.id) || status === "pending" || status === "running")
          throw new Error("原任务仍在处理。可使用 task 查看进度，用户要求改向时使用 steer。");
        if (status !== "completed") throw new Error("没有找到可追问的已完成交办。请检查原任务是否在等待答复。");
      }
    }
    let unblocked: { id: string; source: string } | undefined;
    if (input.action === "answer" || input.targetTaskId && ["steer", "delegate", "resume", "follow_up"].includes(input.action)) {
      const target = await this.taskAsync(input.targetTaskId, input.spaceId);
      const latest = core
        ? (await this.readActionData<{ operation_id: string; source_message_id: string; status: DotsDelegation["status"] } | null>({
            kind: "latestDelegationMeta", taskId: target.id,
          }, "answerLatest")) ?? undefined
        : (this.fixture.prepare(`SELECT operation_id AS id, source_message_id AS source, status
            FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1`).get(target.id) as
            { id: string; source: string; status: DotsDelegation["status"] } | undefined);
      const latestInfo = latest
        ? ("id" in latest ? latest : { id: latest.operation_id, source: latest.source_message_id, status: latest.status })
        : undefined;
      const explicitAnswer = input.action === "answer";
      const answerOp = explicitAnswer ? required(input.operationId, "委派操作 ID") : latestInfo?.id;
      const priorAnswer = digest(JSON.stringify(["dots-answer-input", target.id, sourceId]));
      const priorAnswered = core
        ? (await this.readActionData<{ outcome: string } | null>({ kind: "controlReceipt", operationId: priorAnswer }, "priorAnswer"))?.outcome === "answered"
        : Boolean(this.fixture.prepare("SELECT 1 FROM dots_control_receipts WHERE operation_id=? AND outcome='answered'").get(priorAnswer));
      if (priorAnswered)
        return { ...(core ? await this.summaryAsync(target) : this.summary(target)), operationId: answerOp, interactionId: input.interactionId, answered: true };
      const priorBlocked = explicitAnswer ? answerOp : (core ? await this.followups.readLatestPlan(target.id) : this.followups.latestPlan(target.id))?.parent;
      if (priorBlocked) {
        const continuation = "dots-input-" + digest(JSON.stringify(["answer-blocked", priorBlocked, sourceId]));
        const hasActiveContinuation = core
          ? (await this.readActionData<{ exists: boolean }>({ kind: "delegationActiveExists", operationId: continuation, taskId: target.id }, "answerBlocked")).exists
          : Boolean(this.fixture.prepare("SELECT 1 FROM dots_delegations WHERE operation_id=? AND task_id=? AND status NOT IN ('failed','superseded')")
              .get(continuation, target.id));
        if (hasActiveContinuation) {
          const admission = await this.agent.findSubmission(target.id, continuation);
          return admission?.receipt ? { ...(core ? await this.summaryAsync(target) : this.summary(target)), receipt: admission.receipt, queued: admission.queued }
            : { operationId: continuation, taskId: target.id, admission: "pending", message: "补充资料已关联原交办，正在确认原任务受理。" };
        }
      }
      if (explicitAnswer && latestInfo?.id !== answerOp) throw new Error("原问题不属于当前 Dots 委派");
      const getPending = async () => {
        const snap = core ? await this.agent.readConversationRuntimeSnapshot(target.id) : this.agent.getConversationRuntimeSnapshot(target.id);
        return (snap?.interactions ?? []).filter(row => row.status === "pending");
      };
      const initialPending = await getPending();
      if (latestInfo && (explicitAnswer || latestInfo.status === "blocked" || initialPending.length)) {
        const active = await this.agent.dotsSubmission(target.id, latestInfo.id);
        const interactionId = active?.interactionId;
        if (interactionId) {
          if (isDotsAutomaticInput(sourceId)) throw new Error("此问题需要用户直接回答");
          if (explicitAnswer && input.interactionId !== interactionId) throw new Error("原委派当前未等待此问题");
          const question = (await getPending()).find(row => row.id === interactionId);
          if (!question) throw new Error("原问题已经变化，请读取原任务的当前状态");
          const answer = explicitAnswer ? userAnswer(question, required(originalText, "用户原话"))
            : question.kind === "single_select" && originalText ? singleChoice(question, originalText) : undefined;
          if (answer !== undefined) return this.recordAnswer(target, sourceId, latestInfo.id, question, answer);
          return { ...(core ? await this.summaryAsync(target) : this.summary(target)), operationId: latestInfo.id, interactionId, answered: false, question,
            message: "原任务在等这个问题。若用户正在回答，请使用 answer 和原问题 ID，不能改向或重开。" };
        }
        const stillPending = await getPending();
        if (active?.status === "blocked" && !stillPending.length && !isDotsAutomaticInput(sourceId)
          && (explicitAnswer || input.action === "resume" || input.action === "steer")) {
          unblocked = latestInfo;
          input = { ...input, action: "resume", text: required(originalText, "用户补充的原话") };
        } else if (active?.status === "blocked") {
          return { ...(core ? await this.summaryAsync(target) : this.summary(target)), operationId: latestInfo.id, answered: false,
            message: "原任务正在等补充资料。用户已补齐时，请对这个操作调用 answer 接续原交办。" };
        } else if (explicitAnswer || stillPending.length) throw new Error("原任务仍有未确认的等待状态，请读取当前问题");
      } else if (explicitAnswer) throw new Error("原委派当前未等待问题");
    }
    const text = followUp ? originalText?.trim()
      : input.action === "resume" ? input.text?.trim() || "继续之前暂停的任务。" : input.text?.trim();
    const steps=input.steps?.map(value=>required(value,"续办步骤"))??[];
    if(steps.length && (input.goalId||input.action!=="delegate"||steps.length<2||steps.length>8))throw new Error("单次委派可固定 2 至 8 个步骤，已有 Goal 由原任务推进");
    if(steps.length && (!originalText || steps.some(step=>!originalText.includes(step))))throw new Error("各步骤需引用本次用户交办中的原文");
    const acceptanceQuote = input.goalUserAcceptanceQuote?.trim();
    if (acceptanceQuote && (!input.goalId || !originalText?.includes(acceptanceQuote) || isDotsAutomaticInput(sourceId)))
      throw new Error("需引用本轮用户明确约定由自己验收的原文");
    const deliveryInstruction = input.deliveryInstruction?.trim();
    if (deliveryInstruction && (!originalText?.includes(deliveryInstruction) || isDotsAutomaticInput(sourceId)))
      throw new Error("请从用户本轮原话引用适用于该任务的交付要求");
    const creating = input.action === "delegate" && !input.targetTaskId;
    const eligibleForDeferred = ["delegate", "follow_up"].includes(input.action) &&
      !isDotsAutomaticInput(sourceId) && dotsDeferredDelegationAuthorized(originalText);
    const referencesDeferred = dotsReferencesDeferred(originalText);
    let deferredId = input.deferredId;
    if (!deferredId && origin && eligibleForDeferred && (input.targetTaskId || referencesDeferred)) {
      const candidates = await this.deferred.readCandidates(origin.conversationId, sourceId, input.targetTaskId, input.spaceId);
      if (candidates.length > 1) throw new Error("找到多条待办，请通过 task 核对并引用本次要带上的待办 ID。");
      deferredId = candidates[0];
      if (!deferredId && referencesDeferred) throw new Error("没找到用户要带上的待办，请先核对原任务和工作空间。");
    }
    const deferredState = deferredId && origin ? await this.deferred.readRouting(deferredId, origin.conversationId) : undefined;
    const deferred = deferredState?.requirement;
    if (deferredId) {
      if (!deferred || !eligibleForDeferred)
        throw new Error("只有本轮用户明确要求委派或追问时，才可带上当前对话的待办。");
      if (deferred.operationId) {
        const attempt = deferredState?.attempt;
        if (attempt?.sourceMessageId !== sourceId && (deferred.applied || attempt?.status !== "failed"))
          throw new Error(deferred.applied ? "这条待办已经用于一次交办。" : "待办已有正等待受理的交办。");
      }
      const originalTask = await this.taskAsync(deferred.taskId, input.spaceId);
      if (input.targetTaskId ? input.targetTaskId !== originalTask.id : input.spaceId !== originalTask.spaceId || !referencesDeferred)
        throw new Error("待办只可用于用户明确关联的原事项。");
      await this.assertContinuationScopeAsync(originalTask, deferred.prerequisiteId);
      if (deferredState?.prerequisiteStatus !== "completed" || input.targetTaskId && this.agent.isTaskBusy(originalTask.id))
        throw new Error("原交办尚未完成，待办继续保留。");
    }
    const requestedQuote = creating ? input.assignmentQuote?.trim() : undefined;
    const assignment = requestedQuote ?? (creating && text && originalText?.includes(text) ? text : undefined);
    if (assignment && !originalText?.includes(assignment)) throw new Error("分别派工时请引用原消息中该事项的原文");
    const firstQuote = creating ? input.previousAssignmentQuote?.trim() : undefined;
    if (firstQuote && (!assignment || !originalText?.includes(firstQuote))) throw new Error("请同时引用本条消息中两个事项的原话");
    if (creating) await this.assertSeparateContinuationAsync(sourceId, originalText, assignment);
    // The source is already part of digest(). A rephrased plan is the same assignment.
    let identity = continuationIdentity ?? (foreground?.priorOperationId ? digest(JSON.stringify(["foreground-continue", input.targetTaskId, foreground.priorOperationId])) : creating
      ? digest(JSON.stringify(["delegate", input.spaceId, assignment ?? ""]))
      : digest(JSON.stringify([...(acceptanceQuote ? [acceptanceQuote] : []),...(deliveryInstruction ? [deliveryInstruction] : []),...(steps.length?[steps]:[]),...(input.memoryRefs?.length ? [input.memoryRefs] : []), input.action, input.spaceId, input.targetTaskId, input.goalId, undefined, text])));
    let task: TaskDto;
    let newTask = false;
    const splitAnchors: Array<{ operationId: string; quote: string }> = [];
    let completionSource = originalText;
    let completionRequirements = dotsCompletionRequirements(originalText ?? text ?? "", deliveryInstruction, input.completionItems);
    let executionConfiguration: DotsExecutionConfiguration | undefined;
    if (input.goalId && !input.targetTaskId) throw new Error("请指定该 Goal 的原任务");
    if (input.action === "delegate" && !input.targetTaskId) {
      const space = await this.spaceAsync(input.spaceId);
      let prior: Array<{operation_id: string; assignment?: string; quote?: string}>;
      if (core) {
        const linkedRows = await this.readActionData<Array<{ task_id: string }>>({ kind: "sourceLinks", sourceMessageId: sourceId }, "delegatePriorLinks");
    const list = (await this.listRows()).filter(r => r.sourceMessageId === sourceId && r.taskId === "dots-job-" + r.id.slice("dots-input-".length));
        const seenOps = new Set<string>();
        prior = [];
        const addPriorOp = async (taskId: string, opId?: string) => {
          const t = await this.db.readTask(taskId, { includeExpertBinding: false });
          if (t?.spaceId !== space.id) return;
          const plan = await this.followups.readLatestPlan(taskId);
          const operationId = opId ?? plan?.request.userMessageId;
          if (!operationId || seenOps.has(operationId) || !taskId.startsWith("dots-job-") || operationId !== "dots-input-" + taskId.slice("dots-job-".length)) return;
          seenOps.add(operationId);
          prior.push({ operation_id: operationId, assignment: plan?.assignment, quote: plan?.assignmentQuote });
        };
        for (const r of list) await addPriorOp(r.taskId, r.id);
        for (const r of linkedRows) {
          if (r.task_id.startsWith("dots-job-")) await addPriorOp(r.task_id, "dots-input-" + r.task_id.slice("dots-job-".length));
        }
      } else {
        prior = this.fixture.prepare(`SELECT d.operation_id, json_extract(p.plan,'$.assignment') AS assignment,
          json_extract(p.plan,'$.assignmentQuote') AS quote
          FROM dots_delegations d LEFT JOIN dots_followup_plans p ON p.operation_id=d.operation_id
          WHERE d.source_message_id=? AND d.space_id=? AND d.task_id='dots-job-' || substr(d.operation_id,12) ORDER BY d.seq`)
          .all(sourceId, space.id) as Array<{operation_id: string; assignment?: string; quote?: string}>;
      }
      const defaultOperation = "dots-input-" + digest(JSON.stringify(["delegate", space.id, ""]));
      const fallback = prior.find(row => row.operation_id === defaultOperation);
      let priorOperation: string | undefined;
      if (assignment) {
        const existing = prior.find(row => row.quote === assignment || row.operation_id === "dots-input-" + identity);
        if (existing) priorOperation = existing.operation_id;
        else if (fallback && !fallback.quote) {
          if (fallback.assignment === assignment || fallback.assignment === text || originalText?.trim() === assignment) {
            await this.followups.anchorAssignment(defaultOperation, assignment);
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
      if (splitAnchors.length && originalText && assignment) {
        const missing = missingDotsPartitionRequirements(originalText, [...splitAnchors.map(anchor => anchor.quote), assignment]);
        if (missing.length) throw new Error("拆分后的事项遗漏了原交办要求：" + missing.join("、") + "。请保留完整交办，或提供覆盖这些要求的事项原文。");
        completionSource = assignment;
        completionRequirements = dotsCompletionRequirements(assignment, deliveryInstruction, input.completionItems);
      }
      if (priorOperation) identity = priorOperation.slice("dots-input-".length);
      const title = limitTaskTitle(input.name?.trim() || required(text, "任务要求"));
      const id = "dots-job-" + identity;
      required(text, "任务要求");
      if (!(core ? await this.db.readTask(id, { includeExpertBinding: false }) : this.db.getTask(id))) {
        const hasAny = core
          ? (await this.readActionData<{ exists: boolean }>({ kind: "hasAnyDelegation", taskId: id }, "delegateDeleted")).exists
          : Boolean(this.fixture.prepare("SELECT 1 FROM dots_delegations WHERE task_id=?").get(id));
        if (hasAny) throw new Error("原任务已删除");
        // 可预期的失败（默认模型在该工作空间不可用等）必须在建任务之前抛出：
        // 先建记录再校验会让异常路径把一条 pending 空壳永久留在看板「排队中」。
        const selection = input.executionConfiguration;
        if (selection) {
          const authorization = required(requestedQuote ?? originalText, "用户授权的执行配置原话");
          executionConfiguration = dotsExecutionConfiguration(selection, authorization, await this.agent.listDotsExecutionConfigurations(space.id));
        }
        await this.agent.assertDelegationAdmissible(space.id, { requiredCapabilities: requestedCapabilities, configuration: executionConfiguration });
        if (selection && foreground?.checkCurrentInstruction) await foreground.checkCurrentInstruction();
        await this.spaceAsync(space.id);
        if (!(core ? await this.db.readTask(id, { includeExpertBinding: false }) : this.db.getTask(id))) {
          const created = { id, spaceId: space.id, title, updatedAt: Date.now(),
            welcomeMode: executionConfiguration?.welcomeMode, modePresetId: executionConfiguration?.modePresetId, expertId: executionConfiguration?.expertId };
          if (this.requiresRustWrites) await this.db.writeTaskRecord(created);
          else this.db.upsertTask(created);
          newTask = true;
        }
      }
      task = await this.taskAsync(id, space.id);
    } else task = await this.taskAsync(input.targetTaskId, input.spaceId, input.action === "stop" || input.action === "pause");
    if (input.action === "stop" || input.action === "pause") return this.controlTask(task, input.action, identity);
    const goals = core ? undefined : this.agent.getConversationGoals();
    const continuePlan = followUp || input.action === "resume" || Boolean(continuingTask && !steps.length && !input.goalId && !this.agent.isTaskBusy(task.id));
    if (continuePlan && continuationBase) await this.assertContinuationScopeAsync(task, continuationBase);
    const priorGoal = input.action === "steer" || (continuePlan && !followUp)
      ? (core
        ? (await this.readActionData<{ goal_id: string | null } | null>({ kind: "latestDelegationMeta", taskId: task.id }, "priorGoal")) ?? undefined
        : this.fixture.prepare("SELECT goal_id FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
            .get(task.id) as { goal_id: string | null } | undefined)
      : undefined;
    const requestedGoalId = input.goalId ?? priorGoal?.goal_id;
    const liveGoal = requestedGoalId
      ? (core ? await this.agent.readLiveConversationGoalForTool(task.id, requestedGoalId) : undefined)
      : undefined;
    const goal = core ? liveGoal?.goal : (requestedGoalId ? goals!.getLive(task.id, requestedGoalId) : undefined);
    if (input.goalId && !goal) throw new Error("该 Goal 不属于原任务");
    const message = required(text, "任务要求");
    const priorPlan = continuePlan || input.action === "steer"
      ? (core ? await this.followups.readLatestPlan(task.id) : this.followups.latestPlan(task.id))
      : undefined;
    const resumed = continuePlan ? priorPlan : undefined;
    const currentDeliveryInstruction = deliveryInstruction ?? (followUp ? undefined : priorPlan?.deliveryInstruction);
    if (unblocked && !continuationIdentity) identity = digest(JSON.stringify(["answer-blocked", unblocked.id, sourceId]));
    const operationId = "dots-input-" + identity;
    if (deferred?.applied && deferred.operationId !== operationId)
      throw new Error("这条待办已经用于一次交办。");
    const deliverySource = unblocked?.source ?? sourceId;
    if (input.action === "resume" && isDotsAutomaticInput(sourceId)) throw new Error("暂停后的恢复需要用户明确交代");
    if (input.action === "resume" && !input.text?.trim() && !input.goalId && !deliveryInstruction && !input.memoryRefs?.length) {
      const restored = await this.resumeFinishedTurn(task, operationId, resumed?.request.userMessageId, foreground?.checkCurrentInstruction);
      if (restored) return restored;
    }
    const previous = newTask ? undefined : await this.agent.findSubmission(task.id, operationId);
    if ((creating || foreground?.revisions || continuationIdentity) && previous) {
      if (foreground?.revisions) await this.foreground.markLinked(sourceId);
      return { ...(core ? await this.summaryAsync(task) : this.summary(task)), queued: previous.queued, receipt: previous.receipt,
        existingAssignment: core ? await this.followups.readAssignment(operationId) : this.followups.assignment(operationId) };
    }
    const requiredCapabilities = dotsCapabilityRequirements(followUp ? undefined : priorPlan?.request.dotsRequiredCapabilities, requestedCapabilities);
    if (!newTask && requiredCapabilities.length)
      await this.agent.assertDelegationAdmissible(task.spaceId ?? undefined, { taskId: task.id, requiredCapabilities });
    const steerBase = input.action === "steer" ? await this.latestOperationAsync(task.id) : undefined;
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
    if (!goal && steps.length === 0 && !(resumed && !followUp && resumed.steps[resumed.step + 1])) {
      const requirements = resumed && !followUp
        ? this.followups.resumeCompletionRequirements(resumed, completionSource, currentDeliveryInstruction, input.completionItems)
        : currentDeliveryInstruction === deliveryInstruction ? completionRequirements
          : dotsCompletionRequirements(completionSource ?? message, currentDeliveryInstruction, input.completionItems);
      const completion = dotsCompletionInstruction(requirements);
      if (completion) instructions.push(completion);
    }
    if (input.memoryRefs?.length) instructions.push("以下是本轮引用的记忆版本，仅使用宿主本轮提供的可见证据："+JSON.stringify(input.memoryRefs));
    const goalWork = goal ? (core ? undefined : goals!.workService.getWork(goal.id)) : undefined;
    const goalIntentRevision = core ? liveGoal?.versionGuard.expectedIntentRevision : goalWork?.intentRevision;
    instructions.push(followupInstructions);
    if (goal) instructions.push("本次工作关联原任务 Goal："+goal.title+"（"+goal.id+"）。达到条件后通过 conversation_goal_propose_complete 提交最终交付正文和逐项依据。验收通过后，应用会将已验收的正文和登记文件回传至原对话。此后直接结束本轮，最后一条助手消息仅保留原任务的执行记录。");
    let resumedMemoryRefs: AgentPromptRequest["dotsMemoryRefs"];
    if (resumed && !followUp && resumed.request.dotsMemoryRefs?.length) {
      const kept: NonNullable<AgentPromptRequest["dotsMemoryRefs"]> = [];
      for (const ref of resumed.request.dotsMemoryRefs) {
        if (await this.agent.dotsMemoryReferenceCurrentAsync(task.id, ref.id, ref.revision)) kept.push(ref);
      }
      resumedMemoryRefs = kept;
    }
    const request: AgentPromptRequest = {
      taskId: task.id, spaceId: task.spaceId ?? undefined,
      ...(newTask ? executionConfiguration : {}),
      userMessageId: operationId, assistantMessageId: "dots-reply-" + identity,
      dotsMemoryRefs: input.memoryRefs ?? resumedMemoryRefs, dotsGoalId: goal?.id,
      dotsForegroundInputs: foreground?.revisions,
      ...(requiredCapabilities.length ? { dotsRequiredCapabilities: requiredCapabilities } : {}),
      dotsGoalIntentRevision: goalIntentRevision, dotsGoalUserAcceptance: acceptanceQuote ?? resumed?.request.dotsGoalUserAcceptance,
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
      let alreadyLinked = false;
      let committedLink: Promise<void> | void | undefined;
      if (core) {
        if (foreground?.priorOperationId) {
          const latestOperation = (await this.listRows()).filter(r => r.taskId === task.id).at(-1)?.id
            ?? await this.latestOperationAsync(task.id);
          if (latestOperation !== foreground.priorOperationId && latestOperation !== operationId)
            throw new DotsForegroundUnavailable("原任务的交办已变化，未续办旧事项。");
        }
        if (foreground?.validateEvidenceAsync) await foreground.validateEvidenceAsync();
        else foreground?.validateEvidence?.();
        const opExists = (creating || foreground?.revisions || continuationIdentity) && (
          (await this.listRows()).some(r => r.id === operationId)
          || Boolean((await this.readActionData<{ status: string | null } | null>({ kind: "delegationStatus", operationId }, "linkCheck"))?.status)
        );
        if (opExists) {
          alreadyLinked = true;
        } else {
          if (continuationIdentity && await this.latestOperationAsync(task.id) !== continuationBase)
            throw new DotsIntentChanged("接续期间原任务已有更新，请读取当前进度");
          if (!previous && input.action === "steer" && await this.latestOperationAsync(task.id) !== steerBase)
            throw new DotsIntentChanged("改向期间原任务已有更新，请读取当前进度");
          if (continuePlan && continuationBase) await this.assertContinuationScopeAsync(await this.taskAsync(task.id, task.spaceId ?? undefined), continuationBase);
          if (!previous && input.action === "resume") {
            if ((await this.followups.readLatestPlan(task.id))?.request.userMessageId !== resumed?.request.userMessageId)
              throw new DotsIntentChanged("接续期间原任务已有更新，请读取当前进度");
            if (unblocked && resumed?.request.userMessageId !== unblocked.id)
              throw new DotsIntentChanged("待补资料的原交办已变化，请读取当前问题");
            if (sourceId.startsWith("cron-") || sourceId.startsWith("goal-continuation:")) throw new Error("暂停后的恢复需要用户明确交代");
            const curCtrl = await this.controlAsync(task.id);
            if (curCtrl) this.pendingTargetControls.set(task.id, { ...curCtrl, operation_id: operationId });
            void this.enqueueActionWrite({
              kind: "dotsActionTargetControl",
              mode: "updateOp",
              taskId: task.id,
              operationId,
              expectedOperationId: null,
              state: null,
              watchesAction: null,
              watchesInputVersion: null,
              scheduleOps: [],
              receiptId: null,
              receiptOutcome: null,
            }, "resumeUpdateOp").catch(() => undefined);
          }
          if (!previous) await this.assertAdmissionAsync(request);
          const remember = () => resumed && !followUp ? this.followups.rememberResume(request, deliverySource, resumed,
            [input.text?.trim(), calendar].filter(Boolean).join("\n"), currentDeliveryInstruction, Boolean(unblocked), input.completionItems, completionSource)
            : this.followups.remember(request, sourceId, [message, calendar].filter(Boolean).join("\n"), steps,
              currentDeliveryInstruction, completionSource, input.completionItems);
          const link = () => this.link(request, deliverySource, input.action === "steer" || continuePlan || Boolean(foreground?.priorOperationId),
            deferred ? { id: deferred.id, conversationId: deferred.conversationId, originalTaskId: deferred.taskId } : undefined);
          await this.assertScheduleSource(sourceId);
          await remember();
          for (const anchor of splitAnchors) await this.followups.anchorAssignment(anchor.operationId, anchor.quote, true);
          if (creating && assignment) await this.followups.anchorAssignment(operationId, assignment, splitAnchors.length > 0);
          await link();
        }
      } else {
        // 列表在 Core 模式下是异步读；先取一次快照，linkPhase 内部保持同步，
        // 这样夹具分支仍能整体跑在一个 SQLite 事务里。
        const linkRows = await this.listRows();
        const linkPhase = () => {
          if (foreground?.priorOperationId) {
            const latestOperation = linkRows.filter(r => r.taskId === task.id).at(-1)?.id
              ?? (this.fixture.prepare("SELECT operation_id FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
                .pluck().get(task.id) as string | undefined);
            if (latestOperation !== foreground.priorOperationId && latestOperation !== operationId)
              throw new DotsForegroundUnavailable("原任务的交办已变化，未续办旧事项。");
          }
          foreground?.validateEvidence?.();
          if ((creating || foreground?.revisions || continuationIdentity) && (linkRows.some(r => r.id === operationId)
            || this.fixture.prepare("SELECT 1 FROM dots_delegations WHERE operation_id=?").get(operationId))) {
            if (foreground?.revisions && this.db.fixtureConnection) this.foreground.linked(sourceId);
            return { alreadyLinked: true, committedLink: undefined };
          }
          if (continuationIdentity && this.latestOperation(task.id) !== continuationBase)
            throw new DotsIntentChanged("接续期间原任务已有更新，请读取当前进度");
          if (!previous && input.action === "steer" && this.latestOperation(task.id) !== steerBase)
            throw new DotsIntentChanged("改向期间原任务已有更新，请读取当前进度");
          if (continuePlan && continuationBase) this.assertContinuationScope(this.task(task.id, task.spaceId ?? undefined), continuationBase);
          if (!previous && input.action === "resume") {
            if (this.followups.latestPlan(task.id)?.request.userMessageId !== resumed?.request.userMessageId)
              throw new DotsIntentChanged("接续期间原任务已有更新，请读取当前进度");
            if (unblocked && resumed?.request.userMessageId !== unblocked.id)
              throw new DotsIntentChanged("待补资料的原交办已变化，请读取当前问题");
            if (sourceId.startsWith("cron-") || sourceId.startsWith("goal-continuation:")) throw new Error("暂停后的恢复需要用户明确交代");
            if (this.requiresRustWrites) {
              const curCtrl = this.control(task.id);
              if (curCtrl) this.pendingTargetControls.set(task.id, { ...curCtrl, operation_id: operationId });
              void this.enqueueActionWrite({
                kind: "dotsActionTargetControl",
                mode: "updateOp",
                taskId: task.id,
                operationId,
                expectedOperationId: null,
                state: null,
                watchesAction: null,
                watchesInputVersion: null,
                scheduleOps: [],
                receiptId: null,
                receiptOutcome: null,
              }, "resumeUpdateOp").catch(() => undefined);
            } else {
              this.fixture.prepare("UPDATE dots_target_controls SET operation_id=? WHERE task_id=?").run(operationId, task.id);
            }
          }
          if (!previous) {
            if (this.db.fixtureConnection) this.assertScheduleSource(sourceId);
            this.assertAdmission(request);
          }
          if (deferred && this.db.fixtureConnection) this.deferred.reserve(deferred.id, operationId);
          const remember = () => resumed && !followUp ? this.followups.rememberResume(request, deliverySource, resumed,
            [input.text?.trim(), calendar].filter(Boolean).join("\n"), currentDeliveryInstruction, Boolean(unblocked), input.completionItems, completionSource)
            : this.followups.remember(request, sourceId, [message, calendar].filter(Boolean).join("\n"), steps,
              currentDeliveryInstruction, completionSource, input.completionItems);
          const link = () => this.link(request, deliverySource, input.action === "steer" || continuePlan || Boolean(foreground?.priorOperationId),
            deferred && !this.db.fixtureConnection ? { id: deferred.id, conversationId: deferred.conversationId, originalTaskId: deferred.taskId } : undefined);
          if (!this.db.fixtureConnection) {
            const committedLink = (async () => {
              await this.assertScheduleSource(sourceId);
              await remember();
              for (const anchor of splitAnchors) await this.followups.anchorAssignment(anchor.operationId, anchor.quote, true);
              if (creating && assignment) await this.followups.anchorAssignment(operationId, assignment, splitAnchors.length > 0);
              await link();
            })();
            return { alreadyLinked: false, committedLink };
          }
          remember();
          for (const anchor of splitAnchors) this.followups.anchorAssignment(anchor.operationId, anchor.quote, true);
          if (creating && assignment) this.followups.anchorAssignment(operationId, assignment, splitAnchors.length > 0);
          const committedLink = link();
          if (foreground?.revisions) this.foreground.linked(sourceId);
          return { alreadyLinked: false, committedLink };
        };
        ({ alreadyLinked, committedLink } = this.requiresRustWrites ? linkPhase() : this.fixture.transaction(linkPhase)());
      }
      if (committedLink) {
        await committedLink;
      }
      if (foreground?.revisions && !this.db.fixtureConnection) await this.foreground.markLinked(sourceId);
      let persisted: string | undefined;
      if (alreadyLinked && (foreground?.revisions || continuationIdentity)) {
        if (core) {
          const replay = await this.readActionData<{ status: string; request_json: string | null } | null>({
            kind: "delegationReplay", operationId, taskId: task.id,
          }, "persistedReplay");
          persisted = replay?.status === "pending" ? replay.request_json ?? undefined : undefined;
        } else {
          persisted = this.fixture.prepare(
            "SELECT request_json FROM dots_delegations WHERE operation_id=? AND status='pending'"
          ).pluck().get(operationId) as string | undefined;
        }
      }
      result = previous ?? await (alreadyLinked
        ? (async () => await this.agent.findSubmission(task.id, operationId) ??
            (persisted ? this.agent.prompt(JSON.parse(persisted) as AgentPromptRequest, { durableAdmissionOnly: true }) : undefined))()
        : this.agent.prompt(request, { durableAdmissionOnly: true }));
    } catch (error) {
      await this.abandonDelegation(task.id, operationId, error, newTask);
      throw error;
    }
    return this.delegationAdmission(task, operationId, result, goal?.id);
  }

  /**
   * 建任务之后才发生的失败（模型解析、运行时缺失、执行目录不可用等）：
   * 给这条委派写下失败原因，并把「本次刚建、从未开始执行」的空壳任务移出排队。
   * 已有内容的原任务只记本次失败，不改它自己的状态。
   */
  private async abandonDelegation(taskId: string, operationId: string, error: unknown, createdTask: boolean): Promise<void> {
    const reason = (error instanceof Error ? error.message : String(error ?? "")).trim() || "委派未受理";
    this.hooks.failed?.(taskId, operationId, reason);
    if (createdTask) await this.failUndelegatedTask(taskId, reason);
    this.hooks.changed?.();
  }

  /** 从未开始执行的任务直接进终态：看板离开 pending，失败原因随卡片与通知可见；重跑时仍可复用同一任务。 */
  private async failUndelegatedTask(taskId: string, reason: string): Promise<void> {
    const task = this.coreReader ? await this.db.readTask(taskId, { includeExpertBinding: false }) : this.db.getTask(taskId);
    if (!task) return;
    if (this.requiresRustWrites) {
      const updatedAt = Date.now();
      if (this.pendingFailedTasks.has(taskId) || (task.status && task.status !== "planning" && task.status !== "pending")) return;
      this.pendingFailedTasks.add(taskId);
      void this.enqueueActionWrite({ kind: "dotsActionFailUndelegatedTask", taskId, updatedAt }, "failUndelegatedTask")
        .catch(() => undefined);
      this.hooks.failedTask?.({ taskId, title: task.title, reason });
      return;
    }
    const updated = this.fixture.prepare("UPDATE tasks SET status='failed',updated_at=? WHERE id=? AND (status IS NULL OR status IN ('planning','pending'))")
      .run(Date.now(), taskId);
    if (!updated.changes) return;
    this.hooks.failedTask?.({ taskId, title: task.title, reason });
  }

  private separateAssignments(source: string, first: string, second: string) {
    const a = source.indexOf(first);
    const b = source.indexOf(second);
    return a >= 0 && b >= 0 && a === source.lastIndexOf(first) && b === source.lastIndexOf(second)
      && (a + first.length <= b || b + second.length <= a);
  }

  private spaceReceipt(operation: string) {
    const pending = this.pendingControlReceipts.get(operation);
    const id = pending?.outcome === "space_changed"
      ? pending.targetTaskId
      : (this.fixture.prepare("SELECT target_task_id FROM dots_control_receipts WHERE operation_id=? AND outcome='space_changed'").pluck().get(operation) as string | undefined);
    return id ? spaceLink(this.space(id)) : undefined;
  }

  private async spaceReceiptAsync(operation: string) {
    if (!this.coreReader) return this.spaceReceipt(operation);
    const pending = this.pendingControlReceipts.get(operation);
    let id = pending?.outcome === "space_changed" ? pending.targetTaskId : undefined;
    if (!id) {
      const row = await this.readActionData<{ target_task_id: string; outcome: string } | null>({
        kind: "controlReceipt", operationId: operation,
      }, "spaceReceipt");
      if (row?.outcome === "space_changed") id = row.target_task_id;
    }
    return id ? spaceLink(await this.spaceAsync(id)) : undefined;
  }

  private async changeSpaceOnce(operation: string, mutate: () => Promise<string> | string) {
    if (this.requiresRustWrites) {
      const saved = await this.spaceReceiptAsync(operation);
      if (saved) {
        this.hooks.changed?.();
        return saved;
      }
      const id = await mutate();
      await this.enqueueActionWrite({ kind: "dotsActionSpaceReceipt", operation, spaceId: id }, "spaceReceipt");
      this.pendingControlReceipts.set(operation, { targetTaskId: id, outcome: "space_changed" });
      this.hooks.changed?.();
      return spaceLink(await this.spaceAsync(id));
    }
    const savedBefore = this.spaceReceipt(operation);
    if (savedBefore) {
      this.hooks.changed?.();
      return savedBefore;
    }
    const mutatedId = await mutate();
    const space = this.fixture.transaction(() => {
      const saved = this.spaceReceipt(operation);
      if (saved) return saved;
      this.fixture.prepare("INSERT INTO dots_control_receipts VALUES(?,?,'space_changed')").run(operation, mutatedId);
      return spaceLink(this.space(mutatedId));
    }).immediate();
    this.hooks.changed?.();
    return space;
  }

  private async controlTask(task: TaskDto, action: "pause" | "stop", identity: string, expected?: string | null) {
      const core = this.coreReader;
      const allowed = core ? await this.readAllowsCoreResult(task.id) : this.allowsResult(task.id);
      const outcome = async (control: string) => allowed
        ? { ...(core ? await this.summaryAsync(task) : this.summary(task)), control, resumedBy: "resume" }
        : { id: task.id, control };
      const pendingExisting = this.pendingControlReceipts.get(identity);
      const existing = pendingExisting ?? (core
        ? (await this.readActionData<{ outcome: string } | null>({ kind: "controlReceipt", operationId: identity }, "controlTaskReceipt")) ?? undefined
        : (this.fixture.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=?").get(identity) as { outcome: string } | undefined));
      if (existing) return outcome(existing.outcome);
      if (!allowed && expected === undefined) {
        const last = (await this.listRows()).filter(row => row.taskId === task.id).at(-1);
        const watches = core ? await this.watches.readList(task.id) : this.watches.list(task.id);
        const schedules = await this.agent.dotsScheduleIdsAsync(false, { taskId: task.id });
        const hasFollowups = watches.length || schedules.length;
        if (!last && !hasFollowups) throw new Error("没有可控制的既有 Dots 事项");
        expected = null;
        if (last && ["pending","running","blocked"].includes(last.status)) {
          const receipt = (await this.agent.findSubmission(task.id,last.id))?.receipt;
          const version = await this.agent.dotsInputVersion(task.id);
          if (receipt && JSON.parse(version)[1] === receipt.submissionId) expected = version;
        }
      }
      if (this.requiresRustWrites) {
        const state = action === "pause" ? "paused" : "stopped";
        await this.watches.controlTargetAsync(task.id, action);
        for (const id of await this.agent.dotsScheduleIdsAsync(false, {taskId: task.id})) {
          if (action === "stop") await this.agent.controlDotsScheduleAsync(id, "stop");
          else await this.agent.holdDotsScheduleAsync(id, "task:" + task.id, true);
        }
        this.pendingControlReceipts.set(identity, { targetTaskId: task.id, outcome: "stop_outcome_unknown" });
        this.pendingTargetControls.set(task.id, { state, operation_id: identity });
        await this.enqueueActionWrite({
          kind: "dotsActionTargetControl",
          mode: "control",
          taskId: task.id,
          operationId: identity,
          expectedOperationId: null,
          state,
          watchesAction: null,
          watchesInputVersion: null,
          scheduleOps: [],
          receiptId: null,
          receiptOutcome: null,
        }, "controlTask");
        const control = expected === null ? "future_work_only" : await this.agent.stopDotsTarget(task.id, expected);
        this.pendingControlReceipts.set(identity, { targetTaskId: task.id, outcome: control });
        await this.enqueueActionWrite({ kind: "dotsActionControlUpdateOutcome", operationId: identity, outcome: control }, "controlTaskOutcome");
        this.hooks.changed?.();
        return outcome(control);
      }
      this.fixture.transaction(() => {
        this.watches.controlTarget(task.id, action);
        const fixtureAgent = this.agent.dotsFixtureActions();
        for (const id of fixtureAgent.dotsScheduleIds(false, {taskId: task.id})) {
          if (action === "stop") fixtureAgent.controlDotsSchedule(id, "stop");
          else fixtureAgent.holdDotsSchedule(id, "task:" + task.id, true);
        }
        this.fixture.prepare("INSERT INTO dots_control_receipts(operation_id,target_task_id,outcome) VALUES(?,?,?)").run(identity, task.id, "stop_outcome_unknown");
        this.fixture.prepare(`INSERT INTO dots_target_controls(task_id,state,operation_id) VALUES(?,?,?)
          ON CONFLICT(task_id) DO UPDATE SET state=excluded.state,operation_id=excluded.operation_id`).run(task.id, action === "pause" ? "paused" : "stopped", identity);
      })();
      const control = expected === null ? "future_work_only" : await this.agent.stopDotsTarget(task.id, expected);
      this.fixture.prepare("UPDATE dots_control_receipts SET outcome=? WHERE operation_id=?").run(control, identity);
      this.hooks.changed?.();
      return outcome(control);
  }

  private async controlBatch(source: string, action: "pause" | "stop", spaceId?: string) {
    const core = this.coreReader;
    if (spaceId) await this.spaceAsync(spaceId, true);
    const id = JSON.stringify([source, action, spaceId]);
    type Selection = { tasks: Array<{ taskId: string; expected: string | null }>; schedules: string[] };
    const saved = this.pendingControlBatches.has(id)
      ? { selection: this.pendingControlBatches.get(id)! }
      : core
        ? (await this.readActionData<{ selection: string } | null>({ kind: "controlBatch", id }, "controlBatch")) ?? undefined
        : (this.fixture.prepare("SELECT selection FROM dots_control_batches WHERE id=?").get(id) as {selection:string} | undefined);
    let selection: Selection;
    if (saved) selection = JSON.parse(saved.selection);
    else {
      const unsettled = new Set(core
        ? (await this.readActionData<Array<{ operation_id: string }>>({ kind: "unsettledReplyOps" }, "controlBatchUnsettled")).map(r => r.operation_id)
        : (this.fixture.prepare("SELECT DISTINCT operation_id FROM dots_reply_events WHERE settled=0")
            .pluck().all() as string[]));
      const linked = new Map((await this.listRows()).filter(row =>
        ["pending","running","blocked"].includes(row.status) || unsettled.has(row.id)).map(row => [row.taskId,row.id]));
      const subscriptions = (core ? await this.watches.readList() : this.watches.list()).filter(row => ["watching","sending","paused"].includes(row.state));
      const dbPaused = core
        ? (await this.readActionData<Array<{ task_id: string }>>({ kind: "pausedTasks" }, "controlBatchPaused")).map(r => r.task_id)
        : (this.fixture.prepare("SELECT task_id FROM dots_target_controls WHERE state='paused'").all() as {task_id:string}[]).map(r => r.task_id);
      const pausedSet = new Set(dbPaused);
      for (const [tid, pendingCtrl] of this.pendingTargetControls) {
        if (pendingCtrl?.state === "paused") pausedSet.add(tid);
        else pausedSet.delete(tid);
      }
      const schedules = await this.agent.dotsScheduleIdsAsync(false, spaceId ? { spaceId } : undefined);
      const scheduleOwners = new Set((await Promise.all(schedules.map(schedule => this.agent.dotsScheduleOwnerTaskAsync(schedule))))
        .filter((sid): sid is string => sid !== undefined));
      const targets = new Set([...linked.keys(), ...subscriptions.map(row => row.taskId), ...pausedSet, ...scheduleOwners]);
      const tasks: Selection["tasks"] = [];
      const spacesById = core ? new Map((await this.db.readSpaces()).map(s => [s.id, s])) : undefined;
      for (const taskId of targets) {
        const task = core ? await this.db.readTask(taskId, { includeExpertBinding: false }) : this.db.getTask(taskId);
        const isOrdinary = task ? (core ? await this.ordinaryAsync(task, spacesById) : this.ordinary(task)) : false;
        const archived = core ? await this.db.isTaskEffectiveArchivedAsync(taskId) : this.db.isTaskEffectiveArchived(taskId);
        const trashed = (core ? (await this.db.readTaskExecutionWorkspaceState(taskId))?.state : this.db.getTaskExecutionWorkspaceState(taskId)?.state) === "trashed";
        if (!task || !isOrdinary || task.externalAgentPin || (spaceId && task.spaceId !== spaceId) || archived || trashed) continue;
        const link = linked.get(taskId);
        const hasFollowups = scheduleOwners.has(taskId) || subscriptions.some(row => row.taskId === taskId);
        let expected: string | null = null;
        if (link) {
          const accepted = await this.agent.findSubmission(taskId, link);
          if (accepted?.receipt && (["placed","queued"].includes(accepted.receipt.status) || unsettled.has(link))) {
            const version = await this.agent.dotsInputVersion(taskId);
            if (JSON.parse(version)[1] === accepted.receipt.submissionId) expected = version;
            else if (!hasFollowups) continue;
          } else if (accepted?.receipt && !hasFollowups) continue;
        }
        tasks.push({taskId, expected});
      }
      selection = { tasks, schedules };
      if (this.requiresRustWrites) {
        const selectionJson = JSON.stringify(selection);
        this.pendingControlBatches.set(id, selectionJson);
        await this.enqueueActionWrite({ kind: "dotsActionControlBatchSave", id, selectionJson }, "controlBatchSave");
      } else {
        this.fixture.prepare("INSERT OR IGNORE INTO dots_control_batches VALUES(?,?)").run(id, JSON.stringify(selection));
        selection = JSON.parse((this.fixture.prepare("SELECT selection FROM dots_control_batches WHERE id=?").get(id) as {selection:string}).selection);
      }
    }
    const schedules: Array<{ id: string; status: string } | { id: string; error: string }> = [];
    for (const scheduleId of selection.schedules) {
      try {
        if (this.requiresRustWrites) {
          const key = JSON.stringify([id,"schedule",scheduleId]);
          const prior = this.pendingControlReceipts.get(key)
            ?? (core
              ? (await this.readActionData<{ outcome: string } | null>({ kind: "controlReceipt", operationId: key }, "controlBatchScheduleReceipt")) ?? undefined
              : (this.fixture.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=?").get(key) as {outcome:string} | undefined));
          if (prior) {
            schedules.push({ id: scheduleId, status: prior.outcome });
            continue;
          }
          const owner = action === "pause" ? await this.agent.dotsScheduleOwnerTaskAsync(scheduleId) : undefined;
          const target = owner && selection.tasks.find(t => t.taskId === owner);
          const result = target ? await this.agent.holdDotsScheduleAsync(scheduleId, "task:" + target.taskId, true) : await this.agent.controlDotsScheduleAsync(scheduleId,action);
          this.pendingControlReceipts.set(key, { targetTaskId: DOTS_TASK_ID, outcome: result });
          await this.enqueueActionWrite({ kind: "dotsActionControlReceipt", operationId: key, targetTaskId: DOTS_TASK_ID, outcome: result, insertIgnore: false }, "controlBatchSchedule");
          schedules.push({ id: scheduleId, status: result });
        } else {
          const status = this.fixture.transaction(() => {
            const key = JSON.stringify([id,"schedule",scheduleId]);
            const prior = this.fixture.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=?").get(key) as {outcome:string} | undefined;
            if (prior) return prior.outcome;
            const fixtureAgent = this.agent.dotsFixtureActions();
            const owner = action === "pause" && fixtureAgent.dotsScheduleOwnerTask(scheduleId);
            const target = owner && selection.tasks.find(t => t.taskId === owner);
            const result = target ? fixtureAgent.holdDotsSchedule(scheduleId, "task:" + target.taskId, true) : fixtureAgent.controlDotsSchedule(scheduleId,action);
            this.fixture.prepare("INSERT INTO dots_control_receipts VALUES(?,?,?)").run(key,DOTS_TASK_ID,result);
            return result;
          })();
          schedules.push({ id: scheduleId, status });
        }
      }
      catch (error) { schedules.push({ id: scheduleId, error: String(error) }); }
    }
    const tasks = await Promise.all(selection.tasks.map(async ({taskId,expected}) => {
      try { return await this.controlTask(await this.taskAsync(taskId,spaceId,true),action,JSON.stringify([id,taskId]),expected); }
      catch (error) { return { id: taskId, error: String(error) }; }
    }));
    return { tasks, schedules };
  }
}
