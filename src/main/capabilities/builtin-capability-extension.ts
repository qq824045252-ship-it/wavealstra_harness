import { resolveDurableGadgetPreview } from "../agent/durable/DurableGadgetPreviewIdentity";
import { browserAgentPolicy } from "./BrowserAgentPolicy";
import { browserExecSchema, browserToolDescription } from "./BrowserToolContract";
import { registerLocalWorkflowTools, type LocalWorkflowBridge } from "./local-workflow-extension";
import { VideoJobPendingError } from "./VideoGenerationJobs";
import { consultToolResult } from "./MultiModelConsult";
import { consultSummary, type MultiModelConsultInput, type MultiModelConsultReport } from "../../shared/multi-model-consult";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createBashTool,
  createPowerShellTool,
  type BashSpawnContext,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { UI_EXEC_ACTIONS } from "../../shared/native-tools";
import type { ArtifactKind } from "../../shared/artifact-types";
import type { ArtifactService } from "../artifact/ArtifactService";
import { isPathInsideOrEqual } from "../task/TaskExecutionWorkspace";
import type { IsolationLevel } from "../security/TaskExecutionIsolation";
import { applyShellIsolationSpawnContext, normalizeIsolationLevel } from "../security/TaskExecutionIsolation";
import type {
  BuiltinCapabilityRuntime,
  ImageGenerateInput,
  TextToSpeechInput,
  ToolExecutionContext,
  VisionCapabilityProvider,
  VideoGenerateInput,
} from "./BuiltinCapabilityRuntime";
import type { BrowserAutomationService, BrowserExecInput, BrowserExecOutput } from "./BrowserAutomationService";
import type { ConversationInteractionAnswer, ConversationInteractionRequest } from "../../shared/conversation-interaction";
import { uiAutomationService, UiAutomationError, type UiExecInput, type UiExecOutput } from "./UiAutomationService";
import { computerAutomationService, type ComputerBatchAction, type ComputerExecInput, type ComputerExecOutput } from "./ComputerAutomationService";
import type { PlatformRpcClient } from "../host/PlatformRpcClient";
import { decodePlatformPayload } from "../host/PlatformCapabilityPayload";
import { formatComputerUseFailureEvidence, withComputerUseDeliveryEvidence } from "./ComputerUsePolicy";
import { computerUseToolCopy } from "../platform/computer-use/support";
import { currentPlatformId } from "../platform";
import { runBashWithInactivityTimeout } from "../platform/bash-inactivity";
import { computerUseRunCoordinator } from "./ComputerUseRunCoordinator";
import { getAgentBashShellPath } from "../agent-shell-settings";
import { getMyBuddyDir } from "../paths";
import { runtimeProbeService, type RuntimeProbeInput, type RuntimeProbeOutput } from "./RuntimeProbeService";
import { MediaArtifactMaterializer, MediaMaterializationPartialStateError } from "./MediaArtifactMaterializer";
import { routeVisionForPaths, type VisionRouteResult } from "./VisionRouting";
import { createWebAccessCapabilityExtension } from "./web-access/index";
import { quoteBashArg, quotePowerShellLiteral, toBashPath } from "../agent/ShellArguments";
import { executeCodeLanguages } from "../platform/shell-tools";
import type { VerifiedProcessBridge } from "../agent/VerifiedCodeExecution";
import { codeExecutionEvidenceIdentity, executeVerifiedCode, recordCodeRuntimePreparationFailure, resolveCodeRuntimePreparationFailure } from "../agent/VerifiedCodeExecution";
import { computerOperationErrorOutcome, recordComputerUseFailureRecovery, settleComputerUseResultRecovery, type ComputerUseRecoveryBridge } from "../agent/ComputerUseFailureRecovery";
import { recordUiAutomationFailureRecovery, settleUiAutomationRecovery, uiOperationOutcome, uiRecoveryGuidance, type UiAutomationRecoveryBridge } from "../agent/UiAutomationFailureRecovery";
import { recordBrowserAutomationFailureRecovery, settleBrowserAutomationRecovery, type BrowserAutomationRecoveryBridge } from "../agent/BrowserAutomationFailureRecovery";
import { recordSkillAuthoringFailureRecovery, settleSkillAuthoringRecovery, type SkillAuthoringRecoveryBridge } from "../agent/SkillAuthoringFailureRecovery";
import type { PythonRuntimeService } from "../runtime/PythonRuntimeService";
import { executePython } from "../runtime/PythonExecutor";
import type { PythonEnvironmentSpec } from "../../shared/python-runtime";
import type { SkillScriptOwner } from "../skills/SkillsService";
import type { SpeechStreamHandle } from "./SpeechStreamService";

export interface BuiltinCapabilityExtensionBridge {
  localWorkflow?: LocalWorkflowBridge;
  /** Durable owns execution; keep product capabilities without session gates/recovery or execute_code. */
  nativeExecution?: boolean;
  consult?: (id: string, input: MultiModelConsultInput, signal: AbortSignal | undefined, onUpdate: (report: MultiModelConsultReport) => void) => Promise<MultiModelConsultReport>;
  taskId: string;
  taskRoot: string;
  runtime: BuiltinCapabilityRuntime;
  browser: BrowserAutomationService;
  /**
   * 宿主进程（`PiNodeHost`）没有 Electron 运行时：`computer_exec` / `ui_exec` / `browser_exec`
   * 必须经 Core 把动作转给 Electron 主进程执行（P0-03）。只在宿主进程设置；主进程内联执行时
   * 为 undefined，直接调本地服务。
   */
  platformRpc?: PlatformRpcClient;
  /** Actual task interaction service; browser handoff cannot accept a model-declared answer. */
  browserHandoff?: (request: ConversationInteractionRequest, durableKey: string, signal: AbortSignal) => Promise<ConversationInteractionAnswer>;
  artifactService: () => ArtifactService | null;
  markArtifactEmitted?: (path: string) => void;
  getProducerMessageId: () => string | undefined;
  inputFilePaths?: readonly string[];
  getIsolationLevel: () => IsolationLevel | unknown;
  getExecutionRunId?: () => string | undefined;
  /** Evidence for the optional execute_code capability; Pi core tools do not use this bridge. */
  shellVerification?: VerifiedProcessBridge;
  /** Task-scoped Computer Use recovery evidence; execution policy remains in ComputerAutomationService. */
  computerRecovery?: ComputerUseRecoveryBridge;
  /** Task-scoped MyBuddy UI automation recovery evidence. */
  uiRecovery?: UiAutomationRecoveryBridge;
  /** Task-scoped MyBuddy browser automation recovery evidence. */
  browserRecovery?: BrowserAutomationRecoveryBridge;
  /** Task-scoped Meta Skill creation recovery evidence. */
  skillAuthoringRecovery?: SkillAuthoringRecoveryBridge;
  /**
   * 受管 Python 运行时。execute_code 的 Python 分支只经它取解释器路径，
   * 不做 PATH 查找、不静默回退系统 Python。
   */
  pythonRuntime?: PythonRuntimeService;
  /**
   * 脚本路径 → 所属技能。execute_code 的 script 模式用它做两件事：
   * 确认路径落在某个技能目录内（而不是任务区外的任意文件），
   * 以及取出该技能的依赖声明来决定用哪套受管环境。null 表示不属于任何已知技能。
   */
  resolveSkillScript?: (scriptPath: string) => SkillScriptOwner | null | Promise<SkillScriptOwner | null>;
  skillAuthoring?: {
    assess: (intent: string, modelId?: string) => Promise<unknown>;
    create: (intent: string, forceCreate?: boolean, modelId?: string) => Promise<unknown>;
  };
}
function errorResult(tool: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const computerEvidence = tool === "computer_exec" ? formatComputerUseFailureEvidence(error) : "";
  const additional = error && typeof error === "object" && "details" in error && error.details && typeof error.details === "object" ? error.details as Record<string, unknown> : undefined;
  const browserEvidence = tool === "browser_exec" ? JSON.stringify({
    code: error && typeof error === "object" && "code" in error ? error.code : undefined,
    ...additional,
    nextAction: additional && "outcome" in additional && additional.outcome && typeof additional.outcome === "object" && "dispatch" in additional.outcome && additional.outcome.dispatch === "not_started"
      ? "重新观察并修正目标；悬停菜单使用 hover 路径在同一次调用中展开并点击。"
      : "先只读核对当前页面和操作结果，不要盲目重放提交。",
  }) : "";
  const details = error instanceof VideoJobPendingError
    ? { error: message, ...additional, videoJob: { jobId: error.jobId, remoteId: error.remoteId, reason: error.reason, remoteCancelled: false } }
    : (error && typeof error === "object" && "details" in error && error.details && typeof error.details === "object")
    ? { error: message, details: error.details as Record<string, unknown> }
    : { error: message };
  return {
    content: [{ type: "text" as const, text: `[${tool}] ${message}${computerEvidence ? `\n\n执行证据（先回读状态，禁止重放已执行或结果未知的输入）：\n${computerEvidence}` : ""}${browserEvidence ? `\n\n浏览器执行证据：\n${browserEvidence}` : ""}` }],
    isError: true as const,
    details: { ...details, ...(error && typeof error === "object" && "code" in error && typeof error.code === "string" ? { code: error.code } : {}) } as Record<string, unknown>,
  };
}

function jsonResult(summary: string, details: unknown) {
  return {
    content: [{ type: "text" as const, text: `${summary}\n\n${JSON.stringify(details, null, 2)}` }],
    details,
  };
}

