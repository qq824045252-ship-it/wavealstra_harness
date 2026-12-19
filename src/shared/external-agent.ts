import type { AgentUiPatch, ChatMessageDto } from "./agent-ipc";

export type ExternalAgentId = "codex" | "claude" | "grok" | "cline" | "opencode" | "devin" | "agy" | "dim" | "command" | "dsh" | "sourceharness";
export type ExternalAgentProtocol = "acp";
/**
 * ACP 权限请求的应答策略（每个 Agent 独立配置，桌面「ACP 管理」或手机 ACP 面板可改）：
 *  - ask：每次都弹审批卡（默认，最安全，但会打断长任务）
 *  - auto-allow：自动挑一个 allow_* 选项放行（优先 allow_once，最小授权且不再阻塞）
 *  - auto-deny：自动挑一个 reject_* 选项拒绝（用于只想看分析、不许改文件的场景）
 */
export type ExternalAgentPermissionPolicy = "ask" | "auto-allow" | "auto-deny";

export const EXTERNAL_AGENT_PERMISSION_POLICIES: readonly ExternalAgentPermissionPolicy[] = ["ask", "auto-allow", "auto-deny"];

/** 未知/损坏值一律按 ask（绝不因为配置写错而静默放行）。 */
export function normalizeExternalAgentPermissionPolicy(raw: unknown): ExternalAgentPermissionPolicy {
  return raw === "auto-allow" || raw === "auto-deny" ? raw : "ask";
}

/** agentId → 策略的配置表归一化：丢掉非法 key/value，只保留非默认项。 */
export function normalizeExternalAgentPermissionPolicies(raw: unknown): Record<string, ExternalAgentPermissionPolicy> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const result: Record<string, ExternalAgentPermissionPolicy> = {};
  for (const [agentId, value] of Object.entries(raw as Record<string, unknown>)) {
    const id = agentId.trim();
    if (!id) continue;
    const policy = normalizeExternalAgentPermissionPolicy(value);
    if (policy !== "ask") result[id] = policy;
  }
  return Object.keys(result).length ? result : undefined;
}

/**
 * 按策略挑选要回传的 ACP 选项。返回 undefined = 该策略下没有合适选项，
 * 调用方必须退回「询问用户」，不能凭猜放行/拒绝。
 */
export function resolvePolicyPermissionOptionId(
  policy: ExternalAgentPermissionPolicy,
  options: ReadonlyArray<{ optionId: string; kind: string }>,
): string | undefined {
  if (policy === "ask") return undefined;
  const matches = (prefix: "allow" | "reject"): Array<{ optionId: string; kind: string }> =>
    options.filter((option) => option.kind.startsWith(prefix));
  const wanted = policy === "auto-allow" ? matches("allow") : matches("reject");
  if (!wanted.length) return undefined;
  // 优先 once（最小授权），没有再取 always
  const once = wanted.find((option) => !option.kind.endsWith("always"));
  return (once ?? wanted[0]).optionId;
}
export type ExternalAgentAvailability = "ready" | "missing" | "adapter";
export type ExternalAgentRunStatus = "starting" | "working" | "blocked" | "waiting_permission" | "completed" | "failed" | "cancelled";

/** P3：对外投影区分「执行中」与「等待权限确认」（兼容现有 blocked 存储值）。 */
export function externalAgentDisplayStatus(run: { status: ExternalAgentRunStatus; pendingPermissions?: readonly unknown[] }): "working" | "waiting_permission" | ExternalAgentRunStatus {
  if (run.status === "blocked" || run.status === "waiting_permission" || (run.pendingPermissions?.length ?? 0) > 0) {
    return "waiting_permission";
  }
  return run.status;
}
export type ExternalAgentContinuationMode = "new" | "resume" | "load" | "fallback_new";
export type DelegatedRunVerificationStatus = "not_verified" | "workspace_observed";
export type DelegatedRunRecoveryState = "none" | "resume-available" | "new-run-required";

/** ACP 失败的结构化分类（主进程 classifyExternalAgentError 产出，界面据此给原因与重试）。 */
export type ExternalAgentErrorKind = "workspace_locked" | "auth_required" | "process_crashed" | "upstream_error" | "unknown";

export const EXTERNAL_AGENT_ERROR_LABELS: Record<ExternalAgentErrorKind, string> = {
  workspace_locked: "工作目录被占用",
  auth_required: "需要登录",
  process_crashed: "进程异常退出",
  upstream_error: "上游请求失败",
  unknown: "执行失败",
};

/**
 * ACP PromptResponse.stopReason 里表示「单轮预算用尽、任务并未做完」的两个值。
 * 宿主会在同一 session 上受控续跑；续跑次数用尽时 run 仍算传输完成，
 * 但界面必须显示「已暂停（达轮次上限）」而不是「已完成」。
 */
