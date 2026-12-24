import { randomUUID } from "node:crypto";
import { commandCodeAcpEnv, devinDesktopBundledCli, spawnExternalCliCommand, whereFirst } from "../platform/apps";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type { AppDatabase } from "../db/AppDatabase";
import { killProcessTree } from "../platform/processes";
import { getExpertsDir, getSkillsDir } from "../paths";
import { snapshotWorkspace } from "../workspace/WorkspaceService";
import { classifyExternalAgentError, type ExternalAgentFailure } from "./ExternalAgentErrorClassifier";
import { buildExternalAgentPromptBlocks, MAX_INLINE_IMAGE_BYTES } from "./ExternalAgentPromptBlocks";
import type { AgentUiPatch, ChatToolCallDto } from "../../shared/agent-ipc";
import { DOTS_TASK_ID } from "../../shared/dots";
import type {
  ExternalAgentCapabilityEvidence,
  ExternalAgentCancellationEvidence,
  ExternalAgentConfigOptionDto,
  ExternalAgentConfigOptionValueDto,
  ExternalAgentConfigSelections,
  ExternalAgentDescriptorDto,
  ExternalAgentErrorKind,
  ExternalAgentHistoryDto,
  ExternalAgentId,
  ExternalAgentContinuationMode,
  DelegatedRunUsageDto,
  ExternalAgentPermissionOptionDto,
  ExternalAgentPermissionPolicy,
  ExternalAgentPromptRequest,
  ExternalAgentPromptResult,
  ExternalAgentResolvePermissionRequest,
  ExternalAgentRunDto,
  ExternalAgentRunStatus,
  ExternalAgentTestResultDto,
  ExternalAgentTestStepDto,
  ExternalAgentUiEvent,
} from "../../shared/external-agent";
import {
  isExternalAgentBudgetStopReason,
  normalizeExternalAgentPermissionPolicy,
  resolvePolicyPermissionOptionId,
} from "../../shared/external-agent";

interface Manifest {
  id: ExternalAgentId;
  name: string;
  nativeCommand?: string;
  nativeArgs?: string[];
  requiredCli?: string;
  adapterPackage?: string;
  adapterKind?: "official" | "community";
  commandLabel: string;
  /** 未检测到 nativeCommand 时给用户的安装提示（仅用于 detail 文案）。 */
  installHint?: string;
}

const MANIFESTS: Manifest[] = [
  { id: "codex", name: "Codex", requiredCli: "codex", adapterPackage: "@agentclientprotocol/codex-acp", commandLabel: "codex-acp" },
  { id: "claude", name: "Claude", adapterPackage: "@agentclientprotocol/claude-agent-acp", commandLabel: "claude-agent-acp" },
  { id: "grok", name: "Grok", nativeCommand: "grok", nativeArgs: ["agent", "stdio"], commandLabel: "grok agent stdio" },
  { id: "cline", name: "Cline", nativeCommand: "cline", nativeArgs: ["--acp"], commandLabel: "cline --acp" },
  { id: "opencode", name: "OpenCode", nativeCommand: "opencode", nativeArgs: ["acp"], commandLabel: "opencode acp" },
  { id: "devin", name: "Devin", nativeCommand: "devin", nativeArgs: ["acp"], commandLabel: "devin acp" },
  { id: "agy", name: "Antigravity", requiredCli: "agy", adapterPackage: "@ovftank/agy-acp", adapterKind: "community", commandLabel: "agy-acp" },
  { id: "dim", name: "DIM", nativeCommand: "dim", nativeArgs: ["acp"], commandLabel: "dim acp" },
  { id: "command", name: "Command Code", requiredCli: "cmdc", adapterPackage: "command-code-acp", adapterKind: "community", commandLabel: "command-code-acp" },
  // DeepSeek Harness 的 ACP 服务是 profile，不是独立 bin：`dsh --profile acp`
  // 在 stdio 上提供 ACP v1（initialize / session new|resume|list|close / prompt）。
  { id: "dsh", name: "DeepSeek Harness", nativeCommand: "dsh", nativeArgs: ["--profile", "acp"], commandLabel: "dsh --profile acp", installHint: "npm install -g @deepseek-ai/dsh" },
  // SourceHarness 原生提供 `source_harness acp`（ACP v1，stdio）；session/new
  // 以客户端传入的 cwd 作为工作区。二进制需在 PATH 上。
  { id: "sourceharness", name: "SourceHarness", nativeCommand: "source_harness", nativeArgs: ["acp"], commandLabel: "source_harness acp", installHint: "cargo install --path <SourceHarness 仓库>" },
];

const DEFAULT_DEVIN_WINDSURF_VERSION = "1.110.1";
const TEST_TIMEOUT_MS = 60_000;
/** 同工作区串行：先给 ACP 子进程这么长时间自行退出，再整树兜底。 */
const EXIT_BARRIER_GRACE_MS = 1_200;
/** 退出屏障总预算：超时也释放工作区锁，绝不把同工作区永久卡死。 */
const EXIT_BARRIER_TIMEOUT_MS = 3_000;
/** 单 run 内同 session 自动续跑上限（触达单轮预算后）。 */
const MAX_AUTO_CONTINUES = 3;
const AUTO_CONTINUE_PROMPT = "请继续完成未完成的工作，完成后给出简明总结。";
const EMPTY_REPLY_NUDGE_PROMPT = "请用 2-3 句话总结刚才工具执行的结果和当前状态。";
/** 外部 ACP 会话占锁（用户在别的终端开着同一工作区）时的短退避。 */
const WORKSPACE_LOCK_BACKOFF_MS = [1_000, 2_500] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
}

/** 等子进程真正退出（exit 事件），超时返回 false；已退出直接 true。 */
function waitForProcessExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    child.once("exit", onExit);
    // 事件可能在注册监听前就已触发：注册后立刻复核一次退出码。
    if (child.exitCode !== null || child.signalCode !== null) finish(true);
  });
}

/** ACP Agent 用「工作区已有打开会话」拒绝时的可重试特征。 */
function isWorkspaceLockError(message: string): boolean {
  // SourceHarness 的三种真实文案：
  //   Workspace already has an open SourceHarness session: …
  //   Session is already open or cannot be locked: …
  //   lock acquisition failed because the operation would block and stayed blocked for Ns
  return /lock acquisition failed/i.test(message)
    || /already has an open/i.test(message)
    || /already open or cannot be locked/i.test(message);
}

/** 明确不可恢复的 session 错误：这类失败不能把旧 sessionId 当作可续聊凭证。 */
function isUnrecoverableSessionError(message: string): boolean {
  return /session (?:does not exist|not found|unknown|expired)/i.test(message)
    || /unknown session/i.test(message)
    || /session_not_found/i.test(message);
}

function isTerminalAuthMethod(method: acp.AuthMethod): boolean {
  return "type" in method && method.type === "terminal";
}

function parseExtensionParams(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params)
    ? params as Record<string, unknown>
    : {};
}

interface StoredTool {
  id: string;
  tool: string;
  summary: string;
  detail?: string;
  output?: string;
  status: "pending_approval" | "running" | "success" | "error" | "denied";
}

interface ActiveRun {
  dto: ExternalAgentRunDto;
  process?: ChildProcessWithoutNullStreams;
  context?: acp.ClientContext;
  sessionId?: string;
  replayingHistory?: boolean;
  continuation?: { sourceRunId: string; sessionId: string };
  cancelled: boolean;
  capability?: ExternalAgentCapabilityEvidence;
  runtimeKey?: string;
  terminatedLocally?: boolean;
  /** 取得/等待的工作区串行键（`agentId:cwd` 归一化后小写）。 */
  workspaceKey?: string;
  /** 已写入 final_text 的字符数：用于「只有工具、没有正文」的收口判断。 */
  finalTextChars?: number;
  /** 本 run 收到的 tool_call 数：同样用于空正文收口判断。 */
  toolCalls?: number;
  /** 空正文收口只允许一次。 */
  emptyReplyNudged?: boolean;
  /** prompt 循环已结束：取消计时器据此判断是否还需要强杀（池化后强杀会丢掉常驻进程）。 */
  promptFinished?: boolean;
  cancelKillTimer?: ReturnType<typeof setTimeout>;
}

interface PendingPermission {
  runId: string;
  toolCallId: string;
  options: ExternalAgentPermissionOptionDto[];
  resolve: (response: acp.RequestPermissionResponse) => void;
}

interface WorkspaceGateWaiter {
  runId: string;
  taskId: string;
  granted: boolean;
  wake: () => void;
}

interface WorkspaceGate {
  holder?: { runId: string; taskId: string };
  waiters: WorkspaceGateWaiter[];
}

/**
 * 常驻 ACP 进程：同一 `agentId + cwd` 只保留 1 个，进程内可换 session。
 * 进程存活期间连接保持打开，后续 run 命中池后不再 spawn / initialize。
 */
interface PooledAcpProcess {
  key: string;
  manifest: Manifest;
  child: ChildProcessWithoutNullStreams;
  ctx?: acp.ClientContext;
  initialized?: acp.InitializeResponse;
  /** 启动该进程时的 CLI 指纹：二进制被升级/替换后不再复用旧进程。 */
  runtimeKey?: string;
  /** 当前挂在该进程上的 session（同一时刻最多 1 个）。 */
  sessionId?: string;
  /** Agent 是否宣告 `session/close`（SourceHarness 支持，关闭即释放工作区锁）。 */
  canClose: boolean;
  /** 换 session 时 close 失败：这份池项不可再用。 */
  closeFailed?: boolean;
  closed: boolean;
  busy: boolean;
  activeRun?: ActiveRun;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  stderr: string;
  ready: Promise<acp.InitializeResponse>;
  readyResolve: (initialized: acp.InitializeResponse) => void;
  readyReject: (error: unknown) => void;
  shutdown: Promise<void>;
  shutdownResolve: () => void;
  shutdownDone?: boolean;
  exited: Promise<void>;
  forceKilled?: boolean;
}

/**
 * ACP 会话级配置（configOptions）的读取/持久化门面：用户偏好（selections）
 * 与最近探测到的选项快照（options）都落在 AppSettings，由 main/index.ts 注入。
 */
export interface ExternalAgentSessionConfigStore {
  readSelections: (agentId: ExternalAgentId) => ExternalAgentConfigSelections;
  readOptions: (agentId: ExternalAgentId) => ExternalAgentConfigOptionDto[];
  writeOptions: (agentId: ExternalAgentId, options: ExternalAgentConfigOptionDto[]) => void;
}

/** acp.SessionConfigOption → DTO：select 的 group 结构展平为带 group 名的扁平列表。 */
function toConfigOptionDto(option: acp.SessionConfigOption): ExternalAgentConfigOptionDto | null {
  const id = typeof option.id === "string" ? option.id.trim() : "";
  const name = typeof option.name === "string" ? option.name.trim() : "";
  if (!id || !name) return null;
  const dto: ExternalAgentConfigOptionDto = {
    id,
    name,
    type: option.type === "boolean" ? "boolean" : "select",
    currentValue: "",
  };
  if (typeof option.description === "string" && option.description.trim()) dto.description = option.description;
  if (typeof option.category === "string" && option.category.trim()) dto.category = option.category;
  if (dto.type === "boolean") {
    dto.currentValue = (option as { currentValue?: unknown }).currentValue === true;
    return dto;
  }
  const select = option as { currentValue?: unknown; options?: unknown };
  dto.currentValue = typeof select.currentValue === "string" ? select.currentValue : "";
  const values: ExternalAgentConfigOptionValueDto[] = [];
  const pushValue = (item: unknown, group?: string): void => {
    if (!item || typeof item !== "object") return;
    const entry = item as { value?: unknown; name?: unknown; description?: unknown };
    if (typeof entry.value !== "string" || !entry.value || typeof entry.name !== "string" || !entry.name.trim()) return;
    const value: ExternalAgentConfigOptionValueDto = { value: entry.value, name: entry.name.trim() };
    if (typeof entry.description === "string" && entry.description.trim()) value.description = entry.description;
    if (group) value.group = group;
    values.push(value);
  };
  for (const item of Array.isArray(select.options) ? select.options : []) {
    if (item && typeof item === "object" && Array.isArray((item as { options?: unknown }).options)) {
      const group = item as { name?: unknown; options: unknown[] };
      const groupName = typeof group.name === "string" && group.name.trim() ? group.name.trim() : undefined;
      for (const child of group.options) pushValue(child, groupName);
    } else {
      pushValue(item);
    }
  }
  dto.options = values;
  return dto;
}

function toConfigOptionDtos(options: acp.SessionConfigOption[] | null | undefined): ExternalAgentConfigOptionDto[] {
  if (!Array.isArray(options)) return [];
  return options
    .map(toConfigOptionDto)
    .filter((item): item is ExternalAgentConfigOptionDto => item !== null);
}