/** 本次 Python 执行真正用到的受管环境；附在结果上便于回答「这是哪套环境跑的」 */
interface PythonExecutionContext {
  environmentId: string;
  pythonVersion: string;
  pythonPath: string;
}

function withPythonDetails<T>(result: T, python: PythonExecutionContext | null): T {
  if (!python) return result;
  const details = ((result as { details?: Record<string, unknown> }).details ?? {}) as Record<string, unknown>;
  return { ...(result as object), details: { ...details, python } } as T;
}

function imageMimeForPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "image/png";
}

async function nativeImageContent(filePath: string) {
  const bytes = await readFile(filePath);
  if (bytes.byteLength <= 0) throw new Error(`图片为空：${filePath}`);
  if (bytes.byteLength > 12 * 1024 * 1024) throw new Error(`图片过大，无法直接注入主模型：${filePath}`);
  return { type: "image" as const, data: bytes.toString("base64"), mimeType: imageMimeForPath(filePath) };
}

export async function visionAwareImageResult(options: {
  summary: string;
  details: Record<string, unknown>;
  images: Array<{ path: string; bytes: Uint8Array; mimeType: string }>;
  model: unknown;
  vision: VisionCapabilityProvider | null;
  context: ToolExecutionContext;
  prompt: string;
}) {
  const route = await routeVisionForPaths({
    model: options.model,
    provider: options.vision,
    imagePaths: options.images.map((item) => item.path),
    prompt: options.prompt,
    context: options.context,
  });
  const details = { ...options.details, vision: route };
  if (route.route !== "native-multimodal") return jsonResult(options.summary, details);
  return {
    content: [
      { type: "text" as const, text: `${options.summary}\n\n${JSON.stringify(details, null, 2)}\n\n截图已直接作为多模态 Tool Result 附在下方，请直接观察图片。` },
      ...options.images.map((item) => ({
        type: "image" as const,
        data: Buffer.from(item.bytes).toString("base64"),
        mimeType: item.mimeType,
      })),
    ],
    details,
  };
}

function delegatedVisionDetails(route: VisionRouteResult): Record<string, unknown> {
  return {
    route: route.route,
    model: route.model,
    provider: route.provider,
    descriptions: route.descriptions,
    error: route.error,
  };
}

function assertTaskPath(taskRoot: string, raw: string): string {
  const target = resolve(taskRoot, raw);
  if (!isPathInsideOrEqual(taskRoot, target)) throw new Error(`文件必须位于当前任务目录：${raw}`);
  return target;
}

type PlatformCapabilityDomain = "computer" | "ui" | "browser";

const PLATFORM_DOMAIN_LABELS: Record<PlatformCapabilityDomain, string> = {
  computer: "桌面操作",
  ui: "界面操作",
  browser: "浏览器操作",
};

/**
 * 宿主进程里平台动作只有一条合法路径：经 Core 转给 Electron 主进程执行。
 * 未完成的结局一律抛错并写清「未执行」还是「结果未确认」，避免模型把
 * waiting_platform 当成已执行而重放输入。
 */
async function invokePlatformCapability<T>(
  bridge: BuiltinCapabilityExtensionBridge,
  domain: PlatformCapabilityDomain,
  action: string,
  payload: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<T> {
  const rpc = bridge.platformRpc;
  if (!rpc) throw new Error("平台能力桥未配置，宿主进程不能直接执行桌面/界面/浏览器动作");
  const label = PLATFORM_DOMAIN_LABELS[domain];
  const outcome = await rpc.invoke<T>(domain, action, payload, { signal });
  switch (outcome.status) {
    case "completed":
      return decodePlatformPayload(outcome.result);
    case "cancelled":
      throw new Error(`${label}已取消：${outcome.reason}。取消发生在派发之后时输入可能已经生效，请先核对当前状态，不要盲目重试。`);
    case "waiting_platform":
      throw new Error(`${label}未执行：${outcome.reason}${outcome.code ? `（${outcome.code}）` : ""}。这类动作只能由在线运行的 MyBuddy 桌面窗口执行。`);
    case "uncertain_platform_disconnect":
      throw new Error(`${label}结果未确认：${outcome.reason}。桌面窗口在动作执行中失去连接，请先核对实际状态，不要重放同一动作。`);
    case "failed":
      throw new Error(`${label}失败：${outcome.error}`);
  }
}

function capabilityPath(bridge: BuiltinCapabilityExtensionBridge, raw: string): string {
  return bridge.nativeExecution ? resolve(bridge.taskRoot, raw) : assertTaskPath(bridge.taskRoot, raw);
}

function toolContext(
  bridge: BuiltinCapabilityExtensionBridge,
  toolCallId: string,
  signal?: AbortSignal,
): ToolExecutionContext {
  return {
    taskId: bridge.taskId,
    taskRoot: bridge.taskRoot,
    toolCallId,
    producerMessageId: bridge.getProducerMessageId(),
    inputFilePaths: bridge.inputFilePaths,
    signal,
  };
}

const describeImageSchema = Type.Object({
  image_path: Type.Optional(Type.String({ minLength: 1, maxLength: 4_000 })),
  image_paths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4_000 }), { minItems: 1, maxItems: 8 })),
  prompt: Type.Optional(Type.String({ maxLength: 4_000 })),
}, { additionalProperties: false });

const imageGenerateSchema = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: 10_000 }),
  negative_prompt: Type.Optional(Type.String({ maxLength: 5_000 })),
  aspect_ratio: Type.Optional(Type.String({ maxLength: 40 })),
  width: Type.Optional(Type.Integer({ minimum: 64, maximum: 8192 })),
  height: Type.Optional(Type.Integer({ minimum: 64, maximum: 8192 })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
  model: Type.Optional(Type.String({ maxLength: 300 })),
  seed: Type.Optional(Type.Integer({ minimum: 0 })),
  input_image_paths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4_000 }), { maxItems: 8 })),
}, { additionalProperties: false });

const videoGenerateSchema = Type.Object({
  prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 10_000 })),
  job_id: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "已有视频任务的本地编号；恢复查询与下载，不重新提交生成。" })),
  negative_prompt: Type.Optional(Type.String({ maxLength: 5_000 })),
  aspect_ratio: Type.Optional(Type.String({ maxLength: 40 })),
  duration_seconds: Type.Optional(Type.Number({ minimum: 1, maximum: 120 })),
  resolution: Type.Optional(Type.String({ maxLength: 40 })),
  model: Type.Optional(Type.String({ maxLength: 300 })),
  seed: Type.Optional(Type.Integer({ minimum: 0 })),
  input_image_path: Type.Optional(Type.String({ minLength: 1, maxLength: 4_000 })),
  generate_audio: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const speechToTextSchema = Type.Object({
  audio_path: Type.String({ minLength: 1, maxLength: 4_000 }),
  language: Type.Optional(Type.String({ maxLength: 40 })),
  prompt: Type.Optional(Type.String({ maxLength: 2_000 })),
}, { additionalProperties: false });

const textToSpeechSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 50_000 }),
  voice: Type.Optional(Type.String({ maxLength: 200 })),
  rate: Type.Optional(Type.String({ maxLength: 40 })),
  format: Type.Optional(Type.Union([Type.Literal("mp3"), Type.Literal("wav"), Type.Literal("ogg")])),
}, { additionalProperties: false });

const uiLocatorSchema = Type.Object({
  ...Type.Pick(browserExecSchema, ["role", "name", "within", "exact", "label", "placeholder", "testId"]).properties,
  selector: Type.Optional(Type.String({ maxLength: 2_000 })),
  text: Type.Optional(Type.String({ maxLength: 4_000 })),
});
const uiExecSchema = Type.Object({
  action: Type.Union(UI_EXEC_ACTIONS.map(action => Type.Literal(action))),
  ...uiLocatorSchema.properties,
  ...Type.Pick(browserExecSchema, ["button", "clickCount", "modifiers", "inputMode", "delayMs", "dragTo", "values", "checked", "state"]).properties,
  after: Type.Optional(Type.Object({ ...uiLocatorSchema.properties, state: browserExecSchema.properties.state }, { additionalProperties: false })),
  target: Type.Optional(Type.Union([Type.Literal("app"), Type.Literal("browser"), Type.Literal("artifact")])),
  value: Type.Optional(Type.String({ maxLength: 100_000 })),
  key: Type.Optional(Type.String({ maxLength: 80 })),
  delta_x: Type.Optional(Type.Number({ minimum: -100_000, maximum: 100_000 })),
  delta_y: Type.Optional(Type.Number({ minimum: -100_000, maximum: 100_000, description: "ui_exec 滚轮增量，负值向下滚动，正值向上滚动。" })),
  max_chars: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 100_000 })),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 30_000 })),
}, { additionalProperties: false });