export const EXTERNAL_AGENT_BUDGET_STOP_REASONS = ["max_turn_requests", "max_tokens"] as const;

export function isExternalAgentBudgetStopReason(reason: string | undefined | null): boolean {
  return Boolean(reason) && (EXTERNAL_AGENT_BUDGET_STOP_REASONS as readonly string[]).includes(reason!);
}

/** 同工作区排队信息：只在 run 等待工作区锁时存在，取得锁后立即清空。 */
export interface ExternalAgentQueueInfoDto {
  /** 正在占用该工作区的 run。 */
  blockingRunId: string;
  blockingTaskTitle?: string;
  /** 1 = 下一个拿到锁。 */
  position: number;
}

export interface DelegatedRunCapabilitiesDto {
  cancelSupported: boolean;
  resumeSupported: boolean;
}

/** ACP PromptResponse.usage: per prompt, aggregated across its model turns. */
export interface DelegatedRunUsageDto {
  inputTokens: number;
  cachedReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface DelegatedRunVerificationDto {
  status: DelegatedRunVerificationStatus;
  /** Observation/verification evidence only; never implies business correctness. */
  message: string;
}

export interface DelegatedRunRecoveryDto {
  state: DelegatedRunRecoveryState;
  message?: string;
}

export interface DelegatedRunDiagnosticsDto {
  protocol: ExternalAgentProtocol;
  commandLabel: string;
  adapterKind?: "native" | "official" | "community";
}

/** ACP 会话级配置项（session/new|load|resume 的 configOptions）归一化后的下拉值。 */
export interface ExternalAgentConfigOptionValueDto {
  value: string;
  name: string;
  description?: string;
  /** select group 展平后保留的分组名。 */
  group?: string;
}

/**
 * ACP 会话级配置项（模型 / 会话模式 / 思考档位等）。
 * select：currentValue 为当前 valueId，options 为可选值（group 已展平）；
 * boolean：currentValue 为 true/false。
 */
export interface ExternalAgentConfigOptionDto {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: ExternalAgentConfigOptionValueDto[];
}

/** 用户在 ACP 管理页保存的会话选项偏好：configId → value（select valueId 或 boolean）。 */
export type ExternalAgentConfigSelections = Record<string, string | boolean>;

export interface ExternalAgentSetConfigOptionRequest {
  agentId: ExternalAgentId;
  configId: string;
  /** 传入 undefined/null/"" 表示清除偏好，回到 Agent 默认值。 */
  value?: string | boolean | null;
}

const MAX_CONFIG_OPTIONS_PER_AGENT = 24;
const MAX_CONFIG_OPTION_VALUES = 400;

export function normalizeExternalAgentConfigOption(raw: unknown): ExternalAgentConfigOptionDto | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const type = record.type === "boolean" ? "boolean" : record.type === "select" ? "select" : null;
  if (!id || !name || !type) return null;
  const dto: ExternalAgentConfigOptionDto = { id, name, type, currentValue: "" };
  if (typeof record.description === "string" && record.description.trim()) dto.description = record.description;
  if (typeof record.category === "string" && record.category.trim()) dto.category = record.category;
  if (type === "boolean") {
    dto.currentValue = record.currentValue === true;
    return dto;
  }
  dto.currentValue = typeof record.currentValue === "string" ? record.currentValue : "";
  const options: ExternalAgentConfigOptionValueDto[] = [];
  if (Array.isArray(record.options)) {
    for (const item of record.options) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const value = typeof entry.value === "string" ? entry.value : "";
      const valueName = typeof entry.name === "string" ? entry.name.trim() : "";
      if (!value || !valueName) continue;
      const valueDto: ExternalAgentConfigOptionValueDto = { value, name: valueName };
      if (typeof entry.description === "string" && entry.description.trim()) valueDto.description = entry.description;
      if (typeof entry.group === "string" && entry.group.trim()) valueDto.group = entry.group;
      options.push(valueDto);
      if (options.length >= MAX_CONFIG_OPTION_VALUES) break;
    }
  }
  dto.options = options;
  return dto;
}

export function normalizeExternalAgentConfigOptions(raw: unknown): Record<string, ExternalAgentConfigOptionDto[]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const result: Record<string, ExternalAgentConfigOptionDto[]> = {};
  for (const [agentId, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!agentId.trim() || !Array.isArray(list)) continue;
    const options = list
      .map(normalizeExternalAgentConfigOption)
      .filter((item): item is ExternalAgentConfigOptionDto => item !== null)
      .slice(0, MAX_CONFIG_OPTIONS_PER_AGENT);
    if (options.length) result[agentId] = options;
  }
  return Object.keys(result).length ? result : undefined;
}