function resolveNativeCommand(manifest: Manifest): string | null {
  if (!manifest.nativeCommand) return null;
  const onPath = whereFirst(manifest.nativeCommand);
  if (onPath) return onPath;
  if (manifest.id === "devin") {
    const bundled = devinDesktopBundledCli();
    if (bundled) return bundled;
  }
  return null;
}

function resolveAdapterEntry(packageName: string): string | null {
  try {
    const packageJsonPath = require.resolve(`${packageName}/package.json`);
    const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const bin = typeof manifest.bin === "string"
      ? manifest.bin
      : manifest.bin && Object.values(manifest.bin)[0];
    return bin ? resolvePath(dirname(packageJsonPath), bin) : null;
  } catch {
    return null;
  }
}

function spawnBundledAdapter(
  entry: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [entry], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
  });
}

function stringifyBounded(value: unknown, max = 12_000): string | undefined {
  if (value == null) return undefined;
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value, null, 2); }
    catch { text = String(value); }
  }
  return text.length > max ? `${text.slice(0, max)}\n…（已截断）` : text;
}

function mapToolStatus(status: acp.ToolCallStatus | null | undefined): StoredTool["status"] {
  if (status === "completed") return "success";
  if (status === "failed") return "error";
  return "running";
}

function normalizeUsage(usage: {
  inputTokens?: unknown; cachedReadTokens?: unknown; outputTokens?: unknown;
  thoughtTokens?: unknown; reasoningTokens?: unknown; totalTokens?: unknown;
} | null | undefined): DelegatedRunUsageDto | undefined {
  if (!usage) return undefined;
  const n = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const inputTokens = n(usage.inputTokens);
  const cachedReadTokens = Math.min(inputTokens, n(usage.cachedReadTokens));
  const outputTokens = n(usage.outputTokens);
  const reasoningTokens = n(usage.thoughtTokens ?? usage.reasoningTokens);
  const totalTokens = n(usage.totalTokens) || inputTokens + outputTokens;
  return { inputTokens, cachedReadTokens, outputTokens, reasoningTokens, totalTokens };
}

function usageDto(usage: acp.Usage | null | undefined): DelegatedRunUsageDto | undefined {
  return normalizeUsage(usage);
}

function storedUsage(raw: unknown): DelegatedRunUsageDto | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try { return normalizeUsage(JSON.parse(raw) as Record<string, unknown>); }
  catch { return undefined; }
}