const computerOutcomeExpectationSchema = Type.Object({
  kind: Type.Union([
    Type.Literal("target_present"), Type.Literal("target_closed"), Type.Literal("target_foreground"),
    Type.Literal("new_window"), Type.Literal("control_present"), Type.Literal("control_absent"),
  ]),
  window_title_contains: Type.Optional(Type.String({ maxLength: 500 })),
  control_name: Type.Optional(Type.String({ maxLength: 1_000 })),
  automation_id: Type.Optional(Type.String({ maxLength: 1_000 })),
  control_type: Type.Optional(Type.String({ maxLength: 200 })),
  control_runtime_id: Type.Optional(Type.String({ maxLength: 4_096 })),
  control_class_name: Type.Optional(Type.String({ maxLength: 1_000 })),
  exact_name: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const computerBatchStepSchema = Type.Object({
  action: Type.Union([
    Type.Literal("move_client"), Type.Literal("click_client"), Type.Literal("drag_client"),
    Type.Literal("scroll_client"), Type.Literal("mouse_down_client"), Type.Literal("mouse_up_client"),
    Type.Literal("key_down"), Type.Literal("key_up"), Type.Literal("key_press"), Type.Literal("type_text"), Type.Literal("paste_text"),
  ]),
  x: Type.Optional(Type.Number()),
  y: Type.Optional(Type.Number()),
  x2: Type.Optional(Type.Number()),
  y2: Type.Optional(Type.Number()),
  button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
  delta_x: Type.Optional(Type.Number({ minimum: -100_000, maximum: 100_000 })),
  delta_y: Type.Optional(Type.Number({ minimum: -100_000, maximum: 100_000 })),
  key: Type.Optional(Type.String({ maxLength: 120 })),
  text: Type.Optional(Type.String({ maxLength: 200_000 })),
  click_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
  hold_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 5_000 })),
  steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
  duration_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
  notches: Type.Optional(Type.Integer({ minimum: -50, maximum: 50 })),
  modifiers: Type.Optional(Type.Array(Type.Union([Type.Literal("ctrl"), Type.Literal("shift"), Type.Literal("alt"), Type.Literal("win")]), { maxItems: 4 })),
  background: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

/**
 * The Windows automation host has no SetWindowPos channel, so these two actions can only ever
 * fail there. Advertising them anyway costs the agent a wasted round per attempt; the Linux
 * Hyprland backend implements both through hyprctl.
 */
const WINDOW_GEOMETRY_ACTIONS = new Set<string>(["move_window", "resize_window"]);
const COMPUTER_EXEC_ACTIONS = [
  "attach_app",
  "status",
  "active_window", "list_windows", "inspect_window",
  "focus_window", "wait_for_window",
  "screenshot", "screenshot_window", "ocr_window",
  "inspect_controls", "find_control", "invoke_control", "set_control_value",
  "move_client", "click_client", "drag_client", "scroll_client",
  "mouse_down_client", "mouse_up_client", "key_down", "key_up",
  "paste_text", "drag_screen",
  "move_window", "resize_window",
  "mouse_move", "mouse_click", "mouse_drag", "scroll",
  "key_press", "type_text",
] as const;
const availableComputerExecActions = COMPUTER_EXEC_ACTIONS.filter(
  action => !(currentPlatformId === "windows" && WINDOW_GEOMETRY_ACTIONS.has(action)),
);

const computerExecSchema = Type.Object({
  action: Type.Optional(Type.Union(availableComputerExecActions.map(action => Type.Literal(action)))),
  actions: Type.Optional(Type.Array(computerBatchStepSchema, {
    minItems: 1,
    maxItems: 8,
    description: "批量窗口输入：1–8 个步骤按顺序执行、出错即停，只做一次最终观察。与 action 二选一，步骤共用顶层窗口目标。",
  })),
  settle_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 2_000, description: "批量步骤之间的等待毫秒数，默认 120。" })),
  app_session_id: Type.Optional(Type.String({ maxLength: 100, description: "attach_app 返回的应用会话 id；后续动作用它代替 window_handle/title。" })),
  x: Type.Optional(Type.Number()),
  y: Type.Optional(Type.Number()),
  x2: Type.Optional(Type.Number()),
  y2: Type.Optional(Type.Number()),
  button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
  delta_x: Type.Optional(Type.Number({ minimum: -100_000, maximum: 100_000 })),
  delta_y: Type.Optional(Type.Number({ minimum: -100_000, maximum: 100_000 })),
  key: Type.Optional(Type.String({ maxLength: 120 })),
  text: Type.Optional(Type.String({ maxLength: 200_000 })),
  click_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: "1–3 次点击（双击/三击）。" })),
  modifiers: Type.Optional(Type.Array(Type.Union([Type.Literal("ctrl"), Type.Literal("shift"), Type.Literal("alt"), Type.Literal("win")]), { maxItems: 4, description: "点击时按住的修饰键。" })),
  hold_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 5_000, description: "按下保持毫秒数（长按）。" })),
  steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 60, description: "拖拽插值步数。" })),
  duration_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000, description: "拖拽时长毫秒；0 表示尽快。" })),
  notches: Type.Optional(Type.Integer({ minimum: -50, maximum: 50, description: "滚轮格数，正数向上、负数向下。" })),
  background: Type.Optional(Type.Boolean({ description: "不抢焦点（仅 Windows：screenshot_window 用 PrintWindow/WGC，click_client 用 PostMessage）。Linux/Wayland 没有后台截图，传 true 会被明确拒绝。" })),
  window_title: Type.Optional(Type.String({ maxLength: 1_000 })),
  window_handle: Type.Optional(Type.String({ maxLength: 100 })),
  window_x: Type.Optional(Type.Number({ minimum: -32_000, maximum: 32_000, description: "move_window 的目标左上角 X（逻辑/布局像素，与 hyprctl clients 的 at 同域）。" })),
  window_y: Type.Optional(Type.Number({ minimum: -32_000, maximum: 32_000, description: "move_window 的目标左上角 Y（逻辑/布局像素）。" })),
  window_width: Type.Optional(Type.Integer({ minimum: 1, maximum: 32_000, description: "resize_window 的目标宽度（逻辑/布局像素）。" })),
  window_height: Type.Optional(Type.Integer({ minimum: 1, maximum: 32_000, description: "resize_window 的目标高度（逻辑/布局像素）。" })),
  process_id: Type.Optional(Type.Integer({ minimum: 1 })),
  process_name: Type.Optional(Type.String({ maxLength: 200 })),
  class_name: Type.Optional(Type.String({ maxLength: 1_000 })),
  screen_id: Type.Optional(Type.String({ maxLength: 100 })),
  control_name: Type.Optional(Type.String({ maxLength: 1_000 })),
  automation_id: Type.Optional(Type.String({ maxLength: 1_000 })),
  control_type: Type.Optional(Type.String({ maxLength: 200 })),
  control_runtime_id: Type.Optional(Type.String({ maxLength: 4_096 })),
  control_class_name: Type.Optional(Type.String({ maxLength: 1_000 })),
  exact_name: Type.Optional(Type.Boolean()),
  client_only: Type.Optional(Type.Boolean({ default: true, description: "默认 true：Windows 返回客户区 DIP 图像；false 返回含边框图像。Linux 截图是独立观察，禁止用截图像素生成输入坐标。" })),
  ensure_foreground: Type.Optional(Type.Boolean()),
  observation_id: Type.Optional(Type.String({ maxLength: 100 })),
  max_depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 32, description: "UIA/AT-SPI 控件树深度，默认 10；truncated=true 表示查询预算内未遍历完，不能推断控件不存在。" })),
  max_nodes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000 })),
  max_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "ocr_window 最多返回的文本行数，默认 80。" })),
  min_score: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "ocr_window 最低置信度，默认 0.5。" })),
  restore_foreground: Type.Optional(Type.Boolean({ description: "动作结束后把原来的前台窗口切回去（不把自动化目标留在前台）。" })),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 30_000 })),
  wait_state: Type.Optional(Type.Union([Type.Literal("visible"), Type.Literal("foreground"), Type.Literal("closed")])),
  expected_outcomes: Type.Optional(Type.Array(computerOutcomeExpectationSchema, { maxItems: 4, description: "Semantic postconditions for verifying that the intended window/control state was actually reached, not merely captured." })),
  observe_after: Type.Optional(Type.Boolean()),
  capture_after: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const runtimeProbeSchema = Type.Object({
  action: Type.Union([Type.Literal("status"), Type.Literal("mark"), Type.Literal("read")]),
  target: Type.Optional(Type.Union([Type.Literal("app"), Type.Literal("browser"), Type.Literal("artifact")])),
  after_sequence: Type.Optional(Type.Integer({ minimum: 0 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  levels: Type.Optional(Type.Array(Type.Union([
    Type.Literal("debug"), Type.Literal("info"), Type.Literal("warning"), Type.Literal("error"),
  ]), { maxItems: 4 })),
  kinds: Type.Optional(Type.Array(Type.Union([
    Type.Literal("console"), Type.Literal("runtime-error"), Type.Literal("load"),
    Type.Literal("navigation"), Type.Literal("process"), Type.Literal("lifecycle"),
  ]), { maxItems: 6 })),
}, { additionalProperties: false });

const skillAuthoringAssessSchema = Type.Object({
  intent: Type.String({ minLength: 1, maxLength: 8_000 }),
  model_id: Type.Optional(Type.String({ maxLength: 300 })),
}, { additionalProperties: false });

const skillAuthoringCreateSchema = Type.Object({
  intent: Type.String({ minLength: 1, maxLength: 8_000 }),
  force_create: Type.Optional(Type.Boolean()),
  model_id: Type.Optional(Type.String({ maxLength: 300 })),
}, { additionalProperties: false });

/**
 * execute_code 的 schema：language 由平台门控（PowerShell 仅 Windows；见 platform/shell-tools）。
 * 其它字段与文案与迁移前一致。
 */
function executeCodeSchemaFor(languages: readonly string[]) {
  return Type.Object({
    language: Type.Union(languages.map((language) => Type.Literal(language))),
    /** 内联代码；与 script 二选一 */
    code: Type.Optional(Type.String({ minLength: 1, maxLength: 500_000 })),
    /** 已存在的脚本路径（仅 Python）：技能自带脚本走这里，环境按该技能的依赖声明准备 */
    script: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
    /** 传给脚本的命令行参数 */
    args: Type.Optional(Type.Array(Type.String({ maxLength: 4000 }), { maxItems: 64 })),
    /** 追加到受管 Python 环境的包名（如 `camelot-py[cv]>=0.16`）；并入规格后得到新环境 id，绝不在已用过的环境里装包 */
    python_dependencies: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 32 })),
    timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
  }, { additionalProperties: false });
}