export function normalizeExternalAgentConfigSelections(raw: unknown): Record<string, ExternalAgentConfigSelections> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const result: Record<string, ExternalAgentConfigSelections> = {};
  for (const [agentId, selections] of Object.entries(raw as Record<string, unknown>)) {
    if (!agentId.trim() || !selections || typeof selections !== "object" || Array.isArray(selections)) continue;
    const normalized: ExternalAgentConfigSelections = {};
    for (const [configId, value] of Object.entries(selections as Record<string, unknown>)) {
      if (!configId.trim()) continue;
      if (typeof value === "string" && value.trim()) normalized[configId] = value;
      else if (typeof value === "boolean") normalized[configId] = value;
    }
    if (Object.keys(normalized).length) result[agentId] = normalized;
  }
  return Object.keys(result).length ? result : undefined;
}

export type ExternalAgentCancellationEvidence = "requested" | "agent-confirmed" | "process-terminated" | "unconfirmed";

export interface ExternalAgentCapabilityEvidence {
  protocolVersion: number;
  runtimeName?: string;
  runtimeVersion?: string;
  observedAt: number;
  midRunSteer: "unavailable-in-host";
  /** 握手声明的 agentCapabilities.promptCapabilities.image：真图片块能不能进 prompt。 */
  promptImage?: boolean;
  sessionRecovery: "resume-advertised" | "load-advertised" | "resume-observed" | "load-observed" | "not-advertised";
  cancellation?: Exclude<ExternalAgentCancellationEvidence, "requested">;
  toolEvents?: "observed";
  usage?: "context" | "turn" | "context-and-turn";
}

export interface ExternalAgentDescriptorDto {
  id: ExternalAgentId;
  name: string;
  protocol: ExternalAgentProtocol;
  available: boolean;
  availability: ExternalAgentAvailability;
  detail?: string;
  commandLabel: string;
  /** ACP 管理页开关；停用的 Agent 不出现在委托入口且 prompt 会被拒绝。 */
  enabled: boolean;
  capabilityEvidence?: ExternalAgentCapabilityEvidence;
  /** 最近一次 session/new|load|resume 或连通测试捕获的会话级配置项（模型/模式等）。 */
  configOptions?: ExternalAgentConfigOptionDto[];
  /** 用户为该 Agent 保存的会话选项偏好；建会话后自动应用。 */
  configSelections?: ExternalAgentConfigSelections;
  /** 权限应答策略；缺省 = ask（每次弹审批）。 */
  permissionPolicy?: ExternalAgentPermissionPolicy;
}

export interface ExternalAgentTestStepDto {
  id: "launch" | "initialize" | "session";
  label: string;
  ok: boolean;
  durationMs: number;
  detail?: string;
}

/** ACP 管理页连通性测试：启动进程 → initialize 握手 → session/new（必要时一次 authenticate 重试）。 */
export interface ExternalAgentTestResultDto {
  agentId: ExternalAgentId;
  ok: boolean;
  durationMs: number;
  steps: ExternalAgentTestStepDto[];
  sessionId?: string;
  resumeSupported?: boolean;
  capabilityEvidence?: ExternalAgentCapabilityEvidence;
  authMethods?: string[];
  /** 测试会话捕获到的会话级配置项（模型/模式等），已同步进设置缓存。 */
  configOptions?: ExternalAgentConfigOptionDto[];
  /** 非致命提示：例如已保存的会话选项应用失败。 */
  notes?: string[];
  error?: string;
}

/** Task-level persistent ACP pin：固定后该任务每轮自动续接最近一次可恢复 run。 */
export interface ExternalAgentPinDto {
  id: ExternalAgentId;
  name: string;
  pinnedAt?: number;
}

/**
 * 解析 pin 任务本轮应续接的 run：从消息尾向前找同 agent、已建立 session
 * （sessionReady）且 runtime 宣告可续聊（resumeSupported）的最近一次运行。
 * 找不到返回 undefined —— 调用方落新 session（首轮/无可续 run 均正确）。
 * 对运行期消息与重启后 history 恢复的消息同样适用（两者 externalAgent 字段同构）。
 */
export function resolveExternalAgentContinuationRunId(
  messages: ReadonlyArray<{
    externalAgent?: {
      id: string;
      runId?: string;
      sessionReady?: boolean;
      resumeSupported?: boolean;
    };
  }>,
  agentId: string,
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const external = messages[index]?.externalAgent;
    if (!external || external.id !== agentId) continue;
    if (!external.runId || !external.sessionReady || external.resumeSupported !== true) continue;
    return external.runId;
  }
  return undefined;
}