export class ExternalAgentRuntime {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly permissions = new Map<string, PendingPermission>();
  /** 工作区串行队列：`agentId:归一化 cwd` → 当前持有者与 FIFO 等待者。 */
  private readonly workspaceGates = new Map<string, WorkspaceGate>();
  /** 常驻 ACP 进程池：`agentId:taskId` 独占槽位 → 进程。崩溃后摘除。 */
  private readonly pooledProcesses = new Map<string, PooledAcpProcess>();
  /** 常驻进程数量上限（LRU 回收空闲进程）；测试可覆盖。 */
  private maxPooledProcesses = 4;
  /** clientInfo.version 上报值；测试/主进程可覆盖。 */
  private clientVersion = process.env.MYBUDDY_APP_VERSION?.trim() || "0.2.0";
  private readonly runtimePaths = new Map<ExternalAgentId, string[]>();
  private readonly capabilityEvidence = new Map<ExternalAgentId, { key: string; value: ExternalAgentCapabilityEvidence }>();
  private disposed = false;
  private descriptorsCache: ExternalAgentDescriptorDto[] | null = null;
  private send: ((event: ExternalAgentUiEvent) => void) | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly resolveCwd: (taskId: string) => string,
    private readonly emitWorkspaceChanges?: (
      taskId: string,
      messageId: string,
      before: Map<string, string>,
    ) => Promise<string[]>,
    private readonly readDisabledAgentIds: () => string[] = () => [],
    private readonly sessionConfig?: ExternalAgentSessionConfigStore,
    /** ACP 权限策略：agentId → ask | auto-allow | auto-deny（桌面 ACP 管理页保存）。 */
    private readonly readPermissionPolicies: () => Record<string, ExternalAgentPermissionPolicy> = () => ({}),
    /** P2：为 session/new 固化 mcpServers（mybuddy 固定 stdio wrapper + 转换后的外部 MCP）。 */
    private readonly resolveMcpServers?: (taskId: string, agentId: ExternalAgentId) => acp.McpServer[],
    /** P2：附加可读目录（技能目录/专家私有技能）。 */
    private readonly resolveAdditionalDirectories?: (taskId: string, agentId: ExternalAgentId) => string[],
  ) {
    this.ensureSchema();
    // Dots 会话只能由内置 Pi Durable 运行，不允许 ACP；清掉旧版本误路由留下的运行记录。
    this.db.connection.prepare("DELETE FROM external_agent_runs WHERE task_id=?").run(DOTS_TASK_ID);
    // 上一次 MyBuddy 进程异常退出时，不允许把无主 ACP Run 永久显示为 running/blocked。
    this.db.connection.prepare(`
      UPDATE external_agent_runs
         SET status='failed',
             completed_at=COALESCE(completed_at, ?),
             error=COALESCE(error, 'MyBuddy 已重启，上一轮外部子任务已中断。'),
             recovery_state=CASE
               WHEN session_id IS NOT NULL AND resume_supported=1 THEN 'resume-available'
               ELSE 'new-run-required'
             END,
             cancel_supported=0,
             recovery_message=CASE
               WHEN session_id IS NOT NULL AND resume_supported=1 THEN '应用重启后原进程已不存在；可基于原 session 续聊，续聊前请先核对工作目录与已有产物。'
               ELSE '应用重启后原进程已不存在，且没有可恢复 session；请核对已有输出/产物后新建执行。'
             END
       WHERE status IN ('starting','working','blocked')
    `).run(Date.now());
    this.db.connection.exec("UPDATE external_agent_runs SET cancellation_evidence='unconfirmed' WHERE cancellation_evidence='requested'");
  }

  setSend(send: (event: ExternalAgentUiEvent) => void): void {
    this.send = send;
  }

  private ensureSchema(): void {
    this.db.connection.exec(`
      CREATE TABLE IF NOT EXISTS external_agent_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'acp',
        status TEXT NOT NULL,
        cwd TEXT NOT NULL,
        session_id TEXT,
        user_message_id TEXT NOT NULL,
        assistant_message_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        display_text TEXT,
        attachments_json TEXT,
        final_text TEXT NOT NULL DEFAULT '',
        thinking_text TEXT NOT NULL DEFAULT '',
        tools_json TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        error TEXT,
        continued_from_run_id TEXT,
        continuation_mode TEXT,
        usage_json TEXT,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_external_agent_runs_task_started
        ON external_agent_runs(task_id, started_at);
    `);
    const columns = this.db.connection.prepare(`PRAGMA table_info(external_agent_runs)`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "display_text")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN display_text TEXT`);
    }
    if (!columns.some((column) => column.name === "continued_from_run_id")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN continued_from_run_id TEXT`);
    }
    if (!columns.some((column) => column.name === "continuation_mode")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN continuation_mode TEXT`);
    }
    if (!columns.some((column) => column.name === "output_cursor")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN output_cursor INTEGER NOT NULL DEFAULT 0`);
    }
    if (!columns.some((column) => column.name === "artifact_refs_json")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN artifact_refs_json TEXT NOT NULL DEFAULT '[]'`);
    }
    if (!columns.some((column) => column.name === "resume_supported")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN resume_supported INTEGER NOT NULL DEFAULT 0`);
    }
    if (!columns.some((column) => column.name === "cancellation_evidence")) {
      this.db.connection.exec("ALTER TABLE external_agent_runs ADD COLUMN cancellation_evidence TEXT");
    }
    if (!columns.some((column) => column.name === "cancel_supported")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN cancel_supported INTEGER NOT NULL DEFAULT 1`);
    }
    if (!columns.some((column) => column.name === "verification_status")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'not_verified'`);
    }
    if (!columns.some((column) => column.name === "recovery_state")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN recovery_state TEXT NOT NULL DEFAULT 'none'`);
    }
    if (!columns.some((column) => column.name === "recovery_message")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN recovery_message TEXT`);
    }
    if (!columns.some((column) => column.name === "usage_json")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN usage_json TEXT`);
    }
    if (!columns.some((column) => column.name === "stop_reason")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN stop_reason TEXT`);
    }
    if (!columns.some((column) => column.name === "auto_continue_count")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN auto_continue_count INTEGER NOT NULL DEFAULT 0`);
    }
    if (!columns.some((column) => column.name === "error_kind")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN error_kind TEXT`);
    }
    if (!columns.some((column) => column.name === "error_detail")) {
      this.db.connection.exec(`ALTER TABLE external_agent_runs ADD COLUMN error_detail TEXT`);
    }
  }

  /** Runtime detection lasts until explicit refresh; settings are merged on every read. */
  listAgents(refresh = false): ExternalAgentDescriptorDto[] {
    if (refresh || !this.descriptorsCache) {
      this.descriptorsCache = this.probeAgents();
    }
    const disabled = new Set(this.readDisabledAgentIds());
    return this.descriptorsCache.map((descriptor) => {
      const manifest = MANIFESTS.find(item => item.id === descriptor.id);
      const observed = this.capabilityEvidence.get(descriptor.id);
      const capabilityEvidence = manifest && observed && observed.key === this.runtimeKey(manifest, refresh)
        ? observed.value : undefined;
      if (observed && !capabilityEvidence) this.capabilityEvidence.delete(descriptor.id);
      const configOptions = this.sessionConfig?.readOptions(descriptor.id);
      const configSelections = this.sessionConfig?.readSelections(descriptor.id);
      return {
        ...descriptor,
        enabled: !disabled.has(descriptor.id),
        permissionPolicy: this.permissionPolicyOf(descriptor.id),
        ...(capabilityEvidence ? { capabilityEvidence: { ...capabilityEvidence } } : {}),
        ...(configOptions?.length ? { configOptions } : {}),
        ...(configSelections && Object.keys(configSelections).length ? { configSelections } : {}),
      };
    });
  }

  /** 读取某 Agent 的权限策略（缺省 ask；配置损坏也按 ask 处理，绝不静默放行）。 */
  permissionPolicyOf(agentId: ExternalAgentId | string): ExternalAgentPermissionPolicy {
    try {
      return normalizeExternalAgentPermissionPolicy(this.readPermissionPolicies()[agentId]);
    } catch {
      return "ask";
    }
  }

  private isAgentEnabled(id: ExternalAgentId): boolean {
    return !this.readDisabledAgentIds().includes(id);
  }

  private probeAgents(): ExternalAgentDescriptorDto[] {
    return MANIFESTS.map((manifest) => {
      if (manifest.adapterPackage) {
        const adapterReady = Boolean(resolveAdapterEntry(manifest.adapterPackage));
        const cliReady = manifest.requiredCli ? Boolean(whereFirst(manifest.requiredCli)) : true;
        const available = adapterReady && cliReady;
        return {
          id: manifest.id,
          name: manifest.name,
          protocol: "acp" as const,
          available,
          availability: available ? "adapter" as const : "missing" as const,
          commandLabel: manifest.commandLabel,
          enabled: true,
          detail: available
            ? manifest.adapterKind === "community"
              ? `MyBuddy \u793e\u533a ACP Bridge + \u672c\u673a ${manifest.requiredCli || "CLI"}`
              : manifest.requiredCli
                ? `MyBuddy \u5b98\u65b9 ACP adapter + \u672c\u673a ${manifest.requiredCli} CLI`
                : "MyBuddy \u81ea\u5e26\u5b98\u65b9 ACP adapter"
            : !adapterReady
              ? `MyBuddy \u672a\u627e\u5230 ${manifest.adapterPackage}`
              : `\u672a\u68c0\u6d4b\u5230 ${manifest.requiredCli} CLI`,
        };
      }
      const resolvedNative = resolveNativeCommand(manifest);
      const available = Boolean(resolvedNative);
      const detail = available
        ? "原生 ACP Runtime"
        : manifest.installHint
          ? `未检测到 ${manifest.nativeCommand}，先运行 ${manifest.installHint}`
          : `未检测到 ${manifest.nativeCommand}`;
      return {
        id: manifest.id,
        name: manifest.name,
        protocol: "acp" as const,
        available,
        availability: available ? "ready" as const : "missing" as const,
        commandLabel: manifest.commandLabel,
        enabled: true,
        detail,
      };
    });
  }

  active(taskId?: string): ExternalAgentRunDto[] {
    if (taskId === DOTS_TASK_ID) return [];
    return [...this.activeRuns.values()]
      .map((run) => run.dto)
      .filter((run) => ["starting", "working", "blocked"].includes(run.status))
      .filter((run) => run.taskId !== DOTS_TASK_ID)
      .filter((run) => !taskId || run.taskId === taskId)
      .map((run) => ({ ...run }));
  }

  /** Cancellation marks the UI finished before its process has actually closed. */
  hasLiveTaskRun(taskId: string): boolean {
    if (taskId === DOTS_TASK_ID) return false;
    return [...this.activeRuns.values()].some((run) => run.dto.taskId === taskId);
  }

  prompt(request: ExternalAgentPromptRequest): ExternalAgentPromptResult {
    if (request.taskId === DOTS_TASK_ID) throw new Error("Dots 会话禁止调用 ACP，只能使用 MyBuddy 内置执行器。");
    const manifest = MANIFESTS.find((item) => item.id === request.agentId);
    if (!manifest) throw new Error(`不支持的外部 Agent：${request.agentId}`);
    if (!this.isAgentEnabled(request.agentId)) {
      throw new Error(`${manifest.name} 已在「设置 → ACP 管理」中停用`);
    }
    const descriptor = this.listAgents().find((item) => item.id === request.agentId);
    if (!descriptor?.available) throw new Error(descriptor?.detail || `${manifest.name} ACP Runtime 不可用`);

    const cwd = this.resolveCwd(request.taskId);
    let continuation: ActiveRun["continuation"];
    if (request.continueFromRunId?.trim()) {
      const source = this.db.connection.prepare(`
        SELECT id, task_id, agent_id, cwd, session_id FROM external_agent_runs WHERE id=?
      `).get(request.continueFromRunId.trim()) as { id: string; task_id: string; agent_id: string; cwd: string; session_id: string | null } | undefined;
      if (!source) throw new Error("找不到要续聊的 ACP Run");
      if (source.task_id !== request.taskId) throw new Error("ACP 续聊不能跨 Task");
      if (source.agent_id !== request.agentId) throw new Error("ACP 续聊必须使用同一个 Agent");
      if (!source.session_id) throw new Error("上一轮 ACP 没有可恢复的 sessionId");
      if (resolvePath(source.cwd).toLowerCase() !== resolvePath(cwd).toLowerCase()) {
        throw new Error("当前 Task 项目路径已变化，不能恢复原 ACP session；请新建会话");
      }
      continuation = { sourceRunId: source.id, sessionId: source.session_id };
    }
    const runId = randomUUID();
    const startedAt = Date.now();
    const dto: ExternalAgentRunDto = {
      runId,
      taskId: request.taskId,
      parentTaskId: request.taskId,
      agentId: request.agentId,
      agentName: manifest.name,
      agent: { id: request.agentId, name: manifest.name },
      protocol: "acp",
      status: "starting",
      cwd,
      userMessageId: request.userMessageId,
      assistantMessageId: request.assistantMessageId,
      startedAt,
      outputCursor: 0,
      artifactRefs: [],
      pendingPermissions: [],
      capabilities: { cancelSupported: true, resumeSupported: false },
      verification: { status: "not_verified", message: "尚未完成工作目录观察；传输状态不等于业务验证。" },
      recovery: { state: "none" },
      diagnostics: {
        protocol: "acp",
        commandLabel: manifest.commandLabel,
        adapterKind: manifest.adapterPackage ? (manifest.adapterKind ?? "official") : "native",
      },
      continuedFromRunId: continuation?.sourceRunId,
      continuationMode: continuation ? undefined : "new",
    };
    this.db.connection.prepare(`
      INSERT INTO external_agent_runs (
        id, task_id, agent_id, agent_name, protocol, status, cwd,
        user_message_id, assistant_message_id, prompt, display_text, attachments_json, started_at,
        continued_from_run_id, continuation_mode
      ) VALUES (?, ?, ?, ?, 'acp', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId,
      request.taskId,
      request.agentId,
      manifest.name,
      dto.status,
      cwd,
      request.userMessageId,
      request.assistantMessageId,
      request.text,
      request.displayText ?? request.text,
      JSON.stringify(request.attachments ?? []),
      startedAt,
      continuation?.sourceRunId ?? null,
      continuation ? null : "new",
    );

    const active: ActiveRun = { dto, continuation, cancelled: false, finalTextChars: 0, toolCalls: 0 };
    this.activeRuns.set(runId, active);
    void this.execute(active, manifest, request);
    return { runId, queued: true };
  }

  /**
   * ACP 管理页连通性测试：启动进程 → initialize → session/new（必要时一次 authenticate 重试）。
   * 不产生任务 run、不发送 prompt；仅验证链路可用并把分步结果返回给设置页。
   */
  async testAgent(agentId: ExternalAgentId): Promise<ExternalAgentTestResultDto> {
    const startedAt = Date.now();
    const steps: ExternalAgentTestStepDto[] = [];
    const step = (id: ExternalAgentTestStepDto["id"], label: string, from: number, ok: boolean, detail?: string): void => {
      steps.push({ id, label, ok, durationMs: Date.now() - from, ...(detail ? { detail } : {}) });
    };
    const fail = (error: string, extra?: Partial<ExternalAgentTestResultDto>): ExternalAgentTestResultDto => ({
      agentId,
      ok: false,
      durationMs: Date.now() - startedAt,
      steps,
      error,
      ...extra,
    });
    const manifest = MANIFESTS.find((item) => item.id === agentId);
    if (!manifest) return fail(`不支持的外部 Agent：${agentId}`);

    const cwd = homedir();
    const runtimeKey = this.runtimeKey(manifest, true);
    let capabilityEvidence: ExternalAgentCapabilityEvidence | undefined;
    let stderr = "";
    let child: ChildProcessWithoutNullStreams | undefined;
    const phaseRef: { current: { id: ExternalAgentTestStepDto["id"]; label: string; at: number } | null } = { current: null };
    try {
      const launchAt = Date.now();
      try {
        child = this.launch(manifest, cwd);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        step("launch", "启动 ACP 进程", launchAt, false, message);
        return fail(message);
      }
      step("launch", "启动 ACP 进程", launchAt, true, manifest.commandLabel);
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stderr.length > 8_000) stderr = stderr.slice(-8_000);
      });
      child.on("error", (error) => {
        stderr += `\n${error.message}`;
      });

      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      const devinCompatibility = manifest.id === "devin";
      const client = acp.client({ name: devinCompatibility ? "windsurf" : "MyBuddy" })
        .onRequest(acp.methods.client.session.requestPermission, () =>
          Promise.resolve({ outcome: { outcome: "cancelled" } }))
        .onNotification(acp.methods.client.session.update, () => {});
      if (devinCompatibility) {
        client.onRequest(
          "_cognition.ai/request_diagnostics",
          parseExtensionParams,
          () => ({}),
        );
      }

      let sessionId: string | undefined;
      let resumeSupported = false;
      let authMethods: string[] = [];
      let configOptions: ExternalAgentConfigOptionDto[] = [];
      const notes: string[] = [];
      const workflow = client.connectWith(stream, async (ctx) => {
        phaseRef.current = { id: "initialize", label: "ACP 协议握手", at: Date.now() };
        const initialized = await ctx.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: devinCompatibility
            ? { _meta: { "cognition.ai/requestDiagnostics": true } }
            : {},
          ...(devinCompatibility ? {
            clientInfo: {
              name: "windsurf",
              version: process.env.MYBUDDY_DEVIN_WINDSURF_VERSION?.trim() || DEFAULT_DEVIN_WINDSURF_VERSION,
            },
          } : {}),
        });
        capabilityEvidence = this.observeHandshake(manifest, runtimeKey, initialized);
        authMethods = (initialized.authMethods ?? []).map((method) => method.name);
        resumeSupported = initialized.agentCapabilities?.sessionCapabilities?.resume != null
          || initialized.agentCapabilities?.loadSession === true;
        step("initialize", "ACP 协议握手", phaseRef.current.at, true, authMethods.length ? `认证方式：${authMethods.join("、")}` : undefined);
        phaseRef.current = null;

        phaseRef.current = { id: "session", label: "创建 ACP 会话", at: Date.now() };
        const newSession = () =>
          ctx.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        let reportedOptions: acp.SessionConfigOption[] | null | undefined;
        try {
          const created = await newSession();
          sessionId = created.sessionId;
          reportedOptions = created.configOptions;
        } catch (error) {
          const method = (initialized.authMethods ?? []).filter((item) => !isTerminalAuthMethod(item))[0];
          if (!method) throw error;
          await ctx.request(acp.methods.agent.authenticate, { methodId: method.id });
          const created = await newSession();
          sessionId = created.sessionId;
          reportedOptions = created.configOptions;
        }
        step("session", "创建 ACP 会话", phaseRef.current.at, true, sessionId);
        phaseRef.current = null;
        // 顺带把已保存的会话选项偏好应用到测试会话：验证选项仍被该 Agent 接受，
        // 并把最新 configOptions 快照写回设置缓存供下拉使用。
        configOptions = await this.applySessionConfigSelections(
          ctx,
          agentId,
          sessionId,
          reportedOptions,
          (text) => notes.push(text),
        );
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          workflow,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`测试超时（${Math.round(TEST_TIMEOUT_MS / 1000)} 秒）`)), TEST_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      return {
        agentId,
        ok: true,
        durationMs: Date.now() - startedAt,
        steps,
        sessionId,
        resumeSupported,
        capabilityEvidence,
        authMethods,
        ...(configOptions.length ? { configOptions } : {}),
        ...(notes.length ? { notes } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const phase = phaseRef.current;
      if (phase && !steps.some((item) => item.id === phase.id)) {
        step(phase.id, phase.label, phase.at, false, message);
      }
      const tail = stderr.trim();
      return fail(tail ? `${message}\n${tail.slice(-3_000)}` : message);
    } finally {
      // 连通性测试同样走退出屏障：测试帧用 homedir，但仍不能让残留进程占住端口/句柄。
      await this.closeChildProcess(child);
    }
  }

  private runtimeKey(manifest: Manifest, rediscover = false): string | undefined {
    try {
      let paths = this.runtimePaths.get(manifest.id);
      if (rediscover || !paths) {
        this.runtimePaths.delete(manifest.id);
        const entry = manifest.adapterPackage ? resolveAdapterEntry(manifest.adapterPackage) : resolveNativeCommand(manifest);
        const cli = manifest.requiredCli ? whereFirst(manifest.requiredCli) : undefined;
        if (!entry || (manifest.requiredCli && !cli)) return undefined;
        paths = cli ? [entry, cli] : [entry];
        this.runtimePaths.set(manifest.id, paths);
      }
      return JSON.stringify([manifest.nativeArgs, paths.map(path => {
        const resolved = realpathSync(path);
        const stat = statSync(resolved);
        return [resolved, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
      })]);
    } catch {
      return undefined;
    }
  }

  private observeHandshake(manifest: Manifest, key: string | undefined, result: acp.InitializeResponse): ExternalAgentCapabilityEvidence {
    const previous = this.capabilityEvidence.get(manifest.id);
    const sameRuntime = previous && key === previous.key
      && previous.value.protocolVersion === result.protocolVersion
      && previous.value.runtimeVersion !== undefined && previous.value.runtimeVersion === result.agentInfo?.version
      && previous.value.runtimeName === result.agentInfo?.name;
    const advertised = result.agentCapabilities?.sessionCapabilities?.resume != null ? "resume-advertised"
      : result.agentCapabilities?.loadSession === true ? "load-advertised" : "not-advertised";
    const previousRecovery = sameRuntime ? previous.value.sessionRecovery : undefined;
    const value: ExternalAgentCapabilityEvidence = {
      ...(sameRuntime ? previous.value : {}),
      protocolVersion: result.protocolVersion,
      runtimeName: result.agentInfo?.name,
      runtimeVersion: result.agentInfo?.version,
      observedAt: Date.now(),
      midRunSteer: "unavailable-in-host",
      // promptCapabilities.image 决定 prompt 里能不能带真图片块（见 executionBlocks）。
      promptImage: result.agentCapabilities?.promptCapabilities?.image === true,
      sessionRecovery: advertised === "resume-advertised" && previousRecovery === "resume-observed" ? previousRecovery
        : advertised === "load-advertised" && previousRecovery === "load-observed" ? previousRecovery : advertised,
    };
    if (key) this.capabilityEvidence.set(manifest.id, { key, value });
    return value;
  }

  private observeRun(run: ActiveRun, changes: Partial<ExternalAgentCapabilityEvidence>): void {
    if (!run.capability) return;
    const observed = this.capabilityEvidence.get(run.dto.agentId);
    const latest = observed?.value;
    if (latest && observed.key === run.runtimeKey && (latest === run.capability || (
      latest.runtimeVersion !== undefined && latest.runtimeVersion === run.capability.runtimeVersion
      && latest.runtimeName === run.capability.runtimeName && latest.protocolVersion === run.capability.protocolVersion
    ))) {
      const usage = changes.usage && latest.usage && changes.usage !== latest.usage ? "context-and-turn" : changes.usage;
      const recovery = changes.sessionRecovery;
      if (recovery && latest.sessionRecovery.split("-")[0] !== recovery.split("-")[0]) delete changes.sessionRecovery;
      Object.assign(latest, changes, { ...(usage ? { usage } : {}), observedAt: Date.now() });
    }
    if (latest !== run.capability) Object.assign(run.capability, changes, { observedAt: Date.now() });
  }

  private recordCancellation(run: ActiveRun, evidence: ExternalAgentCancellationEvidence): void {
    if (this.disposed) return;
    const current = run.dto.cancellationEvidence;
    if (current === "agent-confirmed" || (current === "process-terminated" && evidence !== "agent-confirmed")) return;
    run.dto.cancellationEvidence = evidence;
    this.db.connection.prepare("UPDATE external_agent_runs SET cancellation_evidence=? WHERE id=?").run(evidence, run.dto.runId);
    if (evidence !== "requested") this.observeRun(run, { cancellation: evidence });
  }

  private launch(manifest: Manifest, cwd: string): ChildProcessWithoutNullStreams {
    if (manifest.adapterPackage) {
      const entry = resolveAdapterEntry(manifest.adapterPackage);
      if (!entry) throw new Error(`MyBuddy \u672a\u627e\u5230 ${manifest.adapterPackage}`);
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (manifest.id === "codex") {
        const codexPath = whereFirst("codex");
        if (!codexPath) throw new Error("\u672a\u68c0\u6d4b\u5230 Codex CLI");
        env.CODEX_PATH = codexPath;
      }
      if (manifest.id === "agy") {
        const agyPath = whereFirst("agy");
        if (!agyPath) throw new Error("\u672a\u68c0\u6d4b\u5230 agy CLI");
        env.AGY_BIN = agyPath;
      }
      if (manifest.id === "command") {
        const commandCodePath = whereFirst("cmdc") ?? whereFirst("command-code");
        if (!commandCodePath) throw new Error("\u672a\u68c0\u6d4b\u5230 Command Code CLI");
        Object.assign(env, commandCodeAcpEnv(commandCodePath));
      }
      return spawnBundledAdapter(entry, cwd, env);
    }
    const nativeCommand = resolveNativeCommand(manifest);
    if (!nativeCommand) throw new Error(`${manifest.name} \u7f3a\u5c11\u542f\u52a8\u547d\u4ee4`);
    return spawnExternalCliCommand(nativeCommand, manifest.nativeArgs ?? [], cwd);
  }

  private emit(run: ActiveRun, patch: AgentUiPatch): void {
    this.send?.({
      runId: run.dto.runId,
      taskId: run.dto.taskId,
      agentId: run.dto.agentId,
      agentName: run.dto.agentName,
      protocol: "acp",
      assistantMessageId: run.dto.assistantMessageId,
      sessionId: run.dto.sessionId,
      continuationMode: run.dto.continuationMode,
      resumeSupported: run.dto.capabilities.resumeSupported,
      recoveryState: run.dto.recovery.state,
      verificationStatus: run.dto.verification.status,
      outputCursor: run.dto.outputCursor,
      artifactRefs: [...run.dto.artifactRefs],
      usage: run.dto.usage,
      contextUsedTokens: run.dto.contextUsedTokens,
      contextWindowTokens: run.dto.contextWindowTokens,
      stopReason: run.dto.stopReason,
      autoContinueCount: run.dto.autoContinueCount,
      errorKind: run.dto.errorKind,
      errorDiagnostic: run.dto.errorDiagnostic,
      patch,
    });
  }

  private setContinuationMode(run: ActiveRun, mode: ExternalAgentContinuationMode): void {
    run.dto.continuationMode = mode;
    this.db.connection.prepare(`UPDATE external_agent_runs SET continuation_mode=? WHERE id=?`).run(mode, run.dto.runId);
  }

  private setCapabilities(run: ActiveRun, resumeSupported: boolean): void {
    run.dto.capabilities = { cancelSupported: !["completed", "failed", "cancelled"].includes(run.dto.status), resumeSupported };
    this.db.connection.prepare(`UPDATE external_agent_runs SET resume_supported=?, cancel_supported=? WHERE id=?`)
      .run(resumeSupported ? 1 : 0, run.dto.capabilities.cancelSupported ? 1 : 0, run.dto.runId);
  }

  private setRecovery(run: ActiveRun, state: ExternalAgentRunDto["recovery"]["state"], message?: string): void {
    run.dto.recovery = { state, message };
    this.db.connection.prepare(`UPDATE external_agent_runs SET recovery_state=?, recovery_message=? WHERE id=?`)
      .run(state, message ?? null, run.dto.runId);
  }

  private recordUsage(run: ActiveRun, usage: acp.Usage, accumulate = false): void {
    const dto = usageDto(usage);
    if (!dto) return;
    const previous = accumulate ? run.dto.usage : undefined;
    run.dto.usage = previous ? {
      inputTokens: previous.inputTokens + dto.inputTokens,
      cachedReadTokens: previous.cachedReadTokens + dto.cachedReadTokens,
      outputTokens: previous.outputTokens + dto.outputTokens,
      reasoningTokens: previous.reasoningTokens + dto.reasoningTokens,
      totalTokens: previous.totalTokens + dto.totalTokens,
    } : dto;
    this.db.connection.prepare(`UPDATE external_agent_runs SET usage_json=? WHERE id=?`)
      .run(JSON.stringify(run.dto.usage), run.dto.runId);
  }

  /** 落库 ACP 末轮 stopReason：界面据此区分「做完」与「达轮次上限暂停」。 */
  private setStopReason(run: ActiveRun, stopReason: string): void {
    run.dto.stopReason = stopReason;
    this.db.connection.prepare(`UPDATE external_agent_runs SET stop_reason=? WHERE id=?`)
      .run(stopReason, run.dto.runId);
  }

  /** 落库本 run 已完成的同 session 自动续跑次数。 */
  private setAutoContinueCount(run: ActiveRun, count: number): void {
    run.dto.autoContinueCount = count;
    this.db.connection.prepare(`UPDATE external_agent_runs SET auto_continue_count=? WHERE id=?`)
      .run(count, run.dto.runId);
  }

  /** 落库结构化失败信息：主气泡只留一行原因，完整诊断另行折叠。 */
  private recordFailureDetails(run: ActiveRun, failure: ExternalAgentFailure): void {
    run.dto.errorKind = failure.kind;
    run.dto.errorDiagnostic = failure.diagnostic;
    this.db.connection.prepare(`UPDATE external_agent_runs SET error_kind=?, error_detail=? WHERE id=?`)
      .run(failure.kind, failure.diagnostic ?? null, run.dto.runId);
  }

  /** 记住并持久化 sessionId：失败收尾时也要靠它保住「可续聊」的凭证。 */
  private persistSessionId(run: ActiveRun, sessionId: string): void {
    run.dto.sessionId = sessionId;
    run.sessionId = sessionId;
    this.db.connection.prepare(`UPDATE external_agent_runs SET session_id=COALESCE(session_id, ?) WHERE id=?`)
      .run(sessionId, run.dto.runId);
  }

  private setWorkspaceObservation(run: ActiveRun, artifactRefs: string[]): void {
    const refs = [...new Set(artifactRefs.filter(Boolean))];
    run.dto.artifactRefs = refs;
    run.dto.verification = {
      status: "workspace_observed",
      message: "MyBuddy 已在任务工作目录完成变更观察并登记可识别产物；这不等于业务结果已验证。",
    };
    this.db.connection.prepare(`UPDATE external_agent_runs SET artifact_refs_json=?, verification_status='workspace_observed' WHERE id=?`)
      .run(JSON.stringify(refs), run.dto.runId);
  }

  private updateRun(run: ActiveRun, status: ExternalAgentRunStatus, extra?: { sessionId?: string; error?: string; completedAt?: number }): void {
    const terminal = (value: ExternalAgentRunStatus): boolean => value === "completed" || value === "failed" || value === "cancelled";
    if (terminal(run.dto.status) && run.dto.status !== status) return;
    run.dto.status = status;
    if (status !== "starting") delete run.dto.queueInfo;
    if (extra?.sessionId) { run.dto.sessionId = extra.sessionId; run.sessionId = extra.sessionId; }
    if (extra?.error !== undefined) run.dto.error = extra.error;
    if (extra?.completedAt !== undefined) run.dto.completedAt = extra.completedAt;
    if (terminal(status)) run.dto.capabilities = { ...run.dto.capabilities, cancelSupported: false };
    this.db.connection.prepare(`
      UPDATE external_agent_runs SET status=?, session_id=COALESCE(?, session_id),
        completed_at=COALESCE(?, completed_at), error=?, cancel_supported=? WHERE id=?
    `).run(status, extra?.sessionId ?? null, extra?.completedAt ?? null, extra?.error ?? null, run.dto.capabilities.cancelSupported ? 1 : 0, run.dto.runId);
  }

  private appendText(run: ActiveRun, column: "final_text" | "thinking_text", delta: string): void {
    if (!delta) return;
    if (column === "final_text") run.finalTextChars = (run.finalTextChars ?? 0) + delta.length;
    run.dto.outputCursor += delta.length;
    this.db.connection.prepare(`UPDATE external_agent_runs SET ${column} = ${column} || ?, output_cursor=? WHERE id = ?`)
      .run(delta, run.dto.outputCursor, run.dto.runId);
  }

  private readTools(runId: string): StoredTool[] {
    const row = this.db.connection.prepare(`SELECT tools_json FROM external_agent_runs WHERE id=?`).get(runId) as { tools_json: string } | undefined;
    if (!row) return [];
    try { return JSON.parse(row.tools_json) as StoredTool[]; }
    catch { return []; }
  }

  private writeTools(run: ActiveRun, tools: StoredTool[]): void {
    run.dto.outputCursor += 1;
    this.db.connection.prepare(`UPDATE external_agent_runs SET tools_json=?, output_cursor=? WHERE id=?`)
      .run(JSON.stringify(tools), run.dto.outputCursor, run.dto.runId);
  }

  private upsertTool(run: ActiveRun, tool: StoredTool): void {
    const tools = this.readTools(run.dto.runId);
    const index = tools.findIndex((item) => item.id === tool.id);
    if (index >= 0) tools[index] = { ...tools[index], ...tool };
    else { tools.push(tool); run.toolCalls = (run.toolCalls ?? 0) + 1; }
    this.writeTools(run, tools);
  }

  private updateTool(run: ActiveRun, id: string, patch: Partial<StoredTool>): StoredTool {
    const tools = this.readTools(run.dto.runId);
    const index = tools.findIndex((item) => item.id === id);
    const previous = index >= 0 ? tools[index]! : { id, tool: "tool", summary: id, status: "running" as const };
    const next: StoredTool = { ...previous, ...patch };
    if (index >= 0) tools[index] = next;
    else { tools.push(next); run.toolCalls = (run.toolCalls ?? 0) + 1; }
    this.writeTools(run, tools);
    return next;
  }

  private handleSessionUpdate(run: ActiveRun, update: acp.SessionUpdate): void {
    if (update.sessionUpdate === "agent_message_chunk") {
      if (update.content.type === "text" && update.content.text) {
        this.appendText(run, "final_text", update.content.text);
        this.emit(run, { type: "text_delta", taskId: run.dto.taskId, messageId: run.dto.assistantMessageId, delta: update.content.text, final: true });
      }
      return;
    }
    if (update.sessionUpdate === "agent_thought_chunk") {
      if (update.content.type === "text" && update.content.text) {
        this.appendText(run, "thinking_text", update.content.text);
        this.emit(run, { type: "thinking_delta", taskId: run.dto.taskId, messageId: run.dto.assistantMessageId, delta: update.content.text });
      }
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used)) {
        run.dto.contextUsedTokens = Math.max(0, Math.floor(update.used));
      }
      if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
        run.dto.contextWindowTokens = Math.floor(update.size);
      }
      this.observeRun(run, { usage: run.capability?.usage === "turn" || run.capability?.usage === "context-and-turn" ? "context-and-turn" : "context" });
      // Wake the renderer with the updated context figures; an empty delta is a no-op.
      this.emit(run, { type: "text_delta", taskId: run.dto.taskId, messageId: run.dto.assistantMessageId, delta: "", final: false });
      return;
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      this.observeRun(run, { toolEvents: "observed" });
    }
    if (update.sessionUpdate === "tool_call") {
      const status = mapToolStatus(update.status);
      const stored: StoredTool = {
        id: update.toolCallId,
        tool: update.name || update.kind || "tool",
        summary: update.title || update.name || "工具调用",
        detail: stringifyBounded(update.rawInput),
        output: stringifyBounded(update.rawOutput),
        status,
      };
      this.upsertTool(run, stored);
      this.emit(run, {
        type: "tool_start",
        taskId: run.dto.taskId,
        messageId: run.dto.assistantMessageId,
        toolCallId: update.toolCallId,
        tool: stored.tool,
        summary: stored.summary,
        detail: stored.detail,
        status: "running",
      });
      if (status === "success" || status === "error") {
        this.emit(run, { type: "tool_update", taskId: run.dto.taskId, messageId: run.dto.assistantMessageId, toolCallId: update.toolCallId, status, output: stored.output });
      }
      return;
    }
    if (update.sessionUpdate === "tool_call_update") {
      const status = mapToolStatus(update.status);
      const next = this.updateTool(run, update.toolCallId, {
        ...(update.title ? { summary: update.title } : {}),
        ...(update.name ? { tool: update.name } : {}),
        ...(update.rawInput !== undefined ? { detail: stringifyBounded(update.rawInput) } : {}),
        ...(update.rawOutput !== undefined ? { output: stringifyBounded(update.rawOutput) } : {}),
        ...(update.status ? { status } : {}),
      });
      this.emit(run, {
        type: "tool_update",
        taskId: run.dto.taskId,
        messageId: run.dto.assistantMessageId,
        toolCallId: update.toolCallId,
        status: update.status ? status : undefined,
        output: next.output,
        summary: next.summary,
      });
      return;
    }
    if (update.sessionUpdate === "plan") {
      const text = update.entries.map((entry) => `${entry.status === "completed" ? "✓" : entry.status === "in_progress" ? "●" : "○"} ${entry.content}`).join("\n");
      if (text) this.emit(run, { type: "thinking_delta", taskId: run.dto.taskId, messageId: run.dto.assistantMessageId, delta: `\n计划\n${text}\n` });
      return;
    }
    if (update.sessionUpdate === "config_option_update") {
      // Agent 侧主动变更会话选项（如模型切换）：回写快照，保持设置页下拉 fresh。
      const dtos = toConfigOptionDtos(update.configOptions);
      if (dtos.length) {
        try { this.sessionConfig?.writeOptions(run.dto.agentId, dtos); } catch { /* best effort */ }
      }
    }
  }

  private handlePermission(run: ActiveRun, params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const options = params.options.map((option) => ({ optionId: option.optionId, name: option.name, kind: option.kind }));
    // 权限策略（桌面「ACP 管理」按 Agent 保存）：auto-allow / auto-deny 时不阻塞用户，
    // 但仍把这次调用完整写进时间线（谁知道放行了什么），并且只在 Agent 自己声明的
    // allow_* / reject_* 选项里挑；挑不到就退回询问，绝不猜一个更宽的授权。
    const policy = this.permissionPolicyOf(run.dto.agentId);
    const autoOptionId = resolvePolicyPermissionOptionId(policy, options);
    if (autoOptionId) {
      const option = options.find((item) => item.optionId === autoOptionId)!;
      const denied = option.kind.startsWith("reject");
      const recorded = this.updateTool(run, params.toolCall.toolCallId, {
        summary: params.toolCall.title || "需要授权",
        tool: params.toolCall.name || params.toolCall.kind || "tool",
        detail: stringifyBounded(params.toolCall.rawInput),
        status: denied ? "denied" : "running",
        output: denied ? `已按策略自动拒绝（${option.name}）` : `已按策略自动放行（${option.name}）`,
      });
      this.emit(run, {
        type: "tool_start",
        taskId: run.dto.taskId,
        messageId: run.dto.assistantMessageId,
        toolCallId: params.toolCall.toolCallId,
        tool: recorded.tool,
        summary: recorded.summary,
        detail: recorded.detail,
        status: "running",
      });
      // tool_start 的 status 只允许 pending_approval/running，自动判定经 tool_update 落到 UI
      this.emit(run, {
        type: "tool_update",
        taskId: run.dto.taskId,
        messageId: run.dto.assistantMessageId,
        toolCallId: params.toolCall.toolCallId,
        status: denied ? "denied" : "running",
        output: recorded.output,
      });
      return Promise.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
    }
    this.updateRun(run, "blocked");
    const previous = this.updateTool(run, params.toolCall.toolCallId, {
      summary: params.toolCall.title || "需要授权",
      tool: params.toolCall.name || params.toolCall.kind || "tool",
      detail: stringifyBounded(params.toolCall.rawInput),
      status: "pending_approval",
    });
    this.emit(run, {
      type: "tool_start",
      taskId: run.dto.taskId,
      messageId: run.dto.assistantMessageId,
      toolCallId: params.toolCall.toolCallId,
      tool: previous.tool,
      summary: previous.summary,
      detail: previous.detail,
      status: "pending_approval",
      approvalKind: "acp",
      externalRunId: run.dto.runId,
      acpPermissionOptions: options,
    });
    return new Promise<acp.RequestPermissionResponse>((resolve) => {
      const key = `${run.dto.runId}:${params.toolCall.toolCallId}`;
      // A renewed request for the same toolCallId supersedes the earlier pending
      // one; resolve it so the agent is never left waiting on a superseded promise.
      const previous = this.permissions.get(key);
      if (previous) {
        this.permissions.delete(key);
        previous.resolve({ outcome: { outcome: "cancelled" } });
      }
      this.permissions.set(key, {
        runId: run.dto.runId,
        toolCallId: params.toolCall.toolCallId,
        options,
        resolve,
      });
      // run 快照同步带上等待中的授权选项：Remote（手机端）只读 run 快照，
      // 不进这个 Map，必须靠快照才能渲染「允许一次 / 始终允许 / 拒绝」。
      this.syncPendingPermissions(run);
    });
  }

  /** 把该 run 仍在等待的权限请求投影进 dto（桌面/手机审批 UI 共用同一份快照） */
  private syncPendingPermissions(run: ActiveRun): void {
    const pending = [...this.permissions.values()].filter((item) => item.runId === run.dto.runId);
    run.dto.pendingPermissions = pending.map((item) => {
      const tool = this.readTools(run.dto.runId).find((entry) => entry.id === item.toolCallId);
      return {
        toolCallId: item.toolCallId,
        tool: tool?.tool ?? "tool",
        summary: tool?.summary ?? "需要授权",
        detail: tool?.detail,
        options: item.options,
      };
    });
  }

  resolvePermission(request: ExternalAgentResolvePermissionRequest): { ok: boolean; message: string } {
    const key = `${request.runId}:${request.toolCallId}`;
    const pending = this.permissions.get(key);
    if (!pending) return { ok: false, message: "该 ACP 授权请求已结束或不存在" };
    const option = pending.options.find((item) => item.optionId === request.optionId);
    if (!option) return { ok: false, message: "无效的 ACP 授权选项" };
    this.permissions.delete(key);
    pending.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
    const run = this.activeRuns.get(request.runId);
    if (run) {
      this.syncPendingPermissions(run);
      const denied = option.kind.startsWith("reject");
      this.updateRun(run, "working");
      this.updateTool(run, request.toolCallId, { status: denied ? "denied" : "running" });
      this.emit(run, {
        type: "tool_update",
        taskId: run.dto.taskId,
        messageId: run.dto.assistantMessageId,
        toolCallId: request.toolCallId,
        status: denied ? "denied" : "running",
        output: denied ? "用户已拒绝" : undefined,
      });
    }
    return { ok: true, message: option.name };
  }

  /**
   * 会话建立后应用用户在 ACP 管理页保存的会话选项（模型/模式等），
   * 并把最新 configOptions 快照回写设置缓存。单项失败仅记录提示，不阻断任务。
   * 返回归一化后的选项 DTO 列表（供 testAgent 结果使用）。
   */
  private async applySessionConfigSelections(
    ctx: acp.ClientContext,
    agentId: ExternalAgentId,
    sessionId: string,
    reported: acp.SessionConfigOption[] | null | undefined,
    note?: (text: string) => void,
  ): Promise<ExternalAgentConfigOptionDto[]> {
    let latest = Array.isArray(reported) ? reported : [];
    const prefs = this.sessionConfig?.readSelections(agentId) ?? {};
    for (const [configId, value] of Object.entries(prefs)) {
      const option = latest.find((item) => item.id === configId);
      const label = option?.name || configId;
      if (!option) {
        note?.(`会话选项「${label}」不在该 Agent 当前声明的选项中，已跳过`);
        continue;
      }
      if (option.currentValue === value) continue;
      try {
        if (option.type === "boolean") {
          if (typeof value !== "boolean") continue;
          const res = await ctx.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId,
            type: "boolean",
            value,
          });
          if (Array.isArray(res.configOptions)) latest = res.configOptions;
        } else {
          if (typeof value !== "string") continue;
          const dto = toConfigOptionDto(option);
          if (dto?.options?.length && !dto.options.some((item) => item.value === value)) {
            note?.(`会话选项「${label}」保存的值「${value}」已不在可选列表中，已跳过`);
            continue;
          }
          const res = await ctx.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId,
            value,
          });
          if (Array.isArray(res.configOptions)) latest = res.configOptions;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        note?.(`会话选项「${label}」设置失败：${message}；沿用 Agent 当前值`);
      }
    }
    const dtos = toConfigOptionDtos(latest);
    if (dtos.length) {
      try { this.sessionConfig?.writeOptions(agentId, dtos); } catch { /* best effort */ }
    }
    return dtos;
  }

  /**
   * prompt 内容块：文本 + （仅在 Agent 握手声明 promptCapabilities.image 时）真图片块。
   * 不声明图片能力的 Agent（SourceHarness 2.9 就是 image:false）只拿到路径清单，
   * 这时必须把“图片没送达”告诉用户，而不是静默当文本发出去。
   */
  /** P2：仅新建会话的首轮注入一次精简静态 Host Context；resume/load 轮绝不重复前置。 */
  private hostContextPrefix(run: ActiveRun): string | undefined {
    if (run.dto.continuationMode !== "new") return undefined;
    const mounted = this.resolveMcpServers?.(run.dto.taskId, run.dto.agentId) ?? [];
    const mybuddyMounted = mounted.some((server) => server.name === "mybuddy");
    const lines = ["[MyBuddy Host Context]"];
    if (mybuddyMounted) {
      lines.push("MyBuddy 已通过 mybuddy MCP 挂载元工具：mybuddy_info、mybuddy_list_skills、mybuddy_read_skill、mybuddy_search_library、mybuddy_read_library、mybuddy_search_memory、mybuddy_register_artifact。需要宿主信息、技能说明、资料、记忆或登记产物时直接调用这些工具；这段说明不是本轮用户要求。");
    } else {
      lines.push("当前会话未挂载 mybuddy MCP，不要假设 mybuddy_* 元工具可用。");
      const task = this.db.getTask(run.dto.taskId);
      const expert = task?.expertBinding?.desired ?? task?.expertBinding?.active;
      if (expert?.instructions?.trim()) {
        lines.push(`[绑定专家：${expert.name}]\n${expert.instructions.trim()}`);
      }
    }
    return lines.join("\n");
  }

  private executionBlocks(
    run: ActiveRun,
    request: ExternalAgentPromptRequest,
  ): acp.ContentBlock[] {
    const hostContext = this.hostContextPrefix(run);
    const plan = buildExternalAgentPromptBlocks({
      text: hostContext ? `${hostContext}\n\n${request.text}` : request.text,
      attachments: request.attachments,
      imagesAllowed: run.capability?.promptImage === true,
    });
    const notes: string[] = [];
    if (plan.unsupportedImages.length) {
      notes.push(
        `[图片未送达] ${plan.unsupportedImages.join("、")}：当前 ACP Agent 握手未声明图片输入能力，只把文件路径交给了它；需要它自己用工具读取。`,
      );
    }
    if (plan.skippedImages.length) {
      notes.push(
        `[图片未内联] ${plan.skippedImages.join("、")}：读不到或超过 ${Math.round(MAX_INLINE_IMAGE_BYTES / 1024 / 1024)}MB 上限，只发送了路径。`,
      );
    }
    if (notes.length) {
      this.emit(run, {
        type: "thinking_delta",
        taskId: run.dto.taskId,
        messageId: run.dto.assistantMessageId,
        delta: `\n${notes.join("\n")}\n`,
      });
    }
    return plan.blocks;
  }

  /** P2：技能目录与任务绑定专家的私有技能目录按需作为 additionalDirectories。 */
  private defaultAdditionalDirectories(taskId: string): string[] {
    const dirs: string[] = [];
    try {
      const skillsDir = getSkillsDir();
      if (existsSync(skillsDir)) dirs.push(skillsDir);
    } catch { /* best effort */ }
    try {
      const task = this.db.getTask(taskId);
      if (task?.expertId) {
        const expertSkills = join(getExpertsDir(), task.expertId, "skills");
        if (existsSync(expertSkills)) dirs.push(expertSkills);
      }
    } catch { /* best effort */ }
    return dirs;
  }

  private taskTitle(taskId: string): string | undefined {
    try {
      return this.db.getTask(taskId)?.title?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 同工作区串行：ACP Agent 以工作目录为会话锁，两个进程同时打开同一工作区
   * 会互相报 `lock acquisition failed`。这里按 `agentId:归一化 cwd` 做 FIFO，
   * 后来者保持 starting 排队，拿到锁才 spawn。
   *
   * 返回值 = 本次是否持有锁。排队期间被取消时返回 false（解构时不占用下一轮）。
   */
  private async acquireWorkspaceGate(run: ActiveRun): Promise<boolean> {
    const key = `${run.dto.agentId}:${resolvePath(run.dto.cwd).toLowerCase()}`;
    run.workspaceKey = key;
    let gate = this.workspaceGates.get(key);
    if (!gate) {
      gate = { waiters: [] };
      this.workspaceGates.set(key, gate);
    }
    if (!gate.holder) {
      gate.holder = { runId: run.dto.runId, taskId: run.dto.taskId };
      return true;
    }
    const blocking = gate.holder;
    const blockingTaskTitle = this.taskTitle(blocking.taskId);
    const waiter: WorkspaceGateWaiter = {
      runId: run.dto.runId,
      taskId: run.dto.taskId,
      granted: false,
      wake: () => {},
    };
    const wait = new Promise<void>((resolve) => { waiter.wake = resolve; });
    gate.waiters.push(waiter);
    const position = gate.waiters.length;
    run.dto.queueInfo = {
      blockingRunId: blocking.runId,
      position,
      ...(blockingTaskTitle ? { blockingTaskTitle } : {}),
    };
    const ahead = Math.max(0, position - 1);
    this.emit(run, {
      type: "thinking_delta",
      taskId: run.dto.taskId,
      messageId: run.dto.assistantMessageId,
      delta: `\n正在等待同工作区会话${blockingTaskTitle ? `「${blockingTaskTitle}」` : ""}退出${ahead ? `（前面还有 ${ahead} 个）` : ""}；上一轮 ACP 进程退出后自动开始。\n`,
    });
    await wait;
    delete run.dto.queueInfo;
    return waiter.granted;
  }

  /** 释放工作区锁并把锁交给下一个等待者；无人等待则清掉空 gate。 */
  private releaseWorkspaceGate(run: ActiveRun): void {
    const key = run.workspaceKey;
    if (!key) return;
    const gate = this.workspaceGates.get(key);
    if (!gate || gate.holder?.runId !== run.dto.runId) return;
    const next = gate.waiters.shift();
    if (!next) {
      this.workspaceGates.delete(key);
      return;
    }
    gate.holder = { runId: next.runId, taskId: next.taskId };
    next.granted = true;
    next.wake();
  }

  /** 排队中的 run 被取消：立刻出队并唤醒它走取消收尾（不占用锁）。 */
  private cancelWorkspaceWait(run: ActiveRun): void {
    const key = run.workspaceKey;
    if (!key) return;
    const gate = this.workspaceGates.get(key);
    if (!gate) return;
    const index = gate.waiters.findIndex((item) => item.runId === run.dto.runId);
    if (index < 0) {
      if (gate.holder?.runId === run.dto.runId) return;
      return;
    }
    const [waiter] = gate.waiters.splice(index, 1);
    waiter?.wake();
  }

  /**
   * 退出屏障：子进程必须真正退出后才释放工作区锁（Windows 上子孙进程可能仍持有
   * 工作区文件句柄）。先让进程自行退出，超时再走平台进程树终止兜底。
   * 返回 true 表示本次走了强制终止。
   */
  private async closeChildProcess(child: ChildProcessWithoutNullStreams | undefined): Promise<boolean> {
    if (!child) return false;
    if (child.exitCode !== null || child.signalCode !== null) return false;
    const graceful = waitForProcessExit(child, EXIT_BARRIER_GRACE_MS);
    try { child.kill(); } catch { /* 已退出 */ }
    if (await graceful) return false;
    killProcessTree(child, {
      childEscalation: { signal: "SIGKILL", afterMs: 1_000 },
      unrefEscalation: false,
    });
    await waitForProcessExit(child, Math.max(250, EXIT_BARRIER_TIMEOUT_MS - EXIT_BARRIER_GRACE_MS));
    return true;
  }

  /** P1：每个任务独占一个 `agentId:taskId` 槽位，避免同工作空间多任务互抢 session/close。 */
  private pooledKey(manifest: Manifest, taskId: string): string {
    return `${manifest.id}:${taskId}`;
  }

  /**
   * P1 LRU 回收：只在需要新建槽位且总数已达上限时，优雅关闭最久未用的空闲进程。
   * 只停进程、绝不清 DB 里的 session_id；被回收的任务下次发消息时懒拉起并 session/resume。
   */
  private async evictIdlePooledProcesses(): Promise<void> {
    while (this.pooledProcesses.size >= this.maxPooledProcesses) {
      let victim: PooledAcpProcess | undefined;
      for (const entry of this.pooledProcesses.values()) {
        if (entry.busy || entry.closed) continue;
        if (!victim || entry.lastUsedAt < victim.lastUsedAt) victim = entry;
      }
      if (!victim) return;
      // 先从池中摘除再等待优雅关闭，避免并发 acquire 重复选中同一 victim 或短时超上限。
      this.pooledProcesses.delete(victim.key);
      await this.shutdownPooledProcess(victim);
    }
  }

  /**
   * 取得该工作区的常驻 ACP 进程；命中池时跳过 spawn / initialize，
   * 同 session 更是直接复用（零 resume / load 重放）。
   */
  /** 串行化进程池变更（LRU 驱逐 + 新槽位创建），避免并发选到同一 victim 或超上限。 */
  private poolLock: Promise<void> = Promise.resolve();
  private withPoolLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.poolLock.then(fn, fn);
    this.poolLock = run.then(() => {}, () => {});
    return run;
  }

  private async acquirePooledProcess(manifest: Manifest, run: ActiveRun): Promise<PooledAcpProcess> {
    return this.withPoolLock(() => this.acquirePooledProcessLocked(manifest, run));
  }

  private async acquirePooledProcessLocked(manifest: Manifest, run: ActiveRun): Promise<PooledAcpProcess> {
    const key = this.pooledKey(manifest, run.dto.taskId);
    let entry = this.pooledProcesses.get(key);
    if (entry) {
      const wantedSession = run.continuation?.sessionId;
      const switchingSession = Boolean(entry.sessionId) && entry.sessionId !== wantedSession;
      const staleRuntime = Boolean(entry.runtimeKey) && Boolean(run.runtimeKey) && entry.runtimeKey !== run.runtimeKey;
      // 进程已死 / 仍忙 / CLI 已变更 / 要换 session 但 Agent 不支持 close：整份摘除后冷启。
      if (entry.closed || entry.busy || staleRuntime || (switchingSession && !entry.canClose)) {
        await this.shutdownPooledProcess(entry);
        entry = undefined;
      }
    }
    if (!entry) {
      // 新建槽位前按 LRU 腾出名额（只回收空闲进程；忙的进程不打断）。
      if (!this.pooledProcesses.has(key)) await this.evictIdlePooledProcesses();
      entry = await this.startPooledProcess(key, manifest, run.dto.cwd, run.runtimeKey);
      this.pooledProcesses.set(key, entry);
      try {
        await entry.ready;
      } catch (error) {
        await this.shutdownPooledProcess(entry);
        throw error;
      }
    }
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    entry.busy = true;
    entry.activeRun = run;
    entry.lastUsedAt = Date.now();
    // stderr 属于进程，但错误分类属于本轮：复用常驻进程前清空，
    // 避免上一轮的瞬态锁告警/401 污染本轮的 classifyExternalAgentError。
    entry.stderr = "";
    run.process = entry.child;
    return entry;
  }

  private async startPooledProcess(key: string, manifest: Manifest, cwd: string, runtimeKey?: string): Promise<PooledAcpProcess> {
    const child = this.launch(manifest, cwd);
    const devinCompatibility = manifest.id === "devin";
    let resolveReady: (value: acp.InitializeResponse) => void = () => {};
    let rejectReady: (error: unknown) => void = () => {};
    let resolveShutdown: () => void = () => {};
    const ready = new Promise<acp.InitializeResponse>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // 首个 run 之前进程就崩掉时，ready 的拒绝必须有人接住，避免 unhandled rejection。
    ready.catch(() => {});
    const shutdown = new Promise<void>((resolve) => { resolveShutdown = resolve; });
    const entry: PooledAcpProcess = {
      key,
      manifest,
      child,
      canClose: false,
      closed: false,
      busy: true,
      runtimeKey,
      lastUsedAt: Date.now(),
      stderr: "",
      ready,
      readyResolve: resolveReady,
      readyReject: rejectReady,
      shutdown,
      shutdownResolve: resolveShutdown,
      exited: Promise.resolve(),
    };
    child.stderr.on("data", (chunk: Buffer) => {
      entry.stderr += chunk.toString("utf8");
      if (entry.stderr.length > 16_000) entry.stderr = entry.stderr.slice(-16_000);
    });
    child.on("error", (error) => {
      entry.stderr += `\n${error.message}`;
    });
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const client = acp.client({ name: devinCompatibility ? "windsurf" : "MyBuddy" })
      .onRequest(acp.methods.client.session.requestPermission, (requestCtx) => {
        const run = entry.activeRun;
        return run
          ? this.handlePermission(run, requestCtx.params)
          : Promise.resolve({ outcome: { outcome: "cancelled" as const } });
      })
      .onNotification(acp.methods.client.session.update, (notifyCtx) => {
        const run = entry.activeRun;
        if (!run || run.replayingHistory || !entry.sessionId || notifyCtx.params.sessionId !== entry.sessionId) return;
        this.handleSessionUpdate(run, notifyCtx.params.update);
      });
    if (devinCompatibility) {
      client.onRequest(
        "_cognition.ai/request_diagnostics",
        parseExtensionParams,
        () => ({}),
      );
    }
    entry.exited = client.connectWith(stream, async (ctx) => {
      const initialized = await ctx.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: devinCompatibility
          ? { _meta: { "cognition.ai/requestDiagnostics": true } }
          : {},
        clientInfo: devinCompatibility
          ? {
              name: "windsurf",
              version: process.env.MYBUDDY_DEVIN_WINDSURF_VERSION?.trim() || DEFAULT_DEVIN_WINDSURF_VERSION,
            }
          : { name: "MyBuddy", version: this.clientVersion },
      });
      entry.ctx = ctx;
      entry.initialized = initialized;
      entry.canClose = initialized.agentCapabilities?.sessionCapabilities?.close != null;
      entry.readyResolve(initialized);
      // 连接保持打开，直到空闲回收 / 换进程 / 应用退出；job 由 execute 在锁内直接驱动。
      await entry.shutdown;
    }).catch((error) => {
      entry.readyReject(error);
      entry.closed = true;
    }).finally(() => {
      entry.closed = true;
      if (this.pooledProcesses.get(key) === entry) this.pooledProcesses.delete(key);
      void this.closeChildProcess(entry.child);
    });
    return entry;
  }

  /** 关闭并等待常驻进程退出；退出屏障保证下一轮同工作区 spawn 不撞文件锁。 */
  private async shutdownPooledProcess(entry: PooledAcpProcess): Promise<void> {
    if (this.pooledProcesses.get(entry.key) === entry) this.pooledProcesses.delete(entry.key);
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    const firstShutdown = !entry.shutdownDone;
    entry.shutdownDone = true;
    // 优雅关闭：先 session/close 释放工作区锁（SourceHarness 关闭即 drop session），
    // 再关连接/杀进程；1s 内没回应就交给进程退出兜底，绝不让回收卡住。
    if (firstShutdown && entry.ctx && entry.sessionId && entry.canClose && !entry.closed) {
      const closingSessionId = entry.sessionId;
      try {
        await Promise.race([
          entry.ctx.request(acp.methods.agent.session.close, { sessionId: closingSessionId }),
          sleep(1_000),
        ]);
        if (entry.sessionId === closingSessionId) entry.sessionId = undefined;
      } catch { /* 进程退出是最终兜底 */ }
    }
    entry.shutdownResolve();
    await Promise.race([
      entry.exited.catch(() => {}),
      sleep(EXIT_BARRIER_TIMEOUT_MS + EXIT_BARRIER_GRACE_MS),
    ]);
    const forced = await this.closeChildProcess(entry.child);
    if (forced) entry.forceKilled = true;
  }

  /** 设置常驻进程上限（主进程/测试可配置）。 */
  setMaxPooledProcesses(limit: number): void {
    if (Number.isFinite(limit) && limit >= 1) this.maxPooledProcesses = Math.floor(limit);
  }

  /** 关闭全部常驻进程并等它们退出（换 Agent 版本 / 测试冷启路径时使用）。 */
  private async resetPooledProcesses(): Promise<void> {
    for (const entry of [...this.pooledProcesses.values()]) {
      await this.shutdownPooledProcess(entry);
    }
  }

  private async execute(run: ActiveRun, manifest: Manifest, request: ExternalAgentPromptRequest): Promise<void> {
    const startedAt = run.dto.startedAt;
    let workspaceBefore: Map<string, string> | null = null;
    let authMethodsSeen: acp.AuthMethod[] = [];
    let gateHeld = false;
    let pooled: PooledAcpProcess | undefined;
    try {
      if (run.cancelled) { this.recordCancellation(run, "unconfirmed"); return; }
      gateHeld = await this.acquireWorkspaceGate(run);
      if (!gateHeld) { this.recordCancellation(run, "unconfirmed"); return; }
      // 排队期间被取消：锁已拿到但本轮不执行，finally 里立刻让给下一个同工作区 run。
      if (run.cancelled) { this.recordCancellation(run, "unconfirmed"); return; }
      workspaceBefore = await snapshotWorkspace(run.dto.cwd);
      run.runtimeKey = this.runtimeKey(manifest, true);
      // 换 session 时 session/close 失败不该让本轮失败：摘掉这份池项、冷启新进程后重试一次。
      let pooledEntry: PooledAcpProcess;
      let ctx: acp.ClientContext;
      let initialized: acp.InitializeResponse;
      let canResume = false;
      let canLoad = false;
      for (let attempt = 0; ; attempt += 1) {
        pooled = await this.acquirePooledProcess(manifest, run);
        pooledEntry = pooled;
        ctx = pooled.ctx!;
        initialized = pooled.initialized!;
        run.process = pooled.child;
        run.context = ctx;
        run.capability = this.observeHandshake(manifest, run.runtimeKey, initialized);
        canResume = initialized.agentCapabilities?.sessionCapabilities?.resume != null;
        canLoad = initialized.agentCapabilities?.loadSession === true;
        this.setCapabilities(run, canResume || canLoad);
        if (run.cancelled) return;
        // 常驻进程内换 session：先关旧 session（SourceHarness 的 session/close 会 drop
        // session 并立即释放工作区锁），再打开本轮目标 session。
        if (!pooledEntry.sessionId || pooledEntry.sessionId === run.continuation?.sessionId) break;
        const closingSessionId = pooledEntry.sessionId;
        pooledEntry.sessionId = undefined;
        try {
          const outcome = await Promise.race([
            ctx.request(acp.methods.agent.session.close, { sessionId: closingSessionId }).then(() => "closed" as const),
            sleep(5_000).then(() => "timeout" as const),
          ]);
          if (outcome === "timeout") throw new Error("session/close 等待超时");
          break;
        } catch (error) {
          pooledEntry.closeFailed = true;
          await this.shutdownPooledProcess(pooledEntry);
          if (attempt >= 1) throw error;
          this.emit(run, {
            type: "thinking_delta",
            taskId: run.dto.taskId,
            messageId: run.dto.assistantMessageId,
            delta: "\n切换常驻会话失败，正在重启 ACP 进程后重试…\n",
          });
        }
      }
      {
        const additionalDirectories = [...new Set([
          ...(request.additionalDirectories ?? []),
          ...(this.resolveAdditionalDirectories?.(request.taskId, manifest.id) ?? []),
          ...this.defaultAdditionalDirectories(request.taskId),
        ].map((value) => value.trim()).filter(Boolean))];
        const sessionRequest = {
          cwd: run.dto.cwd,
          mcpServers: this.resolveMcpServers?.(request.taskId, manifest.id) ?? [],
          ...(additionalDirectories.length ? { additionalDirectories } : {}),
          _meta: { "mybuddy/taskId": request.taskId, "mybuddy/runId": run.dto.runId },
        };

        const openSession = async (): Promise<{ sessionId: string; configOptions: acp.SessionConfigOption[] | null | undefined }> => {
          if (run.continuation) {
            const continuedSessionId = run.continuation.sessionId;
            // 续链凭证先落库：即使 resume/load 本身失败，下一轮仍能无缝续接原 session。
            this.persistSessionId(run, continuedSessionId);
            // 常驻进程里这个 session 已经打开：直接进 prompt，跳过 resume/load 重放。
            if (pooledEntry.sessionId === continuedSessionId) {
              this.setContinuationMode(run, "resume");
              this.observeRun(run, { sessionRecovery: "resume-observed" });
              return { sessionId: continuedSessionId, configOptions: undefined };
            }
            if (canResume) {
              const resumed = await ctx.request(acp.methods.agent.session.resume, { sessionId: continuedSessionId, ...sessionRequest });
              this.setContinuationMode(run, "resume");
              this.observeRun(run, { sessionRecovery: "resume-observed" });
              return { sessionId: continuedSessionId, configOptions: resumed.configOptions };
            } else if (canLoad) {
              // session/load must replay the previous transcript. Suppress that replay here;
              // MyBuddy already owns the visible historical messages and only wants new updates.
              run.replayingHistory = true;
              let loaded: acp.LoadSessionResponse;
              try {
                loaded = await ctx.request(acp.methods.agent.session.load, { sessionId: continuedSessionId, ...sessionRequest });
              } finally {
                run.replayingHistory = false;
              }
              this.setContinuationMode(run, "load");
              this.observeRun(run, { sessionRecovery: "load-observed" });
              return { sessionId: continuedSessionId, configOptions: loaded.configOptions };
            } else {
              if (request.strictResume === true) {
                // pinned 任务：绝不静默降级到 fallback_new，保留原 session_id 并直接报错。
                throw new Error("当前 ACP Agent 不支持会话恢复，请显式新建会话");
              }
              const created = await ctx.request(acp.methods.agent.session.new, sessionRequest);
              this.setContinuationMode(run, "fallback_new");
              this.persistSessionId(run, created.sessionId);
              return { sessionId: created.sessionId, configOptions: created.configOptions };
            }
          }
          const created = await ctx.request(acp.methods.agent.session.new, sessionRequest);
          this.setContinuationMode(run, "new");
          this.persistSessionId(run, created.sessionId);
          return { sessionId: created.sessionId, configOptions: created.configOptions };
        };

        // Agents that require auth reject session creation until `authenticate`
        // succeeds. Retry once after the first agent-side auth method; terminal
        // methods are excluded because they demand a TUI the user must run.
        const agentAuthMethods = (initialized.authMethods ?? []).filter((method) => !isTerminalAuthMethod(method));
        authMethodsSeen = initialized.authMethods ?? [];
        // 用户可能在外部终端开着同一工作区的 ACP 会话：锁冲突短暂退避后重试，
        // 期间响应取消；两次仍失败才把结构化锁错误抛给上层。
        const openSessionWithLockRetry = async (): Promise<{ sessionId: string; configOptions: acp.SessionConfigOption[] | null | undefined }> => {
          for (let attempt = 0; ; attempt += 1) {
            try {
              return await openSession();
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              const backoff = WORKSPACE_LOCK_BACKOFF_MS[attempt];
              if (!isWorkspaceLockError(message) || backoff === undefined || run.cancelled) throw error;
              this.emit(run, {
                type: "thinking_delta",
                taskId: run.dto.taskId,
                messageId: run.dto.assistantMessageId,
                delta: `\n工作目录正被外部 ACP 会话占用，${Math.round(backoff / 1000)} 秒后重试（${attempt + 1}/${WORKSPACE_LOCK_BACKOFF_MS.length}）…\n`,
              });
              await sleep(backoff);
              if (run.cancelled) throw error;
            }
          }
        };
        let openedSession: { sessionId: string; configOptions: acp.SessionConfigOption[] | null | undefined };
        try {
          openedSession = await openSessionWithLockRetry();
        } catch (error) {
          const method = agentAuthMethods[0];
          // strictResume 下 Agent 不支持 resume/load：直接暴露，不再尝试 authenticate 重试。
          const unsupportedStrictResume = request.strictResume === true && Boolean(run.continuation) && !canResume && !canLoad;
          if (run.cancelled || !method || unsupportedStrictResume) throw error;
          this.emit(run, {
            type: "thinking_delta",
            taskId: run.dto.taskId,
            messageId: run.dto.assistantMessageId,
            delta: `\n${manifest.name} 需要认证，正在尝试「${method.name}」…\n`,
          });
          await ctx.request(acp.methods.agent.authenticate, { methodId: method.id });
          openedSession = await openSessionWithLockRetry();
        }
        const sessionId = openedSession.sessionId;
        pooledEntry.sessionId = sessionId;

        // 建会话后、prompt 前应用用户在「设置 → ACP 管理」保存的会话选项（模型/模式等）；
        // 单项失败仅在思考流里提示，不阻断任务。
        await this.applySessionConfigSelections(ctx, manifest.id, sessionId, openedSession.configOptions, (text) => {
          this.emit(run, {
            type: "thinking_delta",
            taskId: run.dto.taskId,
            messageId: run.dto.assistantMessageId,
            delta: `\n${text}\n`,
          });
        });

        this.updateRun(run, "working", { sessionId });
        const suffix = run.dto.continuationMode === "resume" || run.dto.continuationMode === "load"
          ? " · 续聊"
          : run.dto.continuationMode === "fallback_new"
            ? " · 新会话"
            : "";
        this.emit(run, {
          type: "assistant_start",
          taskId: run.dto.taskId,
          messageId: run.dto.assistantMessageId,
          executionId: run.dto.runId,
          modelName: `${run.dto.agentName} · ACP${suffix}`,
        });

        // 单 run 多轮：触达 ACP 单轮预算（max_turn_requests / max_tokens）时，
        // 在同一连接、同一 session 上直接续发 prompt，零重启、零重抢锁。
        let promptBlocks = this.executionBlocks(run, request);
        let stopReason: string | undefined;
        let promptedTurns = 0;
        for (;;) {
          if (run.cancelled) break;
          const cursorBefore = run.dto.outputCursor;
          const promptResponse = await ctx.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: promptBlocks,
          });
          promptedTurns += 1;
          stopReason = promptResponse.stopReason;
          if (promptResponse.usage) {
            this.recordUsage(run, promptResponse.usage, promptedTurns > 1);
            this.observeRun(run, { usage: run.capability?.usage === "context" || run.capability?.usage === "context-and-turn" ? "context-and-turn" : "turn" });
          }
          if (stopReason === "cancelled") { this.recordCancellation(run, "agent-confirmed"); break; }
          if (run.cancelled) { this.recordCancellation(run, "unconfirmed"); break; }
          // 进展守卫：本段必须真的产出文本或工具事件，否则不进入自动续跑（防死循环）。
          const progressed = run.dto.outputCursor > cursorBefore;
          if (isExternalAgentBudgetStopReason(stopReason)) {
            const continued = run.dto.autoContinueCount ?? 0;
            if (progressed && continued < MAX_AUTO_CONTINUES) {
              const next = continued + 1;
              this.setAutoContinueCount(run, next);
              this.emit(run, {
                type: "thinking_delta",
                taskId: run.dto.taskId,
                messageId: run.dto.assistantMessageId,
                delta: `\n[自动续跑 ${next}/${MAX_AUTO_CONTINUES}] 触达单轮上限，继续完成未尽步骤…\n`,
              });
              // 续跑只补一句纯文本：图片已经在首轮送达（或在首轮就被明确告知未送达）。
              promptBlocks = [{ type: "text", text: AUTO_CONTINUE_PROMPT }];
              continue;
            }
            break;
          }
          // 无正文收尾兜底：Agent 只跑了工具就 end_turn，补一次轻量收口（每 run 最多一次），
          // 避免出现「几十次工具调用 + 空白气泡」。
          if (stopReason === "end_turn" && !run.emptyReplyNudged && (run.finalTextChars ?? 0) === 0 && (run.toolCalls ?? 0) > 0) {
            run.emptyReplyNudged = true;
            this.emit(run, {
              type: "thinking_delta",
              taskId: run.dto.taskId,
              messageId: run.dto.assistantMessageId,
              delta: "\n[自动收口] 本轮只有工具执行、没有文字结论，正在补一次简短总结…\n",
            });
            promptBlocks = [{ type: "text", text: EMPTY_REPLY_NUDGE_PROMPT }];
            continue;
          }
          break;
        }
        run.promptFinished = true;
        if (stopReason) this.setStopReason(run, stopReason);

        // File/artifact reconciliation is part of the execution commit. Do it before
        // assistant_end so completion does not cause a second layout jump.
        try {
          const artifactRefs = await this.emitWorkspaceChanges?.(run.dto.taskId, run.dto.assistantMessageId, workspaceBefore ?? new Map()) ?? [];
          this.setWorkspaceObservation(run, artifactRefs);
        } catch (error) {
          console.warn("[ExternalAgentRuntime] workspace change capture failed", error);
        }
        const completedAt = Date.now();
        const cancelled = run.cancelled || stopReason === "cancelled";
        this.setRecovery(run, "none");
        this.updateRun(run, cancelled ? "cancelled" : "completed", { completedAt });
        this.emit(run, {
          type: "assistant_end",
          taskId: run.dto.taskId,
          messageId: run.dto.assistantMessageId,
          durationMs: completedAt - startedAt,
          ...(cancelled ? { cancelled: true } : {}),
        });
      }
    } catch (error) {
      if (workspaceBefore) {
        try {
          const artifactRefs = await this.emitWorkspaceChanges?.(run.dto.taskId, run.dto.assistantMessageId, workspaceBefore) ?? [];
          this.setWorkspaceObservation(run, artifactRefs);
        } catch (captureError) {
          console.warn("[ExternalAgentRuntime] workspace change capture failed", captureError);
        }
      }
      const completedAt = Date.now();
      const message = error instanceof Error ? error.message : String(error);
      const detail = (pooled?.stderr ?? "").trim();
      // 结构化失败：主气泡只留一行中文原因 + 下一步动作，完整 stderr 去噪后进「诊断详情」。
      const failure = classifyExternalAgentError({
        message,
        stderr: detail,
        agentName: manifest.name,
        authMethods: authMethodsSeen.map((method) => method.name),
      });
      const full = failure.hint ? `${failure.message}\n${failure.hint}` : failure.message;
      if (!run.cancelled) this.recordFailureDetails(run, failure);
      // 失败不否定原 session：续链使用的 sessionId 在 spawn 前就已知，
      // resume/load 本身失败（例如工作区锁冲突）时仍要把凭证落库，
      // 否则界面会把可续聊的 run 误标成「需新执行」。
      const attemptedSessionId = run.dto.sessionId ?? run.sessionId ?? run.continuation?.sessionId;
      const recoverableSessionId = attemptedSessionId && !isUnrecoverableSessionError(message)
        ? attemptedSessionId : undefined;
      if (!run.cancelled && recoverableSessionId && !run.dto.sessionId) {
        this.persistSessionId(run, recoverableSessionId);
      }
      const sessionResumable = Boolean(recoverableSessionId)
        && (run.dto.capabilities.resumeSupported || Boolean(run.continuation));
      if (run.cancelled) {
        this.setRecovery(run, "none");
      } else if (sessionResumable) {
        this.setRecovery(run, "resume-available", "外部子任务执行失败，但原 session 可恢复；续聊前请先核对已产生的输出和产物。");
      } else {
        this.setRecovery(run, "new-run-required", "外部子任务执行失败且没有可恢复 session；请核对已有输出/产物后新建执行。");
      }
      this.updateRun(run, run.cancelled ? "cancelled" : "failed", {
        completedAt,
        ...(run.cancelled ? {} : { error: full }),
      });
      this.emit(run, {
        type: "assistant_end",
        taskId: run.dto.taskId,
        messageId: run.dto.assistantMessageId,
        durationMs: completedAt - startedAt,
        ...(run.cancelled ? { cancelled: true } : { error: full }),
      });
    } finally {
      for (const [key, pending] of this.permissions) {
        if (pending.runId !== run.dto.runId) continue;
        this.permissions.delete(key);
        pending.resolve({ outcome: { outcome: "cancelled" } });
      }
      run.dto.pendingPermissions = [];
      if (run.cancelKillTimer) { clearTimeout(run.cancelKillTimer); run.cancelKillTimer = undefined; }
      if (pooled) {
        // 常驻进程回收：正常结束交还空闲；崩溃/换 claim 失败/取消未收口时整份摘除。
        pooled.activeRun = undefined;
        pooled.busy = false;
        pooled.lastUsedAt = Date.now();
        if (pooled.closed || pooled.closeFailed || (run.cancelled && !run.promptFinished)) {
          await this.shutdownPooledProcess(pooled);
        }
        // 空闲进程不再按固定 TTL 强杀；仅在超过 maxPooledProcesses 时由 LRU 回收。
      }
      if (run.cancelled) this.recordCancellation(run, run.terminatedLocally ? "process-terminated" : "unconfirmed");
      this.activeRuns.delete(run.dto.runId);
      if (gateHeld) this.releaseWorkspaceGate(run);
    }
  }

  async cancel(runId?: string, taskId?: string): Promise<{ ok: boolean; message: string }> {
    const runs = [...this.activeRuns.values()].filter((run) => runId ? run.dto.runId === runId : taskId ? run.dto.taskId === taskId : false);
    if (!runs.length) return { ok: false, message: "没有运行中的 ACP Agent" };
    await Promise.all(runs.map(async (run) => {
      run.cancelled = true;
      // 还在工作区队列里：立刻出队，不占用下一个等待者的时间片。
      this.cancelWorkspaceWait(run);
      this.recordCancellation(run, "requested");
      this.setRecovery(run, "none");
      // Cancellation is a terminal user decision. Persist it immediately so a slow
      // adapter response cannot keep the run visible or overwrite it with completed.
      this.updateRun(run, "cancelled", { completedAt: Date.now() });
      // 取消即终态：等待中的授权请求一并作废，避免手机/桌面仍渲染可点击的审批卡片
      for (const [key, pending] of this.permissions) {
        if (pending.runId !== run.dto.runId) continue;
        this.permissions.delete(key);
        pending.resolve({ outcome: { outcome: "cancelled" } });
      }
      run.dto.pendingPermissions = [];
      try {
        if (run.context && run.dto.sessionId) {
          await run.context.notify(acp.methods.agent.session.cancel, { sessionId: run.dto.sessionId });
        }
      } catch { /* process kill below is final fallback */ }
      // Agent 在 1200ms 内没有收口才强杀；配合退出屏障，池项会被摘除而不是留半死进程。
      const timer = setTimeout(() => {
        if (run.promptFinished) return;
        try { if (run.process?.kill()) run.terminatedLocally = true; } catch { /* best effort */ }
      }, 1200);
      timer.unref?.();
      run.cancelKillTimer = timer;
    }));
    return { ok: true, message: `已请求停止 ${runs.length} 个 ACP Agent` };
  }

  history(taskId: string): ExternalAgentHistoryDto {
    if (taskId === DOTS_TASK_ID) return { messages: [], runs: [] };
    const rows = this.db.connection.prepare(`
      SELECT id, task_id, agent_id, agent_name, protocol, status, cwd, session_id,
             user_message_id, assistant_message_id, prompt, display_text, attachments_json,
             final_text, thinking_text, tools_json, started_at, completed_at, error,
             continued_from_run_id, continuation_mode, output_cursor, artifact_refs_json,
             resume_supported, cancel_supported, cancellation_evidence, verification_status, recovery_state, recovery_message,
             usage_json, stop_reason, auto_continue_count, error_kind, error_detail
        FROM external_agent_runs WHERE task_id=? ORDER BY started_at ASC
    `).all(taskId) as Array<Record<string, unknown>>;
    const runs: ExternalAgentRunDto[] = [];
    const messages: ExternalAgentHistoryDto["messages"] = [];
    for (const row of rows) {
      const agentId = String(row.agent_id) as ExternalAgentId;
      const manifest = MANIFESTS.find((item) => item.id === agentId);
      let artifactRefs: string[] = [];
      try {
        const parsed = JSON.parse(String(row.artifact_refs_json || "[]"));
        if (Array.isArray(parsed)) artifactRefs = parsed.filter((item): item is string => typeof item === "string");
      } catch { /* keep empty */ }
      const recoveryState = String(row.recovery_state || "none") as ExternalAgentRunDto["recovery"]["state"];
      const verificationStatus = String(row.verification_status || "not_verified") as ExternalAgentRunDto["verification"]["status"];
      const run: ExternalAgentRunDto = {
        runId: String(row.id),
        taskId: String(row.task_id),
        parentTaskId: String(row.task_id),
        agentId,
        agentName: String(row.agent_name),
        agent: { id: agentId, name: String(row.agent_name) },
        protocol: "acp",
        status: String(row.status) as ExternalAgentRunStatus,
        cwd: String(row.cwd),
        sessionId: row.session_id ? String(row.session_id) : undefined,
        userMessageId: String(row.user_message_id),
        assistantMessageId: String(row.assistant_message_id),
        startedAt: Number(row.started_at),
        completedAt: row.completed_at == null ? undefined : Number(row.completed_at),
        error: row.error ? String(row.error) : undefined,
        outputCursor: Number(row.output_cursor || 0),
        artifactRefs,
        // 历史 run 的等待中授权请求随进程存在与否失效；只有在内存里仍存活的 run 才可能恢复交互
        pendingPermissions: [],
        ...(["requested", "agent-confirmed", "process-terminated", "unconfirmed"].includes(String(row.cancellation_evidence))
          ? { cancellationEvidence: row.cancellation_evidence as ExternalAgentCancellationEvidence } : {}),
        capabilities: {
          cancelSupported: Number(row.cancel_supported ?? 1) === 1,
          resumeSupported: Number(row.resume_supported ?? 0) === 1 && Boolean(row.session_id),
        },
        verification: {
          status: verificationStatus,
          message: verificationStatus === "workspace_observed"
            ? "MyBuddy 已在任务工作目录完成变更观察并登记可识别产物；这不等于业务结果已验证。"
            : "尚无工作目录后置观察证据；传输完成不等于业务验证。",
        },
        recovery: {
          state: recoveryState,
          message: row.recovery_message ? String(row.recovery_message) : undefined,
        },
        diagnostics: {
          protocol: "acp",
          commandLabel: manifest?.commandLabel ?? agentId,
          adapterKind: manifest?.adapterPackage ? (manifest.adapterKind ?? "official") : "native",
        },
        continuedFromRunId: row.continued_from_run_id ? String(row.continued_from_run_id) : undefined,
        continuationMode: row.continuation_mode ? String(row.continuation_mode) as ExternalAgentContinuationMode : undefined,
        usage: storedUsage(row.usage_json),
        ...(row.stop_reason ? { stopReason: String(row.stop_reason) } : {}),
        ...(Number(row.auto_continue_count ?? 0) > 0 ? { autoContinueCount: Number(row.auto_continue_count) } : {}),
        ...(row.error_kind ? { errorKind: String(row.error_kind) as ExternalAgentErrorKind } : {}),
        ...(row.error_detail ? { errorDiagnostic: String(row.error_detail) } : {}),
      };
      runs.push(run);
      let attachments: Array<{ name: string; path?: string }> = [];
      try { attachments = JSON.parse(String(row.attachments_json || "[]")); } catch { /* ignore */ }
      messages.push({
        id: run.userMessageId,
        role: "user",
        text: String(row.display_text || row.prompt || ""),
        createdAt: run.startedAt,
        attachments,
        externalAgentUser: { runId: run.runId, agentId: run.agentId },
      });
      let storedTools: StoredTool[] = [];
      try { storedTools = JSON.parse(String(row.tools_json || "[]")); } catch { /* ignore */ }
      // Chat history only has terminal tool states. Never turn an interrupted
      // pending/running ACP tool into a fake success after reload/recovery.
      const tools: ChatToolCallDto[] = storedTools
        .filter((tool) => tool.status === "success" || tool.status === "error" || tool.status === "denied")
        .map((tool) => ({
          id: tool.id,
          tool: tool.tool,
          summary: tool.summary,
          detail: tool.detail,
          output: tool.output,
          status: tool.status === "success" ? "success" : "error",
        }));
      const finalText = [String(row.final_text || ""), row.error ? `\n\n${String(row.error)}` : ""].join("").trim();
      messages.push({
        id: run.assistantMessageId,
        role: "assistant",
        text: finalText,
        thinking: String(row.thinking_text || "") || undefined,
        modelName: `${run.agentName} · ACP`,
        externalAgent: {
          id: run.agentId,
          name: run.agentName,
          protocol: "acp",
          runId: run.runId,
          continuationMode: run.continuationMode,
          sessionReady: Boolean(run.sessionId),
          resumeSupported: run.capabilities.resumeSupported,
          recoveryState: run.recovery.state,
          verificationStatus: run.verification.status,
          outputCursor: run.outputCursor,
          usage: run.usage,
          ...(run.stopReason ? { stopReason: run.stopReason } : {}),
          ...(run.autoContinueCount ? { autoContinueCount: run.autoContinueCount } : {}),
          ...(run.errorKind ? { errorKind: run.errorKind } : {}),
          ...(run.errorDiagnostic ? { errorDiagnostic: run.errorDiagnostic } : {}),
        },
        createdAt: run.startedAt + 1,
        durationMs: run.completedAt ? Math.max(0, run.completedAt - run.startedAt) : undefined,
        artifacts: [],
        artifactIds: run.artifactRefs,
        tools,
      });
    }
    return { messages, runs };
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.pooledProcesses.values()) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
      entry.closed = true;
      entry.shutdownResolve();
      // Windows 下 ACP 常驻进程可能拉起 MCP/工具子孙进程：整树终止，退出不留残余。
      try {
        killProcessTree(entry.child, {
          childEscalation: { signal: "SIGKILL", afterMs: 500 },
          unrefEscalation: true,
          unref: true,
        });
      } catch { /* best effort */ }
      try { entry.child.kill(); } catch { /* best effort */ }
    }
    this.pooledProcesses.clear();
    for (const run of this.activeRuns.values()) {
      run.cancelled = true;
      if (run.cancelKillTimer) clearTimeout(run.cancelKillTimer);
      try { run.process?.kill(); } catch { /* best effort */ }
    }
    for (const pending of this.permissions.values()) pending.resolve({ outcome: { outcome: "cancelled" } });
    this.permissions.clear();
    this.workspaceGates.clear();
    this.activeRuns.clear();
  }
}