export function createBuiltinCapabilityExtension(bridge: BuiltinCapabilityExtensionBridge): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const config = bridge.runtime.config();
    // 平台门控：execute_code 的 language / schema / PowerShell 工具只在支持的平台上提供。
    const codeLanguages = executeCodeLanguages();
    const supportsPowerShell = codeLanguages.includes("powershell");
    const executeCodeSchema = executeCodeSchemaFor(codeLanguages);
    const materializer = new MediaArtifactMaterializer(bridge.artifactService, bridge.markArtifactEmitted);
    const vision = config.vision.enabled ? bridge.runtime.visionProvider() : null;
    const imageCandidate = config.imageGeneration.enabled ? bridge.runtime.imageProvider() : null;
    const image = imageCandidate && (imageCandidate.isAvailable?.() ?? true) ? imageCandidate : null;
    const video = config.videoGeneration.enabled ? bridge.runtime.videoProvider() : null;
    const stt = config.speechToText.enabled ? bridge.runtime.speechToTextProvider() : null;
    const tts = config.textToSpeech.enabled ? bridge.runtime.textToSpeechProvider() : null;

    // Images are normalized once when Pi accepts a tool result. Keep that
    // history stable through tool continuations; Pi compaction owns retirement.
    // A sliding screenshot window rewrites earlier provider input and destroys
    // prompt-prefix reuse even when the canonical session file is unchanged.

    if (bridge.localWorkflow) registerLocalWorkflowTools(pi, {
      taskId: bridge.taskId, taskRoot: bridge.taskRoot, services: bridge.localWorkflow,
      terminalEnabled: config.execution.terminalEnabled,
    });
    if (config.web.enabled) createWebAccessCapabilityExtension(pi, {
      openInApp: async (url) => {
        if (!bridge.runtime.config().browser.enabled || !bridge.browser.available) {
          throw new Error("侧栏浏览器不可用；请检查浏览器能力设置，不能自动改用外部浏览器");
        }
        await bridge.browser.execute({ action: "navigate", url }, undefined, { taskId: bridge.taskId });
      },
    });

    if (config.multiModelConsult.enabled && bridge.consult) {
      pi.registerTool({
        name: "multi_model_consult", label: "多模型会诊",
        description: "显式请求设置中的不同模型独立分析同一个任务，返回各模型原始答案。适用于易错判断、设计、诊断、数据解释、方案比较和代码 Review；不是任务分工。没有自动触发、Judge、递归或写权限。传入完整任务与必要事实，不传自己的结论；收到结果后由你综合共识、分歧、独有发现和证据，不能用票数代替验证。用户明确要求本条使用多模型时调用一次；下一条不继承该要求。",
        promptSnippet: "multi_model_consult(task, context?) — independent answers from explicitly configured models",
        parameters: Type.Object({
          task: Type.String({ minLength: 1, maxLength: 100000 }),
          context: Type.Optional(Type.String({ maxLength: 100000 })),
        }, { additionalProperties: false }),
        execute: async (id, input, signal, onUpdate) => {
          try {
            const report = await bridge.consult!(id, input, signal, (consult) => onUpdate?.({
              content: [{ type: "text", text: consultSummary(consult) }], details: { consult },
            }));
            return consultToolResult(report);
          } catch (error) { return errorResult("multi_model_consult", error); }
        },
      });
    }

    if (bridge.skillAuthoring) {
      pi.registerTool({
        name: "skill_authoring_assess",
        label: "元 Skill · 评估",
        description: "MyBuddy Meta Skill 的一等只读入口。用户提到“元 Skill/Meta Skill”、想创建/复用/改进 Skill，或询问某个流程是否值得固化成 Skill 时优先调用。返回 create/reuse/improve-existing/no-skill；不写文件。",
        promptSnippet: "skill_authoring_assess(intent, model_id?)",
        parameters: skillAuthoringAssessSchema,
        execute: async (_id, p: { intent: string; model_id?: string }) => {
          try {
            return jsonResult("Meta Skill 评估完成", await bridge.skillAuthoring!.assess(p.intent, p.model_id));
          } catch (error) { return errorResult("skill_authoring_assess", error); }
        },
      });
      pi.registerTool({
        name: "skill_authoring_create",
        label: "元 Skill · 创建",
        description: "通过 MyBuddy Meta Skill 创建 Skill。内部会再次执行 No-Skill/Skill Atlas Gate；用户说“根据元 Skill 创建……”时使用此工具，而不是手写 SKILL.md。force_create 只用于用户明确要求忽略 Gatekeeper 仍然新建，Agent 不得自行开启。新 Skill 安装后默认停用。",
        promptSnippet: "skill_authoring_create(intent, force_create?, model_id?)",
        parameters: skillAuthoringCreateSchema,
        execute: async (_id, p: { intent: string; force_create?: boolean; model_id?: string }) => {
          try {
            const result = await bridge.skillAuthoring!.create(p.intent, p.force_create, p.model_id);
            settleSkillAuthoringRecovery(bridge.skillAuthoringRecovery, p.intent, result);
            return jsonResult("Meta Skill 创建流程完成", result);
          } catch (error) {
            recordSkillAuthoringFailureRecovery(bridge.skillAuthoringRecovery, p.intent, error);
            return errorResult("skill_authoring_create", error);
          }
        },
      });
    }

    if (vision) {
      pi.registerTool({
        name: "describe_image",
        label: "图像理解",
        description: "分析当前任务目录内的一张或多张图片。当前主模型支持图片时直接把图片作为多模态 Tool Result 返回；纯文本主模型才调用内部委托 Vision。",
        promptSnippet: "describe_image(image_path | image_paths, prompt?)",
        parameters: describeImageSchema,
        execute: async (tc, p: { image_path?: string; image_paths?: string[]; prompt?: string }, signal, _onUpdate, ctx) => {
          try {
            const raw = [...(p.image_paths ?? []), ...(p.image_path ? [p.image_path] : [])];
            if (!raw.length) throw new Error("需要 image_path 或 image_paths");
            const paths = [...new Set(raw.map((item) => capabilityPath(bridge, item)))];
            const context = toolContext(bridge, tc, signal);
            const route = await routeVisionForPaths({
              model: ctx?.model,
              provider: vision,
              imagePaths: paths,
              prompt: p.prompt,
              context,
            });
            if (route.route === "native-multimodal") {
              const images = await Promise.all(paths.map(nativeImageContent));
              const details = { vision: delegatedVisionDetails(route), imagePaths: paths };
              return {
                content: [
                  { type: "text" as const, text: `当前主模型支持图片输入；${paths.length} 张图片已直接作为多模态 Tool Result 附在下方。\n\n${JSON.stringify(details, null, 2)}` },
                  ...images,
                ],
                details,
              };
            }
            if (route.route === "delegated-vision") {
              return jsonResult(`已通过委托 Vision 分析 ${route.descriptions?.length ?? 0} 张图片（${route.provider ?? "unknown"}）`, { vision: delegatedVisionDetails(route) });
            }
            return errorResult("describe_image", route.error ?? "当前没有可用的图片理解路径");
          } catch (error) { return errorResult("describe_image", error); }
        },
      });
    }

    if (image) {
      pi.registerTool({
        name: "image_generate",
        label: "图像生成",
        description: "按文本生成或编辑图片；输出始终下载到当前任务目录并登记 Image Artifact。回复时用 ![图片说明](<返回的绝对路径>) 将图片嵌在相关说明文字旁，不要只给下载链接。",
        promptSnippet: "image_generate(prompt, aspect_ratio?, width?, height?, count?, input_image_paths?)",
        parameters: imageGenerateSchema,
        execute: async (tc, p: Record<string, unknown>, signal?: AbortSignal) => {
          try {
            const input: ImageGenerateInput = {
              prompt: String(p.prompt),
              negativePrompt: p.negative_prompt as string | undefined,
              aspectRatio: p.aspect_ratio as string | undefined,
              width: p.width as number | undefined,
              height: p.height as number | undefined,
              count: p.count as number | undefined,
              model: (p.model as string | undefined) ?? bridge.runtime.mediaModel("image-generation"),
              seed: p.seed as number | undefined,
              inputImagePaths: Array.isArray(p.input_image_paths)
                ? (p.input_image_paths as string[]).map((item) => capabilityPath(bridge, item))
                : undefined,
            };
            const context = toolContext(bridge, tc, signal);
            if (!bridge.runtime.config().imageGeneration.enabled) throw new Error("图片生成已关闭。");
            const provider = bridge.runtime.imageProvider();
            if (!provider?.generateImage) throw new Error("请先配置图片生成服务。");
            const generated = await provider.generateImage(input, context);
            const saved = await materializer.materialize("image", generated, context, "生成图片");
            return jsonResult(`已生成并保存 ${saved.paths.length} 张图片`, { ...generated, items: saved.paths, artifactIds: saved.artifacts.map((a) => a.id) });
          } catch (error) { return errorResult("image_generate", error); }
        },
      });
    }

    if (video || (config.videoGeneration.enabled && bridge.runtime.hasVideoJobs(bridge.taskId))) {
      pi.registerTool({
        name: "video_generate",
        label: "视频生成",
        description: "从文本或任务内图片生成视频；输出下载到当前任务目录并登记 Video Artifact。返回等待中或断线错误时保留 job_id，以该编号恢复查询，不能重发原始生成请求。停止等待不代表取消远端生成。",
        promptSnippet: "video_generate(prompt?, job_id?, duration_seconds?, aspect_ratio?, resolution?, input_image_path?)",
        parameters: videoGenerateSchema,
        execute: async (tc, p: Record<string, unknown>, signal?: AbortSignal) => {
          try {
            if (p.job_id && Object.entries(p).some(([key, value]) => key !== "job_id" && value !== undefined)) throw new Error("恢复视频时只传 job_id；原服务和生成参数已保存在任务中。");
            const input: VideoGenerateInput = {
              prompt: typeof p.prompt === "string" ? p.prompt : undefined,
              jobId: p.job_id as string | undefined,
              negativePrompt: p.negative_prompt as string | undefined,
              aspectRatio: p.aspect_ratio as string | undefined,
              durationSeconds: p.duration_seconds as number | undefined,
              resolution: p.resolution as string | undefined,
              model: p.job_id ? undefined : (p.model as string | undefined) ?? bridge.runtime.mediaModel("video-generation"),
              seed: p.seed as number | undefined,
              inputImagePath: typeof p.input_image_path === "string" ? capabilityPath(bridge, p.input_image_path) : undefined,
              generateAudio: p.generate_audio as boolean | undefined,
            };
            const context = toolContext(bridge, tc, signal);
            if (!bridge.runtime.config().videoGeneration.enabled) throw new Error("视频生成已关闭。");
            const provider = input.jobId ? null : bridge.runtime.videoProvider();
            if (!input.jobId && !provider?.generateVideo) throw new Error("请先配置视频生成服务。");
            const generated = input.jobId ? await bridge.runtime.resumeVideo(input.jobId, context) : await provider!.generateVideo!(input, context);
            let saved;
            try { saved = await materializer.materialize("video", generated, context, "生成视频"); }
            catch (error) {
              if (typeof generated.metadata?.jobId === "string") {
                const pending = new VideoJobPendingError(generated.metadata.jobId, error instanceof MediaMaterializationPartialStateError ? "artifact-partial" : "artifact-save", generated.requestId);
                if (error instanceof MediaMaterializationPartialStateError) {
                  pending.message = `${error.message}。请先处理残留产物，避免重复保存。\n${pending.message}`;
                  Object.assign(pending, { details: { retainedPaths: error.retainedPaths, retainedArtifactIds: error.retainedArtifactIds } });
                }
                throw pending;
              }
              throw error;
            }
            return jsonResult(`已生成并保存 ${saved.paths.length} 个视频`, { ...generated, items: saved.paths, artifactIds: saved.artifacts.map((a) => a.id) });
          } catch (error) { return errorResult("video_generate", error); }
        },
      });
    }

    if (config.ocr?.enabled) {
      pi.registerTool({
        name: "ocr_file", label: "文件文字识别",
        description: "识别任务目录内图片或文档，格式和大小取决于所选服务。DeepSeek 支持 PDF、Word、PowerPoint 和图片（≤100 MiB、≤1000 页）；其他图片 OCR 服务仍按各自格式限制执行。返回正文、文档页次和截断状态。仅 boxes 为输入图片像素框；页面归一化标记不能用于桌面点击。",
        parameters: Type.Object({ file_path: Type.Optional(Type.String()), image_path: Type.Optional(Type.String()) }, {
          anyOf: [{ required: ["file_path"] }, { required: ["image_path"] }],
        }),
        execute: async (tc, p: { file_path?: string; image_path?: string }, signal?: AbortSignal) => {
          try {
            bridge.runtime.assertRecognitionAgentPolicy("ocr");
            const adapter = bridge.runtime.ocrAdapter();
            if (!adapter) throw new Error("请先配置文件文字识别服务。");
            if (p.file_path && p.image_path && p.file_path !== p.image_path) throw new Error("请只指定一个待识别文件。");
            const path = p.file_path ?? p.image_path;
            if (typeof path !== "string" || !path.trim()) throw new Error("请提供 file_path。");
            const result = await adapter.recognize(capabilityPath(bridge, path), toolContext(bridge, tc, signal));
            const summary = result.pages ? result.truncated
              ? `文档识别部分完成（${result.pages.length} 页；部分页面内容被截断）`
              : `文档识别完成（${result.pages.length} 页）`
              : result.boxes?.length ? "图片文字识别完成（含输入像素位置框）" : "图片文字提取完成（服务未提供位置框）";
            return jsonResult(summary, result);
          } catch (error) { return errorResult("ocr_file", error); }
        },
      });
    }

    if (stt) {
      pi.registerTool({
        name: "speech_to_text",
        label: "语音转文字",
        description: "转写当前任务目录内的音频文件。",
        promptSnippet: "speech_to_text(audio_path, language?, prompt?)",
        parameters: speechToTextSchema,
        execute: async (tc, p: { audio_path: string; language?: string; prompt?: string }, signal?: AbortSignal) => {
          try {
            if (!bridge.runtime.config().speechToText.enabled) throw new Error("disabled: speech-to-text");
            bridge.runtime.assertRecognitionAgentPolicy("speech-to-text");
            const provider = bridge.runtime.speechToTextProvider();
            if (!provider?.speechToText) throw new Error("请先配置转写服务。");
            const result = await provider.speechToText({ audioPath: capabilityPath(bridge, p.audio_path), model: bridge.runtime.mediaModel("speech-to-text"), language: p.language, prompt: p.prompt }, toolContext(bridge, tc, signal));
            return jsonResult(`转写完成（${result.provider}）`, result);
          } catch (error) { return errorResult("speech_to_text", error); }
        },
      });
    }

    if (tts) {
      pi.registerTool({
        name: "text_to_speech",
        label: "文字转语音",
        description: "把文本合成为语音；输出保存到当前任务目录并登记 Audio Artifact。",
        promptSnippet: "text_to_speech(text, voice?, rate?, format?)",
        parameters: textToSpeechSchema,
        execute: async (tc, p: TextToSpeechInput, signal, onUpdate) => {
          let stream: SpeechStreamHandle | undefined;
          try {
            const context = toolContext(bridge, tc, signal);
            if (!bridge.runtime.config().textToSpeech.enabled) throw new Error("文字转语音已关闭。");
            const provider = bridge.runtime.textToSpeechProvider();
            if (!provider?.textToSpeech) throw new Error("请先配置文字转语音服务。");
            if (provider.supportsAudioStreaming) {
              stream = bridge.runtime.speechStreams.start(context);
              context.signal = stream.signal;
              context.audioStream = stream.audioStream;
            }
            const current = bridge.runtime.config().textToSpeech;
            onUpdate?.({ content: [], details: { provider: provider.id, metadata: { voice: p.voice ?? current.voice },
              capabilityResult: { kind: "speech", stream: stream?.scope, artifacts: [] } } });
            const generated = await provider.textToSpeech({
              ...p,
              model: bridge.runtime.mediaModel("text-to-speech"),
              voice: p.voice ?? current.voice,
              rate: p.rate ?? current.rate,
            }, context);
            const saved = await materializer.materialize("audio", generated, context, "合成语音");
            stream?.complete();
            return jsonResult(`已生成并保存 ${saved.paths.length} 个音频`, { ...generated, items: saved.paths, artifactIds: saved.artifacts.map((a) => a.id),
              capabilityResult: { kind: "speech", stream: stream?.scope, durationSeconds: generated.items[0]?.durationSeconds,
                artifacts: saved.artifacts.map((artifact, index) => ({ id: artifact.id, name: artifact.title ?? "合成语音", durationSeconds: generated.items[index]?.durationSeconds })) } });
          } catch (error) { stream?.fail(error); return errorResult("text_to_speech", error); }
        },
      });
    }

    if (config.browser.enabled && (bridge.browser.available || bridge.platformRpc !== undefined)) {
      pi.registerTool({
        name: "browser_exec",
        label: "浏览器操作",
        description: browserToolDescription,
        promptSnippet: "browser_exec(action, tabId?, url?, selector?/role?/name?, after?, timeout_ms?)；tabs/select_tab 复用任务标签；login(tabId,url,expect) 先复用会话，必要时请用户登录并点「已登录」。",
        parameters: browserExecSchema,
        execute: async (tc, p: BrowserExecInput & { max_chars?: number; timeout_ms?: number; element_offset?: number; delta_x?: number; delta_y?: number }, signal, onUpdate, ctx) => {
          let input: BrowserExecInput | undefined;
          try {
            const context = toolContext(bridge, tc, signal);
            input = { ...p, maxChars: p.max_chars, timeoutMs: p.timeout_ms, elementOffset: p.element_offset, deltaX: p.delta_x, deltaY: p.delta_y };
            let result: BrowserExecOutput;
            if (bridge.platformRpc) {
              // The browser and the login handoff both live in Electron Main: the host session
              // forwards the tab, the confirmation key and the message identity with the action.
              // The main process has no durable invocation of its own, so the hosting task identity
              // travels with the action; without it `tabs`/`open` cannot resolve the task tab.
              result = await invokePlatformCapability<BrowserExecOutput>(bridge, "browser", input.action, {
                ...input,
                taskId: bridge.taskId,
                taskRoot: bridge.taskRoot,
                requestKey: context.toolCallId,
                assistantMessageId: context.producerMessageId,
              }, signal);
            } else {
              // The local path asks through this process's own interaction service; a host
              // session has none, which is why it takes the platform branch above instead.
              if (input.action === "handoff" && !bridge.browserHandoff) throw new Error("当前执行未连接真实任务交互服务，无法请求人工登录");
              result = input.action === "handoff" ? await bridge.browser.beginHandoff(input, signal, { taskId: bridge.taskId, requestKey: context.toolCallId, ask: (request, key, requestedSignal) => bridge.browserHandoff!(request, key, requestedSignal ?? new AbortController().signal) }) : await bridge.browser.execute(input, signal, {
                taskId: bridge.taskId, taskRoot: bridge.taskRoot, resolveGadgetId: url => resolveDurableGadgetPreview(url, bridge.taskId),
                onLoginRequired: () => onUpdate?.({ content: [{ type: "text", text: "请在任务 Space 登录并点击「已登录」，核验通过后 AI 会继续。" }], details: { action: "login", waitingForInput: true } }),
              });
            }
            if (result.collectionFile) {
              const service = bridge.artifactService();
              try {
                if (!service) throw new Error("产物服务不可用，完整集合数据已保留在 collectionFile.path");
                const artifact = await service.register({ taskId: bridge.taskId, kind: "code", title: "浏览器集合完整数据", workspaceFile: { entryFile: result.collectionFile.path, rootDir: result.collectionFile.rootDir }, producerMessageId: context.producerMessageId, producerToolCallId: context.toolCallId });
                result = { ...result, collectionArtifact: { status: "registered", artifactId: artifact.id } };
                bridge.markArtifactEmitted?.(result.collectionFile!.path);
              } catch (error) { result = { ...result, collectionArtifact: { status: "failed", reason: String(error) } }; }
            }
            if (result.download?.state === "completed") {
              const downloaded = result.download;
              const ext = extname(downloaded.path).toLowerCase();
              const kind: ArtifactKind = ext === ".pdf" ? "pdf" : [".xlsx", ".xls", ".docx", ".pptx", ".csv"].includes(ext) ? "office" : ext === ".html" ? "html" : ext === ".svg" ? "svg" : [".png", ".jpg", ".jpeg", ".webp"].includes(ext) ? "image" : ext === ".md" ? "markdown" : "code";
              const service = bridge.artifactService();
              if (service) {
                try {
                  const artifact = await service.register({ taskId: bridge.taskId, kind, title: basename(downloaded.path), workspaceFile: { entryFile: downloaded.path, rootDir: bridge.taskRoot }, producerMessageId: context.producerMessageId, producerToolCallId: context.toolCallId });
                  result = { ...result, artifactId: artifact.id, downloadArtifact: { status: "registered" } };
                  bridge.markArtifactEmitted?.(downloaded.path);
                } catch (error) { result = { ...result, downloadArtifact: { status: "failed", reason: String(error) } }; }
              }
            }
            settleBrowserAutomationRecovery(bridge.browserRecovery, input, result);
            if (result.screenshot) {
              const saved = await materializer.materialize("image", {
                provider: "mybuddy-browser",
                items: [{ bytes: result.screenshot, mimeType: "image/png", fileName: "browser-screenshot.png" }],
              }, context, "浏览器截图");
              const details = { ...result, screenshot: undefined, path: saved.paths[0], artifactId: saved.artifacts[0]?.id };
              return visionAwareImageResult({
                summary: "浏览器截图已保存", details, model: ctx?.model, vision, context,
                images: [{ path: saved.paths[0], bytes: result.screenshot, mimeType: "image/png" }],
                prompt: "请分析这张浏览器截图，准确描述页面主要内容、可见控件、文本、状态、错误提示和与当前任务相关的可交互目标。不要猜测不可见内容。",
              });
            }
            return { ...jsonResult(`浏览器动作完成：${p.action}`, result), isError: result.businessResult?.status === "failed" || result.downloadArtifact?.status === "failed" || result.collectionArtifact?.status === "failed" || result.download?.state === "interrupted" || result.download?.state === "cancelled" };
          } catch (error) {
            if (input) recordBrowserAutomationFailureRecovery(bridge.browserRecovery, input, error, tc);
            return errorResult("browser_exec", error);
          }
        },
      });
    }

    if (config.browser.enabled && (uiAutomationService.anyAvailable() || bridge.platformRpc !== undefined)) {
      pi.registerTool({
        name: "ui_exec",
        label: "界面操作",
        description: browserAgentPolicy + "使用 snapshot 观察，find/inspect 查找，wait_for 核对状态。结果截断时用 within 限定容器。菜单和弹窗可在同一次 click 中按 within、role、name 和 exact 定位。也支持 label、placeholder、testId。hover 悬停，check 传 checked，select 传选项 values，指针 drag 传目的控件 dragTo。click 支持右键、双击和修饰键。fill 使用 value。输入可带 after 定位并等待预期控件 visible、hidden、attached 或 detached。原控件消失时核对 candidates，或重新打开弹窗再 find。已派发的输入先核对结果。screenshot 已自动视觉路由。",
        promptSnippet: "ui_exec(action, target?, within?, selector?/role?/name?/text?, exact?, value?, checked?, values?, dragTo?)",
        parameters: uiExecSchema,
        execute: async (tc, p: Static<typeof uiExecSchema>, signal, _onUpdate, ctx) => {
          let input: UiExecInput | undefined;
          try {
            input = {
              action: p.action, target: p.target, selector: p.selector, text: p.text, role: p.role, name: p.name,
              within: p.within, exact: p.exact, label: p.label, placeholder: p.placeholder, testId: p.testId,
              value: p.value, key: p.key, values: p.values, checked: p.checked, dragTo: p.dragTo, after: p.after,
              button: p.button, clickCount: p.clickCount, modifiers: p.modifiers, inputMode: p.inputMode, delayMs: p.delayMs,
              deltaX: p.delta_x, deltaY: p.delta_y, maxChars: p.max_chars, timeoutMs: p.timeout_ms, state: p.state,
            };
            const result = bridge.platformRpc
              ? await invokePlatformCapability<UiExecOutput>(bridge, "ui", input.action, { ...input }, signal)
              : await uiAutomationService.execute(input, signal);
            settleUiAutomationRecovery(bridge.uiRecovery, input, result);
            if (result.screenshot) {
              const context = toolContext(bridge, tc, signal);
              const saved = await materializer.materialize("image", {
                provider: "mybuddy-ui",
                items: [{ bytes: result.screenshot, mimeType: "image/png", fileName: `ui-${result.target}-screenshot.png` }],
              }, context, "界面截图");
              const details = { ...result, screenshot: undefined, path: saved.paths[0], artifactId: saved.artifacts[0]?.id };
              return visionAwareImageResult({
                summary: "界面截图已保存", details, model: ctx?.model, vision, context,
                images: [{ path: saved.paths[0], bytes: result.screenshot, mimeType: "image/png" }],
                prompt: "请分析这张 MyBuddy 界面截图，准确描述当前窗口、主要控件、文本、状态、错误提示和与当前任务相关的可交互目标。不要猜测不可见内容。",
              });
            }
            return jsonResult(`界面动作完成：${input.action}`, result);
          } catch (error) {
            if (input) recordUiAutomationFailureRecovery(bridge.uiRecovery, input, error);
            if (input && error instanceof UiAutomationError) {
              return { ...jsonResult(`界面操作失败：${error.message}`, {
                code: error.code, error: error.message, target: input.target ?? "app", action: input.action,
                ...error.details, outcome: error.outcome, desktopOutcome: uiOperationOutcome(input, error),
                candidates: error.candidates?.slice(0, 8).map(({ selector, tag, role, name, visible, disabled }) => ({ selector, tag, role, name, visible, disabled })),
                nextAction: uiRecoveryGuidance(error, input),
              }), isError: true };
            }
            return errorResult("ui_exec", error);
          }
        },
      });
    }

    if (config.browser.enabled && (computerAutomationService.available || bridge.platformRpc !== undefined)) {
      const computerUseCopy = computerUseToolCopy(currentPlatformId, { nativeExecution: bridge.nativeExecution });
      pi.registerTool({
        name: "computer_exec",
        label: computerUseCopy.label,
        description: computerUseCopy.description,
        promptSnippet: "computer_exec(action?|actions?, window_handle?/window_title?/process_id?, control_name?/automation_id?, x?/y?, observation_id?, capture_after?, expected_outcomes?)",
        parameters: computerExecSchema,
        execute: async (tc, p: Static<typeof computerExecSchema>, signal, _onUpdate, ctx) => {
          let input: ComputerExecInput | undefined;
          let operationSignal: AbortSignal | undefined;
          let finishToolScope: (() => void) | undefined;
          let actionResult: ComputerExecOutput | undefined;
          try {
            const batchActions = Array.isArray(p.actions)
              ? (p.actions as Array<Record<string, unknown>>).map((step) => ({
                action: step.action as ComputerBatchAction,
                x: step.x as number | undefined,
                y: step.y as number | undefined,
                x2: step.x2 as number | undefined,
                y2: step.y2 as number | undefined,
                button: step.button as ComputerExecInput["button"],
                deltaX: step.delta_x as number | undefined,
                deltaY: step.delta_y as number | undefined,
                key: step.key as string | undefined,
                text: step.text as string | undefined,
                clickCount: step.click_count as number | undefined,
                modifiers: step.modifiers as ComputerExecInput["modifiers"],
                holdMs: step.hold_ms as number | undefined,
                steps: step.steps as number | undefined,
                durationMs: step.duration_ms as number | undefined,
                notches: step.notches as number | undefined,
                background: step.background as boolean | undefined,
              }))
              : undefined;
            if (p.action != null && p.actions != null) throw new Error("computer_exec 的 action 与 actions 只能二选一；列出窗口请只传 action=list_windows");
            const action = p.action as ComputerExecInput["action"] | undefined;
            if (!action && !batchActions?.length) throw new Error("computer_exec 需要 action 或 actions");
            input = {
              action,
              actions: batchActions?.length ? batchActions : undefined,
              settleMs: p.settle_ms as number | undefined,
              taskId: bridge.taskId,
              x: p.x as number | undefined,
              y: p.y as number | undefined,
              x2: p.x2 as number | undefined,
              y2: p.y2 as number | undefined,
              button: p.button as ComputerExecInput["button"],
              deltaX: p.delta_x as number | undefined,
              deltaY: p.delta_y as number | undefined,
              key: p.key as string | undefined,
              text: p.text as string | undefined,
              appSessionId: p.app_session_id as string | undefined,
              clickCount: p.click_count as number | undefined,
              modifiers: p.modifiers as ComputerExecInput["modifiers"],
              holdMs: p.hold_ms as number | undefined,
              steps: p.steps as number | undefined,
              durationMs: p.duration_ms as number | undefined,
              notches: p.notches as number | undefined,
              background: p.background as boolean | undefined,
              windowTitle: p.window_title as string | undefined,
              windowHandle: p.window_handle as string | undefined,
              windowX: p.window_x as number | undefined,
              windowY: p.window_y as number | undefined,
              windowWidth: p.window_width as number | undefined,
              windowHeight: p.window_height as number | undefined,
              processId: p.process_id as number | undefined,
              processName: p.process_name as string | undefined,
              className: p.class_name as string | undefined,
              screenId: p.screen_id as string | undefined,
              controlName: p.control_name as string | undefined,
              automationId: p.automation_id as string | undefined,
              controlType: p.control_type as string | undefined,
              controlRuntimeId: p.control_runtime_id as string | undefined,
              controlClassName: p.control_class_name as string | undefined,
              exactName: p.exact_name as boolean | undefined,
              clientOnly: p.client_only as boolean | undefined,
              ensureForeground: p.ensure_foreground as boolean | undefined,
              observationId: p.observation_id as string | undefined,
              maxDepth: p.max_depth as number | undefined,
              maxNodes: p.max_nodes as number | undefined,
              maxLines: p.max_lines as number | undefined,
              minScore: p.min_score as number | undefined,
              restoreForeground: p.restore_foreground as boolean | undefined,
              timeoutMs: p.timeout_ms as number | undefined,
              waitState: p.wait_state as ComputerExecInput["waitState"],
              expectedOutcomes: p.expected_outcomes?.map(check => {
                if ((check.kind === "control_present" || check.kind === "control_absent") &&
                    ![check.control_name, check.automation_id, check.control_type, check.control_runtime_id, check.control_class_name].some(value => value?.trim())) {
                  throw new Error("验证控件需要指定名称、类型、ID 或类名。桌面输入尚未执行。");
                }
                return { kind: check.kind, windowTitleContains: check.window_title_contains, controlName: check.control_name,
                  automationId: check.automation_id, controlType: check.control_type, controlRuntimeId: check.control_runtime_id,
                  controlClassName: check.control_class_name, exactName: check.exact_name };
              }),
              observeAfter: p.observe_after as boolean | undefined,
              captureAfter: p.capture_after as boolean | undefined,
            };
            if (bridge.nativeExecution) {
              const scoped = computerUseRunCoordinator.scopeTool(bridge.taskId, signal, bridge.getExecutionRunId?.());
              operationSignal = scoped.signal;
              finishToolScope = scoped.finish;
            } else operationSignal = computerUseRunCoordinator.scope(bridge.taskId, signal, bridge.computerRecovery?.resolveContext()?.executionId);
            operationSignal?.throwIfAborted();
            const result = bridge.platformRpc
              ? await invokePlatformCapability<ComputerExecOutput>(bridge, "computer", String(action ?? "batch"), { ...input }, operationSignal)
              : await computerAutomationService.execute(input, operationSignal);
            actionResult = result;
            operationSignal?.throwIfAborted();
            const desktopOutcome = settleComputerUseResultRecovery(bridge.computerRecovery, input, result);
            const outcomeDetails = desktopOutcome ? { ...result, desktopOutcome } : result;
            const outcomeSummary = desktopOutcome?.status === "failed"
              ? "未达到预期界面状态。请核对当前状态，避免重复发送已执行的输入。"
              : "桌面操作结果尚未确认。请核对当前状态，避免重放已执行或结果未知的步骤。";
            if (result.screenshot) {
              const context = toolContext(bridge, tc, operationSignal);
              const mimeType = result.screenshotMimeType ?? "image/png";
              const fileName = result.artifactFileName ?? (mimeType === "image/jpeg" ? "desktop-screenshot.jpg" : "desktop-screenshot.png");
              const saved = await materializer.materialize("image", {
                provider: "mybuddy-computer",
                items: [{ bytes: result.screenshot, mimeType, fileName }],
              }, context, "桌面截图");
              operationSignal?.throwIfAborted();
              const details = { ...outcomeDetails, screenshot: undefined, path: saved.paths[0], artifactId: saved.artifacts[0]?.id };
              const imageResult = await visionAwareImageResult({
                summary: desktopOutcome ? outcomeSummary : computerUseCopy.screenshotSummary, details, model: ctx?.model, vision, context,
                images: [{ path: saved.paths[0], bytes: result.screenshot, mimeType }],
                prompt: computerUseCopy.visionPrompt,
              });
              operationSignal?.throwIfAborted();
              return desktopOutcome ? { ...imageResult, isError: true } : imageResult;
            }
            if (desktopOutcome) return { ...jsonResult(outcomeSummary, outcomeDetails), isError: true };
            if (action === "find_control" && result.matched === false) return jsonResult("控件查找完成：当前窗口未观察到匹配项", result);
            return jsonResult(batchActions?.length
              ? `批量桌面动作结果：${result.batch?.steps.filter((step) => step.ok).length ?? 0}/${batchActions.length} 步完成`
              : `桌面动作结果：${String(action)}`, result);
          } catch (error) {
            const failure = withComputerUseDeliveryEvidence(error, actionResult, operationSignal);
            if (input) {
              computerUseRunCoordinator.fail(input, operationSignal);
              recordComputerUseFailureRecovery(bridge.computerRecovery, input, failure);
            }
            const result = errorResult("computer_exec", failure);
            const desktopOutcome = input && computerOperationErrorOutcome(input, failure);
            return desktopOutcome ? { ...result, details: { ...result.details, desktopOutcome } } : result;
          } finally { finishToolScope?.(); }
        },
      });
    }

    if (config.diagnostics?.enabled ?? config.browser.enabled) {
      pi.registerTool({
        name: "runtime_probe",
        label: "运行时探针",
        description: "读取 MyBuddy/内嵌浏览器/Artifact 的有界运行时证据：console、未处理异常/Promise rejection、导航、加载失败、renderer 退出、焦点与文档状态。用于 UI 操作前后做 mark/read 对照；不修改产品状态。",
        promptSnippet: "runtime_probe(action, target?, after_sequence?, limit?, levels?, kinds?)",
        parameters: runtimeProbeSchema,
        execute: async (_tc, p: Record<string, unknown>) => {
          try {
            const input: RuntimeProbeInput = {
              action: p.action as RuntimeProbeInput["action"],
              target: p.target as RuntimeProbeInput["target"],
              afterSequence: p.after_sequence as number | undefined,
              limit: p.limit as number | undefined,
              levels: p.levels as RuntimeProbeInput["levels"],
              kinds: p.kinds as RuntimeProbeInput["kinds"],
            };
            // The probe reads the Electron window's own timeline; a host session has no
            // window, so the question travels to the main process instead of answering
            // "unavailable" from an empty local service.
            const result = bridge.platformRpc
              ? await invokePlatformCapability<RuntimeProbeOutput>(bridge, "ui", "runtime_probe", { ...input } as Record<string, unknown>, undefined)
              : await runtimeProbeService.execute(input);
            return jsonResult(`运行时探针：${input.action}`, result);
          } catch (error) { return errorResult("runtime_probe", error); }
        },
      });
    }

    const spawnHook = (ctx: BashSpawnContext) =>
      applyShellIsolationSpawnContext(normalizeIsolationLevel(bridge.getIsolationLevel()), bridge.taskRoot, ctx);
    const bashTool = createBashTool(bridge.taskRoot, {
      spawnHook,
      shellPath: getAgentBashShellPath(bridge.taskRoot, getMyBuddyDir()),
    });
    const powerShellTool = supportsPowerShell ? createPowerShellTool(bridge.taskRoot, { spawnHook }) : null;
    if (config.execution.codeExecutionEnabled && !bridge.nativeExecution) {
      pi.registerTool({
        name: "execute_code",
        label: "代码执行",
        description:
          (supportsPowerShell
            ? "在当前任务目录执行一次性 JavaScript、Python、PowerShell 或 Bash 代码；PowerShell 使用独立原生后端，不经 Bash 二次转义。"
            : "在当前任务目录执行一次性 JavaScript、Python 或 Bash 代码。") +
          "JavaScript 以 Node ESM（.mjs）执行：用 `import x from 'node:fs'`，不要用 require。" +
          "Python 由 MyBuddy 受管运行时提供解释器与依赖环境：需要额外第三方库时，在代码里用注释 `# mybuddy-deps: pandas, openpyxl>=2.1` 声明，" +
          "需要特定版本时用 `# mybuddy-python: 3.12` 声明；不要自行 pip install、不要创建 .venv，也不要假设系统装有 Python。" +
          "运行技能自带的 Python 脚本时用 script 模式（`script` + `args`，只支持 Python）：脚本路径必须在任务目录或技能目录内，" +
          "解释器与依赖由该技能 SKILL.md 的 `python` / `python-dependencies` 声明决定，同样不要为技能自建 venv 或按需 pip install。" +
          "报 ModuleNotFoundError 时用 `python_dependencies` 参数带上缺失的包名重试，受管运行时会准备一套包含它的新环境；" +
          "首次准备环境会下载并安装，进度对用户可见；受管环境不可用时本工具直接返回失败阶段，不会静默改用系统 Python。",
        promptSnippet: "execute_code(language, code | script+args, python_dependencies?, timeout?)",
        parameters: executeCodeSchema,
        execute: async (
          id,
          p: {
            language: "javascript" | "python" | "powershell" | "shell";
            code?: string;
            script?: string;
            args?: string[];
            python_dependencies?: string[];
            timeout?: number;
          },
          signal,
          onUpdate,
        ) => {
          const code = p.code ?? "";
          const script = p.script?.trim() ?? "";
          const scriptMode = script.length > 0;
          if (scriptMode && code) return errorResult("execute_code", "code 与 script 只能二选一");
          if (!scriptMode && !code) return errorResult("execute_code", "必须提供 code 或 script");
          if (scriptMode && p.language !== "python") {
            return errorResult("execute_code", "script 模式只支持 Python；其它语言请读出文件内容后用 code 运行");
          }
          if (p.language === "powershell" && !supportsPowerShell) {
            return errorResult(
              "execute_code",
              `当前平台不支持 PowerShell（仅 Windows）；可用语言：${codeLanguages.join(" / ")}`,
            );
          }

          // Python 只走受管解释器：先解析（必要时自动准备），失败即明确报错，
          // 绝不回退裸 `python` 的 PATH 查找——那会让"机器没装 Python"变成不可诊断的失败。

          let pythonContext: PythonExecutionContext | null = null;
          let scriptPath = "";
          let useProjectBinding = false;
          if (p.language === "python") {
            const pythonRuntime = bridge.pythonRuntime;
            if (!pythonRuntime) {
              const message = "Python 运行时服务未装配；拒绝回退系统 Python";
              if (!signal?.aborted) recordCodeRuntimePreparationFailure(bridge.shellVerification, message);
              return errorResult("execute_code", message);
            }
            let spec: PythonEnvironmentSpec;
            if (scriptMode) {
              // 归属校验先于执行：技能目录在任务区之外，是唯一被允许的越界。
              // 少了这一步，script 参数就变成「用受管解释器跑机器上任意文件」的入口。
              scriptPath = resolve(bridge.taskRoot, script);
              const owner = await bridge.resolveSkillScript?.(scriptPath) ?? null;
              const allowed =
                isPathInsideOrEqual(bridge.taskRoot, scriptPath) ||
                (owner !== null && isPathInsideOrEqual(owner.baseDir, scriptPath));
              if (!allowed) {
                return errorResult("execute_code", `脚本必须位于任务目录或技能目录内：${scriptPath}`);
              }
              if (!existsSync(scriptPath)) return errorResult("execute_code", `脚本不存在：${scriptPath}`);
              // 只有项目目录中的普通脚本允许使用显式项目解释器；Skill 必须保持自己的受管依赖环境。
              useProjectBinding = owner === null && isPathInsideOrEqual(bridge.taskRoot, scriptPath);
              spec = owner ? pythonRuntime.specFromSkillDeclaration(owner.frontmatter) : {};
            } else {
              // 临时代码永远走受管环境。否则项目 .venv 会吞掉 python_dependencies，导致依赖语义失效。
              spec = pythonRuntime.specFromCode(code);
            }
            // 额外包名并入规格：受管运行时按新的环境 id 准备一套新环境，
            // 而不是往已在用的环境里装包——那会破坏正在跑的任务。
            const extra = (p.python_dependencies ?? []).map((dep) => dep.trim()).filter(Boolean);
            if (extra.length > 0) spec = { ...spec, dependencies: [...(spec.dependencies ?? []), ...extra] };
            let resolution: Awaited<ReturnType<PythonRuntimeService["resolveForExecution"]>>;
            try {
              resolution = await pythonRuntime.resolveForExecution(spec, {
                signal,
                taskRoot: bridge.taskRoot,
                useProjectBinding,
              });
            } catch (error) {
              const message = `受管 Python 环境准备异常：${error instanceof Error ? error.message : String(error)}`;
              if (!signal?.aborted) recordCodeRuntimePreparationFailure(bridge.shellVerification, message);
              return errorResult("execute_code", error);
            }
            if (!resolution.ok) {
              const message = `受管 Python 环境不可用（失败阶段：${resolution.failureStage}）：${resolution.detail}`;
              if (!signal?.aborted) recordCodeRuntimePreparationFailure(bridge.shellVerification, message);
              return errorResult("execute_code", message);
            }
            resolveCodeRuntimePreparationFailure(bridge.shellVerification);
            pythonContext = {
              environmentId: resolution.environmentId,
              pythonVersion: resolution.pythonVersion,
              pythonPath: resolution.pythonPath,
            };
            const release = pythonRuntime.acquireExecution(resolution.environmentId);
            let temporaryDir: string | undefined;
            try {
              if (!scriptMode) {
                await mkdir(pythonRuntime.executionDir, { recursive: true });
                temporaryDir = await mkdtemp(join(pythonRuntime.executionDir, "execution-"));
                scriptPath = join(temporaryDir, "run.py");
                await writeFile(scriptPath, code, "utf8");
              }
              const evidenceIdentity = codeExecutionEvidenceIdentity({
                language: p.language,
                code: scriptMode ? undefined : code,
                scriptPath: scriptMode ? scriptPath : undefined,
                args: p.args,
                pythonDependencies: p.python_dependencies,
              });
              return await executeVerifiedCode({
                bridge: bridge.shellVerification,
                toolCallId: id,
                evidenceIdentity,
                signal,
                execute: async () => {
                  const result = await executePython({
                    pythonPath: resolution.pythonPath, scriptPath, args: p.args, cwd: bridge.taskRoot,
                    signal, timeoutSeconds: p.timeout,
                    isolationLevel: bridge.getIsolationLevel(),
                    onOutput: text => onUpdate?.({ content: [{ type: "text", text }], details: pythonContext ?? {} }),
                  });
                  return {
                    result: {
                      content: [{ type: "text" as const, text: result.text || `(exit ${result.exitCode})` }],
                      isError: result.exitCode !== 0 || result.cancelled || result.timedOut,
                      details: { ...pythonContext, exitCode: result.exitCode, cancelled: result.cancelled, timedOut: result.timedOut },
                    },
                    exitCode: result.exitCode,
                    cancelled: result.cancelled,
                    timedOut: result.timedOut,
                  };
                },
              });
            } catch (error) {
              return errorResult("execute_code", error);
            } finally {
              release();
              if (temporaryDir) await rm(temporaryDir, { recursive: true, force: true }).catch(() => {});
            }
          }

          const runDir = resolve(bridge.taskRoot, ".mybuddy-execution");
          if (!isPathInsideOrEqual(bridge.taskRoot, runDir)) return errorResult("execute_code", "执行目录越出任务工作区");
          await mkdir(runDir, { recursive: true });
          const base = join(runDir, `run-${randomUUID()}`);
          const spec = p.language === "javascript"
            ? { file: `${base}.mjs`, runner: "bash" as const, command: (file: string) => `node ${quoteBashArg(toBashPath(file))}` }
            : p.language === "powershell"
                ? { file: `${base}.ps1`, runner: "powershell" as const, command: (file: string) => `& ${quotePowerShellLiteral(file)}` }
                : { file: `${base}.sh`, runner: "bash" as const, command: (file: string) => `bash ${quoteBashArg(toBashPath(file))}` };
          try {
            await writeFile(spec.file, code, "utf8");
            const tool = spec.runner === "powershell" ? powerShellTool : bashTool;
            // schema 已按平台门控；这里是防御性兜底（例如调用方绕过 schema 直接传参）。
            if (!tool) return errorResult("execute_code", "当前平台不支持 PowerShell（仅 Windows）");
            const evidenceIdentity = codeExecutionEvidenceIdentity({ language: p.language, code });
            const shellInput = { command: spec.command(spec.file), timeout: p.timeout };
            return await executeVerifiedCode({
              bridge: bridge.shellVerification,
              toolCallId: id,
              evidenceIdentity,
              signal,
              execute: async () => ({
                result: withPythonDetails(spec.runner === "bash"
                  ? await runBashWithInactivityTimeout(signal, (bashSignal, onOutput) =>
                    tool.execute(id, shellInput, bashSignal, update => {
                      if (bashSignal.aborted) return;
                      onOutput();
                      onUpdate?.(update);
                    }))
                  : await tool.execute(id, shellInput, signal, onUpdate), pythonContext),
                exitCode: 0,
              }),
            });
          } catch (error) {
            return errorResult("execute_code", error);
          } finally {
            try { await rm(spec.file, { force: true }); } catch { /* best effort */ }
          }
        },
      });
    }
  };
}