export interface ExternalAgentPromptRequest {
  taskId: string;
  agentId: ExternalAgentId;
  /** Full execution prompt, including hidden MyBuddy context blocks. */
  text: string;
  /** User-visible bubble text, persisted separately so hidden context never leaks on reload. */
  displayText?: string;
  userMessageId: string;
  assistantMessageId: string;
  attachments?: Array<{ name: string; path: string }>;
  additionalDirectories?: string[];
  /** P2：用户「加入聊天」抓取元素引用；由宿主解析后追加到本轮消息尾部。 */
  selections?: import("./selection").ChatSelectionRef[];
  /** Explicit continuation request. Runtime resolves the source run/session authoritatively. */
  continueFromRunId?: string;
  /**
   * pinned ACP 任务默认 true：恢复失败或 Agent 不支持 resume/load 时直接报错暴露，
   * 禁止静默降级到 fallback_new。
   */
  strictResume?: boolean;
}

export interface ExternalAgentPromptResult {
  runId: string;
  queued: true;
}

export interface ExternalAgentPermissionOptionDto {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

/** 一次等待中的 ACP 权限请求（run 快照投影，供桌面/手机共用审批 UI） */
export interface DelegatedRunPendingPermissionDto {
  toolCallId: string;
  tool: string;
  summary: string;
  detail?: string;
  options: ExternalAgentPermissionOptionDto[];
}

export interface ExternalAgentResolvePermissionRequest {
  runId: string;
  toolCallId: string;
  optionId: string;
}

export interface ExternalAgentRunDto {
  runId: string;
  /** Backward-compatible task id; product-level delegated runs expose the same value as parentTaskId. */
  taskId: string;
  parentTaskId: string;
  agentId: ExternalAgentId;
  agentName: string;
  agent: { id: ExternalAgentId; name: string };
  protocol: ExternalAgentProtocol;
  status: ExternalAgentRunStatus;
  cwd: string;
  sessionId?: string;
  userMessageId: string;
  assistantMessageId: string;
  startedAt: number;
  completedAt?: number;
  error?: string;
  /** 结构化失败分类；`error` 只保留一行中文原因。 */
  errorKind?: ExternalAgentErrorKind;
  /** 去噪后的 stderr/原始错误，供「诊断详情」折叠展示。 */
  errorDiagnostic?: string;
  /** ACP PromptResponse.stopReason（末轮）。用于区分「做完」与「触达轮次上限暂停」。 */
  stopReason?: string;
  /** 本 run 内由宿主发起的同 session 自动续跑次数。 */
  autoContinueCount?: number;
  /** 等待同工作区上一个 ACP 进程退出时的排队投影；取得锁后不存在。 */
  queueInfo?: ExternalAgentQueueInfoDto;
  /** Monotonic cursor for streamed text/tool updates; consumers may poll from this watermark. */
  outputCursor: number;
  /** Artifact ids registered by MyBuddy for this delegated run's assistant message. */
  artifactRefs: string[];
  /**
   * 当前等待用户授权的 ACP 权限请求（status === "blocked" 时非空）。
   * 手机端无法读取进程状态，必须从 run 快照里拿到选项才能渲染审批卡片。
   */
  pendingPermissions: DelegatedRunPendingPermissionDto[];
  capabilities: DelegatedRunCapabilitiesDto;
  cancellationEvidence?: ExternalAgentCancellationEvidence;
  verification: DelegatedRunVerificationDto;
  recovery: DelegatedRunRecoveryDto;
  diagnostics: DelegatedRunDiagnosticsDto;
  continuedFromRunId?: string;
  continuationMode?: ExternalAgentContinuationMode;
  usage?: DelegatedRunUsageDto;
  /** Latest ACP usage_update context figures, when the agent reports them. */
  contextUsedTokens?: number;
  contextWindowTokens?: number;
}

export interface ExternalAgentHistoryDto {
  messages: ChatMessageDto[];
  runs: ExternalAgentRunDto[];
}

export interface ExternalAgentUiEvent {
  runId: string;
  taskId: string;
  agentId: ExternalAgentId;
  agentName: string;
  protocol: ExternalAgentProtocol;
  assistantMessageId: string;
  sessionId?: string;
  continuationMode?: ExternalAgentContinuationMode;
  resumeSupported: boolean;
  recoveryState: DelegatedRunRecoveryState;
  verificationStatus: DelegatedRunVerificationStatus;
  outputCursor: number;
  artifactRefs: string[];
  usage?: DelegatedRunUsageDto;
  contextUsedTokens?: number;
  contextWindowTokens?: number;
  stopReason?: string;
  autoContinueCount?: number;
  errorKind?: ExternalAgentErrorKind;
  errorDiagnostic?: string;
  patch: AgentUiPatch;
}

export const ExternalAgentIpc = {
  listAgents: "external-agent:listAgents",
  setEnabled: "external-agent:setEnabled",
  setConfigOption: "external-agent:setConfigOption",
  test: "external-agent:test",
  prompt: "external-agent:prompt",
  cancel: "external-agent:cancel",
  resolvePermission: "external-agent:resolvePermission",
  history: "external-agent:history",
  active: "external-agent:active",
  event: "external-agent:event",
} as const;
