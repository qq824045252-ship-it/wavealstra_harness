import "./platform/credentials";
import { hostDataLease } from "./host/HostDataLease";
import { SpeechIpc } from "../shared/speech-stream";
import { CodeReviewIpc, type CodeReviewDecisionRequest, type CodeReviewGitComparison,
  type CodeReviewGitFile } from "../shared/code-review";
import { SavedArtifactActions } from "./artifact/SavedArtifactActions";
import { resolveCadCraftFile } from "./artifact/CadCraftFile";
import { locateCadCraftCli } from "./platform/cadcraft";
import { checkCadUse } from "./capabilities/CadUseTools";
import { CadCraftIpc, type CadCraftSource } from "../shared/cadcraft";
import { OfficeUseHost } from "./office-use/OfficeUseHost";
import { closeOfficeNativeSessions, closeOfficeNativeTask } from "./office-use/OfficeNativeTools";
import { resolveOfficeTarget, saveOfficeAs } from "./office-use/OfficeSources";
import { OfficeUseIpc } from "../shared/office-use";
import { BotMessageHtmlService } from "./artifact/BotMessageHtmlService";
import { WindowsNotificationActivation } from "./platform/notification-activation";
import { SavedArtifactIpc } from "../shared/saved-artifact";
import { savedArtifactPreviewService } from "./artifact/SavedArtifactPreview";
import { ResidentLifecycle, RESIDENT_HOST_ARGUMENT } from "./host/ResidentLifecycle";
import { MainTimerRegistry, resolveMainRolePolicy } from "./host/MainRolePolicy";
import { UiReconnectController } from "./host/UiReconnectController";
import { WebContentsReclaimManager } from "./host/WebContentsReclaimManager";
import { PlatformCapabilityProxy } from "./host/PlatformCapabilityProxy";
import { encodePlatformPayload } from "./host/PlatformCapabilityPayload";
import { CoreBusinessClient } from "./platform/core-business-client";
import { ensurePiNodeHostScript } from "./host/pi-node-host-bundle";
import { assertExpectedPiVersion } from "./host/pi-version";
import { syncCoreAutostart } from "./platform/core-autostart";
import { shutdownCoreWorker } from "./platform/core-client";
import { preparePackagedCoreDatabase } from "./platform/core-package-upgrade";
import { isMainAppWindowRequest } from "./AppWindowIpc";
import { GoogleWorkspaceWriteIpc } from "../shared/google-workspace-write";
import { googleWorkspaceWriteService } from "./connectors/GoogleWorkspaceWriteService";
import { GoogleWorkspaceIpc } from "../shared/google-workspace";
import { googleWorkspaceService } from "./connectors/GoogleWorkspaceService";
import { DotsGoogleIpc, type DotsGoogleAccount, type DotsGoogleStatus } from "../shared/dots-google";
import { DotsGoogleAccounts } from "./dots/DotsGoogleAccounts";
import { DotsDiscoveryIpc, normalizeDreamSettings, type DotsDiscoveryStatus } from "../shared/dots-discovery";
import { AppSettingsStore } from "./AppSettingsStore";
import "./agent-environment";
import type { BrowserOpenOptions } from "../shared/browser-tabs";
import { ProjectNotesIpc, type ProjectNoteSaveRequest } from "../shared/project-notes";
import { AnswerRoutingIpc } from "../shared/answer-routing";
import { NativeHooksIpc } from "../shared/native-hooks";
import { NativeImprovementIpc } from "../shared/native-improvement";
import { MaterialRetrievalIpc } from "../shared/materialRetrieval";
import { readMaterialRetrievalSettings, readMaterialRetrievalScope, writeMaterialRetrievalScope, writeMaterialRetrievalSettings } from "./library/MaterialRetrievalSettings";
import { ProjectNotesService } from "./project/ProjectNotesService";
import { WorkspaceNotesIpc } from "../shared/workspace-notes";
import { WorkspaceNotesService } from "./workspace/WorkspaceNotesService";
import { ExecutionFailureRepository } from "./agent/ExecutionFailureRepository";
import { HtmlEditService } from "./html-edit/HtmlEditService";
import { HtmlEditIpc, type HtmlEditStart } from "../shared/html-edit";
import "./pi-bundled-runtime";
import { randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, openSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, crashReporter, dialog, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, protocol, shell } from "electron";
import appIconPath from "./assets/app.ico?asset";
import appPngPath from "../shared/assets/app.png?asset";
import trayPngPath from "./assets/tray.png?asset";
import {
  AgentIpc,
  ArtifactIpc,
  ArtifactSurfaceIpc,
  BrowserIpc,
  RuntimeConsoleIpc,
  BtwIpc,
  CronIpc,
  DbIpc,
  GatewayIpc,
  EnhanceIpc,
  McpIpc,
  UsageIpc,
  WorkspaceIpc,
} from "../shared/agent-ipc";
import type {
  AgentApproveToolRequest,
  AgentPromptRequest,
  PrepareTaskWorktreeRequest,
  PrepareTaskWorktreeResult,
  AgentRegenerateRequest,
  AgentDeleteUserMessageRequest,
  AgentRestoreBackupRequest,
  AgentSelectModePresetRequest,
  AgentStopConsultWorkerRequest,
  AgentSwitchExpertRequest,
  ArtifactPreviewRequest,
  ArtifactSurfaceBlockerRequest,
  ArtifactSurfaceBoundsRequest,
  ArtifactSurfaceVisibleRequest,
  BtwKeepaliveRequest,
  BtwPromptRequest,
  BtwStartRequest,
  BuiltinCapabilitiesConfigDto,
  BuiltinCapabilityId,
  CronJobDto,
  GatewayListMessagesRequest,
  EnhancePromptRequest,
  SpaceDto,
  SubagentConfigDto,
  SubagentConfigPatch,
  SaveBuiltinCredentialRequest,
  SaveBuiltinCapabilitySettingsRequest,
  WebSearchConfigDto,
} from "../shared/agent-ipc";
import { ARTIFACT_SNAPSHOT_BATCH_SIZE, ArtifactDomainIpc } from "../shared/artifact-ipc";
import { DotsTodoIpc } from "../shared/agent-ipc";
import type { DotsTodoListRequest, DotsTodoSettings, DotsTodoStatus } from "../shared/todo-domain";
import { ConversationRuntimeIpc } from "../shared/conversation-runtime";
import type { ConversationInteractionRespondRequest } from "../shared/conversation-interaction";
import type { ConversationGoalCreateRequest, ConversationGoalUpdateRequest, ConversationGoalVersionWitness } from "../shared/conversation-goal";
import { BotWorkIpc } from "../shared/bot-work-ipc";
import {
  GadgetIpc,
  type GadgetConvertFromArtifactRequest,
  type GadgetExportArtifactRequest,
  type GadgetSaveToTaskDirectoryRequest,
  type GadgetListRequest,
  type GadgetCopyScopeRequest,
  type GadgetMoveScopeRequest,
  type GadgetSaveAsBlueprintRequest,
} from "../shared/gadget-ipc";
import { BlueprintIpc, type BlueprintCaptureRequest } from "../shared/blueprint-ipc";
import type { BlueprintCreateRequest, BlueprintInstantiateRequest, BlueprintUpdateRequest } from "../shared/blueprint-types";
import type { TemplateCapabilityRegistries } from "../shared/project-template";
import type { GadgetCreateRequest, GadgetUpdateRequest, GadgetSourceUpdateRequest } from "../shared/gadget-types";
import {
  LibraryIpc,
  type LibraryCreateItemRequest,
  type LibraryCreateSpaceRequest,
  type LibraryImportFileRequest,
  type LibraryListItemsRequest,
  type LibraryNoteOperation,
  type LibraryRenameSpaceRequest,
  type LibraryUpdateItemRequest,
  type LibraryWriteContentRequest,
} from "../shared/library-ipc";
import { LibraryProtocol } from "./library/LibraryProtocol";
import { LibraryService } from "./library/LibraryService";
import { getSemanticRuntime } from "./retrieval/SemanticRuntime";
import { runLibraryNoteOperation } from "./library/LibraryNoteOperations";
import { registerFileDialogIpc, showOpenFileDialog, showSaveFileDialog } from "./FileDialogService";
import { WorkspaceLibraryBindingService } from "./workspace/WorkspaceLibraryBindingService";
import { readWorkspaceLibraryBindingView } from "./workspace/WorkspaceLibraryBindingView";
import { deleteEmptyWorkspace } from "./workspace/WorkspaceDeletion";
import {
  WorkspaceLibraryBindingIpc,
  type WorkspaceLibraryBindingRequest,
} from "../shared/workspace-library-binding";
import { WorkGraphService } from "./workgraph/WorkGraphService";
import { applyRepair, previewRepair, scanIntegrity, type IntegrityReport, type RepairPreview } from "./workgraph/WorkGraphIntegrity";
import {
  WorkGraphIpc,
  type WorkGraphAddEdgeRequest,
  type WorkGraphListRequest,
} from "../shared/work-graph";
import { CaptureModeEvent, CaptureModeIpc, type CaptureModeEnterRequest } from "../shared/capture-mode";
import {
  PromptContextIpc,
  type PromptContextCollectRequest,
} from "../shared/prompt-context";
import { SelectionEvent, SelectionIpc } from "../shared/selection";
import { SelectionPopover } from "./artifact/SelectionPopover";
import {
  ProfessionalToolIpc,
  isManagedToolProvider,
  type ManagedToolProviderId,
} from "../shared/professional-tools";
import { BROWSER_CAPTURE_ARTIFACT_ID, browserHost } from "./browser/BrowserHost";
import { uiAutomationService, setUiAutomationMainWindow } from "./capabilities/UiAutomationService";
import { bindBrowserBridge } from "./browser/browser-bridge";
import {
  TerminalIpc,
  type TerminalCloseRequest,
  type TerminalInputRequest,
  type TerminalOpenRequest,
  type TerminalPrepareHerdrRequest,
  type TerminalPrepareHerdrResult,
  type TerminalResizeRequest,
  type TerminalTailRequest,
} from "../shared/terminal-ipc";
import {
  PythonRuntimeIpc,
  type PreparePythonEnvironmentRequest,
  type PreparePythonEnvironmentResult,
  type PythonDiagnosticsExportResult,
  type PythonProjectBindingMutationResult,
  type PythonProjectBindingRequest,
  type PythonProjectBindingView,
} from "../shared/python-runtime";
import { getPythonRuntimeService } from "./runtime/pythonRuntimeInstance";
import { PythonProjectBindingStore } from "./runtime/PythonProjectBindingStore";
import { registerSubagentIpcHost } from "./agent/subagent-ipc-host";
import { installSubagentInvocationEnv } from "./agent/subagent-invocation-host";
import { installBuiltinSubagentIpc } from "./capabilities/builtin-subagent";
import {
  TerminalHost,
  resolveBoundWorkspaceCwd,
} from "./terminal/TerminalHost";
import { prepareHerdrWorkspace, projectMyBuddySkillsToCliRoots } from "./terminal/HerdrLauncher";
import type {
  ArtifactDomainGetRequest,
  ArtifactDomainReadContentRequest,
  ArtifactDomainRegisterRequest,
  ArtifactDomainRemoveRequest,
  ArtifactDomainTaskRequest,
  ArtifactSnapshotBatchRequest,
} from "../shared/artifact-ipc";
import { AgentService } from "./agent/AgentService";
import { locateRuntimeAudit } from "./platform/runtime-audit";
import { armStartupReport, onStartupReport, startupMark, startupMarkEnabled } from "./perf/startupMarks";
import { createCoreTaskNotificationListeners } from "./notification/TaskLifecycleNotifications";
import { ExternalAgentRuntime } from "./external-agent/ExternalAgentRuntime";
import { ExternalAgentIpc, type ExternalAgentId, type ExternalAgentPromptRequest, type ExternalAgentResolvePermissionRequest, type ExternalAgentSetConfigOptionRequest } from "../shared/external-agent";
import { ConversationBranchService } from "./agent/ConversationBranchService";
import { TaskWorkspaceBrancher } from "./task/TaskWorkspaceBrancher";
import {
  ConversationBranchIpc,
  type CreateConversationBranchRequest,
} from "../shared/conversation-branch";
import {
  createArtifactDomain,
  ensureTaskLegacyMigrated,
  readArtifactSnapshotBatch,
  type LegacyArtifactSource,
} from "./artifact/ArtifactDomainSetup";
import { artifactPreviewHost } from "./artifact/ArtifactPreviewHost";
import { runtimeProbeService, type RuntimeProbeInput } from "./capabilities/RuntimeProbeService";import { requireBrowserConsoleTarget, toBrowserConsoleEntry } from "./capabilities/BrowserConsoleProjection";
import { BROWSER_CONSOLE_MAX_ENTRIES, type BrowserConsoleEntryDto, type BrowserConsoleSnapshotDto } from "../shared/browser-console";
import { computerAutomationService } from "./capabilities/ComputerAutomationService";
import { computerUseOverlayService } from "./capabilities/ComputerUseOverlayService";
import { computerUseRunCoordinator } from "./capabilities/ComputerUseRunCoordinator";
import { ArtifactProtocol } from "./artifact/ArtifactProtocol";
import { CaptureModeController } from "./artifact/CaptureModeController";
import { NativeSurfaceCoordinator, SURFACE_MAIN } from "./artifact/NativeSurfaceCoordinator";
import { PromptContextService } from "./artifact/PromptContextService";
import { WorkspaceSharedContextService } from "./workspace/WorkspaceSharedContextService";
import { SelectionStore } from "./artifact/SelectionStore";
import { WebArtifactRuntime } from "./artifact/WebArtifactRuntime";
import { dispatchCronCoreEvent } from "./cron/CronService";
import { AppDatabase, CURRENT_DATABASE_SCHEMA_VERSION } from "./db/AppDatabase";
import { TaskBoardRepository } from "./task/TaskBoardRepository";
import { DotsIpc, DOTS_TASK_ID } from "../shared/dots";
import { DotsReporting } from "./dots/DotsReporting";
import { DotsActivity } from "./dots/DotsActivity";
import { resolveDotsPreferences } from "../shared/dots-settings";
import { DotsDelegations } from "./dots/DotsDelegations";
import { DotsActions } from "./dots/DotsActions";
import { DotsDesktopPreview } from "./dots/DotsDesktopPreview";
import { GadgetRepository } from "./gadget/GadgetRepository";
import { GadgetStorage } from "./gadget/GadgetStorage";
import { GadgetRegistry } from "./gadget/GadgetRegistry";
import { GadgetRuntime } from "./gadget/GadgetRuntime";
import { GadgetService } from "./gadget/GadgetService";
import { BlueprintRepository } from "./blueprint/BlueprintRepository";
import { BlueprintResolver } from "./blueprint/BlueprintResolver";
import { BlueprintInstantiationPlanner } from "./blueprint/BlueprintInstantiationPlanner";
import { BlueprintService } from "./blueprint/BlueprintService";
import { ProjectRepository } from "./project/ProjectRepository";
import { ProjectService } from "./project/ProjectService";
import { deleteProjectWithLifecycle } from "./project/ProjectDeletion";
import { ProjectFolderRelocation } from "./project/ProjectFolderRelocation";
import { MemoryService } from "./memory/MemoryService";
import { MemoryGatewayController } from "./memory/MemoryGatewayController";
import { ExternalCliMemoryBridge } from "./memory/ExternalCliMemoryBridge";
import { ensureExternalCliMemoryAssets } from "./memory/ExternalCliMemoryAssets";
import { MemoryGatewayIpc, type MemoryGatewayConfigureRequest, type MemoryGatewayCreateGrantRequest, type MemoryGatewayUpdateGrantRequest } from "../shared/memory-gateway";
import { MemoryOrganizationIpc } from "../shared/memory-organization";
import { MemoryIpc, type MemoryCreateRequest, type MemorySearchRequest, type MemoryScopeType, type MemoryUpdateRequest } from "../shared/memory-kernel";
import { ProjectAttentionTracker } from "./project/ProjectAttention";
import { ProjectCadence } from "./project/ProjectCadence";
import { parseProjectMessageDirective, ProjectEventIngestor, cronRunEventInput } from "./project/ProjectEventIngestor";
import { ProjectDocumentImporter } from "./project/ProjectDocumentImporter";
import { ProjectEventPromoter } from "./project/ProjectEventPromoter";
import { ProjectContextResolver } from "./project/ProjectContextResolver";
import type {
  ProjectCreateRequest,
  ProjectMemoryCreateRequest,
  ProjectMemoryDeleteRequest,
  ProjectMemoryUpdateRequest,
  ProjectResourceCreateRequest,
  ProjectResourceUpdateRequest,
  ProjectTodoCreateRequest,
  ProjectTodoUpdateRequest,
  ProjectUpdateRequest,
} from "../shared/project-domain";
import { GatewayService } from "./gateway/GatewayService";
import {
  getBlueprintWorkspaceInstancesDir,
  getGadgetsDir,
  getMyBuddyBinDir,
  getMyBuddyDir,
  getUploadsDir,
  migrateLegacyTaskWorkspacesDirs,
} from "./paths";
import { TaskExecutionWorkspaceLifecycle } from "./task/TaskExecutionWorkspaceLifecycle";
import { ArchivedContentDeletion, artifactPurgeCleanupWarning, removeManagedTaskSession } from "./task/ArchivedContentDeletion";
import { ArchivedContentDeletionIpc, TRASH_RETENTION_DAYS, TrashIpc, type ArchivedContentDeletionRequest } from "../shared/archive-deletion";
import { TaskExecutionWorkspace } from "./task/TaskExecutionWorkspace";
import { resolveTaskWorkspaceCwdAsync } from "./task/TaskWorkspaceResolver";
import { prepareTaskGitWorktree, resolveTaskWorktreeCwd } from "./task/TaskGitWorktree";
import { isTaskWorktreeId } from "../shared/task-worktree";
import { McpConfigService } from "./mcp/McpConfigService";
import { PluginStorageIpc } from "../shared/plugin-storage";
import { getPluginStorage } from "./plugins/PluginStorage";
import { initializeConnectorStorage } from "./connectors/ConnectorService";
import type { McpSaveServerRequest } from "../shared/agent-ipc";
import { ProfessionalToolRuntimeService } from "./professional-tools/ProfessionalToolRuntime";
import { TrayService } from "./TrayService";
import { applyPlatformAppIdentity, applyPlatformCommandLineSwitches, nodePlatformName } from "./platform/app";
import { applyPlatformTitleBarOverlay, applyPlatformWindowIdentity, platformWindowIconPath, platformWindowOptions } from "./platform/window-shell";
import { desktopChrome, normalizeDesktopAppearance, type AppTheme, type DesktopPalette } from "../shared/desktop-theme";
import { shouldQuitOnAllWindowsClosed, windowOpenProperties } from "./platform/lifecycle";
import { configureCrashReporting, createProcessGoneReporter, installFaultHandlers } from "./crash-reporting";
import { getRuntimeLogger } from "./runtime-logging";
import { NotificationService } from "./notification/NotificationService";
import { TodoInboxService, type CreateTodoInput, type UpdateTodoInput } from "./todo/TodoInboxService";
import { NotificationIpc, type NotificationListRequest } from "../shared/notification";
import {
  RemoteAccessIpc,
  type RemoteConfigureRequest,
} from "../shared/remote-access";
import { RemoteAccessController } from "./remote/RemoteAccessController";
import { detectCloudflared } from "./remote/CloudflaredCli";
import { cleanupRemoteUploads } from "./remote/RemoteTaskCommandService";
import {
  copyExternalIntoWorkspace,
  createWorkspacePath,
  listWorkspaceFiles,
  moveWorkspacePath,
  previewWorkspaceFile,
  previewWorkspaceFileForEditor,
  readWorkspaceFile,
  renameWorkspacePath,
  resolveWorkspaceTarget,
} from "./workspace/WorkspaceService";

/** ProjectLibre 等占用源文件时，复制一份再拖，避免 startDrag 静默失败 */
function prepareNativeDragFile(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const fd = openSync(filePath, "r");
    closeSync(fd);
    return filePath;
  } catch {
    try {
      const dest = join(tmpdir(), `mybuddy-drag-${Date.now()}-${basename(filePath)}`);
      copyFileSync(filePath, dest);
      return dest;
    } catch {
      return filePath;
    }
  }
}

const TITLE_BAR_HEIGHT = 32;
let nativePalette: DesktopPalette = "paper";

function titleBarOverlayForTheme(theme: AppTheme) {
  return {
    // Use the rendered title bar as the backdrop, including its modal scrim.
    color: "#00000000",
    symbolColor: desktopChrome(theme, nativePalette).foreground,
    height: TITLE_BAR_HEIGHT,
  };
}

// 产物预览自定义协议：privileges 必须在 app ready 前声明（standard 才能解析 host/相对路径）
protocol.registerSchemesAsPrivileged([
  {
    scheme: "mybuddy-artifact",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: "mybuddy-library",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

// Linux 上给自己的 Electron 渲染进程打开无障碍（computer_exec 才能看到应用内控件）。
// 命令行开关必须在 app ready 之前追加；其它平台 no-op。
applyPlatformCommandLineSwitches(app);

let db: AppDatabase;
let libraryService: LibraryService;
let workspaceLibraryBindingService: WorkspaceLibraryBindingService;
let workGraphService: WorkGraphService;
let libraryProtocol: LibraryProtocol | null = null;
let projectService: ProjectService;
let projectFolderRelocation: ProjectFolderRelocation;
let attentionTracker: ProjectAttentionTracker;
let cadenceEngine: ProjectCadence | undefined;
let projectEventIngestor: ProjectEventIngestor;
let projectEventPromoter: ProjectEventPromoter;
let projectDocumentImporter: ProjectDocumentImporter;
let projectContextResolver: ProjectContextResolver;
let agentService: AgentService;
let dotsDelegations: DotsDelegations | undefined;
let dotsActions: DotsActions | undefined;
const dotsDesktopPreview = new DotsDesktopPreview();
let externalAgentRuntime: ExternalAgentRuntime;
/** 对话分支（Branch in new task）服务 */
let conversationBranchService: ConversationBranchService;
/** 扩展栏终端宿主（按 taskId 保活 PTY；App 退出时 dispose） */
let terminalHost: TerminalHost | null = null;
let dotsReporting: DotsReporting | undefined;
let dotsGoogleAccounts: DotsGoogleAccounts;
let gatewayService: GatewayService;
let memoryGatewayController: MemoryGatewayController | null = null;
let externalCliMemoryBridge: ExternalCliMemoryBridge | null = null;
let remoteAccessController: RemoteAccessController | null = null;
let trayService: TrayService;
let notificationService: NotificationService;
let todoInboxService: TodoInboxService;
let notificationActivation: WindowsNotificationActivation | undefined;
const earlyNotificationArguments: string[] = [];
const pendingNotificationActivations: string[] = [];
function activateDesktopNotification(id: string): void {
  if (!pendingNotificationActivations.includes(id)) pendingNotificationActivations.push(id);
  if (pendingNotificationActivations.length > 100) pendingNotificationActivations.shift();
  showClientInterface();
  broadcastToWindows(NotificationIpc.activated, undefined);
}
function presentDesktopNotification(notice: import("../shared/notification").NotificationDto): void {
  const toastXml = notificationActivation?.toast(notice.id, notice.title, notice.body);
  trayService.showNotification({ ...notice, toastXml, onClick: () => activateDesktopNotification(notice.id) });
}

let taskLifecycle: TaskExecutionWorkspaceLifecycle;
let archivedContentDeletion: ArchivedContentDeletion;
let artifactDomainService: ReturnType<typeof createArtifactDomain>["service"];
let artifactDomain: ReturnType<typeof createArtifactDomain> | null = null;
let gadgetService: GadgetService;
let blueprintService: BlueprintService;
let quitCleanupPromise: Promise<void> | null = null;
let quitCleanupComplete = false;
let selectionPopover: SelectionPopover | null = null;
let htmlEditService: HtmlEditService | null = null;
let officeUseHost: OfficeUseHost | undefined;
let reopenSelectionComment: (() => void) | null = null;
let perfStartupReported = false;
let botManagementWindow: BrowserWindow | null = null;
let compositionReady = false;
let interfaceRequested = false;
let coreUiClient: CoreBusinessClient | undefined;
let uiReconnect: UiReconnectController | undefined;
let coreMaintenanceTask: Promise<void> | null = null;
const reclaimManager = new WebContentsReclaimManager();
const platformProxy = new PlatformCapabilityProxy();
const mainTimerRegistry = new MainTimerRegistry();
let runtimeAuditExecutablePath: string | undefined;
const residentLifecycle = new ResidentLifecycle({
  argv: process.argv, packaged: app.isPackaged, executable: process.execPath, appPath: app.getAppPath(),
  enabled: () => agentService?.getAppSettings().residentHostEnabled === true,
  supervisedCore: () => Boolean(db?.runtimeAuditReader?.supervised),
  quit: () => app.quit(), relaunch: args => app.relaunch({ args }),
  closeInterface: () => {
    browserHost.detach();
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.destroy();
  },
  diagnosticsPath: join(getMyBuddyDir(), "logs", "resident-launcher.log"),
  developmentOutput: join(__dirname, ".."),
  log: (event, data) => console.log(`[ResidentHost] ${event}`, data),
});

function showClientInterface(): void {
  if (!compositionReady) { interfaceRequested = true; return; }
  const win = botManagementWindow;
  if (!win || win.isDestroyed()) createWindow();
  else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}

// §5-7 崩溃可观测性（必须在 app ready 前装配）：
// - crashDumps 固定到 <MyBuddyDir>/crashdumps，crashReporter 只落本地、不上传；
// - 主进程运行日志落 <MyBuddyDir>/logs/main-YYYYMMDD.log（按天/大小轮转，保留 7 份）；
// - uncaughtException / unhandledRejection 记录完整栈与进程信息后交回 Node 默认处理；
// - render/child process gone 写日志 + 用户可见通知（同类事件节流，避免崩溃循环刷屏）。
const runtimeLogger = getRuntimeLogger();
configureCrashReporting({
  app,
  crashReporter,
  logger: runtimeLogger,
  productName: "MyBuddy",
  version: app.getVersion(),
  platform: nodePlatformName(),
});
installFaultHandlers({ logger: runtimeLogger });
const reportProcessGone = createProcessGoneReporter({
  logger: runtimeLogger,
  publish: (notification) => notificationService?.post(notification),
});

if (hostDataLease) {
  app.on("second-instance", (_event, argv) => {
    if (!notificationActivation) earlyNotificationArguments.push(...argv);
    if (!notificationActivation?.accept(argv) && !argv.includes(RESIDENT_HOST_ARGUMENT)) showClientInterface();
  });
}
/** Native Surface 唯一显示决策层（V3.5 Wave 4A §75）：Renderer intent → Coordinator → PreviewHost → WCV */
const surfaceCoordinator = new NativeSurfaceCoordinator();
/** Web Artifact 运行时 + 协议（V3.5 Wave 4B §17）：资源解析与协议层独立于 PreviewHost */
let artifactRuntime: WebArtifactRuntime | null = null;
let artifactProtocol: ArtifactProtocol | null = null;
/** Capture Mode 状态机（V3.5 Wave 4C §78-82）：CDP inspect → SelectionDescriptor */
let captureModeController: CaptureModeController | null = null;
/** Selection 唯一真相源（V3.5 Wave 4D §80）：active/stale/empty + stale 生命周期 */
let selectionStore: SelectionStore | null = null;
/** Prompt Context 采集（V3.5 Wave 4E §81/§82）：ACTIVE selection + Domain 内容 → 结构化 UNTRUSTED context */
let promptContextService: PromptContextService | null = null;
/** Workspace Shared Context 运行时（Phase 2B）：memories 复用 + 分层 digest 注入 prompt chain */
let workspaceSharedContextService: WorkspaceSharedContextService | null = null;
/** Legacy artifact 数据源（3B.2）：session jsonl + artifact-index.json，由 AgentService 提供 */
let artifactLegacySource: LegacyArtifactSource | null = null;
installSubagentInvocationEnv();
const mcpService = new McpConfigService();
let professionalToolService: ProfessionalToolRuntimeService;

/** 向全部窗口广播（Cockpit 任务变更即时刷新；不轮询） */
function broadcastToWindows(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

/** 业务变更 → 注意度重算（先确定性重生成 proposals 保证计数新鲜）+ 指纹去重广播；并重排时间边界 */
function notifyProjectAttention(projectId: string): void {
  try {
    projectService.generateActionProposals(projectId);
  } catch {
    /* 建议层失败不影响状态广播 */
  }
  const digest = attentionTracker?.onChange(projectId);
  if (digest) {
    broadcastToWindows(DbIpc.projectAttentionChanged, digest);
    if (digest.blockerCount > 0 || digest.atRiskCount > 0 || digest.needsConfirmation > 0) {
      const projectName = projectService?.get(projectId)?.name ?? "项目";
      const detail = [
        digest.blockerCount > 0 ? `${digest.blockerCount} 个阻塞` : "",
        digest.atRiskCount > 0 ? `${digest.atRiskCount} 个风险` : "",
        digest.needsConfirmation > 0 ? `${digest.needsConfirmation} 项待确认` : "",
      ].filter(Boolean).join(" · ");
      notificationService?.post({
        type: "project.attention",
        level: digest.blockerCount > 0 ? "error" : "warning",
        title: "项目需要关注",
        body: `${projectName}${detail ? ` · ${detail}` : ""}`,
        sourceType: "project",
        sourceId: projectId,
        projectId,
        dedupeKey: `project:${projectId}:attention:${digest.fingerprint}`,
      });
    }
  }
  void cadenceEngine?.scheduleAsync(projectId);
}

/** 刷新/崩溃恢复前收起原生叠加层，避免 WebContentsView 盖住刚重载的空白页 */
async function launchSupervisedPiNodeHost(): Promise<void> {
  if (!runtimeAuditExecutablePath || !db?.databasePath) return;
  const dataDir = getMyBuddyDir();
  const dbFile = db.databasePath;
  try {
    const scriptPath = await ensurePiNodeHostScript(app.getAppPath());
    const versions = assertExpectedPiVersion(app.getAppPath());
    const client = coreUiClient && !coreUiClient.isClosed ? coreUiClient : db.runtimeAuditReader;
    await client?.piHost({
      action: "launch",
      executable: process.execPath,
      scriptPath,
      dataDirectory: dataDir,
      dbPath: dbFile,
      storageRoot: join(dataDir, "durable-bots"),
      piVersion: versions.actual,
      expectedPiVersion: versions.expected,
      runtimeAuditExecutable: runtimeAuditExecutablePath,
      autoRestart: true,
      extraEnv: {
        MYBUDDY_APP_PATH: app.getAppPath(),
        MYBUDDY_APP_VERSION: app.getVersion(),
        MYBUDDY_IS_PACKAGED: app.isPackaged ? "1" : "0",
      },
    });
  } catch (error) {
    console.warn("[PiNodeHost] 启动隔离 Pi Node Host 失败:", error instanceof Error ? error.message : String(error));
  }
}

async function activateCoreSchedulers(client: CoreBusinessClient, reason: string): Promise<void> {
  const settings = agentService.getAppSettings();
  await client.assistantLifecycle("activate", {
    residentEnabled: settings.residentHostEnabled === true,
    autostartEnabled: settings.autostartEnabled === true,
    reason,
  });
  await client.cronScheduler({ action: "start" }).catch(() => undefined);
  await client.dotsScheduler({
    action: "start",
    paused: settings.dotsSettings?.followupMode === "paused",
  }).catch(() => undefined);
  await client.maintenanceScheduler({ action: "start" }).catch(() => undefined);
}

function runCoreMaintenance(label: string, task: () => Promise<void>): void {
  if (coreMaintenanceTask) return;
  coreMaintenanceTask = (async () => {
    trayService?.refreshMenu();
    try {
      await task();
      trayService?.showNotification({ title: "MyBuddy 后台服务", body: `${label}完成` });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[Tray] ${label}失败:`, error);
      trayService?.showNotification({ title: "MyBuddy 后台服务", body: `${label}失败：${detail}` });
    } finally {
      coreMaintenanceTask = null;
      trayService?.refreshMenu();
    }
  })();
}

function createTrayCoreControls() {
  return {
    statusLabel: () => {
      if (coreMaintenanceTask) return "状态：正在重启后台服务…";
      const state = uiReconnect?.getState();
      if (!state) return "核心服务：未启用";
      return state.connected ? "核心服务：运行中" : "核心服务：已断开 / 重连中";
    },
    isBusy: () => Boolean(coreMaintenanceTask),
    onRestartPiHost: () => {
      runCoreMaintenance("重启 Agent 引擎", async () => {
        const client = coreUiClient && !coreUiClient.isClosed ? coreUiClient : db?.runtimeAuditReader;
        await client?.piHost({ action: "stop", reason: "tray_restart_pi_host" }).catch(() => undefined);
        await launchSupervisedPiNodeHost();
      });
    },
    onRestartCore: () => {
      runCoreMaintenance("重启全部后台服务", async () => {
        if (!runtimeAuditExecutablePath || !db?.databasePath || db.databasePath === ":memory:") {
          throw new Error("当前未运行在 Rust Core 模式");
        }
        const activeClient = coreUiClient && !coreUiClient.isClosed ? coreUiClient : undefined;
        if (activeClient) {
          await activeClient.cronScheduler({ action: "stop" }).catch(() => undefined);
          await activeClient.dotsScheduler({ action: "stop" }).catch(() => undefined);
          await activeClient.gatewayScheduler({ action: "stop" }).catch(() => undefined);
          await activeClient.maintenanceScheduler({ action: "stop" }).catch(() => undefined);
          await activeClient.piHost({ action: "stop", reason: "tray_restart_core" }).catch(() => undefined);
          await activeClient.assistantLifecycle("stop", { reason: "tray_restart_core" }).catch(() => undefined);
        }
        await uiReconnect?.closeUiSession().catch(() => undefined);
        coreUiClient = undefined;
        await shutdownCoreWorker(getMyBuddyDir(), db.databasePath).catch(() => undefined);
        await uiReconnect?.openUiSession();
        const freshClient = uiReconnect?.getClient();
        if (!freshClient) throw new Error("Rust Core 重新连接失败");
        coreUiClient = freshClient;
        platformProxy.attachCoreClient(freshClient, { platformGeneration: `main-${process.pid}` });
        await launchSupervisedPiNodeHost();
        await activateCoreSchedulers(freshClient, "tray_restart_core");
        broadcastToWindows(DbIpc.projectTaskChanged, { resynced: true });
      });
    },
  };
}

function hideNativeOverlays(): void {
  try {
    browserHost.hide();
  } catch {
    /* 宿主未挂载时忽略 */
  }
  try {
    surfaceCoordinator.close(SURFACE_MAIN);
  } catch {
    /* 协调层未就绪时忽略 */
  }
}

function applyNativeChrome(): void {
  const win = botManagementWindow;
  if (!win || win.isDestroyed()) return;
  const theme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
  win.setBackgroundColor(desktopChrome(theme, nativePalette).background);
  applyPlatformTitleBarOverlay(win, { titleBar: titleBarOverlayForTheme(theme) });
}

function createWindow(): void {
  const preferences = agentService?.getAppSettings();
  const appearance = preferences?.desktopAppearance ?? normalizeDesktopAppearance({ mode: preferences?.theme });
  nativePalette = appearance.palette;
  nativeTheme.themeSource = appearance.mode;
  const initialTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
  // 平台差异集中在 src/main/platform/window-shell.ts：图标格式 / titleBarOverlay / 任务栏身份。
  const shellOptions = {
    windowsIconPath: appIconPath,
    linuxIconPath: appPngPath,
    titleBar: titleBarOverlayForTheme(initialTheme),
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
  };
  const windowIconPath = platformWindowIconPath(shellOptions);
  const appIcon = nativeImage.createFromPath(windowIconPath);
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "MyBuddy",
    icon: appIcon.isEmpty() ? undefined : appIcon,
    backgroundColor: desktopChrome(initialTheme, nativePalette).background,
    autoHideMenuBar: true,
    // The A1 baseline needs a visible window: a hidden page never paints, so its "interactive"
    // mark would measure throttling instead of first paint.
    show: process.env.MYBUDDY_PERF_STARTUP !== "1",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: false,
      // Measurement keeps the window hidden; without this a hidden window throttles the very
      // frames the startup marks rely on.
      ...(startupMarkEnabled() ? { backgroundThrottling: false } : {}),
    },
    ...platformWindowOptions(shellOptions),
  });

  botManagementWindow = win;
  startupMark("windowCreated");
  platformProxy.setUiOnline(true);
  platformProxy.setBrowserAvailable(true);
  if (uiReconnect) void uiReconnect.openUiSession().catch(() => undefined);
  win.once("closed", () => {
    if (botManagementWindow === win) {
      botManagementWindow = null;
      platformProxy.setUiOnline(false);
      platformProxy.setBrowserAvailable(false);
      void uiReconnect?.closeUiSession().catch(() => undefined);
    }
  });
  setUiAutomationMainWindow(win);
  applyPlatformWindowIdentity(win, shellOptions);

  runtimeProbeService.attach("app", win.webContents);

  const openSidebar = (url: string): void => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(BrowserIpc.openRequest, { url });
    }
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    const openSafeLocalDocument = (fileUrl: string): void => {
      try {
        const target = fileURLToPath(fileUrl);
        const safeExtensions = new Set([
          ".html", ".htm", ".pdf", ".md", ".txt", ".csv", ".json",
          ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".svg",
          ".docx", ".xlsx", ".pptx",
        ]);
        const extension = extname(target).toLowerCase();
        if (!safeExtensions.has(extension) || !existsSync(target)) return;
        if (extension === ".html" || extension === ".htm") openSidebar(pathToFileURL(target).href);
        else void shell.openPath(target);
      } catch (error) {
        console.warn("[WindowOpen] 无法打开本地文档链接", error);
      }
    };

    // Gadget iframe 中 Chromium 会阻止 http 页面直接打开 file://。
    // Runtime 会把显式 file 链接转成这个仅用于 window.open 的哨兵 URL；Main 再安全落到 shell.openPath。
    try {
      const parsed = new URL(url);
      if (parsed.hostname === "mybuddy-open.local" && parsed.pathname === "/open-file") {
        const target = parsed.searchParams.get("target");
        if (target && /^file:/i.test(target)) openSafeLocalDocument(target);
        return { action: "deny" };
      }
    } catch { /* non-standard URL; handled below */ }

    if (/^https?:\/\//i.test(url)) {
      openSidebar(url);
      return { action: "deny" };
    }
    if (/^file:/i.test(url)) openSafeLocalDocument(url);
    return { action: "deny" };
  });

  // 终端（xterm）：应用菜单 role 加速键（Ctrl+C/V/X/A/Z、Ctrl+R）会在浏览器进程
  // 优先消费按键，xterm 收不到 keydown → Ctrl+C(SIGINT)/PSReadLine 快捷键失效。
  // 关闭菜单快捷键抢占（菜单仍可鼠标使用）；F12 DevTools 用 before-input-event 补回。
  win.webContents.setIgnoreMenuShortcuts(true);
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type === "keyDown" && input.key === "F12") {
      event.preventDefault();
      win.webContents.toggleDevTools();
    }
  });

  // 长时间运行后渲染进程可能因 OOM / GPU 复位 / 休眠被杀，窗口会留下主题底色白屏。
  // 菜单快捷键已关闭（终端抢键），用户无法 Ctrl+R；此处自动重载，并限次防止崩溃循环。
  let rendererCrashReloads = 0;

  win.webContents.on("did-finish-load", () => {
    rendererCrashReloads = 0;
    startupMark("rendererLoaded");
    win.webContents.send("theme:request");
    if (process.env.MYBUDDY_PERF_STARTUP === "1" && !perfStartupReported) {
      perfStartupReported = true;
      const payload = JSON.stringify({ processToRendererLoadedMs: process.uptime() * 1000 });
      process.stdout.write(`MYBUDDY_PERF_STARTUP:${payload}\n`, () => app.exit(0));
    }
  });

  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return; // ERR_ABORTED
    console.error("[renderer] did-fail-load", { errorCode, errorDescription, validatedURL });
    runtimeLogger.error("renderer", `did-fail-load code=${errorCode} ${errorDescription} url=${validatedURL}`);
  });

  win.webContents.on("render-process-gone", (_event, details) => {
    console.error("[renderer] render-process-gone", details);
    if (details.reason === "clean-exit") return;
    // 退出/重启流程里 renderer 会被一起结束：只记日志，不重载、不发用户通知（避免每次 stop 弹窗）。
    if (quitCleanupPromise || quitCleanupComplete) {
      runtimeLogger.warn("renderer", `render-process-gone during shutdown：reason=${details.reason} exitCode=${details.exitCode}`);
      return;
    }
    reportProcessGone("renderer", details);
    if (win.isDestroyed()) return;
    if (rendererCrashReloads >= 3) {
      console.error("[renderer] 连续崩溃，停止自动刷新。请用托盘右键「刷新」或重启应用。");
      runtimeLogger.error("renderer", `连续崩溃（已自动重载 ${rendererCrashReloads} 次），停止自动刷新：reason=${details.reason}`);
      return;
    }
    rendererCrashReloads += 1;
    hideNativeOverlays();
    setTimeout(() => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.reload();
      }
    }, 300);
  });

  win.on("show", () => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    if (win.webContents.isCrashed()) {
      hideNativeOverlays();
      win.webContents.reload();
      return;
    }
    // 托盘隐藏很久后再显示：Windows 合成器有时丢 backing store，先强制重绘
    win.webContents.invalidate();
  });

  // 扩展栏浏览器宿主（手动浏览 / 抓取 / Penpot·Draw.io openInApp）
  browserHost.setReclaimManager(reclaimManager);
  browserHost.attach(win);
  browserHost.onTabsChanged = (state) => {
    if (!win.isDestroyed()) win.webContents.send(BrowserIpc.tabsChanged, state);
  };
  browserHost.onUrlChanged = (url) => {
    if (!win.isDestroyed()) win.webContents.send(BrowserIpc.urlChanged, url);
  };
  const offRuntimeConsoleEvent = runtimeProbeService.onEvent((event) => {
    const entry = toBrowserConsoleEntry(event);
    if (!entry || win.isDestroyed() || (event.target !== "browser" && event.target !== "artifact")) return;
    win.webContents.send(RuntimeConsoleIpc.event, { target: event.target, entry });
  });
  win.once("closed", offRuntimeConsoleEvent);

  // HTML 产物预览宿主：WebContentsView 叠加 + mybuddy-artifact 协议
  // Wave 4A：宿主挂载后注入 Coordinator（唯一能碰 WCV 显示状态的入口）
  artifactPreviewHost.attach(win, openSidebar, reclaimManager);
  surfaceCoordinator.setHost(artifactPreviewHost);

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  // 系统托盘：关闭窗口 → 最小化到后台（重建窗口时先释放旧托盘）
  trayService?.dispose();
  trayService = new TrayService();
  trayService.initialize(win, { onBeforeReload: hideNativeOverlays, onShow: showClientInterface,
    onExitInterface: () => residentLifecycle.exitInterface(), onStopAssistant: () => residentLifecycle.stop(),
    residentEnabled: () => residentLifecycle.resident || agentService.getAppSettings().residentHostEnabled === true,
    coreControls: createTrayCoreControls() });
  trayService.setCloseToTray(agentService.getAppSettings().closeToTray !== false);
  notificationService?.setDesktopDelivery(
    presentDesktopNotification,
    () => win.isVisible() && win.isFocused(),
  );
}

function registerIpc(memoryKernel: MemoryService): void {
  registerFileDialogIpc();
  if (!db.runtimeAuditReader) throw new Error("任务看板需要 Rust Core");
  const taskBoard = new TaskBoardRepository({ core: db.runtimeAuditReader });
  const dots = new DotsDelegations(db.fixtureConnection, (id, operation) => agentService.dotsSubmission(id, operation),
    () => broadcastToWindows(DotsIpc.changed, null),
    () => resolveDotsPreferences(agentService.getAppSettings().dotsSettings).summaryIntervalSeconds * 1_000,
    db.runtimeAuditReader);
  dots.setCoreReconcileEnabled(!db.coreIdentity);
  dotsDelegations = dots;
  dotsActions = new DotsActions(db, agentService, {
    link: (...args) => dots.link(...args), list: () => dots.listAsync(),
    observeTool: event => dots.observeTool(event),
    observeProgress: (...args) => dots.observeProgress(...args),
    rememberOrigin: (source, origin) => dots.rememberOrigin(source, origin),
    changed: () => { dots.refresh(); broadcastToWindows(DotsIpc.changed, null); },
    failed: (...args) => dots.failed(...args),
    preferences: () => resolveDotsPreferences(agentService.getAppSettings().dotsSettings),
    fileNotice: event => notificationService.publishPersisted({
      type:"reminder.due", level:"info", title:"Dots 文件订阅",
      body:`${event.file} 已变化。你可以让 Dots 继续处理。`,
      sourceType:"task", sourceId:event.taskId, taskId:DOTS_TASK_ID,
      dedupeKey:`dots-watch:${event.id}:${event.revision}`,
    }),
    progressNotice: event => notificationService.post({
      type:"reminder.due", level:"info", title:"Dots 事项进展", body:event.text,
      sourceType:"task", sourceId:event.taskId, taskId:DOTS_TASK_ID,
      dedupeKey:`dots-checkpoint:${event.operationId}`,
    }),
    // 委派在建任务之后才失败：卡片和通知都要能直接看到原因，而不是只少了一条任务。
    failedTask: event => notificationService.post({
      type:"task.failed", level:"error", title:"任务派发失败",
      body:`${event.title} · ${event.reason}`,
      sourceType:"task", sourceId:event.taskId, taskId:event.taskId,
      dedupeKey:`task:${event.taskId}:dispatch-failed`,
    }),
  }, taskBoard);
  const actions = dotsActions;
  const activity = new DotsActivity(db.fixtureConnection, id => !db.coreIdentity && actions.allowsResult(id) && !db.isTaskEffectiveArchived(id)
    && db.getTaskExecutionWorkspaceState(id)?.state !== "trashed", id => dots.taskLiveOutput(id), db.runtimeAuditReader);
  let remoteDotsReportDraft: import("../shared/dots").DotsLiveReport | null = null;
  const reporting = new DotsReporting(db.fixtureConnection, () => agentService.isTaskBusy(DOTS_TASK_ID),
    (prompt, signal, onText) => agentService.generateDotsReport(prompt, signal, onText),
    (reply, current, eventKey) => agentService.appendDotsReply(reply, current, eventKey),
    draft => broadcastToWindows(DotsIpc.reportChanged, draft),
    db.runtimeAuditReader);
  dotsReporting = reporting;
  agentService.setDotsForeground(() => reporting.beginForeground());
  agentService.setDotsActions(dotsActions);
  agentService.setDotsDesktopPreview(dotsDesktopPreview);
  agentService.setDotsHostEventListener(event => {
    if (event.kind === "dots_changed") {
      broadcastToWindows(DotsIpc.changed, null);
    } else if (event.kind === "dots_live_output") {
      dots.setExternalLiveOutput(event.operationId, event.output);
    } else if (event.kind === "dots_report_draft") {
      remoteDotsReportDraft = event.draft;
      broadcastToWindows(DotsIpc.reportChanged, event.draft);
    }
  });
  ipcMain.handle(DotsIpc.open, () => agentService.openDots());
  ipcMain.handle(DotsIpc.newConversation, () => agentService.newDotsConversation());
  ipcMain.handle(DotsIpc.list, (_event, sourceIds?: string[]) => {
    const core = db.runtimeAuditReader;
    if (!core?.supervised) throw new Error("Dots 委派列表需要 Rust Core");
    return core.readDotsDelegations(sourceIds, resolveDotsPreferences(agentService.getAppSettings().dotsSettings).spaceIds);
  });
  ipcMain.handle(DotsIpc.activity, () => activity.readList(resolveDotsPreferences(agentService.getAppSettings().dotsSettings).spaceIds));
  ipcMain.handle(DotsIpc.report, () => remoteDotsReportDraft ?? reporting.snapshot());
  ipcMain.handle(DotsIpc.taskDelivery, async (_event, taskId: string) => {
    const core = db.runtimeAuditReader;
    if (!core?.supervised) throw new Error("Dots 交付状态需要 Rust Core");
    return await core.readLatestDotsReply(taskId, resolveDotsPreferences(agentService.getAppSettings().dotsSettings).spaceIds);
  });
  ipcMain.handle(DotsIpc.getPromptSegments, () => agentService.getDotsPromptSegments());
  agentService.onPatch(patch => dots.onPatch(patch));
  agentService.onPatch(patch => taskBoard.patch(patch));
  ipcMain.handle(DbIpc.taskBoardPage, (_e, query) => taskBoard.page(query));
  ipcMain.handle(DbIpc.taskBoardAction, (_e, id, action) => taskBoard.action(id, action));
  const requireMaterialRetrievalWindow = (event: Electron.IpcMainInvokeEvent): void => {
    const url = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href;
    if (!isMainAppWindowRequest(event, botManagementWindow, url)) {
      throw new Error("仅 MyBuddy 主界面可以深搜、回读证据或更改资料检索设置");
    }
  };
  ipcMain.handle(SpeechIpc.cancel, (event, request: import("../shared/speech-stream").SpeechCancelRequest) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) return false;
    return agentService.builtinCapabilities.speechStreams.cancel(request);
  });
  ipcMain.handle(NotificationIpc.activate, (event, id: string) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href) || typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return;
    activateDesktopNotification(id);
  });
  ipcMain.handle(NotificationIpc.consumeActivation, async (event) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) return null;
    const notificationId = pendingNotificationActivations[0];
    if (!notificationId) return null;
    const target = await notificationService.readActivation(notificationId);
    return pendingNotificationActivations[0] === notificationId ? { notificationId, target } : null;
  });
  ipcMain.handle(NotificationIpc.acknowledgeActivation, (event, id: string) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) return;
    if (pendingNotificationActivations[0] === id) pendingNotificationActivations.shift();
  });

  ipcMain.handle(NotificationIpc.list, (_event, request?: NotificationListRequest) => notificationService.readList(request));
  ipcMain.handle(NotificationIpc.unreadCount, () => notificationService.readUnreadCount());
  ipcMain.handle(NotificationIpc.markRead, (_event, id: string) => notificationService.writeMarkRead(id));
  ipcMain.handle(NotificationIpc.markAllRead, () => notificationService.writeMarkAllRead());
  ipcMain.handle(NotificationIpc.dismiss, (_event, id: string) => notificationService.writeDismiss(id));
  ipcMain.handle(NotificationIpc.dismissAll, () => notificationService.writeDismissAll());

  const notifyTodosChanged = (): void => broadcastToWindows(DotsTodoIpc.changed, { at: Date.now() });
  ipcMain.handle(DotsTodoIpc.list, (_event, request?: DotsTodoListRequest) => todoInboxService.listAsync(request ?? {}));
  ipcMain.handle(DotsTodoIpc.count, () => todoInboxService.countAsync());
  ipcMain.handle(DotsTodoIpc.create, async (_event, input: CreateTodoInput) => {
    const todo = await todoInboxService.createAsync(input);
    notifyTodosChanged();
    return todo;
  });
  ipcMain.handle(DotsTodoIpc.update, async (_event, input: UpdateTodoInput) => {
    const status = await todoInboxService.updateAsync(input);
    if (status === "saved") notifyTodosChanged();
    return status;
  });
  ipcMain.handle(DotsTodoIpc.setStatus, async (_event, id: string, status: DotsTodoStatus, expectedUpdatedAt?: number) => {
    const result = await todoInboxService.setStatusAsync(id, status, expectedUpdatedAt);
    if (result === "saved") notifyTodosChanged();
    return result;
  });
  ipcMain.handle(DotsTodoIpc.markRead, async (_event, id: string) => {
    const result = await todoInboxService.markReadAsync(id);
    if (result === "saved") notifyTodosChanged();
    return result;
  });
  ipcMain.handle(DotsTodoIpc.snooze, async (_event, id: string, until: number) => {
    const result = await todoInboxService.snoozeAsync(id, until);
    if (result === "saved") notifyTodosChanged();
    return result;
  });
  ipcMain.handle(DotsTodoIpc.readSettings, () => todoInboxService.readSettings());
  ipcMain.handle(DotsTodoIpc.writeSettings, (_event, next: Partial<DotsTodoSettings>) => todoInboxService.writeSettings(next));
  ipcMain.handle(RemoteAccessIpc.status, () => remoteAccessController?.status());
  ipcMain.handle(RemoteAccessIpc.configure, (_event, request: RemoteConfigureRequest) => {
    if (!remoteAccessController) throw new Error("Remote Access 未初始化");
    return remoteAccessController.configure(request);
  });
  ipcMain.handle(RemoteAccessIpc.listDevices, () => remoteAccessController?.listDevices() ?? []);
  ipcMain.handle(RemoteAccessIpc.revokeDevice, (_event, id: string) => remoteAccessController?.revokeDevice(id) ?? false);
  ipcMain.handle(RemoteAccessIpc.createPairingSession, () => {
    if (!remoteAccessController) throw new Error("Remote Access 未初始化");
    return remoteAccessController.createPairingSession();
  });
  ipcMain.handle(RemoteAccessIpc.cancelPairingSession, (_event, id: string) => remoteAccessController?.cancelPairingSession(id));
  ipcMain.handle(RemoteAccessIpc.openPairWindow, () => {
    if (!remoteAccessController) throw new Error("Remote Access 未初始化");
    return remoteAccessController.openPairWindow();
  });
  ipcMain.handle(RemoteAccessIpc.closePairWindow, () => remoteAccessController?.closePairWindow());
  ipcMain.handle(RemoteAccessIpc.pairWindowState, () => remoteAccessController?.pairWindowState() ?? null);
  // 只读探测本机 cloudflared CLI（不启动隧道、不改配置）；结果用于设置页提示
  ipcMain.handle(RemoteAccessIpc.detectCloudflared, () => detectCloudflared());

  // 窗口创建前先挂上 subagent 通道，避免概览一启动 invoke 打出 No handler registered
  registerSubagentIpcHost(ipcMain);

  // Gadget / Blueprint：Renderer 只表达业务意图；组合与进程生命周期全部留在 Main。
  ipcMain.handle(GadgetIpc.create, (_event, request: GadgetCreateRequest) => gadgetService.createAsync({
    name: request.name,
    description: request.description,
    scope: request.scope,
    type: request.type,
    entry: request.entry,
    files: request.files,
    defaultConfig: request.defaultConfig,
    backend: request.backend,
    metadata: request.metadata,
    // createdByTaskId / blueprintId are Main-owned provenance and are never accepted from Renderer IPC.
  }));
  ipcMain.handle(GadgetIpc.list, (_event, request?: GadgetListRequest) => gadgetService.readList(request));
  ipcMain.handle(GadgetIpc.get, (_event, id: string) => gadgetService.read(id));
  ipcMain.handle(GadgetIpc.update, (_event, request: GadgetUpdateRequest) => gadgetService.updateAsync(request));
  ipcMain.handle(GadgetIpc.readSource, (_event, id: string) => gadgetService.readSourceAsync(id));
  ipcMain.handle(GadgetIpc.updateSource, (_event, request: GadgetSourceUpdateRequest) => gadgetService.updateSourceAsync(request));
  ipcMain.handle(GadgetIpc.copyScope, (_event, request: GadgetCopyScopeRequest) => gadgetService.copyScopeAsync(request.gadgetId, request.scope));
  ipcMain.handle(GadgetIpc.moveScope, (_event, request: GadgetMoveScopeRequest) => gadgetService.moveScopeAsync(request.gadgetId, request.scope));
  ipcMain.handle(GadgetIpc.start, (_event, id: string) => gadgetService.start(id));
  ipcMain.handle(GadgetIpc.health, (_event, id: string) => gadgetService.health(id));
  ipcMain.handle(GadgetIpc.stop, (_event, id: string) => gadgetService.stop(id));
  ipcMain.handle(GadgetIpc.restart, (_event, id: string) => gadgetService.restart(id));
  ipcMain.handle(GadgetIpc.delete, async (_event, id: string) => { await gadgetService.delete(id); return { ok: true as const }; });
  ipcMain.handle(GadgetIpc.convertFromArtifact, (_event, request: GadgetConvertFromArtifactRequest) => gadgetService.convertFromArtifact(request));
  ipcMain.handle(GadgetIpc.exportArtifact, (_event, request: GadgetExportArtifactRequest) => gadgetService.exportArtifact(request));
  ipcMain.handle(GadgetIpc.saveToTaskDirectory, (_event, request: GadgetSaveToTaskDirectoryRequest) => gadgetService.saveToTaskDirectoryAsync(request));
  ipcMain.handle(GadgetIpc.saveAsBlueprint, async (_event, request: GadgetSaveAsBlueprintRequest) => {
    const blueprint = await blueprintService.captureGadget(request.gadgetId, request);
    return { blueprintId: blueprint.id };
  });

  ipcMain.handle(BlueprintIpc.create, (_event, request: BlueprintCreateRequest) => blueprintService.create(request));
  ipcMain.handle(BlueprintIpc.list, () => blueprintService.readList());
  ipcMain.handle(BlueprintIpc.get, (_event, id: string) => blueprintService.get(id));
  ipcMain.handle(BlueprintIpc.update, (_event, request: BlueprintUpdateRequest) => blueprintService.update(request));
  ipcMain.handle(BlueprintIpc.resolve, (_event, id: string, registries?: TemplateCapabilityRegistries) => blueprintService.resolve(id, registries));
  ipcMain.handle(BlueprintIpc.plan, (_event, id: string, registries?: TemplateCapabilityRegistries) => blueprintService.plan(id, registries));
  ipcMain.handle(BlueprintIpc.capture, (_event, request: BlueprintCaptureRequest) =>
    blueprintService.captureDefinition(request.workspaceId, request.options, request.confirmedDefinition));
  ipcMain.handle(BlueprintIpc.previewCapture, (_event, request: BlueprintCaptureRequest) => blueprintService.previewCaptureDefinition(request.workspaceId, request.options));
  ipcMain.handle(BlueprintIpc.instantiate, (_event, request: BlueprintInstantiateRequest) => blueprintService.instantiate(request));
  ipcMain.handle(BlueprintIpc.delete, async (_event, id: string) => { await blueprintService.delete(id); return { ok: true as const }; });

  nativeTheme.on("updated", applyNativeChrome);
  ipcMain.on("theme:set", (_event, mode: unknown, palette: unknown) => {
    if (mode !== "light" && mode !== "dark" && mode !== "system") return;
    nativePalette = normalizeDesktopAppearance({ palette }).palette;
    if (nativeTheme.themeSource !== mode) nativeTheme.themeSource = mode;
    applyNativeChrome();
  });

  /**
   * 渲染进程 dragstart → 原生拖出文件到资源管理器/其它应用。
   * 须在 dragstart 同步调用；files 覆盖 file。
   */
  ipcMain.on("shell:startNativeDrag", (event, payload: unknown) => {
    const raw = Array.isArray(payload)
      ? payload
      : typeof payload === "string"
        ? [payload]
        : payload &&
            typeof payload === "object" &&
            Array.isArray((payload as { files?: unknown }).files)
          ? (payload as { files: unknown[] }).files
          : [];
    const files = raw
      .map((p) => (typeof p === "string" ? p.trim() : ""))
      .filter((p) => p.length > 0)
      .map((p) => prepareNativeDragFile(p))
      .filter((p): p is string => Boolean(p));
    if (!files.length) return;
    try {
      let icon = nativeImage.createFromPath(String(trayPngPath));
      if (icon.isEmpty()) {
        icon = nativeImage.createFromPath(String(appIconPath));
      }
      if (!icon.isEmpty()) {
        const size = icon.getSize();
        if (size.width > 48 || size.height > 48) {
          icon = icon.resize({ width: 32, height: 32 });
        }
      }
      // Windows 允许空 icon；macOS 要求非空 — 兜底 1×1 透明图
      if (icon.isEmpty()) {
        icon = nativeImage.createEmpty();
      }
      event.sender.startDrag({
        file: files[0]!,
        files,
        icon,
      });
    } catch (err) {
      console.warn("[shell:startNativeDrag] failed", err);
    }
  });

  ipcMain.handle("workspace:pickLocalFile", async (_event, editorPreview?: boolean) => {
    const win = BrowserWindow.getFocusedWindow();
    const result = await showOpenFileDialog(win, {
      properties: ["openFile"],
      filters: [
        { name: "文档与代码", extensions: ["md", "txt", "json", "py", "html", "htm", "css", "js", "ts", "tsx", "docx", "xlsx", "xls", "pptx", "pdf"] },
        { name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const filePath = result.filePaths[0];
    return editorPreview === true ? previewWorkspaceFileForEditor(filePath) : previewWorkspaceFile(filePath);
  });

  /**
   * 剪贴板/拖入无磁盘 path 的文件（常见：截图 blob）落盘到 ~/.mybuddy/uploads，
   * 返回真实路径供附件芯片与 agent:prompt 使用。
   */
  ipcMain.handle(
    "workspace:saveTempFile",
    async (
      _e,
      payload: { name?: string; base64?: string; mimeType?: string } | null,
    ): Promise<{ name: string; path: string } | null> => {
      const base64 = typeof payload?.base64 === "string" ? payload.base64.trim() : "";
      if (!base64) return null;
      // 去掉 data URL 前缀（若渲染端误传整段）
      const raw = base64.includes(",") ? (base64.split(",").pop() ?? "") : base64;
      if (!raw) return null;

      let buffer: Buffer;
      try {
        buffer = Buffer.from(raw, "base64");
      } catch {
        return null;
      }
      if (!buffer.length) return null;
      // 防误传超大 payload（约 25MB）
      if (buffer.length > 25 * 1024 * 1024) return null;

      const mime = (payload?.mimeType ?? "").toLowerCase();
      const originalName = (payload?.name ?? "").trim() || "paste.bin";
      const extFromName = extname(originalName);
      const extFromMime =
        mime === "image/png"
          ? ".png"
          : mime === "image/jpeg" || mime === "image/jpg"
            ? ".jpg"
            : mime === "image/gif"
              ? ".gif"
              : mime === "image/webp"
                ? ".webp"
                : mime === "image/bmp"
                  ? ".bmp"
                  : "";
      const ext = extFromName || extFromMime || ".bin";
      const base =
        basename(originalName, extFromName)
          .replace(/[^\w.\u4e00-\u9fff-]+/g, "_")
          .slice(0, 48) || "paste";
      const fileName = `${Date.now()}-${randomUUID().slice(0, 8)}-${base}${ext}`;
      const filePath = join(getUploadsDir(), fileName);
      writeFileSync(filePath, buffer);
      return { name: `${base}${ext}`, path: filePath };
    },
  );

  ipcMain.handle("workspace:pickLocalFolder", async () => {
    const win = BrowserWindow.getFocusedWindow();
    const properties = windowOpenProperties();

    const result = await showOpenFileDialog(win, {
      properties,
      title: "打开本地文件夹",
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const folderPath = result.filePaths[0];
    return { path: folderPath, name: basename(folderPath) };
  });

  ipcMain.handle("workspace:pickZipFile", async () => {
    const win = BrowserWindow.getFocusedWindow();
    const result = await showOpenFileDialog(win, {
      properties: ["openFile"],
      title: "选择 ZIP 包",
      filters: [
        { name: "ZIP 包", extensions: ["zip"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return { path: result.filePaths[0] };
  });

  ipcMain.handle("workspace:pathExists", (_event, folderPath?: string) => {
    if (!folderPath) return false;
    try {
      return existsSync(folderPath) && statSync(folderPath).isDirectory();
    } catch {
      return false;
    }
  });

  ipcMain.handle("workspace:openFolder", async (_event, folderPath?: string) => {
    const target =
      folderPath && folderPath.length > 0
        ? folderPath
        : join(app.getPath("home"), "Desktop", "mybuddy");
    const err = await shell.openPath(target);
    if (err) throw new Error(err);
  });

  ipcMain.handle("workspace:showInFolder", (_event, filePath: string) => {
    shell.showItemInFolder(filePath);
  });

  const messageHtml = new BotMessageHtmlService(getMyBuddyDir(), request => agentService.botMessageForHtmlExport(request));
  ipcMain.handle(SavedArtifactIpc.saveMessageHtml, (event, request) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) throw new Error('仅应用主界面可以保存消息 HTML');
    return messageHtml.save(request);
  });
  const savedArtifactActions = new SavedArtifactActions({
    storageRoot: getMyBuddyDir(),
    exportRoot: join(app.getPath("temp"), "mybuddy-saved-exports"),
    openPath: path => shell.openPath(path),
    chooseDestination: async name => {
      const win = BrowserWindow.getFocusedWindow();
      const options = { title: "保存成果副本", defaultPath: name };
      const result = await showSaveFileDialog(win, options);
      return result.canceled ? undefined : result.filePath;
    },
  });
  ipcMain.handle(SavedArtifactIpc.openSystem, (event, request) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) throw new Error("仅应用主界面可以打开保存版本");
    return savedArtifactActions.openSystem(request);
  });
  const chooseOfficeCopy = (owner: BrowserWindow) => async (name: string) => {
    const title = /\.drawio$/i.test(name) ? "保存 Draw.io 图纸副本" : "保存 Office 编辑副本";
    const result = await showSaveFileDialog(owner, { title, defaultPath: name });
    return result.canceled ? undefined : result.filePath;
  };
  const officeUse = officeUseHost = new OfficeUseHost({
    drafts: join(getMyBuddyDir(), "office-drafts"),
    target: (request, owner) => resolveOfficeTarget(request, {
      artifacts: artifactDomainService, library: libraryService, saved: savedArtifactActions, storageRoot: getMyBuddyDir(),
      choose: chooseOfficeCopy(owner),
    }),
    saveAs: (bytes,target,owner) => saveOfficeAs(bytes,target,{ storageRoot:getMyBuddyDir(),choose:chooseOfficeCopy(owner) }, target.check),
    propose: (modelId, selection, instruction, signal) => agentService.proposeOfficeEdit(modelId, selection, instruction, signal),
  });
  agentService.builtinCapabilities.registerLocalCheck("office-use", () => officeUse.checkAssets());
  agentService.builtinCapabilities.registerLocalCheck("cad-use", checkCadUse);
  agentService.builtinCapabilities.registerLocalCheck("drawio-use", () => officeUse.drawio.check());
  const officeSender = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) =>
    isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href);
  ipcMain.handle(CadCraftIpc.open, async (event, source: CadCraftSource) => {
    const owner = botManagementWindow;
    if (!officeSender(event) || !owner) throw new Error("请从 MyBuddy 主窗口打开 CAD 图纸");
    const file = await resolveCadCraftFile(source, {
      artifacts: artifactDomainService,
      saved: savedArtifactActions,
      storageRoot: getMyBuddyDir(),
      locateCli: () => locateCadCraftCli(app.getAppPath(), app.isPackaged ? process.resourcesPath : undefined),
      choose: async (defaultPath, extension) => {
        const result = await showSaveFileDialog(owner, {
          title: "保存 CAD 编辑副本",
          defaultPath,
          filters: [{ name: `${extension.toUpperCase()} 图纸`, extensions: [extension] }],
        });
        return result.canceled ? undefined : result.filePath;
      },
    });
    return officeUse.openCadCraft(file, owner);
  });
  ipcMain.handle(OfficeUseIpc.open, (event, request) => {
    if (!officeSender(event) || !botManagementWindow) throw new Error("请从 MyBuddy 主窗口打开 Office 文档");
    return officeUse.open(request, botManagementWindow);
  });
  ipcMain.on(OfficeUseIpc.bounds, (event, id, rect) => { if (officeSender(event)) officeUse.bounds(event.sender.id, id, rect); });
  ipcMain.handle(OfficeUseIpc.close, (event, id) => { if (officeSender(event)) return officeUse.close(event.sender.id, id); });
  app.once("will-quit", () => officeUse.dispose());
  ipcMain.handle(SavedArtifactIpc.saveAs, (event, request) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) throw new Error("仅应用主界面可以保存成果副本");
    return savedArtifactActions.saveAs(request);
  });

  ipcMain.handle(SavedArtifactIpc.prepare, async (event, request) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error("仅应用主界面可以打开保存版本");
    const id = event.sender.id;
    savedArtifactPreviewService.attachOwner(event.sender, url => {
      if (!event.sender.isDestroyed()) event.sender.send(BrowserIpc.openRequest, { url });
    });
    return savedArtifactPreviewService.prepare(id, request);
  });
  ipcMain.handle(SavedArtifactIpc.prepareBinary, (event, request) => {
    const frame = event.senderFrame;
    if (!frame || !officeSender(event)) throw new Error("仅应用主界面可以打开保存版本");
    const sender = event.sender;
    savedArtifactPreviewService.attachOwner(sender, url => {
      if (!sender.isDestroyed()) sender.send(BrowserIpc.openRequest, { url });
    });
    return savedArtifactPreviewService.prepareBinary(sender.id, new URL(frame.url).origin, request, savedArtifactActions);
  });
  ipcMain.handle(SavedArtifactIpc.release, (event, token: string) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error("仅应用主界面可以关闭保存版本");
    savedArtifactPreviewService.release(event.sender.id, token);
  });

  ipcMain.handle("workspace:listFiles", (_event, root: string) => listWorkspaceFiles(root, 12, db.runtimeAuditReader));
  ipcMain.handle("workspace:readFile", (_event, root: string, relativePath: string, textPreview?: boolean) =>
    readWorkspaceFile(root, relativePath, textPreview === true, db.runtimeAuditReader),
  );
  ipcMain.handle("workspace:trashPath", async (_event, root: string, relativePath: string) => {
    try {
      const target = resolveWorkspaceTarget(root, relativePath);
      if (resolveWorkspaceTarget(root, "") === target) {
        return { ok: false, error: "不能删除工作区根目录" };
      }
      await shell.trashItem(target);
      return { ok: true, relativePath };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcMain.handle(
    "workspace:renamePath",
    (_event, root: string, relativePath: string, newName: string) =>
      renameWorkspacePath(root, relativePath, newName),
  );
  ipcMain.handle(
    "workspace:movePath",
    (_event, root: string, fromRel: string, destDirRel: string) =>
      moveWorkspacePath(root, fromRel, destDirRel),
  );
  ipcMain.handle(
    "workspace:createPath",
    (_event, root: string, parentRel: string, name: string, kind: "file" | "folder") =>
      createWorkspacePath(root, parentRel, name, kind),
  );
  ipcMain.handle("workspace:copyIntoTask", async (_event, taskId: unknown, absPaths: unknown) => {
    const id = typeof taskId === "string" ? taskId.trim() : "";
    const paths = Array.isArray(absPaths)
      ? absPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim())
      : [];
    if (!id) return { ok: false as const, error: "任务无效" };
    if (!paths.length) return { ok: false as const, error: "没有可复制的文件" };
    try {
      const destRoot = await agentService.resolveTaskExecutionWorkspaceCwdAsync(id);
      const items: Array<{ source: string; relativePath: string; alreadyThere: boolean }> = [];
      for (const src of paths) {
        const result = await copyExternalIntoWorkspace(destRoot, src);
        if (!result.ok) return { ok: false as const, error: result.error };
        items.push({
          source: src,
          relativePath: result.relativePath,
          alreadyThere: result.alreadyThere,
        });
      }
      return { ok: true as const, destRoot, items };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Agent
  ipcMain.handle(AgentIpc.prepareTaskWorktree, async (_e, req: PrepareTaskWorktreeRequest): Promise<PrepareTaskWorktreeResult> => {
    try {
      await prepareTaskGitWorktree(db, req);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcMain.handle(AgentIpc.prompt, async (_e, req: AgentPromptRequest) => {
    const submittedAt = Date.now();
    const result = await agentService.prompt(req);
    if (!result.error && !result.cancelled) taskBoard.follow(req.taskId, req.displayText ?? req.text, submittedAt);
    return result;
  });
  ipcMain.handle(AgentIpc.submissionStatus, (_e, receipt: import("../shared/agent-ipc").AgentSubmissionReceipt) => agentService.submissionStatus(receipt));
  ipcMain.handle(AgentIpc.waitForSubmission, (_e, receipt: import("../shared/agent-ipc").AgentSubmissionReceipt) => agentService.waitForSubmission(receipt));
  ipcMain.handle(AgentIpc.regenerate, async (_e, req: AgentRegenerateRequest) => {
    return await agentService.regenerate(req);
  });
  ipcMain.handle(AgentIpc.deleteUserMessage, async (_e, req: AgentDeleteUserMessageRequest) => {
    await agentService.deleteUserMessage(req);
  });
  ipcMain.handle(ConversationRuntimeIpc.snapshot, async (_e, taskId: string) =>
    await agentService.readConversationRuntimeSnapshot(taskId) ?? { taskId, interactions: [], goals: [] });
  ipcMain.handle(ConversationRuntimeIpc.goalEvidence, (_e, taskId: string, goalId: string) =>
    agentService.getConversationGoalEvidence(taskId, goalId));
  ipcMain.handle(ConversationRuntimeIpc.readGoalArtifactText, (event, taskId: string, goalId: string, artifactId: string) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) return undefined;
    return agentService.readGoalArtifactText(taskId, goalId, artifactId, request => savedArtifactActions.readText(request));
  });
  ipcMain.handle(ConversationRuntimeIpc.verifyGoalArtifact, (event, taskId: string, goalId: string, artifactId: string) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) return undefined;
    return agentService.verifyGoalArtifact(taskId, goalId, artifactId, async request => {
      await savedArtifactActions.verifiedSnapshot(request);
      if (request.manifestPath || /\.html?$/i.test(request.name)) await savedArtifactPreviewService.verifyBundle(request);
    });
  });
  ipcMain.handle(ConversationRuntimeIpc.respondInteraction, (_e, req: ConversationInteractionRespondRequest) =>
    agentService.respondConversationInteraction(req.interactionId, req.answer));
  ipcMain.handle(ConversationRuntimeIpc.cancelInteraction, (_e, req: { interactionId: string }) =>
    agentService.cancelConversationInteraction(req.interactionId));
  ipcMain.handle(ConversationRuntimeIpc.createGoal, (_e, req: ConversationGoalCreateRequest) =>
    agentService.createSavedConversationGoal(req));
  ipcMain.handle(ConversationRuntimeIpc.updateGoal, (_e, req: ConversationGoalUpdateRequest) =>
    agentService.updateConversationGoal(req));
  ipcMain.handle(ConversationRuntimeIpc.cancelGoal, (_e, goalId: string, taskId?: string, witness?: ConversationGoalVersionWitness) =>
    agentService.cancelConversationGoal(goalId, taskId, witness));
  ipcMain.handle(ConversationRuntimeIpc.resumeGoalContinuation, (_e, goalId: string, taskId?: string, witness?: ConversationGoalVersionWitness) =>
    agentService.resumeGoalContinuation(goalId, taskId, witness));

  // Read-only access for the existing workspace history; no standalone Bot commands.
  ipcMain.handle(BotWorkIpc.history, (_e, request: unknown) => agentService.botMessageHistory(request));
  ipcMain.handle(BotWorkIpc.workspaceNavigation, () => agentService.botWorkspaceNavigation());
  ipcMain.handle(BotWorkIpc.getWork, (_e, workId: string) => agentService.getWorkProjection(workId));

  // BTW（临时上下文分支）：瞬时会话，与 Task Registry / agent:event 完全隔离
  ipcMain.handle(BtwIpc.start, async (_e, req: BtwStartRequest) => {
    await agentService.startBtw(req);
  });
  ipcMain.handle(BtwIpc.prompt, async (_e, req: BtwPromptRequest) => {
    await agentService.btwPrompt(req);
  });
  ipcMain.handle(BtwIpc.abort, async (_e, btwId: string) => {
    await agentService.btwAbort(btwId);
  });
  ipcMain.handle(BtwIpc.close, async (_e, btwId: string) => {
    await agentService.btwClose(btwId);
  });
  ipcMain.handle(BtwIpc.keepalive, (_e, req: BtwKeepaliveRequest) => {
    agentService.btwKeepalive(req.btwIds);
  });

  // Prompt Enhance（Instruction Enhancement）：瞬时而独立的单轮文本改写，与任务管道/BTW 完全隔离
  ipcMain.handle(EnhanceIpc.prompt, async (_e, req: EnhancePromptRequest) => {
    // 轻量校验（与 AgentService.enhancePrompt 内部校验一致）：
    // - surface 必填，只允许 new-task | chat；
    // - chat 必须带有效 taskId；new-task 不应带 taskId（带了直接抛错）；
    // - input trim 后非空且 ≤ 20000 字符。
    if (req.surface !== "chat" && req.surface !== "new-task") {
      throw new Error(`未知的 enhance surface：${req.surface}`);
    }
    const surface = req.surface;
    if (surface === "chat" && !req.taskId?.trim()) {
      throw new Error("chat surface 需要有效 taskId");
    }
    if (surface === "new-task" && req.taskId) {
      throw new Error("new-task surface 不应携带 taskId");
    }
    const input = req.input?.trim() ?? "";
    if (!input) {
      throw new Error("提示词增强需要非空输入");
    }
    if (input.length > 20_000) {
      throw new Error("输入过长（上限 20000 字符）");
    }
    // expertId 仅接受非空短字符串（new-task 显式 Expert id；chat 忽略此字段）
    if (
      req.expertId != null &&
      (typeof req.expertId !== "string" || req.expertId.trim().length === 0 || req.expertId.length > 200)
    ) {
      throw new Error("expertId 非法");
    }
    return await agentService.enhancePrompt({ ...req, surface, input });
  });
  ipcMain.handle(AgentIpc.compact, (_e, taskId: string) => agentService.compactTask(taskId));
  ipcMain.handle(AgentIpc.abortCompaction, (_e, taskId: string) => agentService.abortCompaction(taskId));
  ipcMain.handle(AgentIpc.getCompactionStatus, (_e, taskId: string) => agentService.getCompactionStatus(taskId));
  ipcMain.handle(AgentIpc.abort, (_e, taskId: string) => agentService.abort(taskId));
  ipcMain.handle(AgentIpc.approveTool, (_e, req: AgentApproveToolRequest) => {
    const result = agentService.approveTool(req);
    if (result) taskBoard.follow(req.taskId, req.approved ? "批准了操作" : "拒绝了操作");
    notificationService.postMarkReadByDedupeKey(`task:${req.taskId}:tool:${req.toolCallId}:action`);
    return result;
  });
  // 单个会诊参与者的直接终结：不结束整场会诊，其它模型继续。
  ipcMain.handle(AgentIpc.stopConsultWorker, (_e, req: AgentStopConsultWorkerRequest) =>
    agentService.stopConsultWorker(req),
  );
  ipcMain.handle(AgentIpc.setPermissionMode, (_e, req) => {
    return agentService.setPermissionModeAsync(req);
  });
  ipcMain.handle(AgentIpc.listBackups, (_e, taskId?: string) => agentService.listBackups(taskId));
  ipcMain.handle(CodeReviewIpc.list, (_e, taskId: string) => agentService.listCodeReview(taskId));
  ipcMain.handle(CodeReviewIpc.pendingCount, (_e, taskId: string) => agentService.codeReviewPendingCount(taskId));
  ipcMain.handle(CodeReviewIpc.detail, (_e, taskId: string, id: string) => agentService.codeReviewDetail(taskId, id));
  ipcMain.handle(CodeReviewIpc.decide, (_e, request: CodeReviewDecisionRequest) => agentService.decideCodeReview(request));
  ipcMain.handle(CodeReviewIpc.gitRefs, (_e, taskId: string) => agentService.codeReviewGitRefs(taskId));
  ipcMain.handle(CodeReviewIpc.gitList, (_e, taskId: string, comparison?: CodeReviewGitComparison) =>
    agentService.listCodeReviewGit(taskId, comparison));
  ipcMain.handle(CodeReviewIpc.gitDetail, (_e, taskId: string, file: CodeReviewGitFile) =>
    agentService.codeReviewGitDetail(taskId, file));
  ipcMain.handle(AgentIpc.restoreBackup, (_e, req: AgentRestoreBackupRequest) =>
    agentService.restoreBackup(req),
  );
  // Tag/preset 被选择：立即触发 required-runtime prewarm（不等发送消息）
  ipcMain.handle(
    AgentIpc.selectModePreset,
    (_e, req: AgentSelectModePresetRequest) => {
      agentService.onModePresetSelected(req.welcomeMode, req.modePresetId);
    },
  );
  ipcMain.handle(AgentIpc.getRuntimeRequirementStates, () => agentService.listRuntimeRequirementStates());
  ipcMain.handle(AgentIpc.startRuntimeRequirement, (_e, providerId: string) => {
    agentService.startRuntimeRequirement(providerId);
  });
  ipcMain.handle(AgentIpc.stopRuntimeRequirement, (_e, providerId: string) =>
    agentService.stopRuntimeRequirement(providerId),
  );
  ipcMain.handle(AgentIpc.restartRuntimeRequirement, (_e, providerId: string) =>
    agentService.restartRuntimeRequirement(providerId),
  );
  ipcMain.handle(AgentIpc.listModels, async () => agentService.listModels());
  // Keep edits ordered with install/replace/remove for each plugin family while Rust saves the config.
  const pluginWriteTails = new Map<"skill" | "expert" | "connector", Promise<void>>();
  const writePlugin = <T,>(family: "skill" | "expert" | "connector", run: () => T | Promise<T>): Promise<T> => {
    const operation = (pluginWriteTails.get(family) ?? Promise.resolve()).then(run);
    pluginWriteTails.set(family, operation.then(() => undefined, () => undefined));
    return operation;
  };
  ipcMain.handle(AgentIpc.listSkills, (_e, cwd?: string) => agentService.listSkills(cwd));
  ipcMain.handle(AgentIpc.listMarketSkills, () => agentService.listMarketSkills());
  ipcMain.handle(AgentIpc.installSkill, (_e, id: string) => writePlugin("skill", () => agentService.installSkill(id)));
  ipcMain.handle(AgentIpc.installSkillByPath, (_e, path: string) =>
    writePlugin("skill", () => agentService.installSkillByPath(path)),
  );
  ipcMain.handle(AgentIpc.authorSkill, (_e, input) => writePlugin("skill", () => agentService.authorSkill(input)));
  ipcMain.handle(AgentIpc.generateSkillAuthoringDraft, (_e, input) => agentService.generateSkillAuthoringDraft(input));
  ipcMain.handle(AgentIpc.generateExpertAuthoringDraft, (_e, input) => agentService.generateExpertAuthoringDraft(input));
  ipcMain.handle(AgentIpc.runSkillEvals, (_e, input) => agentService.runSkillEvals(input));
  ipcMain.handle(AgentIpc.getSkillDetail, (_e, skillId: string) => agentService.getSkillDetail(skillId));
  ipcMain.handle(AgentIpc.generateSkillImprovementDraft, (_e, input) => agentService.generateSkillImprovementDraft(input));
  ipcMain.handle(AgentIpc.applySkillImprovement, (_e, input) => writePlugin("skill", () => agentService.applySkillImprovement(input)));
  ipcMain.handle(AgentIpc.validateSkillPackage, (_e, path: string) =>
    agentService.validateSkillPackage(path),
  );
  ipcMain.handle(AgentIpc.uninstallSkill, (_e, id: string) => writePlugin("skill", () => agentService.uninstallSkill(id)));
  ipcMain.handle(AgentIpc.deleteMarketSkill, (_e, id: string) => writePlugin("skill", () => {
    try {
      agentService.deleteMarketSkill(id);
    } catch (err) {
      console.error("[deleteMarketSkill]", err);
      throw err instanceof Error ? err : new Error(String(err));
    }
  }));
  ipcMain.handle(AgentIpc.setSkillEnabled, (_e, id: string, enabled: boolean) =>
    writePlugin("skill", () => agentService.setSkillEnabled(id, enabled)),
  );
  ipcMain.handle(AgentIpc.listExperts, () => agentService.readInstalledExperts());
  ipcMain.handle(AgentIpc.listMarketExperts, () => agentService.listMarketExperts());
  ipcMain.handle(AgentIpc.listExpertPrivateSkills, (_e, expertId: string) =>
    agentService.listExpertPrivateSkills(expertId),
  );
  ipcMain.handle(AgentIpc.installExpert, (_e, id: string) => writePlugin("expert", () => agentService.installExpert(id)));
  ipcMain.handle(AgentIpc.installExpertByPath, (_e, path: string) =>
    writePlugin("expert", () => agentService.installExpertByPath(path)),
  );
  ipcMain.handle(AgentIpc.authorExpert, (_e, input) => writePlugin("expert", () => agentService.authorExpert(input)));
  ipcMain.handle(AgentIpc.getExpertDetail, (_e, id: string) => agentService.getExpertDetail(id));
  ipcMain.handle(AgentIpc.updateExpert, (_e, input) => writePlugin("expert", () => agentService.updateExpert(input)));
  ipcMain.handle(AgentIpc.getTaskExpertBinding, (_e, taskId: string) => agentService.getTaskExpertBindingForSettings(taskId));
  ipcMain.handle(AgentIpc.saveTaskExpertBinding, (_e, input) => agentService.saveTaskExpertBindingForSettings(input));
  ipcMain.handle(AgentIpc.cancelExpertAuthoring, (_e, requestId: string) => agentService.cancelExpertAuthoring(requestId));
  ipcMain.handle(AgentIpc.importExpertZip, (_e, zipPath: string) =>
    writePlugin("expert", () => agentService.importExpertZip(zipPath)),
  );
  ipcMain.handle(AgentIpc.exportExpert, (_e, id: string) => agentService.exportExpert(id));
  ipcMain.handle(AgentIpc.uninstallExpert, (_e, id: string) => writePlugin("expert", () => agentService.uninstallExpert(id)));
  ipcMain.handle(AgentIpc.deleteMarketExpert, (_e, id: string) => writePlugin("expert", () => {
    try {
      agentService.deleteMarketExpert(id);
    } catch (err) {
      console.error("[deleteMarketExpert]", err);
      throw err instanceof Error ? err : new Error(String(err));
    }
  }));
  ipcMain.handle(AgentIpc.setExpertEnabled, (_e, id: string, enabled: boolean) =>
    writePlugin("expert", () => agentService.setExpertEnabled(id, enabled)),
  );
  ipcMain.handle(AgentIpc.switchExpert, async (_e, req: AgentSwitchExpertRequest) => {
    await agentService.switchExpert(req);
  });
  ipcMain.handle(GoogleWorkspaceWriteIpc.sendMail, (_event, request) => googleWorkspaceWriteService.sendMail(request));
  ipcMain.handle(GoogleWorkspaceWriteIpc.createEvent, (_event, request) => googleWorkspaceWriteService.createEvent(request));
  ipcMain.handle(GoogleWorkspaceWriteIpc.updateEvent, (_event, request) => googleWorkspaceWriteService.updateEvent(request));
  ipcMain.handle(GoogleWorkspaceWriteIpc.getEvent, (_event, request) => googleWorkspaceWriteService.getEvent(request));
  ipcMain.handle(GoogleWorkspaceIpc.status, () => googleWorkspaceService.status());
  ipcMain.handle(GoogleWorkspaceIpc.searchMail, (_event, request) => googleWorkspaceService.searchMail(request));
  ipcMain.handle(GoogleWorkspaceIpc.readMail, (_event, request) => googleWorkspaceService.readMail(request));
  ipcMain.handle(GoogleWorkspaceIpc.listEvents, (_event, request) => googleWorkspaceService.listEvents(request));
  dotsGoogleAccounts = new DotsGoogleAccounts(join(getMyBuddyDir(), "dots", "google"),
    url => shell.openExternal(url),
    async () => {
      const result = await dialog.showOpenDialog({
        title: "选择 Google 桌面应用的 OAuth 客户端配置",
        filters: [{ name: "OAuth 客户端 JSON", extensions: ["json"] }],
        properties: ["openFile"],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    [process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR, join(homedir(), ".config", "gws"),
      process.env.APPDATA && join(process.env.APPDATA, "gws"),
      process.env.XDG_CONFIG_HOME && join(process.env.XDG_CONFIG_HOME, "gws"),
      join(homedir(), "Library", "Application Support", "gws")],
  );
  const googleSettings = new AppSettingsStore();
  const googleStatus = async (): Promise<DotsGoogleStatus> => ({
    accounts: dotsGoogleAccounts.status(),
    sources: await agentService.dispatchHostControl<DotsGoogleStatus["sources"]>("dotsGoogleStatus", {}, { taskId: "__dots_google__" }),
  });
  const googleAccount = (value: unknown): DotsGoogleAccount => {
    if (value !== "personal" && value !== "company") throw new Error("未知的 Google 账号位置。");
    return value;
  };
  const assertGoogleSettingsSender = (event: Parameters<typeof isMainAppWindowRequest>[0]) => {
    const url = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href;
    if (!isMainAppWindowRequest(event, botManagementWindow, url)) throw new Error("请从 MyBuddy 设置连接 Google。");
  };
  ipcMain.handle(DotsGoogleIpc.status, event => { assertGoogleSettingsSender(event); return googleStatus(); });
  ipcMain.handle(DotsGoogleIpc.login, async (event, value) => {
    assertGoogleSettingsSender(event);
    await dotsGoogleAccounts.login(googleAccount(value));
    const sources = await agentService.dispatchHostControl<DotsGoogleStatus["sources"]>("dotsGoogleRefresh", {}, { taskId: "__dots_google__" });
    return { accounts: dotsGoogleAccounts.status(), sources };
  });
  ipcMain.handle(DotsGoogleIpc.check, async (event, value) => {
    assertGoogleSettingsSender(event);
    await dotsGoogleAccounts.check(googleAccount(value));
    const sources = await agentService.dispatchHostControl<DotsGoogleStatus["sources"]>("dotsGoogleRefresh", {}, { taskId: "__dots_google__" });
    return { accounts: dotsGoogleAccounts.status(), sources };
  });
  ipcMain.handle(DotsGoogleIpc.cancelLogin, (event, value) => {
    assertGoogleSettingsSender(event);
    dotsGoogleAccounts.cancel(googleAccount(value));
  });
  const dreamPreferences = async () => {
    const settings = googleSettings.read();
    if (!settings.memoryEnabled || settings.dotsSettings?.memoryMode === "off") return [];
    const now = Date.now();
    return (await memoryKernel.readExactScope("task", DOTS_TASK_ID, ["active"], 120))
      .filter(entry => entry.kind === "preference" && (!entry.validFrom || entry.validFrom <= now) && (!entry.validUntil || entry.validUntil >= now));
  };
  ipcMain.handle(DotsDiscoveryIpc.status, event => {
    assertGoogleSettingsSender(event);
    return agentService.dispatchHostControl<DotsDiscoveryStatus>("dotsDiscoveryStatus", {}, { taskId: "__dots_discovery__" });
  });
  ipcMain.handle(DotsDiscoveryIpc.run, async (event, kind, id) => {
    assertGoogleSettingsSender(event);
    if (kind !== "rss" && kind !== "dream") throw new Error("未知的常驻能力。");
    return await agentService.dispatchHostControl<DotsDiscoveryStatus>(
      "dotsDiscoveryRun",
      { kind, id: typeof id === "string" ? id : undefined },
      { taskId: "__dots_discovery__", timeoutMs: 120_000 },
    );
  });
  ipcMain.handle(DotsDiscoveryIpc.suggestTags, async event => {
    assertGoogleSettingsSender(event);
    const currentTags = normalizeDreamSettings(googleSettings.read().dotsSettings?.dream).tags;
    const names = new Set(currentTags.map(tag => tag.name.toLowerCase()));
    const preferences = await dreamPreferences();
    return [...new Set(preferences.sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt)
      .map(entry => entry.title.trim().slice(0, 40)).filter(name => name && !names.has(name.toLowerCase())))].slice(0, 8);
  });
  ipcMain.handle(AgentIpc.listConnectors, () => agentService.readConnectorCatalog());
  ipcMain.handle(AgentIpc.installConnector, (_e, id: string) =>
    writePlugin("connector", () => agentService.installConnector(id)),
  );
  ipcMain.handle(AgentIpc.importConnectorByPath, (_e, path: string) =>
    writePlugin("connector", () => agentService.importConnectorByPath(path)),
  );
  ipcMain.handle(AgentIpc.importConnectorZip, (_e, zipPath: string) =>
    writePlugin("connector", () => agentService.importConnectorZip(zipPath)),
  );
  ipcMain.handle(AgentIpc.setConnectorEnabled, (_e, id: string, enabled: boolean) =>
    writePlugin("connector", () => agentService.setConnectorEnabled(id, enabled)),
  );
  ipcMain.handle(AgentIpc.setTaskConnectorIds, (_e, taskId: string, ids: string[]) =>
    agentService.setTaskConnectorIds(taskId, ids),
  );
  ipcMain.handle(AgentIpc.clearTaskConnectorIds, (_e, taskId: string) =>
    agentService.clearTaskConnectorIds(taskId),
  );
  ipcMain.handle(AgentIpc.uninstallConnector, (_e, id: string) => writePlugin("connector", () => agentService.uninstallConnector(id)));
  ipcMain.handle(AgentIpc.deleteMarketConnector, (_e, id: string) => writePlugin("connector", async () => {
    try {
      await agentService.deleteMarketConnector(id);
    } catch (err) {
      console.error("[deleteMarketConnector]", err);
      throw err instanceof Error ? err : new Error(String(err));
    }
  }));
  ipcMain.handle(AgentIpc.reloadModels, async (_e, providerId?: string) =>
    agentService.reloadModels(typeof providerId === "string" ? providerId : undefined),
  );
  ipcMain.handle(AgentIpc.getModelsPath, () => agentService.getModelsFilePath());
  ipcMain.handle(AgentIpc.getModelsConfig, () => agentService.getModelsConfig());
  ipcMain.handle(AgentIpc.saveModelsConfig, async (_e, config) =>
    agentService.saveModelsConfig(config),
  );
  ipcMain.handle(AgentIpc.getAppSettings, () => agentService.getAppSettings());
  ipcMain.handle(AgentIpc.updateAppSettings, async (_e, partial) => {
    if (partial && "gatewayBotBindings" in partial) throw new Error("渠道个人助理绑定已移除");
    const {
      memoryGatewayEnabled, memoryGatewayWriteEnabled, memoryGatewayPort,
      remoteAccessEnabled, remoteAccessPort, remoteAccessBaseUrl,
      ...ordinary
    } = partial;
    const hasGatewayChange = memoryGatewayEnabled !== undefined || memoryGatewayWriteEnabled !== undefined || memoryGatewayPort !== undefined;
    if (hasGatewayChange) {
      if (!memoryGatewayController) throw new Error("Memory Gateway 未初始化");
      await memoryGatewayController.configure({
        enabled: memoryGatewayEnabled,
        writeEnabled: memoryGatewayWriteEnabled,
        port: memoryGatewayPort,
      });
    }
    const hasRemoteChange = remoteAccessEnabled !== undefined || remoteAccessPort !== undefined || remoteAccessBaseUrl !== undefined;
    if (hasRemoteChange) {
      if (!remoteAccessController) throw new Error("Remote Access 未初始化");
      await remoteAccessController.configure({ enabled: remoteAccessEnabled, port: remoteAccessPort, baseUrl: remoteAccessBaseUrl });
    }
    const next = await agentService.updateAppSettings(ordinary);
    if (ordinary.residentHostEnabled !== undefined || ordinary.autostartEnabled !== undefined) {
      if (runtimeAuditExecutablePath && db?.databasePath && db.databasePath !== ":memory:") {
        void coreUiClient?.assistantLifecycle("configure", {
          residentEnabled: next.residentHostEnabled === true,
          autostartEnabled: next.autostartEnabled === true,
          reason: "settings_update",
        }).catch(() => undefined);
        void syncCoreAutostart({
          executable: runtimeAuditExecutablePath,
          dataDirectory: getMyBuddyDir(),
          dbPath: db.databasePath,
          autostartEnabled: next.autostartEnabled === true,
        }).catch(error => console.warn("[CoreAutostart] 同步系统自启配置失败", error));
      }
    }
    if (ordinary.dotsSettings !== undefined) {
      void agentService.dispatchHostControl("dotsSettingsRefresh", {}, { taskId: "__dots_settings__" })
        .catch(error => console.warn("[Dots] 通知宿主刷新常驻配置失败:", error));
      broadcastToWindows(DotsIpc.changed, null);
    }
    // 关闭到托盘开关实时生效
    trayService?.setCloseToTray(next.closeToTray !== false);
    trayService?.refreshMenu();
    return next;
  });
  ipcMain.handle(MemoryGatewayIpc.status, () => {
    if (!memoryGatewayController) throw new Error("Memory Gateway 未初始化");
    return memoryGatewayController.status();
  });
  ipcMain.handle(MemoryGatewayIpc.configure, async (_e, request: MemoryGatewayConfigureRequest) => {
    if (!memoryGatewayController) throw new Error("Memory Gateway 未初始化");
    return memoryGatewayController.configure(request);
  });
  ipcMain.handle(MemoryGatewayIpc.listGrants, () => memoryGatewayController?.listGrants() ?? []);
  ipcMain.handle(MemoryGatewayIpc.createGrant, (_e, request: MemoryGatewayCreateGrantRequest) => {
    if (!memoryGatewayController) throw new Error("Memory Gateway 未初始化");
    return memoryGatewayController.createGrantAsync(request);
  });
  ipcMain.handle(MemoryGatewayIpc.updateGrant, (_e, request: MemoryGatewayUpdateGrantRequest) => {
    if (!memoryGatewayController) throw new Error("Memory Gateway 未初始化");
    return memoryGatewayController.updateGrantAsync(request);
  });
  ipcMain.handle(MemoryGatewayIpc.rotateGrant, (_e, id: string) => {
    if (!memoryGatewayController) throw new Error("Memory Gateway 未初始化");
    return memoryGatewayController.rotateGrant(id);
  });
  ipcMain.handle(MemoryGatewayIpc.deleteGrant, (_e, id: string) => {
    if (!memoryGatewayController) throw new Error("Memory Gateway 未初始化");
    memoryGatewayController.deleteGrant(id);
  });
  ipcMain.handle(AgentIpc.getDiskSpace, () => agentService.getDiskSpace());
  ipcMain.handle(AgentIpc.listUserFonts, () => agentService.listUserFonts());
  ipcMain.handle(AgentIpc.listSystemFonts, () => agentService.listSystemFonts());
  /** 有 path 时直接导入；界面可通过文件选择器取得路径 */
  ipcMain.handle(AgentIpc.importUserFont, async (event, sourcePath?: string) => {
    let filePath = typeof sourcePath === "string" ? sourcePath.trim() : "";
    if (!filePath) {
      const win =
        BrowserWindow.fromWebContents(event.sender) ??
        BrowserWindow.getFocusedWindow() ??
        BrowserWindow.getAllWindows()[0];
      const opts: Electron.OpenDialogOptions = {
        properties: ["openFile"],
        title: "导入字体文件",
        filters: [
          { name: "字体文件", extensions: ["ttf", "otf", "woff", "woff2"] },
          { name: "所有文件", extensions: ["*"] },
        ],
      };
      const result = await showOpenFileDialog(win, opts);
      if (result.canceled || !result.filePaths[0]) return null;
      filePath = result.filePaths[0];
    }
    return agentService.importUserFontFromPath(filePath);
  });
  ipcMain.handle(AgentIpc.removeUserFont, (_e, id: string) => agentService.removeUserFont(id));
  ipcMain.handle(AgentIpc.readUserFont, (_e, id: string) => agentService.readUserFont(id));
  ipcMain.handle(AgentIpc.openFontsDir, () => agentService.openFontsDir());
  ipcMain.handle(AgentIpc.getWebSearchConfig, () => agentService.getWebSearchConfig());
  ipcMain.handle(AgentIpc.saveWebSearchConfig, (_e, config: WebSearchConfigDto) =>
    agentService.saveWebSearchConfig(config),
  );
  ipcMain.handle(AgentIpc.getSearchProviderUsage, (_e, provider: string, keys: string[]) =>
    agentService.getSearchProviderUsage(provider, keys),
  );
  ipcMain.handle(AgentIpc.getBuiltinCapabilities, () => agentService.getBuiltinCapabilities());
  ipcMain.handle(AgentIpc.refreshBuiltinMediaServices, () => agentService.refreshBuiltinMediaServices());
  ipcMain.handle(AgentIpc.listBuiltinVideoJobs, (_e, taskId?: string) => agentService.listBuiltinVideoJobs(taskId));
  ipcMain.handle(AgentIpc.saveBuiltinCapabilitySettings, (_e, request: SaveBuiltinCapabilitySettingsRequest) =>
    agentService.saveBuiltinCapabilitySettings(request),
  );
  ipcMain.handle(AgentIpc.saveBuiltinCapabilities, (_e, config: BuiltinCapabilitiesConfigDto) =>
    agentService.saveBuiltinCapabilities(config),
  );
  ipcMain.handle(AgentIpc.saveBuiltinCredential, (_e, request: SaveBuiltinCredentialRequest) =>
    agentService.saveBuiltinCredential(request),
  );
  ipcMain.handle(AgentIpc.testBuiltinCapability, (_e, id: BuiltinCapabilityId) =>
    agentService.testBuiltinCapability(id),
  );
  ipcMain.handle(AgentIpc.getSubagentConfig, () => agentService.getSubagentConfig());
  ipcMain.handle(AgentIpc.saveSubagentConfig, (_e, config: SubagentConfigPatch) =>
    agentService.saveSubagentConfig(config),
  );
  ipcMain.handle(AgentIpc.getContextUsage, (_e, taskId: string) =>
    agentService.getContextUsageAsync(taskId),
  );
  // 用量统计（账户面板）：主进程 usage_events 事实表查询
  const clampRange = (rangeDays: number): number => Math.max(1, Math.min(3650, Math.round(rangeDays) || 7));
  ipcMain.handle(UsageIpc.summary, (_e, rangeDays: number) =>
    agentService.usageStats.readReport({ kind: "summary", rangeDays: clampRange(rangeDays) }),
  );
  ipcMain.handle(UsageIpc.drilldown, (_e, rangeDays: number) =>
    agentService.usageStats.readReport({ kind: "models", rangeDays: clampRange(rangeDays) }),
  );
  ipcMain.handle(UsageIpc.trend, (_e, rangeDays: number) =>
    agentService.usageStats.readReport({ kind: "trend", rangeDays: clampRange(rangeDays) }),
  );
  ipcMain.handle(UsageIpc.heatmap, (_e, year: number) =>
    agentService.usageStats.readReport({ kind: "heatmap", year: Number.isFinite(year) ? year : new Date().getFullYear() }),
  );
  ipcMain.handle(UsageIpc.monthly, () => agentService.usageStats.readReport({ kind: "monthly" }));
  ipcMain.handle(UsageIpc.exportCsv, (_e, rangeDays: number) =>
    agentService.usageStats.exportCsvAsync(clampRange(rangeDays)),
  );
  ipcMain.handle(UsageIpc.dashboard, (_e, rangeDays: number) =>
    agentService.usageStats.readReport({ kind: "dashboard", rangeDays: clampRange(rangeDays) }),
  );
  ipcMain.handle(AgentIpc.loadTaskHistory, async (_e, taskId: string, beforeEntryId?: import("../shared/agent-ipc").TaskHistoryTarget,
    options?: { liveBaseline?: boolean }) => {
    const [nativeHistory, externalHistory] = await Promise.all([
      agentService.loadTaskHistory(taskId, beforeEntryId, "current", options),
      externalAgentRuntime.readHistory(taskId),
    ]);
    if (!externalHistory.messages.length) return nativeHistory;
    return {
      ...nativeHistory,
      messages: [...nativeHistory.messages, ...externalHistory.messages]
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    };
  });
  ipcMain.handle(AgentIpc.listTaskUserQuestions, async (_e, taskId: string, query?: import("../shared/agent-ipc").TaskUserQuestionsQuery) =>
    agentService.listTaskUserQuestions(taskId, query),
  );
  ipcMain.handle(AgentIpc.generateTaskTitle, async (_e, taskId: string) =>
    agentService.generateTaskTitle(taskId),
  );
  ipcMain.handle(AgentIpc.predictInput, async (_e, req: import("../shared/input-prediction").InputPredictionRequest) => {
    if (!req || typeof req !== "object") return { suggestion: "" };
    const mode = req.mode === "inline" ? "inline" : "next_turn";
    const draft = typeof req.draft === "string" ? req.draft.slice(-400) : "";
    const recentMessages = Array.isArray(req.recentMessages)
      ? req.recentMessages
          .slice(-6)
          .filter((m): m is { role: "user" | "assistant"; text: string } =>
            Boolean(m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string"))
          .map((m) => ({ role: m.role, text: m.text.slice(-600) }))
      : [];
    return await agentService.predictInput({
      taskId: typeof req.taskId === "string" ? req.taskId : "",
      mode,
      draft,
      recentMessages,
      welcomeMode: typeof req.welcomeMode === "string" ? req.welcomeMode : undefined,
      modelId: typeof req.modelId === "string" ? req.modelId : undefined,
    });
  });
  ipcMain.handle(AgentIpc.listLoginProviders, () => agentService.listLoginProviders());
  ipcMain.handle(AgentIpc.setProviderEnabled, (_e, providerId: string, enabled: boolean) =>
    agentService.setProviderEnabled(providerId, enabled),
  );
  ipcMain.handle(AgentIpc.listCredentials, () => agentService.listCredentials());
  ipcMain.handle(AgentIpc.login, (_e, req) => agentService.login(req));
  ipcMain.handle(AgentIpc.logout, (_e, providerId: string) => agentService.logout(providerId));
  ipcMain.handle(AgentIpc.authRespond, (_e, requestId: string, value: string) =>
    agentService.authRespond(requestId, value),
  );
  ipcMain.handle(AgentIpc.authCancel, (_e, requestId?: string) => {
    agentService.authCancel(requestId);
  });
  ipcMain.handle(AgentIpc.getAuthPath, () => agentService.getAuthFilePath());
  ipcMain.handle(AgentIpc.listModeProfiles, () => agentService.listModeProfiles());
  ipcMain.handle(AgentIpc.getModeProfile, (_e, id) => agentService.getModeProfile(id));
  ipcMain.handle(AgentIpc.saveModeBlock, (_e, id, blockId, content) =>
    agentService.saveModeBlock(id, blockId, content),
  );
  ipcMain.handle(AgentIpc.saveModePolicy, (_e, id, policy, section) =>
    agentService.saveModePolicy(id, policy, section),
  );
  ipcMain.handle(AgentIpc.resetModeBlock, (_e, id, blockId) =>
    agentService.resetModeBlock(id, blockId),
  );
  ipcMain.handle(AgentIpc.resetModePolicy, (_e, id) => agentService.resetModePolicy(id));
  ipcMain.handle(AgentIpc.resetModeProfile, (_e, id) => agentService.resetModeProfile(id));
  ipcMain.handle(AgentIpc.openModesDir, (_e, id?) => agentService.openModesDir(id));
  ipcMain.handle(AgentIpc.openModeFile, (_e, id, target) => agentService.openModeFile(id, target));
  ipcMain.handle(AgentIpc.assembleModePreview, (_e, req) => agentService.assembleModePreviewAsync(req));
  ipcMain.handle(AgentIpc.inspectRuntimeContext, (_e, taskId: string) =>
    agentService.inspectSavedRuntimeContext(taskId),
  );
  ipcMain.handle(AgentIpc.getTaskDiagnostics, (_e, taskId: string, limit?: number, offset?: number) =>
    agentService.getTaskDiagnostics(taskId, limit, offset),
  );
  ipcMain.handle(AgentIpc.listAgentLoadoutObservations, (_e, taskId: string, limit?: number) =>
    agentService.listAgentLoadoutObservations(taskId, limit),
  );
  ipcMain.handle(AgentIpc.listRuntimeContextSnapshots, (_e, taskId: string, limit?: number) =>
    agentService.listRuntimeContextSnapshots(taskId, limit),
  );
  ipcMain.handle(AgentIpc.clearRuntimeContextSnapshots, (_e, taskId?: string) =>
    agentService.clearRuntimeContextSnapshots(taskId),
  );
  ipcMain.handle(AgentIpc.clearRuntimeAudit, (_e, taskId?: string) =>
    agentService.clearRuntimeAudit(taskId),
  );

  // DB
  ipcMain.handle(DbIpc.listSpaces, () => agentService.readWorkspaceSpaces());
  // Renderer 只接收正常/显式归档任务；安全回收（trashed）任务保留在 DB 至 purge，但不应重启后“复活”。
  ipcMain.handle(DbIpc.listTasks, () => db.readNonTrashedTasks());
  ipcMain.handle(DbIpc.listProjects, (_e, includeArchived?: boolean) =>
    projectService.readList(includeArchived === true),
  );
  ipcMain.handle(DbIpc.getProject, (_e, id: string) => projectService.readDetails(id));
  ipcMain.handle(DbIpc.createProject, async (_e, request: ProjectCreateRequest) => {
    try {
      return { ok: true as const, project: await projectService.createAsync(request) };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(DbIpc.updateProject, async (_e, request: ProjectUpdateRequest) => {
    try {
      const result = { ok: true as const, project: await projectService.updateAsync(request) };
      libraryService.scheduleSemanticIndex();
      notifyProjectAttention(request.id);
      return result;
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(DbIpc.duplicateProject, async (_e, request: import("../shared/project-domain").ProjectDuplicateRequest) => {
    try {
      return { ok: true as const, project: await projectService.duplicateAsync(request) };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(DbIpc.archiveProject, async (_e, id: string, archived: boolean) => {
    try {
      const project = await projectService.archiveAsync(id, archived);
      if (archived) {
        await agentService.dispatchHostControl("cronDisableProject", { projectId: id }, { taskId: "__cron__" });
      }
      return { ok: true as const, project };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(DbIpc.deleteProject, (_e, id: string) => deleteProjectWithLifecycle(id, {
    db, projects: projectService, library: libraryService,
    cron: {
      withPlanMaintenance: fn => Promise.resolve(fn()),
      removeProjectData: () => { throw new Error("Core 项目删除服务尚未初始化"); },
      publishRemovedProjectJobs: jobIds => {
        for (const jobId of jobIds) broadcastToWindows(CronIpc.event, { type: "remove", id: jobId });
      },
    },
    cancelCadence: projectId => cadenceEngine?.cancel(projectId),
  }));

  const libraryResult = <T,>(fn: () => T): { ok: true; value: T } | { ok: false; error: string } => {
    try {
      return { ok: true, value: fn() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  const libraryAccessResult = async <T,>(fn: () => Promise<T>) => {
    try { return {ok:true as const, value:await fn()}; }
    catch (err) { return {ok:false as const, error:err instanceof Error ? err.message : String(err)}; }
  };
  ipcMain.handle(LibraryIpc.note, async (event, request: LibraryNoteOperation) => {
    const url = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href;
    if (!isMainAppWindowRequest(event, botManagementWindow, url)) return { ok: false, error: "仅 MyBuddy 主界面可用" };
    try {
      return { ok: true, value: await runLibraryNoteOperation(libraryService, browserHost, BrowserWindow.fromWebContents(event.sender), request) };
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle(LibraryIpc.snapshot, (_e, request?: import("../shared/library-ipc").LibrarySnapshotRequest) =>
    libraryService.readSnapshot(request),
  );
  ipcMain.handle(LibraryIpc.listItems, (_e, req: LibraryListItemsRequest) =>
    libraryService.readItems(req.spaceId, req.collectionId),
  );
  ipcMain.handle(LibraryIpc.getItem, (_e, id: string) => libraryService.readItemAsync(id));
  ipcMain.handle(LibraryIpc.createSpace, (_e, req: LibraryCreateSpaceRequest) =>
    libraryAccessResult(() => libraryService.createSpaceAsync(req)),
  );
  ipcMain.handle(LibraryIpc.ensureOwnedSpace, (_e, owner: import("../shared/library-ipc").LibraryOwnerScope) =>
    libraryAccessResult(() => libraryService.ensureOwnedSpaceAsync(owner)),
  );
  ipcMain.handle(LibraryIpc.renameSpace, (_e, req: LibraryRenameSpaceRequest) =>
    libraryAccessResult(() => libraryService.renameSpaceAsync(req.id, req.name)),
  );
  ipcMain.handle(LibraryIpc.deleteSpace, async (_e, id: string) => {
    try { await libraryService.deleteSpaceAsync(id); return { ok: true as const, value: undefined }; }
    catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle(LibraryIpc.createCollection, (_e, req: import("../shared/library-ipc").LibraryCreateCollectionRequest) =>
    libraryAccessResult(() => libraryService.createCollectionAsync(req)),
  );
  ipcMain.handle(LibraryIpc.renameCollection, (_e, req: import("../shared/library-ipc").LibraryRenameCollectionRequest) =>
    libraryAccessResult(() => libraryService.renameCollectionAsync(req)),
  );
  ipcMain.handle(LibraryIpc.moveCollection, (_e, req: import("../shared/library-ipc").LibraryMoveCollectionRequest) =>
    libraryAccessResult(() => libraryService.moveCollectionAsync(req)),
  );
  ipcMain.handle(LibraryIpc.deleteCollection, async (_e, id: string) => {
    try { await libraryService.deleteCollectionAsync(id); return { ok: true as const, value: undefined }; }
    catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle(LibraryIpc.createItem, async (_e, req: LibraryCreateItemRequest) => {
    try { return {ok:true, value:await libraryService.createItemAsync(req)}; }
    catch(error) { return {ok:false,error:error instanceof Error ? error.message : String(error)}; }
  });
  ipcMain.handle(LibraryIpc.updateItem, (_e, req: LibraryUpdateItemRequest) =>
    libraryAccessResult(() => libraryService.updateItemAsync(req)),
  );
  ipcMain.handle(LibraryIpc.deleteItem, async (_e, id: string) => {
    try { await libraryService.deleteItemAsync(id); return { ok: true as const, value: undefined }; }
    catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle(LibraryIpc.readContent, async (_e, id: string) => {
    try { return { ok: true as const, value: await libraryService.readContentAsync(id) }; }
    catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle(LibraryIpc.writeContent, async (_e, req: LibraryWriteContentRequest) => {
    try { return { ok: true as const, value: await libraryService.writeContentAsync(req) }; }
    catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle(LibraryIpc.importFile, async (_e, req: LibraryImportFileRequest) => {
    try { return { ok: true as const, value: await libraryService.importFileAsync(req) }; }
    catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle(LibraryIpc.pickAndImport, async (_e, req: { spaceId: string; collectionId?: string | null }) => {
    const win = BrowserWindow.getFocusedWindow();
    const pickOpts = {
      properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections">,
      filters: [
        { name: "资料库文件", extensions: ["md", "html", "htm", "csv", "txt", "docx", "xlsx", "pptx", "pdf", "png", "jpg", "jpeg", "webp", "svg"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    };
    const result = await showOpenFileDialog(win, pickOpts);
    if (result.canceled || result.filePaths.length === 0) return { ok: true as const, value: [] as import("../shared/library-ipc").LibraryItemDto[] };
    try {
      const items = [];
      for (const sourcePath of result.filePaths) {
        items.push(await libraryService.importFileAsync({ spaceId: req.spaceId, collectionId: req.collectionId, sourcePath }));
      }
      return { ok: true as const, value: items };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(LibraryIpc.markVisited, (_e, id: string) => libraryAccessResult(() => libraryService.visitItem(id)));
  ipcMain.handle(LibraryIpc.search, (_e, req: import("../shared/library-ipc").LibrarySearchRequest) =>
    libraryService.searchAsync(req),
  );
  ipcMain.handle(LibraryIpc.scopedDeepSearch, (event, req: import("../shared/library-ipc").LibraryScopedDeepSearchRequest) => {
    requireMaterialRetrievalWindow(event);
    return libraryService.deepSearchOwnedScope(req, async () => {
      const judge = await agentService.resolveLibraryEvidenceJudge();
      return (input, signal, validate) => judge(input, signal, () => {
        requireMaterialRetrievalWindow(event);
        return validate();
      });
    });
  });
  ipcMain.handle(LibraryIpc.readScopedEvidence, (event, req: import("../shared/library-ipc").LibraryScopedEvidenceRequest) => {
    requireMaterialRetrievalWindow(event);
    return libraryService.readScopedEvidence(req);
  });
  ipcMain.handle(LibraryIpc.previewUrl, (_e, id: string) => libraryService.previewUrl(id));
  ipcMain.handle(LibraryIpc.showInFolder, async (_e, id: string) => {
    try {
      const path = await libraryService.readItemLocation(id);
      shell.showItemInFolder(path);
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(LibraryIpc.createUrl, async (_e, req: import("../shared/library-ipc").LibraryCreateUrlRequest) => {
    try { return { ok: true as const, value: await libraryService.createUrlAsync(req) }; }
    catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle(LibraryIpc.saveArtifact, async (_e, req: import("../shared/library-ipc").LibrarySaveArtifactRequest) => {
    try { return {ok:true as const, value:await libraryService.saveArtifactAsync(req)}; }
    catch (error) { return {ok:false as const,error:error instanceof Error ? error.message : String(error)}; }
  });
  ipcMain.handle(LibraryIpc.favorite, (_e, req: import("../shared/library-ipc").LibraryFavoriteRequest) =>
    libraryAccessResult(() => libraryService.setFavorite(req)),
  );
  ipcMain.handle(LibraryIpc.attachToTask, (_e, req: import("../shared/library-ipc").LibraryAttachRequest) =>
    libraryAccessResult(() => libraryService.attachToTaskAsync(req)),
  );
  ipcMain.handle(LibraryIpc.detachFromTask, (_e, req: import("../shared/library-ipc").LibraryDetachRequest) =>
    libraryAccessResult(() => libraryService.detachFromTaskAsync(req)),
  );
  ipcMain.handle(LibraryIpc.listTaskReferences, (_e, taskId: string) =>
    libraryAccessResult(() => libraryService.readTaskReferences(taskId)),
  );

  /* ---------------- Workspace ↔ Library binding（Space / Collection） ---------------- */

  const projectNotes = new ProjectNotesService(db);
  ipcMain.handle(ProjectNotesIpc.read, (_e, projectId: string) => projectNotes.read(projectId));
  ipcMain.handle(ProjectNotesIpc.save, (_e, request: ProjectNoteSaveRequest) => projectNotes.save(request));
  const workspaceNotes = new WorkspaceNotesService(db);
  ipcMain.handle(WorkspaceNotesIpc.read, (_e, workspaceId: string) => workspaceNotes.read(workspaceId));
  ipcMain.handle(WorkspaceNotesIpc.save, (_e, request: import("../shared/workspace-notes").WorkspaceNoteSaveRequest) => workspaceNotes.save(request));

  ipcMain.handle(WorkspaceLibraryBindingIpc.list, (_e, workspaceId: string) =>
    readWorkspaceLibraryBindingView(db, libraryService, workspaceLibraryBindingService, workspaceId),
  );

  ipcMain.handle(WorkspaceLibraryBindingIpc.createFolder, async (_e, req: { workspaceId: string; librarySpaceId: string; name: string }) => {
    try {
      await libraryService.createWorkspaceFolder(req.workspaceId, req.librarySpaceId, req.name);
      return { ok: true, value: undefined };
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });

  const writeWorkspaceLibraryBinding = async (kind: "bind" | "unbind", req: WorkspaceLibraryBindingRequest) => {
    try {
      await workspaceLibraryBindingService.writeTarget(kind, req);
      return { ok: true as const, value: undefined };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  };
  ipcMain.handle(WorkspaceLibraryBindingIpc.bind, (_e, req: WorkspaceLibraryBindingRequest) => writeWorkspaceLibraryBinding("bind", req));
  ipcMain.handle(WorkspaceLibraryBindingIpc.unbind, (_e, req: WorkspaceLibraryBindingRequest) => writeWorkspaceLibraryBinding("unbind", req));
  ipcMain.handle(DbIpc.createProjectResource, (_e, request: ProjectResourceCreateRequest) =>
    projectService.createResourceAsync(request),
  );
  ipcMain.handle(DbIpc.updateProjectResource, (_e, request: ProjectResourceUpdateRequest) =>
    projectService.updateResourceAsync(request),
  );
  ipcMain.handle(DbIpc.deleteProjectResource, (_e, id: string) => projectService.deleteResourceAsync(id));
  ipcMain.handle(DbIpc.inspectProjectResources, (_e, projectId: string) =>
    projectContextResolver.inspectProjectResources(projectId),
  );
  ipcMain.handle(DbIpc.listProjectPosts, (_e, projectId: string) => projectService.listPosts(projectId));
  ipcMain.handle(DbIpc.createProjectPost, (_e, request: import("../shared/project-domain").ProjectPostCreateRequest) =>
    projectService.createPost(request),
  );
  ipcMain.handle(DbIpc.deleteProjectPost, (_e, id: string) => projectService.deletePost(id));
  ipcMain.handle(DbIpc.listProjectTodos, (_e, projectId: string) => projectService.readTodos(projectId));
  ipcMain.handle(DbIpc.createProjectTodo, (_e, request: ProjectTodoCreateRequest) => projectService.createTodoAsync(request));
  ipcMain.handle(DbIpc.updateProjectTodo, (_e, request: ProjectTodoUpdateRequest) => projectService.updateTodoAsync(request));
  ipcMain.handle(DbIpc.deleteProjectTodo, (_e, id: string) => projectService.deleteTodoAsync(id));
  ipcMain.handle(DbIpc.listProjectMemory, (_e, projectId: string) =>
    projectService.readMemoryList(projectId),
  );
  ipcMain.handle(DbIpc.createProjectMemory, async (_e, request: ProjectMemoryCreateRequest) => {
    try {
      const item = await projectService.createMemoryAsync(request);
      notifyProjectAttention(request.projectId);
      return item;
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  });
  ipcMain.handle(DbIpc.updateProjectMemory, async (_e, request: ProjectMemoryUpdateRequest) => {
    try {
      const item = await projectService.updateMemoryAsync(request);
      notifyProjectAttention(request.projectId);
      return item;
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  });
  ipcMain.handle(DbIpc.deleteProjectMemory, async (_e, request: ProjectMemoryDeleteRequest) => {
    await projectService.deleteMemoryAsync(request);
    notifyProjectAttention(request.projectId);
  });
  ipcMain.handle(DbIpc.getProjectAttention, (_e, projectId: string) => {
    try {
      projectService.generateActionProposals(projectId);
    } catch {
      /* 建议层失败不影响注意度 */
    }
    return attentionTracker.readAttention(projectId);
  });
  ipcMain.handle(DbIpc.listProjectEvents, (_e, projectId: string, limit?: number) =>
    projectService.readProjectEvents(projectId, limit),
  );
  ipcMain.handle(DbIpc.promoteProjectEvent, async (_e, request: import("../shared/project-domain").ProjectEventPromoteRequest) => {
    // UI 路径固定 promotedBy=user（不信任 renderer 声明）；Agent 路径走扩展（固定 agent）
    const result = await projectEventPromoter.promoteAsync(request.eventId, { ...request, promotedBy: "user" });
    if (result.targetKind !== "todo") notifyProjectAttention(result.promotion.projectId);
    broadcastToWindows(DbIpc.projectEventsChanged, { projectId: result.promotion.projectId });
    return result;
  });
  ipcMain.handle(
    DbIpc.ingestProjectDocument,
    (_e, projectId: string, request: { title: string; body: string; ref?: string }) =>
      // 文档/纪要文本 → 事件（source=document；onIngested 已接线 attention 刷新 + 活动流广播）
      projectEventIngestor.ingestDocumentAsync(projectId, request),
  );
  ipcMain.handle(DbIpc.importProjectFile, (_e, projectId: string, sourcePath: string) =>
    // 文件 → 项目资料库真源 + document 事件（幂等按文件内容哈希；onIngested 负责刷新）
    projectDocumentImporter.importFile(projectId, sourcePath),
  );
  ipcMain.handle(DbIpc.pickImportFile, async () => {
    const win = BrowserWindow.getFocusedWindow();
    const options: Electron.OpenDialogOptions = {
      title: "选择要导入项目事件的文档",
      properties: ["openFile"],
      filters: [
        { name: "文档", extensions: ["md", "markdown", "txt", "docx", "doc", "pptx", "ppt", "xlsx", "xls", "pdf", "html", "htm", "csv"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    };
    const result = await showOpenFileDialog(win, options);
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });
  // triage 状态（工作流元数据，不参与派生）：仅广播活动流刷新，绝不触发 attention
  ipcMain.handle(DbIpc.dismissProjectEvent, async (_e, projectId: string, eventId: string) => {
    const updated = await projectService.writeProjectEventTriage(projectId, eventId, "dismissed");
    broadcastToWindows(DbIpc.projectEventsChanged, { projectId });
    return updated;
  });
  ipcMain.handle(DbIpc.reopenProjectEvent, async (_e, projectId: string, eventId: string) => {
    const updated = await projectService.writeProjectEventTriage(projectId, eventId, "open");
    broadcastToWindows(DbIpc.projectEventsChanged, { projectId });
    return updated;
  });
  ipcMain.handle(DbIpc.acknowledgeProjectAttention, async (_e, projectId: string) => {
    const digest = await attentionTracker.acknowledgeRead(projectId);
    if (digest) broadcastToWindows(DbIpc.projectAttentionChanged, digest);
    return digest;
  });
  ipcMain.handle(DbIpc.pinProjectItem, async (_e, request: import("../shared/project-domain").ProjectContextPinRequest) => {
    try {
      return await projectService.pinProjectItemAsync(request);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  });
  ipcMain.handle(DbIpc.unpinProjectItem, async (_e, request: import("../shared/project-domain").ProjectContextUnpinRequest) => {
    try {
      await projectService.unpinProjectItemAsync(request);
      return { ok: true as const };
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  });
  ipcMain.handle(DbIpc.listProjectPins, async (_e, projectId: string) => {
    try {
      return await projectService.listProjectPinsAsync(projectId);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  });
  ipcMain.handle(DbIpc.getProjectStatus, (_e, projectId: string) => projectService.readStatusSnapshot(projectId));
  ipcMain.handle(DbIpc.recordProjectReview, async (_e, request: { projectId: string; note?: string }) => {
    try {
      const profile = await agentService.getSoul().catch(() => undefined);
      const owner = profile?.name?.trim() || "UI";
      return await projectService.recordReviewAsync(request.projectId, request.note, owner);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  });
  ipcMain.handle(DbIpc.getProjectActions, (_e, projectId: string) => {
    try {
      return projectService.generateActionProposals(projectId);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  });
  ipcMain.handle(DbIpc.upsertSpace, async (_e, space: SpaceDto) => {
    try {
      return { ok: true as const, space: await db.writeWorkspaceUpsert(space) };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  const executionFailureRepository = new ExecutionFailureRepository(db.fixtureConnection, db.runtimeAuditReader);
  ipcMain.handle(DbIpc.listExecutionFailures, (_e, taskId: string) => executionFailureRepository.listForDisplay(taskId));
  ipcMain.handle(DbIpc.dismissExecutionFailure, (_e, taskId: string, id: string) => executionFailureRepository.dismissForDisplay(taskId, id));
  ipcMain.handle(DbIpc.previewProjectFolder, (_e, projectId: string, path: string) => projectFolderRelocation.previewAsync(projectId, path));
  ipcMain.handle(DbIpc.commitProjectFolder, async (_e, token: string) => {
    await artifactDomainService.runWithArtifactWrites(() => projectFolderRelocation.commit(token));
    return { ok: true };
  });
  ipcMain.handle(DbIpc.renameSpace, async (_e, id: string, name: string) => {
    try {
      await db.writeWorkspaceRename(id, name);
      return { ok: true as const };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  ipcMain.handle(DbIpc.setWorkspaceIcon, (_e, id: string, icon: NonNullable<SpaceDto["icon"]> | null) =>
    db.writeWorkspaceIcon(id, icon),
  );
  const refreshTaskProjects = (...ids: Array<string | null | undefined>) => {
    for (const projectId of new Set(ids.filter((id): id is string => Boolean(id)))) {
      broadcastToWindows(DbIpc.projectTaskChanged, { projectId });
      notifyProjectAttention(projectId);
    }
  };
  ipcMain.handle(DbIpc.upsertTask, async (_e, task, expectedTitle?: string | null) => {
    // Cockpit 即时刷新：任务绑定变化（含解绑/改绑）广播新旧项目（不 bump project.updated_at，避免会话重建扰动）
    const prevProjectId = await db.writeTaskRecord(isTaskWorktreeId(task?.id) && !await db.readTask(task.id, { includeExpertBinding: false })
      ? { ...task, cwd: resolveTaskWorktreeCwd(task.id) }
      : task, {
        preserveTitle: expectedTitle !== undefined, expectedTitle: expectedTitle ?? undefined,
        preserveWorkspace: expectedTitle !== undefined,
      });
    refreshTaskProjects(task?.projectId, prevProjectId);
  });
  ipcMain.handle(DbIpc.editTaskSidebar, async (_e, edit: import("../shared/agent-ipc").TaskSidebarEdit) => {
    const projectId = await db.writeTaskSidebar(edit, () => isTaskWorktreeId(edit.id) ? resolveTaskWorktreeCwd(edit.id) : undefined);
    refreshTaskProjects(projectId);
  });
  // P1.5：delete = 安全回收（不 rm -rf、不立即删 Artifact）；archive 只改状态不移动目录
  ipcMain.handle(DbIpc.deleteTask, async (_e, id: string) => {
    if (!taskLifecycle) throw new Error("TaskExecutionWorkspaceLifecycle 尚未初始化");
    const prevProjectId = (await db.readTask(id, { includeExpertBinding: false }))?.projectId;
    await closeOfficeNativeTask(id);
    await taskLifecycle.trash(id);
    dots.refresh();
    broadcastToWindows(DotsIpc.changed, null);
    try { await workGraphService.cleanupByNodeAsync("task", id); } catch (error) { console.warn("[WorkGraph] cleanupByNodeAsync(task) failed:", id, error); }
    if (prevProjectId) {
      broadcastToWindows(DbIpc.projectTaskChanged, { projectId: prevProjectId });
      notifyProjectAttention(prevProjectId);
    }
  });
  ipcMain.handle(DbIpc.archiveTask, async (_e, id: string, archived: boolean) => {
    if (!taskLifecycle) {
      await db.archiveTaskAsync(id, archived);
    } else {
      await taskLifecycle.writeArchive(id, archived);
    }
    dots.refresh();
    broadcastToWindows(DotsIpc.changed, null);
  });
  // 侧栏绿点确认：只写 done_acked_at（不碰 updated_at），无需经过生命周期回收流程。
  ipcMain.handle(DbIpc.ackTaskDone, async (_e, id: string, ackedAt?: number) => {
    await db.writeTaskDoneAck(id, ackedAt);
  });
  ipcMain.handle(DbIpc.setTaskDueDate, async (_e, id: string, dueAt: number | null) => {
    const projectId = await db.writeTaskDueDate(id, dueAt);
    if (projectId) {
      broadcastToWindows(DbIpc.projectTaskChanged, { projectId });
      notifyProjectAttention(projectId);
    }
  });
  // 回收站：删除 = 可恢复回收（保留期见 shared/archive-deletion.ts 的 TRASH_RETENTION_DAYS），
  // 必须可见可恢复，否则被删除的数据既回不来也清不掉。
  ipcMain.handle(TrashIpc.list, () => taskLifecycle?.listTrashedTasks() ?? []);
  ipcMain.handle(TrashIpc.restore, async (_e, id: string) => {
    if (!taskLifecycle) throw new Error("TaskExecutionWorkspaceLifecycle 尚未初始化");
    await taskLifecycle.restoreFromTrash(id);
    const restored = await db.readTask(id) ?? null;
    if (restored?.projectId) {
      broadcastToWindows(DbIpc.projectTaskChanged, { projectId: restored.projectId });
      notifyProjectAttention(restored.projectId);
    }
    return restored;
  });
  ipcMain.handle(ArchivedContentDeletionIpc.purge, async (_e, request: ArchivedContentDeletionRequest) => {
    const { result, projectIds } = await archivedContentDeletion.purgeWithProjects(request);
    for (const projectId of projectIds) {
      broadcastToWindows(DbIpc.projectTaskChanged, { projectId });
      notifyProjectAttention(projectId);
    }
    return result;
  });
  ipcMain.handle(DbIpc.deleteSpace, async (_e, id: string) => {
    const result = await deleteEmptyWorkspace(db, id, [
      { name: "工作空间工具", run: () => gadgetService.deleteByWorkspace(id) },
      { name: "空间关联", run: () => workGraphService.cleanupByNodeAsync("workspace", id) },
      { name: "终端", run: () => { terminalHost?.close({ workspaceId: id }); } },
    ]);
    if (result.ok && result.warning) console.warn(`[WorkspaceDeletion] ${result.warning}`);
    return result;
  });
  ipcMain.handle(DbIpc.archiveSpace, async (_e, id: string, archived: boolean) => {
    await db.writeSpaceArchive(id, archived);
    dots.refresh();
    broadcastToWindows(DotsIpc.changed, null);
  });
  ipcMain.handle(DbIpc.moveSpace, async (_e, req: { spaceId: string; targetParentId: string | null; targetIndex?: number }) => {
    try {
      // P3-2：显式 pick 仅 targetIndex，不透传 targetSortOrder（DB 内兼容分支保留，但 IPC 不暴露）
      await db.writeWorkspaceSpaceMove({ spaceId: req.spaceId, targetParentId: req.targetParentId, targetIndex: req.targetIndex });
      dots.refresh();
      libraryService.scheduleSemanticIndex();
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(DbIpc.moveTaskInWorkspaceTree, async (_e, req: { taskId: string; targetSpaceId: string | null; targetIndex?: number }) => {
    try {
      // P3-2：显式 pick 仅 targetIndex，不透传 targetSortOrder
      await db.writeWorkspaceTaskMove({ taskId: req.taskId, targetSpaceId: req.targetSpaceId, targetIndex: req.targetIndex });
      dots.refresh();
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(DbIpc.listTaskWriteGrants, (_e, taskId: string) => {
    return db.readTaskWriteGrants(taskId);
  });
  ipcMain.handle(DbIpc.deleteTaskWriteGrant, (_e, taskId: string, path: string) => {
    // 必须经 AgentService：DB 删除 + 存活会话 policy 立即内存失效（撤销后同会话不得继续放行）
    return agentService.revokeTaskWriteGrantAsync(taskId, path);
  });
  ipcMain.handle(DbIpc.getSemanticIndexStats, () => libraryService.readSemanticIndexStats());
  ipcMain.handle(DbIpc.getSemanticModelStatus, async () => {
    try {
      const { status, error, modelsRoot } = await getSemanticRuntime(undefined, db.runtimeAuditReader).getModelStatus();
      return { status, error, modelsRoot };
    } catch (e) { return { status: "failed", error: String(e), modelsRoot: "" }; }
  });
  ipcMain.handle(DbIpc.getSoul, () => agentService.getSoul());
  ipcMain.handle(DbIpc.updateSoul, (_e, partial) => agentService.updateSoul(partial));

  // Workspace Shared Context UI foundation (typed, no raw upsert bypass; single promote chain)
  ipcMain.handle(WorkspaceIpc.getView, async (_e, req: { currentSpaceId?: string | null; taskId?: string | null } | null) => {
    try {
      if (!workspaceSharedContextService) {
        return {
          currentSpaceId: req?.currentSpaceId ?? null,
          currentSpaceName: null,
          parentId: null,
          parentName: null,
          isRoot: false,
          hasParent: false,
          isStandalone: true,
          memoryEnabled: false,
          effectiveArchived: false,
          ancestorChain: [],
          blocks: [],
          grouped: { local: [], inherited: [], promoted: [] },
          totalCount: 0,
          message: "服务未就绪",
        };
      }
      const memoryEnabled = agentService.getAppSettings().memoryEnabled;
      const currentSpaceId = (req?.currentSpaceId ?? null) as string | null;
      const taskId = (req?.taskId ?? null) as string | null;
      return await workspaceSharedContextService.readView({ currentSpaceId, taskId, memoryEnabled });
    } catch (err) {
      return {
        currentSpaceId: req?.currentSpaceId ?? null,
        currentSpaceName: null,
        parentId: null,
        parentName: null,
        isRoot: false,
        hasParent: false,
        isStandalone: true,
        memoryEnabled: false,
        effectiveArchived: false,
        ancestorChain: [],
        blocks: [],
        grouped: { local: [], inherited: [], promoted: [] },
        totalCount: 0,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  });
  // Phase 6 Work Graph — typed relation (centralized validation, no Context/Permission change)
  ipcMain.handle(WorkGraphIpc.addEdge, async (_e, req: WorkGraphAddEdgeRequest) => {
    try {
      const r = await workGraphService.writeEdge(req);
      return { ok: true as const, edge: r.edge, created: r.created };
    } catch (err) { return { ok: false as const, error: err instanceof Error ? err.message : String(err) }; }
  });
  ipcMain.handle(WorkGraphIpc.removeEdge, async (_e, id: string) => {
    try {
      const removed = await workGraphService.deleteEdge(id);
      return { ok: true as const, removed };
    } catch (err) { return { ok: false as const, error: err instanceof Error ? err.message : String(err) }; }
  });
  ipcMain.handle(WorkGraphIpc.listOutgoing, async (_e, req: WorkGraphListRequest) => {
    try { return await workGraphService.readEdges("outgoing", req.type, req.id, req.relation); } catch (err) { throw new Error(err instanceof Error ? err.message : String(err)); }
  });
  ipcMain.handle(WorkGraphIpc.listIncoming, async (_e, req: WorkGraphListRequest) => {
    try { return await workGraphService.readEdges("incoming", req.type, req.id, req.relation); } catch (err) { throw new Error(err instanceof Error ? err.message : String(err)); }
  });
  ipcMain.handle(WorkGraphIpc.listRelated, async (_e, req: WorkGraphListRequest) => {
    try { return await workGraphService.readEdges("related", req.type, req.id, req.relation); } catch (err) { throw new Error(err instanceof Error ? err.message : String(err)); }
  });
  // Phase 10: integrity / repair (explicit, previewable, reversible — never silent on boot)
  ipcMain.handle(WorkGraphIpc.checkIntegrity, () => scanIntegrity(db));
  ipcMain.handle(WorkGraphIpc.previewRepair, (_e, report: IntegrityReport) => previewRepair(db, report));
  ipcMain.handle(WorkGraphIpc.applyRepair, (_e, preview: RepairPreview) => applyRepair(db, preview));
  ipcMain.handle(WorkGraphIpc.observability, () => workGraphService.observability());
  ipcMain.handle(WorkGraphIpc.benchmark, () => workGraphService.benchmark());

  ipcMain.handle(WorkspaceIpc.promote, async (_e, req: { itemId: string; fromSpaceId: string }) => {
    try {
      if (!agentService.getAppSettings().memoryEnabled) {
        return { ok: false as const, error: "记忆已关闭，共享上下文未启用" };
      }
      if (!workspaceSharedContextService) return { ok: false as const, error: "服务未就绪" };
      if (!req?.itemId || !req?.fromSpaceId) return { ok: false as const, error: "参数缺失" };
      const result = await workspaceSharedContextService.promoteAsync(req.itemId, req.fromSpaceId);
      if (!result.ok) return { ok: false as const, error: result.error };
      // Promote success: broadcast memoryChanged for parent (renderer refresh)
      try {
        broadcastToWindows(DbIpc.memoryChanged, { scope: "space", spaceId: result.targetParentId });
      } catch {}
      return { ok: true as const, targetParentId: result.targetParentId, alreadyExisted: result.alreadyExisted };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Unified Memory Kernel IPC (single truth for Global/Workspace/Project/Task).
  ipcMain.handle(MemoryOrganizationIpc.latest, () => agentService.kernelMemoryOrganization());
  ipcMain.handle(MemoryOrganizationIpc.start, (_e, resumeId?: string) => agentService.startKernelMemoryOrganization(resumeId));
  ipcMain.handle(MemoryOrganizationIpc.pause, (_e, id: string) => agentService.pauseKernelMemoryOrganization(id));
  ipcMain.handle(MemoryOrganizationIpc.apply, (_e, id: string) => agentService.applyKernelMemoryOrganization(id));
  ipcMain.handle(MemoryOrganizationIpc.undo, (_e, id: string) => agentService.undoKernelMemoryOrganization(id));
  ipcMain.handle(MemoryOrganizationIpc.dismiss, (_e, id: string) => agentService.dismissKernelMemoryOrganization(id));
  ipcMain.handle(MemoryIpc.list, (_e, request?: import("../shared/memory-kernel").MemoryListRequest | number) => agentService.listKernelMemory(request));
  ipcMain.handle(MemoryIpc.turns, (_e, request?: import("../shared/memory-kernel").MemoryTurnListRequest) => agentService.listKernelMemoryTurns(request));
  ipcMain.handle(MemoryIpc.getTurn, (_e, id: string) => agentService.getKernelMemoryTurn(id));
  ipcMain.handle(MemoryIpc.memoriesForTurn, (_e, turnId: string) => agentService.memoriesForKernelTurn(turnId));
  ipcMain.handle(MemoryIpc.search, (_e, request: MemorySearchRequest) => agentService.searchKernelMemory(request));
  ipcMain.handle(MemoryIpc.get, (_e, id: string) => agentService.getKernelMemory(id));
  ipcMain.handle(MemoryIpc.create, (_e, request: MemoryCreateRequest) => agentService.createKernelMemoryAsync(request));
  ipcMain.handle(MemoryIpc.update, (_e, request: MemoryUpdateRequest) => agentService.updateKernelMemoryAsync(request));
  ipcMain.handle(MemoryIpc.forget, (_e, ids: string | string[]) => agentService.forgetKernelMemories(Array.isArray(ids) ? ids : [ids]));
  ipcMain.handle(MemoryIpc.promote, (_e, id: string, scopeType: MemoryScopeType, scopeId?: string) => agentService.promoteKernelMemory(id, scopeType, scopeId));
  ipcMain.handle(MemoryIpc.detachScope, (_e, id: string, scopeType: MemoryScopeType, scopeId?: string) => agentService.detachKernelMemoryScope(id, scopeType, scopeId));
  ipcMain.handle(MemoryIpc.retryFailedTurns, () => agentService.retryKernelFailedTurns());
  ipcMain.handle(MemoryIpc.extractPendingTurns, () => agentService.extractKernelPendingTurns());
  ipcMain.handle(MemoryIpc.turnTasks, () => agentService.readKernelMemoryTurnTasks());
  ipcMain.handle(MemoryIpc.deleteAllTurns, () => agentService.deleteAllKernelMemoryTurns());
  ipcMain.handle(MemoryIpc.deleteTurns, (_e, ids: string[]) => agentService.deleteKernelMemoryTurns(ids));
  ipcMain.handle(MemoryIpc.dismissProjection, (_e, id: string, kind: "scenario" | "profile") => agentService.dismissKernelProjection(id, kind));
  ipcMain.handle(MemoryIpc.deleteProjectionRecords, (_e, request: import("../shared/memory-kernel").MemoryProjectionDeleteRequest) => agentService.deleteKernelProjectionRecords(request));
  ipcMain.handle(MemoryIpc.restoreProjection, (_e, id: string) => agentService.restoreKernelProjection(id));
  ipcMain.handle(MemoryIpc.dismissedProjections, () => agentService.listKernelDismissedProjections());
  ipcMain.handle(MemoryIpc.generateL2Proposals, () => agentService.generateKernelL2Proposals());
  ipcMain.handle(MemoryIpc.generateL3Proposals, () => agentService.generateKernelL3Proposals());
  ipcMain.handle(MemoryIpc.projectionProposals, () => agentService.listKernelProjectionProposals());
  ipcMain.handle(MemoryIpc.approveProjectionProposal, (_e, id: string) => agentService.approveKernelProjectionProposal(id));
  ipcMain.handle(MemoryIpc.rejectProjectionProposal, (_e, id: string) => agentService.rejectKernelProjectionProposal(id));
  ipcMain.handle(MemoryIpc.restoreProjectionProposal, (_e, id: string) => agentService.restoreKernelProjectionProposal(id));
  ipcMain.handle(MemoryIpc.history, (_e, id: string) => agentService.kernelMemoryHistory(id));
  ipcMain.handle(MemoryIpc.candidates, (_e, status?: import("../shared/memory-kernel").MemoryCandidateDto["status"], limit?: number) => agentService.kernelMemoryCandidates(status, limit));
  ipcMain.handle(MemoryIpc.resolveCandidate, (_e, id: string, decision: "approve" | "reject") => agentService.resolveKernelMemoryCandidate(id, decision));
  ipcMain.handle(MemoryIpc.stats, () => agentService.kernelMemoryStats());
  ipcMain.handle(MemoryIpc.scenarios, (_e, limit?: number) => agentService.kernelMemoryScenarios(limit));
  ipcMain.handle(MemoryIpc.coreProfiles, (_e, limit?: number) => agentService.kernelMemoryCoreProfiles(limit));
  ipcMain.handle(MemoryIpc.skillCandidates, (_e, status?: import("../shared/memory-kernel").MemorySkillCandidateStatus, limit?: number) => agentService.kernelMemorySkillCandidates(status, limit));
  ipcMain.handle(AnswerRoutingIpc.list, () => agentService.answerRouting.readList());
  ipcMain.handle(NativeHooksIpc.list, () => agentService.nativeHooks.list());
  ipcMain.handle(NativeImprovementIpc.report, () => agentService.nativeImprovement.report());
  ipcMain.handle(NativeImprovementIpc.child, (_e, task, conversation) => agentService.nativeImprovement.child(task,conversation));
  ipcMain.handle(NativeImprovementIpc.review, () => agentService.nativeImprovement.review());
  ipcMain.handle(NativeImprovementIpc.source, (_e, key, task, conversation, entry) => agentService.nativeImprovement.source(key,task,conversation,entry));
  ipcMain.handle(NativeImprovementIpc.disable, (_e, key, generation) => agentService.nativeImprovement.disable(key, generation));
  ipcMain.handle(NativeHooksIpc.publish, (_e, draft, base) => agentService.nativeHooks.publish(draft, base));
  ipcMain.handle(NativeHooksIpc.activate, (_e, id, generation, revision, enabled) => agentService.nativeHooks.activate(id, generation, revision, enabled));
  ipcMain.handle(NativeHooksIpc.receipts, (_e, id) => agentService.nativeHooks.receipts(id));
  ipcMain.handle(MaterialRetrievalIpc.getSettings, () => readMaterialRetrievalSettings(db));
  ipcMain.handle(MaterialRetrievalIpc.setSettings, async (event, patch) => {
    requireMaterialRetrievalWindow(event);
    if (patch.decisionModel != null) {
      const models = await agentService.listModels();
      requireMaterialRetrievalWindow(event);
      if (!models.some(model => model.id === patch.decisionModel && model.available !== false &&
          model.enabled !== false && model.kind !== "image-generation")) {
        throw new Error("请选择已启用且可用的决策模型");
      }
    }
    const settings = await writeMaterialRetrievalSettings(db, patch);
    if (patch.mode !== undefined) libraryService.scheduleSemanticIndex();
    return settings;
  });
  ipcMain.handle(MaterialRetrievalIpc.getScope, (_e, scope) => readMaterialRetrievalScope(db, scope));
  ipcMain.handle(MaterialRetrievalIpc.setScope, async (event, scope, mode) => {
    requireMaterialRetrievalWindow(event);
    const settings = await writeMaterialRetrievalScope(db, scope, mode);
    libraryService.scheduleSemanticIndex();
    return settings;
  });
  ipcMain.handle(AnswerRoutingIpc.save, (_e, draft, version) => agentService.answerRouting.saveSettings(draft, version));
  ipcMain.handle(AnswerRoutingIpc.remove, (_e, id, revision) => agentService.answerRouting.removeSettings(id, revision));
  ipcMain.handle(AnswerRoutingIpc.preview, (_e, query, projectId) => agentService.answerRouting.readPreview(query, projectId));
  ipcMain.handle(AnswerRoutingIpc.history, (_e, turn) => agentService.answerRouting.readHistory(turn));
  ipcMain.handle(AnswerRoutingIpc.versions, (_e, id) => agentService.answerRouting.readVersions(id));
  ipcMain.handle(AnswerRoutingIpc.restore, (_e, id, revision) => agentService.answerRouting.restoreSettings(id, revision));
  ipcMain.handle(AnswerRoutingIpc.suggest, (_e, teaching, question, answer) => agentService.suggestAnswerRule(teaching, question, answer));
  ipcMain.handle(MemoryIpc.skillLearningStatus, () => agentService.kernelSkillLearningStatus());
  ipcMain.handle(MemoryIpc.deleteSkillHistory, (_e, request: import("../shared/memory-kernel").MemorySkillHistoryDeleteRequest) => agentService.deleteKernelSkillHistory(request));
  ipcMain.handle(MemoryIpc.distillSkills, (_e, action: "start" | "pause") => agentService.distillKernelSkills(action));
  ipcMain.handle(MemoryIpc.refreshSkillCandidates, () => agentService.refreshKernelMemorySkillCandidates());
  ipcMain.handle(MemoryIpc.approveSkillCandidate, (_e, id: string) => agentService.approveKernelMemorySkillCandidate(id));
  ipcMain.handle(MemoryIpc.rejectSkillCandidate, (_e, id: string) => agentService.rejectKernelMemorySkillCandidate(id));
  ipcMain.handle(MemoryIpc.skillEffectiveness, (_e, limit?: number, invokedOnly?: boolean) => agentService.kernelSkillEffectiveness(limit, invokedOnly));
  ipcMain.handle(MemoryIpc.skillEffectivenessSummary, (_e, limit?: number) => agentService.kernelSkillEffectivenessSummary(limit));
  ipcMain.handle(MemoryIpc.setSkillFeedback, (_e, id: string, kind: import("../shared/memory-kernel").MemorySkillFeedbackKind | null, note?: string) => agentService.setKernelSkillFeedback(id, kind, note));
  ipcMain.handle(MemoryIpc.skillRevisionCandidates, (_e, status?: import("../shared/memory-kernel").MemorySkillRevisionStatus, limit?: number) => agentService.kernelSkillRevisionCandidates(status, limit));
  ipcMain.handle(MemoryIpc.refreshSkillRevisionCandidates, () => agentService.refreshKernelSkillRevisionCandidates());
  ipcMain.handle(MemoryIpc.approveSkillRevisionCandidate, (_e, id: string) => agentService.approveKernelSkillRevisionCandidate(id));
  ipcMain.handle(MemoryIpc.rejectSkillRevisionCandidate, (_e, id: string) => agentService.rejectKernelSkillRevisionCandidate(id));
  ipcMain.handle(MemoryIpc.reindexSemantic, (_e, limit?: number) => agentService.reindexKernelMemory(limit));

  // Cron (single instance owned by PiNodeHost; Main forwards IPC via pi_control)
  ipcMain.handle(CronIpc.list, () => agentService.dispatchHostControl("cronList", {}, { taskId: "__cron__" }));
  ipcMain.handle(CronIpc.overview, () => agentService.dispatchHostControl("cronOverview", {}, { taskId: "__cron__" }));
  ipcMain.handle(CronIpc.runs, (_e, limit?: number) => agentService.dispatchHostControl("cronRuns", { limit }, { taskId: "__cron__" }));
  ipcMain.handle(CronIpc.upsert, async (_e, job: CronJobDto) => {
    const saved = await agentService.dispatchHostControl<CronJobDto>("cronUpsert", { job }, { taskId: "__cron__" });
    broadcastToWindows(CronIpc.event, { type: "upsert", job: saved });
    return saved;
  });
  ipcMain.handle(CronIpc.setEnabled, async (_e, id: string, enabled: boolean) => {
    await agentService.dispatchHostControl("cronSetEnabled", { id, enabled }, { taskId: "__cron__" });
  });
  ipcMain.handle(CronIpc.remove, async (_e, id: string) => {
    await agentService.dispatchHostControl("cronRemove", { id }, { taskId: "__cron__" });
    broadcastToWindows(CronIpc.event, { type: "remove", id });
  });
  ipcMain.handle(CronIpc.runNow, async (_e, id: string) => {
    await agentService.dispatchHostControl("cronRunNow", { id }, { taskId: "__cron__" });
  });

  // Gateway
  ipcMain.handle(GatewayIpc.weixinQrStart, (_e, approved: boolean, dotsConsent?: boolean) => gatewayService.startWeixinQrLogin(approved, dotsConsent));
  ipcMain.handle(GatewayIpc.qqQrStart, (_e, approved: boolean, dotsConsent?: boolean) => gatewayService.startQQQrLogin(approved, dotsConsent));
  ipcMain.handle(GatewayIpc.weixinQrState, () => gatewayService.getWeixinQrLoginState());
  ipcMain.handle(GatewayIpc.qqQrState, () => gatewayService.getQQQrLoginState());
  ipcMain.handle(GatewayIpc.weixinQrCancel, (_e, sessionId?: string) => gatewayService.cancelWeixinQrLogin(sessionId));
  ipcMain.handle(GatewayIpc.qqQrCancel, (_e, sessionId?: string) => gatewayService.cancelQQQrLogin(sessionId));
  ipcMain.handle(GatewayIpc.status, () => gatewayService.status());
  const guardRegistration = (event: Electron.IpcMainInvokeEvent) => {
    if (!isMainAppWindowRequest(event, botManagementWindow,
      process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) throw new Error("只能从应用主窗口配置扫码接入");
  };
  ipcMain.handle(GatewayIpc.registrationStart, (event, provider, approved, dotsConsent) => { guardRegistration(event); return gatewayService.startBusinessRegistration(provider, approved, dotsConsent); });
  ipcMain.handle(GatewayIpc.registrationState, (event, provider) => { guardRegistration(event); return gatewayService.getBusinessRegistration(provider); });
  ipcMain.handle(GatewayIpc.registrationFinish, (event, provider, sessionId, details) => { guardRegistration(event); return gatewayService.finishBusinessRegistration(provider, sessionId, details); });
  ipcMain.handle(GatewayIpc.registrationCancel, (event, provider, sessionId) => { guardRegistration(event); return gatewayService.cancelBusinessRegistration(provider, sessionId); });
  ipcMain.handle(GatewayIpc.listChannels, () => gatewayService.listChannels());
  ipcMain.handle(
    GatewayIpc.connect,
    async (_e, channelId: string, config: Record<string, unknown>) =>
      gatewayService.connect(channelId, config),
  );
  ipcMain.handle(GatewayIpc.disconnect, async (_e, channelId: string) =>
    gatewayService.disconnect(channelId),
  );
  ipcMain.handle(GatewayIpc.getChannelConfig, (_e, channelId: string) =>
    gatewayService.getChannelConfig(channelId),
  );
  ipcMain.handle(GatewayIpc.listMessages, (_e, req: GatewayListMessagesRequest) =>
    gatewayService.listMessages(req ?? {}),
  );

  // Artifact Domain（V3.5 Wave 2 双系统施工态：通道已通，renderer 暂未消费）
  ipcMain.handle(ArtifactDomainIpc.get, async (_e, req: ArtifactDomainGetRequest) => {
    const artifact = await artifactDomainService.readDescriptor(req.artifactId);
    return { artifact };
  });
  ipcMain.handle(ArtifactDomainIpc.list, async (_e, req: ArtifactDomainTaskRequest) => {
    const artifacts = (await artifactDomainService.readTaskSnapshots([req.taskId]))[0]?.artifacts ?? [];
    return { artifacts, state: artifacts.length ? "ready" : "unloaded" };
  });
  ipcMain.handle(ArtifactDomainIpc.snapshot, async (_e, req: ArtifactDomainTaskRequest) => {
    // lazy hydrate（§21-23）：task 级快照，含 load state；首次 hydrate 前跑一次性 legacy migration
    try {
      if (artifactLegacySource) await ensureTaskLegacyMigrated(artifactDomainService, artifactLegacySource, req.taskId);
    } catch (err) {
      // 迁移失败不毁 history（隔离）；snapshot 返回 error state，允许 retry（3B.4/M6）
      console.error("[ArtifactDomain] legacy migration failed:", err);
      return { taskId: req.taskId, artifacts: [], revision: 0, state: "error", error: err instanceof Error ? err.message : String(err) };
    }
    const [snapshot] = await artifactDomainService.readTaskSnapshots([req.taskId]);
    if (!snapshot) return { taskId: req.taskId, artifacts: [], revision: 0, state: "ready" };
    const { legacyMigrated: _legacyMigrated, ...current } = snapshot;
    return current;
  });
  ipcMain.handle(ArtifactDomainIpc.snapshotBatch, (_e, req: ArtifactSnapshotBatchRequest) => {
    const ids = req?.taskIds;
    if (!Array.isArray(ids) || ids.length > ARTIFACT_SNAPSHOT_BATCH_SIZE ||
        ids.some(id => typeof id !== "string" || id.length === 0)) {
      throw new Error("任务成果批量请求无效");
    }
    return readArtifactSnapshotBatch(artifactDomainService, artifactLegacySource, ids);
  });
  ipcMain.handle(ArtifactDomainIpc.register, async (_e, req: ArtifactDomainRegisterRequest) => {
    // 3C：Artifact create 唯一通道（openLocalFile/openWorkspaceFile/ensureCanvasArtifact/Agent ingest）
    return artifactDomainService.register(req);
  });
  ipcMain.handle(ArtifactDomainIpc.readContent, async (_e, req: ArtifactDomainReadContentRequest) => {
    // 3C：内容解析（managed→storage；workspace-file→fs+root 边界）
    // inline：renderer 只拿协议 URL + 尺寸元数据，位图 base64 一律不过 IPC。
    return artifactDomainService.readContent(req.artifactId, { inline: true });
  });
  ipcMain.handle(ArtifactDomainIpc.removeTask, (_e, req: ArtifactDomainTaskRequest) => {
    // task 生命周期（3B.6）：DB/Registry/storage 全清理，removed 事件广播
    return artifactDomainService.removeByTask(req.taskId);
  });
  ipcMain.handle(ArtifactDomainIpc.remove, async (_e, req: ArtifactDomainRemoveRequest) => {
    const ok = await artifactDomainService.remove(req.artifactId);
    return { ok };
  });

  // HTML 产物预览宿主（WebContentsView + mybuddy-artifact 协议），
  // Wave 4A：显示决策全部经 NativeSurfaceCoordinator（§75）；setRect/hide/show 通道已删除
  ipcMain.handle(ArtifactIpc.preview, async (_e, req: ArtifactPreviewRequest) => {
    await surfaceCoordinator.loadArtifact(SURFACE_MAIN, req.id);
    return { ok: true };
  });
  ipcMain.on(ArtifactIpc.reload, () => surfaceCoordinator.reload(SURFACE_MAIN));
  ipcMain.on(ArtifactIpc.hardReload, () => surfaceCoordinator.hardReload(SURFACE_MAIN));
  ipcMain.handle(ArtifactIpc.openInBrowser, async (event, req: ArtifactPreviewRequest) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) {
      return { ok: false, error: "仅应用主界面的按钮可在系统浏览器打开" };
    }
    const descriptor = await artifactDomainService.readDescriptor(req.id);
    if (!descriptor || descriptor.kind !== "html") {
      return { ok: false, error: "仅 HTML 产物支持在系统浏览器打开" };
    }
    const target = artifactDomainService.entryPathOfDescriptor(descriptor);
    if (!target) return { ok: false, error: "产物入口文件不可用" };
    const error = await shell.openPath(target);
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.on(ArtifactIpc.close, () => surfaceCoordinator.close(SURFACE_MAIN));
  ipcMain.on(
    ArtifactSurfaceIpc.requestBounds,
    (_e, req: ArtifactSurfaceBoundsRequest) =>
      surfaceCoordinator.requestBounds(req.surfaceId ?? SURFACE_MAIN, req.rect),
  );
  ipcMain.on(
    ArtifactSurfaceIpc.requestVisible,
    (_e, req: ArtifactSurfaceVisibleRequest) =>
      surfaceCoordinator.requestVisible(req.surfaceId ?? SURFACE_MAIN, req.visible),
  );
  ipcMain.on(
    ArtifactSurfaceIpc.addBlocker,
    (event, req: ArtifactSurfaceBlockerRequest) => {
      if ((req.surfaceId ?? SURFACE_MAIN) === SURFACE_MAIN) officeUse.block(event.sender.id,req.token,true);
      surfaceCoordinator.addBlocker(req.surfaceId ?? SURFACE_MAIN, req.token);
    },
  );
  ipcMain.on(
    ArtifactSurfaceIpc.removeBlocker,
    (event, req: ArtifactSurfaceBlockerRequest) => {
      if ((req.surfaceId ?? SURFACE_MAIN) === SURFACE_MAIN) officeUse.block(event.sender.id,req.token,false);
      surfaceCoordinator.removeBlocker(req.surfaceId ?? SURFACE_MAIN, req.token);
    },
  );
  // 4C：Capture Mode IPC（MVP：enter/exit/startInspect/stopInspect；事件经 CaptureModeEvent）
  ipcMain.handle(CaptureModeIpc.enter, async (_e, req: CaptureModeEnterRequest) => {
    await htmlEditService?.stop();
    if (req.target === "browser") {
      captureModeController?.exit();
      await browserHost.enterCapture();
    } else {
      browserHost.exitCapture();
      await captureModeController?.enter(req.artifactId);
    }
    return { ok: true };
  });
  ipcMain.on(CaptureModeIpc.exit, () => {
    captureModeController?.exit();
    browserHost.exitCapture();
  });
  ipcMain.on(CaptureModeIpc.startInspect, () => void captureModeController?.startInspect());
  ipcMain.on(CaptureModeIpc.stopInspect, () => void captureModeController?.stopInspect());
  // 4D：Selection 快照/清除（唯一 truth 在 SelectionStore；renderer 只读投影）
  ipcMain.handle(SelectionIpc.get, () => selectionStore?.getState() ?? null);
  ipcMain.on(SelectionIpc.clear, () => selectionStore?.clearSelection());
  ipcMain.on(SelectionIpc.comment, () => reopenSelectionComment?.());
  // 4E：Prompt Context 采集（Wave 4 Gate E2E 入口；不接 Agent，只组装不 prompt）
  ipcMain.handle(PromptContextIpc.collect, async (_e, req: PromptContextCollectRequest) => {
    return (await promptContextService?.collect(req.artifactId)) ?? {
      ok: false as const,
      reason: "artifact-not-found" as const,
    };
  });

  // 扩展栏浏览器 IPC
  ipcMain.on(BrowserIpc.open, (_e, url: string, options?: BrowserOpenOptions) => browserHost.open(url ?? "", options));
  ipcMain.handle(BrowserIpc.tabs, () => browserHost.getTabsState());
  ipcMain.handle(BrowserIpc.ensureTab, (_e, options: BrowserOpenOptions) => browserHost.ensureTab(options));
  ipcMain.on(BrowserIpc.selectTab, (_e, id: string) => browserHost.selectTab(id));
  ipcMain.on(BrowserIpc.closeTab, (_e, id: string) => browserHost.closePersonalTab(id));
  ipcMain.handle(BrowserIpc.previewTaskTab, (event, taskId: string, id: string) =>
    event.sender === botManagementWindow?.webContents ? browserHost.previewTaskTab(taskId, id) : null);
  ipcMain.on(BrowserIpc.takeControl, (event, taskId: string, id: string) => {
    if (event.sender === botManagementWindow?.webContents) browserHost.takeControl(taskId, id);
  });
  ipcMain.on(BrowserIpc.returnControl, (event, taskId: string, id: string) => {
    if (event.sender === botManagementWindow?.webContents) browserHost.returnControl(taskId, id);
  });
  ipcMain.on(BrowserIpc.navigate, (_e, url: string) => browserHost.navigate(url ?? ""));
  ipcMain.on(BrowserIpc.reload, () => browserHost.reload());
  ipcMain.on(BrowserIpc.hardReload, () => browserHost.hardReload());
  ipcMain.on(BrowserIpc.back, () => browserHost.back());
  ipcMain.on(BrowserIpc.forward, () => browserHost.forward());
  // 显式系统浏览器按钮：授权/文档按钮可传 URL，侧栏工具栏无参打开当前页。
  ipcMain.on(BrowserIpc.openExternal, (event, url?: string) => {
    if (!isMainAppWindowRequest(event, botManagementWindow, process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")).href)) return;
    const target =
      typeof url === "string" && url.trim() ? url.trim() : browserHost.url;
    if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
  });
  ipcMain.on(BrowserIpc.setRect, (_e, rect: Electron.Rectangle) => browserHost.setBounds(rect));
  ipcMain.on(BrowserIpc.hide, () => browserHost.hide());
  ipcMain.on(BrowserIpc.show, () => browserHost.show());
  ipcMain.on(BrowserIpc.addBlocker, (_e, token: string) => browserHost.addBlocker(typeof token === "string" ? token : ""));
  ipcMain.on(BrowserIpc.removeBlocker, (_e, token: string) => browserHost.removeBlocker(typeof token === "string" ? token : ""));
  ipcMain.handle(RuntimeConsoleIpc.snapshot, async (_e, rawTarget: unknown): Promise<BrowserConsoleSnapshotDto> => {
    const target = requireBrowserConsoleTarget(rawTarget);
    const result = await runtimeProbeService.execute({
      action: "read",
      target,
      limit: BROWSER_CONSOLE_MAX_ENTRIES,
      kinds: ["console", "runtime-error", "load"],
    });
    const entries = (result.events ?? [])
      .map(toBrowserConsoleEntry)
      .filter((entry): entry is BrowserConsoleEntryDto => entry !== null);
    return { latestSequence: result.latestSequence, entries };
  });
  ipcMain.handle(RuntimeConsoleIpc.clear, (_e, rawTarget: unknown): boolean => {
    runtimeProbeService.clear(requireBrowserConsoleTarget(rawTarget));
    return true;
  });

  // 受管工具 Runtime（设计类工具 + 办公 drawio-ai；只接受注册表内 provider id，不暴露任意进程/URL 能力）
  const requireProfessionalProvider = (value: string): ManagedToolProviderId => {
    if (!isManagedToolProvider(value)) throw new Error(`不支持的受管工具 provider: ${value}`);
    return value;
  };
  ipcMain.handle(ProfessionalToolIpc.status, (_e, providerId: string) =>
    professionalToolService.status(requireProfessionalProvider(providerId)),
  );
  ipcMain.handle(ProfessionalToolIpc.prepare, (_e, providerId: string) =>
    professionalToolService.prepareForProvider(requireProfessionalProvider(providerId)),
  );
  ipcMain.handle(ProfessionalToolIpc.open, (_e, providerId: string) =>
    professionalToolService.open(requireProfessionalProvider(providerId)),
  );
  ipcMain.handle(ProfessionalToolIpc.stop, (_e, providerId: string) =>
    professionalToolService.stop(requireProfessionalProvider(providerId)),
  );

  // MCP 配置（MyBuddy 应用全局 ~/.mybuddy/plugins/mcp/mcp.json）
  ipcMain.handle(PluginStorageIpc.paths, () => getPluginStorage());
  ipcMain.handle(PluginStorageIpc.openDirectory, async () => {
    const path = getPluginStorage().root;
    const error = await shell.openPath(path);
    return { ok: !error, path, ...(error ? { error } : {}) };
  });
  ipcMain.handle(McpIpc.discover, () => mcpService.discover());
  ipcMain.handle(McpIpc.listServers, () => mcpService.listServers());
  ipcMain.handle(McpIpc.install, (_e, names: string[]) => mcpService.installServers(names));
  ipcMain.handle(McpIpc.installBundled, () => mcpService.installBundledCodingMcp());
  ipcMain.handle(McpIpc.remove, (_e, names: string[]) => mcpService.removeServers(names));
  ipcMain.handle(McpIpc.setServerEnabled, (_e, name: string, enabled: boolean) =>
    mcpService.setServerEnabled(name, enabled),
  );
  ipcMain.handle(McpIpc.readAppConfig, () => mcpService.readAppConfig());
  ipcMain.handle(McpIpc.writeAppConfig, (_e, text: string) => mcpService.writeAppConfig(text));
  ipcMain.handle(McpIpc.readServerConfig, (_e, name: string) => mcpService.readServerConfig(name));
  ipcMain.handle(McpIpc.saveServerConfig, (_e, request: McpSaveServerRequest) => mcpService.saveServerConfig(request));
  ipcMain.handle(McpIpc.serverTools, (_e, name: string) => agentService.mcpRuntime.getServerTools(name));

  // MCP 运行时（Pi 原生 MCP，管理会话与任务会话独立）
  ipcMain.handle(McpIpc.status, async (_e, taskId?: string) => {
    // Hub 打开/刷新时拉起全量无头会话，避免状态来自当前对话的模式过滤快照
    if (!taskId) await agentService.mcpRuntime.ensureHeadlessSession();
    return agentService.mcpRuntime.getStatus(taskId);
  });
  ipcMain.handle(McpIpc.connect, (_e, name: string, taskId?: string) => agentService.mcpRuntime.connect(name, taskId));
  ipcMain.handle(McpIpc.authStart, (_e, name: string) => agentService.mcpRuntime.authStart(name));
  ipcMain.handle(McpIpc.authComplete, (_e, name: string, input: string) =>
    agentService.mcpRuntime.authComplete(name, input),
  );
  ipcMain.handle(McpIpc.logout, (_e, name: string) => agentService.mcpRuntime.logout(name));
  ipcMain.handle(McpIpc.hasCredentials, (_e, name: string) =>
    agentService.mcpRuntime.hasCredentials(name),
  );
  ipcMain.handle(McpIpc.uiRespond, (_e, requestId: string, value?: string | boolean) =>
    agentService.mcpRuntime.respondUi(requestId, value),
  );
  ipcMain.handle(McpIpc.uiCancel, (_e, requestId?: string) =>
    agentService.mcpRuntime.cancelUi(requestId),
  );

  /* ------------------- 扩展栏终端（Terminal P0） ------------------- */
  const taskWorkspace = new TaskExecutionWorkspace();
  const prepareExternalCliMemory = async (owner: { taskId?: string; workspaceId?: string }): Promise<void> => {
    // Skill-first sharing: every terminal launch refreshes the one-way Skill projection,
    // so direct Codex/Claude/Hermes launches do not need Herdr to see MyBuddy Skills.
    try {
      ensureExternalCliMemoryAssets();
      const projection = projectMyBuddySkillsToCliRoots();
      if (projection.errors.length > 0) console.warn("[Terminal] shared Skill projection incomplete", projection);
    } catch (error) {
      console.warn(`[Terminal] shared Skill projection failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!memoryGatewayController || !externalCliMemoryBridge) return;
    try {
      const gateway = await memoryGatewayController.start();
      if (!gateway.running || !gateway.memoryEnabled) return;

      let workspaceId = owner.workspaceId?.trim();
      let cwd: string | undefined;
      if (owner.taskId?.trim()) {
        const taskId = owner.taskId.trim();
        const taskBeforeResolve = await db.readTask(taskId, { includeExpertBinding: false });
        cwd = await resolveTaskWorkspaceCwdAsync(db, taskWorkspace, taskId);
        const task = (await db.readTask(taskId, { includeExpertBinding: false })) ?? taskBeforeResolve;
        workspaceId = task?.spaceId?.trim() || undefined;
        if (!workspaceId && task && cwd) {
          const prepared = await externalCliMemoryBridge.ensureTaskAccess({
            taskId,
            taskName: task.title || taskId,
            cwd,
          });
          if (prepared.enabled) {
            console.log(`[Terminal] CLI Memory ready task=${taskId} mode=${prepared.mode}`);
          }
          return;
        }
      }
      if (!workspaceId) return;
      const space = await db.readSpace(workspaceId);
      if (!space) return;
      if (!cwd) {
        cwd = resolveBoundWorkspaceCwd(space, (p) => {
          try { return existsSync(p) && statSync(p).isDirectory(); } catch { return false; }
        });
      }
      const prepared = await externalCliMemoryBridge.ensureWorkspaceAccess({
        workspaceId,
        workspaceName: space.name || basename(cwd),
        cwd,
      });
      if (prepared.enabled) {
        console.log(`[Terminal] CLI Memory ready workspace=${workspaceId} mode=${prepared.mode}`);
      }
    } catch (error) {
      // Memory sharing is an additive capability; a gateway/profile failure must
      // never prevent the user's terminal from opening.
      console.warn(`[Terminal] CLI Memory preparation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /* ------------------- 外部 Agent（ACP Runtime） ------------------- */
  ipcMain.handle(ExternalAgentIpc.listAgents, (_e, refresh?: boolean) =>
    externalAgentRuntime?.listAgents(refresh === true) ?? [],
  );
  ipcMain.handle(ExternalAgentIpc.setEnabled, async (_e, agentId: ExternalAgentId, enabled: boolean) => {
    if (!externalAgentRuntime) return [];
    const current = agentService.getAppSettings().disabledExternalAgentIds ?? [];
    const next = enabled === false
      ? [...new Set([...current, agentId])]
      : current.filter((id) => id !== agentId);
    await agentService.updateAppSettings({ disabledExternalAgentIds: next });
    return externalAgentRuntime.listAgents();
  });
  ipcMain.handle(ExternalAgentIpc.setConfigOption, async (_e, req: ExternalAgentSetConfigOptionRequest) => {
    if (!externalAgentRuntime) return [];
    const agentId = req?.agentId;
    const configId = typeof req?.configId === "string" ? req.configId.trim() : "";
    if (!agentId || !configId) return externalAgentRuntime.listAgents();
    const settings = agentService.getAppSettings();
    const all: Record<string, Record<string, string | boolean>> = { ...(settings.externalAgentConfigSelections ?? {}) };
    const per: Record<string, string | boolean> = { ...(all[agentId] ?? {}) };
    const value = req?.value;
    if (value === undefined || value === null || value === "") delete per[configId];
    else if (typeof value === "string" || typeof value === "boolean") per[configId] = value;
    if (Object.keys(per).length) all[agentId] = per;
    else delete all[agentId];
    await agentService.updateAppSettings({ externalAgentConfigSelections: all });
    return externalAgentRuntime.listAgents();
  });
  ipcMain.handle(ExternalAgentIpc.test, (_e, agentId: ExternalAgentId) => {
    if (!externalAgentRuntime) throw new Error("External Agent Runtime 未初始化");
    return externalAgentRuntime.testAgent(agentId);
  });
  ipcMain.handle(ExternalAgentIpc.active, (_e, taskId?: string) => externalAgentRuntime?.active(taskId) ?? []);
  ipcMain.handle(ExternalAgentIpc.history, (_e, taskId: string) =>
    externalAgentRuntime.readHistory(taskId),
  );
  ipcMain.handle(ExternalAgentIpc.prompt, async (_e, req: ExternalAgentPromptRequest) => {
    if (!externalAgentRuntime) throw new Error("External Agent Runtime 未初始化");
    await prepareExternalCliMemory({ taskId: req.taskId });
    return externalAgentRuntime.prompt(req);
  });
  ipcMain.handle(ExternalAgentIpc.cancel, (_e, runId?: string, taskId?: string) => {
    if (!externalAgentRuntime) return { ok: false, message: "External Agent Runtime 未初始化" };
    return externalAgentRuntime.cancel(runId, taskId);
  });
  ipcMain.handle(ExternalAgentIpc.resolvePermission, (_e, req: ExternalAgentResolvePermissionRequest) => {
    if (!externalAgentRuntime) return { ok: false, message: "External Agent Runtime 未初始化" };
    return externalAgentRuntime.resolvePermission(req);
  });
  const resolveTerminalOwnerCwd = async (req: TerminalOpenRequest): Promise<string | undefined> => {
    const taskId = req.taskId?.trim();
    if (taskId) return resolveTaskWorkspaceCwdAsync(db, taskWorkspace, taskId);
    const workspaceId = req.workspaceId?.trim();
    if (!workspaceId) return undefined;
    const space = await db.readSpace(workspaceId);
    if (!space) throw new Error(`工作空间不存在：${workspaceId}`);
    return resolveBoundWorkspaceCwd(space, (p) => {
      try {
        return existsSync(p) && statSync(p).isDirectory();
      } catch {
        return false;
      }
    });
  };
  ipcMain.handle(TerminalIpc.open, async (_e, req: TerminalOpenRequest) => {
    if (!terminalHost) throw new Error("terminalHost 未初始化");
    const resolvedCwd = await resolveTerminalOwnerCwd(req);
    await prepareExternalCliMemory(req);
    return terminalHost.open(req, undefined, resolvedCwd);
  });
  ipcMain.handle(TerminalIpc.restart, async (_e, req: TerminalOpenRequest) => {
    if (!terminalHost) throw new Error("terminalHost 未初始化");
    const resolvedCwd = await resolveTerminalOwnerCwd(req);
    await prepareExternalCliMemory(req);
    return terminalHost.restart(req, undefined, resolvedCwd);
  });
  ipcMain.handle(TerminalIpc.tail, (_e, req: TerminalTailRequest) => {
    if (!terminalHost) return { sessionId: null, text: "", truncated: false };
    return terminalHost.tail(req);
  });
  ipcMain.handle(
    TerminalIpc.prepareHerdr,
    async (_e, req: TerminalPrepareHerdrRequest): Promise<TerminalPrepareHerdrResult> => {
      const workspaceId = req.workspaceId?.trim();
      if (!workspaceId) return { ok: false, error: "缺少 workspaceId" };
      const space = await db.readSpace(workspaceId);
      if (!space) return { ok: false, error: `工作空间不存在：${workspaceId}` };
      let cwd: string;
      try {
        cwd = resolveBoundWorkspaceCwd(space, (p) => {
          try {
            return existsSync(p) && statSync(p).isDirectory();
          } catch {
            return false;
          }
        });
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      await prepareExternalCliMemory({ workspaceId });
      return prepareHerdrWorkspace({ workspaceId, cwd, label: space.name || basename(cwd) });
    },
  );
  ipcMain.on(TerminalIpc.input, (_e, req: TerminalInputRequest) => {
    terminalHost?.input({ ...req, data: req.data ?? "" });
  });
  ipcMain.on(TerminalIpc.resize, (_e, req: TerminalResizeRequest) => {
    terminalHost?.resize(req);
  });
  ipcMain.on(TerminalIpc.close, (_e, req: TerminalCloseRequest) => {
    terminalHost?.close(req);
  });

  /* ------------------- Python 运行时（受管解释器与环境） ------------------- */
  const pythonRuntime = getPythonRuntimeService();
  ipcMain.handle(PythonRuntimeIpc.status, () => pythonRuntime.status());
  ipcMain.handle(PythonRuntimeIpc.list, () => pythonRuntime.store.list());
  ipcMain.handle(
    PythonRuntimeIpc.prepare,
    (_e, req: PreparePythonEnvironmentRequest): Promise<PreparePythonEnvironmentResult> =>
      pythonRuntime.prepare(req ?? {}),
  );
  ipcMain.handle(PythonRuntimeIpc.remove, (_e, id: string) => pythonRuntime.removeEnvironment(id));
  ipcMain.handle(PythonRuntimeIpc.cleanStaging, () => pythonRuntime.cleanStaging());
  ipcMain.handle(PythonRuntimeIpc.reclaimDisk, () => pythonRuntime.reclaimDisk());
  // 诊断导出走「保存」对话框而不是固定目录：用户要把它发给别人，落在哪儿得自己定
  ipcMain.handle(PythonRuntimeIpc.exportDiagnostics, async (): Promise<PythonDiagnosticsExportResult> => {
    const win = BrowserWindow.getFocusedWindow();
    const options: Electron.SaveDialogOptions = {
      title: "导出 Python 运行时诊断信息",
      defaultPath: `mybuddy-python-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    };
    const result = await showSaveFileDialog(win, options);
    if (result.canceled || !result.filePath) return { ok: false, cancelled: true, detail: "已取消" };
    try {
      writeFileSync(result.filePath, JSON.stringify(await pythonRuntime.exportDiagnostics(), null, 2), "utf8");
      return { ok: true, cancelled: false, detail: `已导出：${result.filePath}` };
    } catch (error) {
      return {
        ok: false,
        cancelled: false,
        detail: `导出失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  });
  ipcMain.handle(PythonRuntimeIpc.inspectProject, (_e, projectDir: string) => pythonRuntime.inspectProject(projectDir));
  ipcMain.handle(PythonRuntimeIpc.listProjectBindings, (): Promise<PythonProjectBindingView[]> => pythonRuntime.listProjectBindings());
  ipcMain.handle(
    PythonRuntimeIpc.bindProject,
    (_e, req: PythonProjectBindingRequest): Promise<PythonProjectBindingMutationResult> => pythonRuntime.bindProject(req),
  );
  ipcMain.handle(PythonRuntimeIpc.unbindProject, (_e, projectDir: string) => pythonRuntime.unbindProject(projectDir));
  // 旧版项目目录选择器保留 IPC 兼容；新 UI 直接使用当前空间/任务目录。
  ipcMain.handle(PythonRuntimeIpc.pickProjectDir, async () => {
    const win = BrowserWindow.getFocusedWindow();
    const options: Electron.OpenDialogOptions = {
      title: "选择 Python 项目目录",
      properties: ["openDirectory"],
    };
    const result = await showOpenFileDialog(win, options);
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });
  ipcMain.handle(PythonRuntimeIpc.pickInterpreter, async (_e, defaultPath?: string) => {
    const win = BrowserWindow.getFocusedWindow();
    const options: Electron.OpenDialogOptions = {
      title: "选择项目自己的 Python 解释器",
      properties: ["openFile"],
      // 不加扩展名过滤：venv 里的解释器在 macOS/Linux 上没有扩展名
      ...(defaultPath ? { defaultPath } : {}),
    };
    const result = await showOpenFileDialog(win, options);
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });
  pythonRuntime.on("progress", (event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(PythonRuntimeIpc.progress, event);
    }
  });

  /* ------------------- 对话分支（Branch in new task） ------------------- */
  ipcMain.handle(ConversationBranchIpc.preview, (_e, req: CreateConversationBranchRequest) =>
    conversationBranchService.preview(req),
  );
  ipcMain.handle(ConversationBranchIpc.create, async (_e, req: CreateConversationBranchRequest) => {
    const outcome = await conversationBranchService.create(req);
    if (outcome.ok) {
      await agentService.cloneConversationRuntimeHistory(req.sourceTaskId, outcome.result.task.id);
    }
    return outcome;
  });
  ipcMain.handle(ConversationBranchIpc.getInfo, (_e, taskId: string) =>
    conversationBranchService.getInfo(taskId),
  );
  ipcMain.handle(ConversationBranchIpc.listChildren, (_e, taskId: string) =>
    conversationBranchService.listChildren(taskId),
  );
}

app.whenReady().then(async () => {
  if (!hostDataLease) return;
  // Issue #17 A1: phase marks are opt-in and exit once the required phases are recorded.
  if (startupMarkEnabled()) {
    onStartupReport(() => app.exit(0));
    armStartupReport(() => ({ resume: agentService?.durableResumeReport() ?? null }));
    ipcMain.on("perf:mark", (_event, name) => startupMark(String(name)));
    startupMark("appReady");
  }
  // Windows 专属初始化（AppUserModelID）收在 platform/app.ts；其它平台 no-op。
  applyPlatformAppIdentity(app);
  const notificationEnvironment: Record<string, string> = {};
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "PI_CODING_AGENT_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) notificationEnvironment[key] = value;
  }
  notificationActivation = new WindowsNotificationActivation(app, {
    execPath: process.execPath, appPath: app.getAppPath(), appName: app.getName(), userData: app.getPath("userData"),
    home: homedir(), entry: join(__dirname, "index.js"), packaged: app.isPackaged,
    rendererUrl: process.env.ELECTRON_RENDERER_URL, environment: notificationEnvironment,
  }, activateDesktopNotification);
  notificationActivation.accept(process.argv);
  notificationActivation.accept(earlyNotificationArguments.splice(0));


  getMyBuddyDir();
  getPluginStorage();
  try {
    const assets = ensureExternalCliMemoryAssets();
    if (assets.skill === "created" || assets.cli.created.length > 0 || assets.cli.updated.length > 0) {
      console.log(`[Memory] external CLI assets ready skill=${assets.skill} cliCreated=${assets.cli.created.length} cliUpdated=${assets.cli.updated.length}`);
    }
  } catch (error) {
    // External CLI sharing is additive; asset materialization must never block MyBuddy startup.
    console.warn(`[Memory] external CLI assets unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  // TaskExecutionWorkspace 语义纠偏：目录决策先行（幂等迁移/legacy 回退）；
  // 决策结果缓存于 paths 模块，后续 getters 与本次一致。
  const workspacesMigration = migrateLegacyTaskWorkspacesDirs();
  const runtimeAuditExecutable = locateRuntimeAudit(app.getAppPath(), app.isPackaged ? process.resourcesPath : undefined);
  runtimeAuditExecutablePath = runtimeAuditExecutable;
  if (app.isPackaged) {
    if (!runtimeAuditExecutable) throw new Error("Rust 核心程序缺失，无法检查发行版本数据库");
    await preparePackagedCoreDatabase(runtimeAuditExecutable, getMyBuddyDir(), CURRENT_DATABASE_SCHEMA_VERSION, app.getVersion());
  }
  db = await AppDatabase.open(undefined, { runtimeAuditExecutable, runtimeAuditSupervised: true, readonly: true });
  if (!db.runtimeAuditReader) throw new Error("通知服务需要 Rust Core");
  const supervised = Boolean(db.runtimeAuditReader?.supervised && runtimeAuditExecutablePath && db.databasePath !== ":memory:");
  const mainRolePolicy = resolveMainRolePolicy(supervised);
  const connectorStorageReady = initializeConnectorStorage(db.runtimeAuditReader);
  notificationService = new NotificationService({ core: db.runtimeAuditReader });
  notificationService.setChangedListener((event) => {
    broadcastToWindows(NotificationIpc.changed, event);
    remoteAccessController?.publishNotificationChanged(event);
  });
  todoInboxService = new TodoInboxService({ core: db.runtimeAuditReader });
  // 捕获发生在 Core 事务里，设置必须先落 Core 再开始收；读不到配置时默认开启。
  void todoInboxService.writeSettings(todoInboxService.readSettings())
    .catch(error => console.warn("[TodoInbox] settings sync failed", error));
  void notificationService.cleanupStored().catch(error => console.warn("[NotificationService] cleanup failed", error));
  libraryService = new LibraryService(db);
  workspaceLibraryBindingService = new WorkspaceLibraryBindingService(db);
  workGraphService = new WorkGraphService(db);
  if (db.runtimeAuditReader) getPythonRuntimeService().setProjectBindingStore(new PythonProjectBindingStore(db.runtimeAuditReader));
  mainTimerRegistry.mark("library-background", "background-maintenance", mainRolePolicy.ownsLibraryBackgroundRecovery);
  if (mainRolePolicy.ownsLibraryBackgroundRecovery) {
    void libraryService.recoverFileDeletes().catch(error => console.warn("[Library] 启动文件清理恢复失败", error));
    void libraryService.recoverLibraryRestores().catch(error => console.warn("[Library] 启动备份恢复清理失败", error));
    // 启动恢复：中断/重启遗留的 Office/PDF 抽取（pending/error/缺 FTS）异步重新入队
    void libraryService.recoverPendingExtractions().catch((err) => {
      console.warn("[Library] 启动抽取恢复失败：", err);
    });
    // FTS v2：只异步重建旧版 200–256 KiB 文本覆盖；checkpoint 后以后启动零成本。
    void libraryService.recoverTextFtsCoverageV2({ batchSize: 20 }).then((result) => {
      if (result.processed > 0) console.log(`[Library] FTS v2 coverage refresh：${JSON.stringify(result)}`);
    }).catch((err) => {
      console.warn("[Library] FTS v2 coverage refresh failed：", err);
    });
    // R2 P2：旧数据 chunk backfill（不阻塞启动：DB migration 仅建表，此处异步分批回填 library_chunks）
    // 恢复边界：extraction 恢复保证 library_fts/extract_status；chunk backfill 保证 library_chunks/FTS，两者互补
    void libraryService.backfillMissingChunks({ batchSize: 20 }).then((r) => {
      if (r.processed > 0) console.log(`[Library] chunk backfill 完成：${JSON.stringify(r)}`);
    }).catch((err) => {
      console.warn("[Library] chunk backfill 失败：", err);
    });
    libraryService.startSemanticIndexing();
  }
  libraryProtocol = new LibraryProtocol(libraryService);
  const projectRepository = new ProjectRepository(db.fixtureConnection, db.runtimeAuditReader);
  const memoryKernel = new MemoryService(db);
  memoryGatewayController = new MemoryGatewayController(db, memoryKernel);
  externalCliMemoryBridge = new ExternalCliMemoryBridge(memoryGatewayController);
  projectService = new ProjectService(projectRepository, memoryKernel, notifyProjectAttention);
  projectFolderRelocation = new ProjectFolderRelocation(db, (taskId) => agentService.isTaskBusy(taskId), () => artifactDomainService);
  attentionTracker = new ProjectAttentionTracker(projectService);
  // 时间边界调度：启动从真源重建；边界触发仅重算/收敛（proposal 层 + attention 广播），绝不后台执行
  mainTimerRegistry.mark("project-cadence", "background-maintenance", mainRolePolicy.ownsProjectCadence);
  if (mainRolePolicy.ownsProjectCadence) {
    cadenceEngine = new ProjectCadence(projectService, {
      onBoundary: (projectId) => notifyProjectAttention(projectId),
    });
    void cadenceEngine.scheduleAllAsync();
  }
  // 休眠/系统恢复 catch-up：先按当前时间重算全部项目（指纹去重广播，错过边界不丢），再重建未来边界。
  // 不信任旧 timeout（系统睡眠期间 Node timer 不保证按墙钟推进；时钟跳变同样由此收敛）。
  powerMonitor.on("resume", () => {
    if (supervised) {
      const activeClient = uiReconnect?.getClient() ?? coreUiClient;
      void activeClient?.maintenanceScheduler({ action: "triggerCycle", cycleKey: "project_cadence", trigger: "resume" })
        .catch(error => console.warn("[PowerMonitor] project_cadence resume trigger failed:", error));
      void activeClient?.dotsScheduler({ action: "tick", simulateSleepJump: true })
        .catch(error => console.warn("[PowerMonitor] dotsScheduler resume tick failed:", error));
      void agentService?.dispatchHostControl("cronResumeDots", {}, { taskId: "__cron__" })
        .catch(error => console.warn("[PowerMonitor] cronResumeDots failed:", error));
      agentService?.onSystemResume();
      return;
    }
    cadenceEngine?.catchUp();
    void cadenceEngine?.scheduleAllAsync();
    agentService?.onSystemResume();
  });
  powerMonitor.on("suspend", () => {
    if (supervised) {
      void agentService?.dispatchHostControl("cronSuspendDots", {}, { taskId: "__cron__" })
        .catch(error => console.warn("[PowerMonitor] cronSuspendDots failed:", error));
    }
    agentService?.onSystemSuspend();
  });
  // 外部输入入口层：通用事件契约（source/kind 白名单 + 有界校验），ingest 后仅触发既有收敛
  projectEventIngestor = new ProjectEventIngestor(projectService, {
    onIngested: (projectId) => {
      notifyProjectAttention(projectId);
      broadcastToWindows(DbIpc.projectEventsChanged, { projectId });
    },
  });
  // 事件显式提升（Event Triage / Promotion Loop）：人/Agent 判断后 → 既有真源 service → 派生自然重算
  projectEventPromoter = new ProjectEventPromoter(projectService, libraryService);
  // 文件级文档导入（Library-first：文件入项目资料库真源 + document 事件引用/摘要）
  projectDocumentImporter = new ProjectDocumentImporter(projectService, libraryService, projectEventIngestor);
  projectContextResolver = new ProjectContextResolver(db, projectRepository, memoryKernel);
  // 收口：rename 成功后一次性重绑 DB 中旧根下的 tasks.cwd / trash_path（升级后 UI 直接可用，
  // 无需等待首次 Agent 交互的懒重绑）；legacy 回退 / 新旧并存时 migrated=false，绝不重写。
  if (workspacesMigration.workspacesMigrated || workspacesMigration.trashMigrated) {
    const rebind = await db.writeLegacyTaskWorkspacePaths(
      workspacesMigration.legacyWorkspacesDir,
      workspacesMigration.workspacesDir,
      workspacesMigration.legacyTrashDir,
      workspacesMigration.trashDir,
    );
    console.log(`[index] 任务执行工作区路径重绑完成：cwd=${rebind.cwds}, trash_path=${rebind.trashPaths}`);
  }
  browserHost.initialize();
  browserHost.onHumanControlRequested = showClientInterface;
  uiAutomationService.setBrowserHost(browserHost);
  bindBrowserBridge(browserHost);
  await connectorStorageReady;
  agentService = await AgentService.open(db, undefined, {
    executionMode: supervised ? "isolated-client" : "in-process",
    coreClient: () => uiReconnect?.getClient() ?? coreUiClient,
  });
  if (supervised && runtimeAuditExecutablePath) {
    const dbFile = db.databasePath;
    const dataDir = getMyBuddyDir();
    void (async () => {
      platformProxy.registerDomainHandler("ui", async (action, payload, signal) => {
        const req = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
        // A host session has no window: the runtime timeline lives in this process.
        if (action === "runtime_probe") {
          return encodePlatformPayload(await runtimeProbeService.execute({
            ...req,
            action: (req.action ?? "read") as RuntimeProbeInput["action"],
          } as RuntimeProbeInput));
        }
        // 结果要经 Core 的 JSON frame 回到宿主进程，截图必须先在线上转成 base64。
        return encodePlatformPayload(await uiAutomationService.execute({
          ...req,
          action: (action || req.action) as import("./capabilities/UiAutomationService").UiExecAction,
        }, signal));
      });
      platformProxy.registerDomainHandler("browser", async (action, payload, signal) => {
        const { taskId, taskRoot, requestKey, executionId, assistantMessageId, ...req } = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
        const resolvedAction = (action || req.action) as import("./capabilities/BrowserAutomationService").BrowserExecAction;
        // A login handoff pauses the desktop tab and asks the user here, so it cannot run as
        // an ordinary browser action inside the host session.
        if (resolvedAction === "handoff") {
          if (typeof taskId !== "string" || !taskId) throw new Error("人工交接缺少任务身份");
          return encodePlatformPayload(await agentService.beginPlatformBrowserHandoff({
            ...req,
            action: "handoff",
          } as import("./capabilities/BrowserAutomationService").BrowserExecInput, signal, {
            taskId,
            requestKey: typeof requestKey === "string" && requestKey ? requestKey : `${taskId}:handoff`,
            executionId: typeof executionId === "string" ? executionId : undefined,
            assistantMessageId: typeof assistantMessageId === "string" ? assistantMessageId : undefined,
          }));
        }
        return encodePlatformPayload(await agentService.executePlatformBrowser({
          ...req,
          action: resolvedAction,
        }, signal, {
          taskId: typeof taskId === "string" ? taskId : undefined,
          taskRoot: typeof taskRoot === "string" ? taskRoot : undefined,
        }));
      });
      const executeDesktop = async (action: string, payload: unknown, signal: AbortSignal) => {
        const req = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
        return encodePlatformPayload(await computerAutomationService.execute({
          ...req,
          ...(action ? { action } : {}),
        } as import("./capabilities/ComputerAutomationService").ComputerExecInput, signal));
      };
      platformProxy.registerDomainHandler("desktop", executeDesktop);
      platformProxy.registerDomainHandler("computer", executeDesktop);

      const controller = new UiReconnectController(runtimeAuditExecutablePath!, dbFile, {
        dataDirectory: dataDir,
        clientId: `main-ui-${process.pid}`,
      });
      uiReconnect = controller;
      const dispatchEvent = (ev: import("./platform/core-business-client").CoreDomainEvent): void => {
        agentService.handleCoreExecutionEvent(ev);
        dispatchCronCoreEvent(ev, {
          broadcast: payload => broadcastToWindows(CronIpc.event, payload),
          onProjectRun: (projectId, summary) => {
            try {
              projectEventIngestor.ingest(projectId, cronRunEventInput(summary));
            } catch (err) {
              console.warn(`[index] 定时任务事件投递失败 ${projectId}：`, err);
            }
          },
          onRunNotification: summary => {
            notificationService.post({
              type: summary.status === "success" ? "automation.completed" : "automation.failed",
              level: summary.status === "success" ? "success" : "error",
              title: summary.message ? summary.jobName : summary.status === "success" ? "自动化已完成" : "自动化执行失败",
              body: summary.message ?? `${summary.jobName}${summary.error ? ` · ${summary.error}` : ""}`,
              sourceType: "automation",
              sourceId: summary.jobId,
              taskId: summary.taskId,
              projectId: summary.projectId,
              dedupeKey: `automation:${summary.jobId}:run:${summary.runId}:terminal`,
            });
          },
          onDotsReminder: event => notificationService.post({
            type: "reminder.due", level: "info", title: event.jobName, body: "定时跟进已到期。你可以让 Dots 继续处理。",
            sourceType: "automation", sourceId: event.jobId, taskId: DOTS_TASK_ID,
            dedupeKey: `dots-timer:${event.jobId}:${event.occurrence}`,
          }),
          authorizeDotsNotification: async source => {
            const reader = db.runtimeAuditReader;
            if (!reader?.cronData) return false;
            const state = await reader.cronData<{ allowed: boolean; ownerSpaceId: string | null }>({
              kind: "dotsRunAuthorization",
              source,
              purpose: "notification",
            });
            if (state?.allowed !== true) return false;
            const current = resolveDotsPreferences(agentService.getAppSettings().dotsSettings);
            return current.spaceIds === null || (state.ownerSpaceId !== null && current.spaceIds.includes(state.ownerSpaceId));
          },
        });
        dotsDelegations?.handleCoreEvent(ev);
        notificationService?.handleCoreEvent(ev);
        if (ev.domain === "maintenance" && ev.kind === "maintenance.controlSettled") {
          broadcastToWindows(DbIpc.projectTaskChanged, { maintenanceCycle: ev.entityId });
        }
      };
      controller.addHooks({
        onEvent: dispatchEvent,
        onSnapshot: () => {
          coreUiClient = controller.getClient();
          platformProxy.attachCoreClient(coreUiClient, { platformGeneration: `main-${process.pid}` });
          void notificationService?.catchupFromCore().catch(() => undefined);
          void agentService.reconcilePendingExecutions().catch(() => undefined);
        },
        onResync: () => {
          coreUiClient = controller.getClient();
          platformProxy.attachCoreClient(coreUiClient, { platformGeneration: `main-${process.pid}` });
          void notificationService?.catchupFromCore().catch(() => undefined);
          void agentService.reconcilePendingExecutions().catch(() => undefined);
        },
        onHydrate: () => {
          coreUiClient = controller.getClient();
          platformProxy.attachCoreClient(coreUiClient, { platformGeneration: `main-${process.pid}` });
          void notificationService?.catchupFromCore().catch(() => undefined);
          void agentService.reconcilePendingExecutions().catch(() => undefined);
          broadcastToWindows(DbIpc.projectTaskChanged, { resynced: true });
        },
        onConnectionState: () => {
          trayService?.refreshMenu();
        },
      });
      await controller.openUiSession();
      const client = controller.getClient()!;
      coreUiClient = client;
      platformProxy.attachCoreClient(client, { platformGeneration: `main-${process.pid}` });
      await launchSupervisedPiNodeHost();
      const startupSettings = agentService.getAppSettings();
      void notificationService?.catchupFromCore().catch(() => undefined);
      await activateCoreSchedulers(client, residentLifecycle.resident ? "resident_boot" : "app_ready");
      await syncCoreAutostart({
        executable: runtimeAuditExecutablePath!,
        dataDirectory: dataDir,
        dbPath: dbFile,
        autostartEnabled: startupSettings.autostartEnabled === true,
      });
    })().catch(error => {
      console.warn(`[CoreUiClient] 连接 Core 客户端失败，将在重连或后续调用时恢复：${error instanceof Error ? error.message : String(error)}`);
    });
  }
  agentService.builtinCapabilities.speechStreams.onAudio(event => {
    if (botManagementWindow && !botManagementWindow.isDestroyed() && !botManagementWindow.webContents.isDestroyed()) {
      botManagementWindow.webContents.send(SpeechIpc.audio, event);
    }
  });
  computerUseOverlayService.setAbortHandler(async (taskId) => {
    computerUseRunCoordinator.cancel(taskId);
  });
  externalAgentRuntime = new ExternalAgentRuntime(
    db,
    (taskId) => agentService.resolveTaskExecutionWorkspaceCwdAsync(taskId),
    (taskId, messageId, before) =>
      agentService.emitExternalAgentWorkspaceChanges(taskId, messageId, before),
    () => agentService.getAppSettings().disabledExternalAgentIds ?? [],
    {
      readSelections: (agentId) =>
        agentService.getAppSettings().externalAgentConfigSelections?.[agentId] ?? {},
      readOptions: (agentId) =>
        agentService.getAppSettings().externalAgentConfigOptions?.[agentId] ?? [],
      writeOptions: (agentId, options) => {
        const current = agentService.getAppSettings().externalAgentConfigOptions ?? {};
        void agentService.updateAppSettings({
          externalAgentConfigOptions: { ...current, [agentId]: options },
        });
      },
    },
    // ACP 权限策略（ACP 管理页按 Agent 保存）：auto-allow/auto-deny 时不再阻塞等人工点选
    () => agentService.getAppSettings().externalAgentPermissionPolicies ?? {},
  );
  agentService.setExternalAgentRuntime(externalAgentRuntime);
  externalAgentRuntime.setSend((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(ExternalAgentIpc.event, event);
    }
    remoteAccessController?.publishExternalAgentEvent(event);
  });
  remoteAccessController = new RemoteAccessController(
    db,
    agentService,
    notificationService,
    projectService,
    join(app.getAppPath(), "app", "remote", "dist"),
    externalAgentRuntime,
    () => artifactDomainService,
    // 手机端删除复用桌面端同一条安全回收链路（可恢复，不 rm -rf）。
    // taskLifecycle 在本调用之后才初始化，故在方法体内延迟读取。
    { trash: (id) => {
        if (!taskLifecycle) throw new Error("TaskExecutionWorkspaceLifecycle 尚未初始化");
        return taskLifecycle.trash(id);
      } },
    { cleanupByNode: (kind, id) => workGraphService.cleanupByNodeAsync(kind, id) },
  );
  const taskNotifications = createCoreTaskNotificationListeners(db, {
    publish: notificationService.post.bind(notificationService),
    markReadByDedupeKey: notificationService.postMarkReadByDedupeKey.bind(notificationService),
  });
  agentService.setTaskLifecycleListener((event) => {
    void taskNotifications.lifecycle(event).catch(error => console.warn("[NotificationService] task notification failed", error));
  });
  agentService.onPatch((patch) => {
    if (patch.type !== "conversation_interaction_snapshot") return;
    void taskNotifications.patch(patch).catch(error => console.warn("[NotificationService] interaction notification failed", error));
  });
  setImmediate(() => {
    const usage = agentService.usageStats;
    const historical = app.isPackaged ? Promise.resolve() : usage.listSessionFiles().then(files => usage.backfillAllTasksAsync(files));
    void historical.then(() => usage.reattributeToMyBuddyModelsAsync()).catch(err => console.warn("[usage] 更新用量归属失败", err));
    if (!app.isPackaged) {
      void usage.scanSubagentArchiveAsync(join(getMyBuddyDir(), "subagent", "usage-archive.jsonl"))
        .catch(err => console.warn("[usage] subagent 归档扫描失败", err));
    }
  });
  // 终端宿主：renderer 无目录决定权。
  // · 任务终端 cwd = agentService.resolveTaskExecutionWorkspaceCwd（独立任务 / 隔离目录）
  // · 空间终端 cwd = 空间绑定的真实文件夹（未绑定/不可用直接抛错，不静默回退）
  // Interactive terminal preferences are independent of Pi's Bash shellPath.
  terminalHost = new TerminalHost({
    resolveCwdAsync: (taskId) => agentService.resolveTaskExecutionWorkspaceCwdAsync(taskId),
    resolveWorkspaceCwd: (workspaceId) => {
      if (db.coreIdentity) throw new Error("Core 数据库要求使用异步终端空间目录解析");
      const space = db.getSpace(workspaceId);
      if (!space) throw new Error(`工作空间不存在：${workspaceId}`);
      return resolveBoundWorkspaceCwd(space, (p) => {
        try {
          return existsSync(p) && statSync(p).isDirectory();
        } catch {
          return false;
        }
      });
    },
    resolveWorkspaceCwdAsync: async (workspaceId) => {
      const space = db.coreIdentity ? await db.readSpace(workspaceId) : db.getSpace(workspaceId);
      if (!space) throw new Error(`工作空间不存在：${workspaceId}`);
      return resolveBoundWorkspaceCwd(space, (p) => {
        try {
          return existsSync(p) && statSync(p).isDirectory();
        } catch {
          return false;
        }
      });
    },
    getShellPath: () => agentService.getAppSettings().terminalShellPath || undefined,
    getIsolationLevel: () => agentService.getShellIsolationLevel(),
    getPathEntries: () => [getMyBuddyBinDir()],
  });
  terminalHost.setSend((channel, payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    }
  });
  // P1.5 生命周期：与 Agent/Artifact 解耦的 task-workspaces 目录回收；停 session 后 trash
  const artifactPurgeWarnings = new Map<string, string>();
  taskLifecycle = new TaskExecutionWorkspaceLifecycle({
    prepareGatewayWorkspaceRestore: (id, from, to) => agentService.prepareGatewayTrashRestore(id, from, to),
    db,
    workspace: new TaskExecutionWorkspace(),
    beforeTrash: async (taskId, options) => {
      if (options?.strict && externalAgentRuntime?.hasLiveTaskRun(taskId)) {
        throw new Error("外部 Agent 正在运行，请先停止后再彻底删除");
      }
      // Ordinary trash retains lifecycle's best-effort handling; explicit archive purge uses strict shutdown.
      const errors: string[] = [];
      await agentService.dispatchHostControl("cronDisableTask", { taskId }, { taskId: "__cron__" });
      try { await agentService.releaseTaskForDeletion(taskId); }
      catch (error) { errors.push(`任务会话：${error instanceof Error ? error.message : String(error)}`); }
      // 终端：任务删除/归档 → kill 该任务 PTY（cwd 即将移入回收区）
      try { terminalHost?.close({ taskId }); }
      catch (error) { errors.push(`任务终端：${error instanceof Error ? error.message : String(error)}`); }
      if (errors.length) throw new Error(errors.join("；"));
    },
    onPurgeArtifacts: async (taskId) => {
      const warning = artifactPurgeCleanupWarning(await artifactDomainService?.removeByTask(taskId, { requireTrashed: true }));
      artifactPurgeWarnings.delete(taskId);
      if (warning) artifactPurgeWarnings.set(taskId, warning);
    },
    onPurge: async (taskId) => {
      const artifactWarning = artifactPurgeWarnings.get(taskId);
      artifactPurgeWarnings.delete(taskId);
      const errors: string[] = artifactWarning ? [artifactWarning] : [];
      const cleanup = async (label: string, operation: () => unknown | Promise<unknown>) => {
        try { await operation(); }
        catch (error) { errors.push(`${label}：${error instanceof Error ? error.message : String(error)}`); }
      };
      // Durable history shares the task's trash/restore lifecycle, then goes away only on permanent deletion.
      await cleanup("Durable 历史", () => agentService.purgeDurableTask(taskId));
      // 永久删除时清理任务级配置（settings.json taskConnectorIds）；trash/restore 阶段保留
      await cleanup("任务连接器配置", () => agentService.clearTaskConnectorIds(taskId));
      // Skill readiness uses distinct completed-task support. Purge has already removed the task/L0 evidence,
      // so recalculate candidates now; installed learned Skills remain untouched and require explicit re-approval.
      await cleanup("记忆技能候选", () => agentService.refreshKernelMemorySkillCandidates());
      // Task Gadget 与回收/恢复同寿命：只在永久 purge 后清理，不在 trash 时误删。
      await cleanup("任务 Gadget", () => gadgetService?.deleteByTask(taskId));
      // 远程上传附件目录（userData/remote-uploads/<taskId>）与任务同寿命
      await cleanup("远程上传附件", () => cleanupRemoteUploads(taskId));
      await cleanup("任务关联", () => workGraphService.cleanupByNodeAsync("task", taskId));
      if (errors.length) throw new Error(errors.join("；"));
    },
  });
  archivedContentDeletion = new ArchivedContentDeletion({
    db,
    lifecycle: taskLifecycle,
    afterDeleteSpace: async (spaceId) => {
      terminalHost?.close({ workspaceId: spaceId });
      await memoryKernel.detachAllInScopeAsync("workspace", spaceId);
      await workGraphService.cleanupByNodeAsync("workspace", spaceId);
      await gadgetService.deleteByWorkspace(spaceId);
    },
    afterDeleteTask: async (task, sessionFiles) => {
      await memoryKernel.detachAllInScopeAsync("task", task.id);
      for (const sessionFile of sessionFiles) {
        await removeManagedTaskSession(db, { ...task, sessionFile }, join(process.env.PI_CODING_AGENT_DIR || getMyBuddyDir(), "sessions"));
      }
    },
  });
  await taskLifecycle.recoverGatewayRenames();
  // 回收区超期清理：启动后延迟一次 + 每 6 小时一次。此前 purgeAfter 只写不读（purgeExpired 无调用者），
  // 删除的任务会永久留在磁盘上。保留期见 shared/archive-deletion.ts 的 TRASH_RETENTION_DAYS。
  const purgeExpiredTrash = async (trigger: string): Promise<void> => {
    if (!taskLifecycle) return;
    try {
      // 策略变更后先对齐存量保留期（只缩短），否则旧的 30 天期限会让存量继续滞留。
      if (trigger === "startup") {
        const aligned = await taskLifecycle.alignTrashRetention();
        if (aligned > 0) console.log(`[trash] 已按 ${TRASH_RETENTION_DAYS} 天保留期对齐 ${aligned} 个存量回收条目`);
      }
      const results = await taskLifecycle.purgeExpired();
      const purged = results.filter((result) => result.removedTaskRow);
      if (purged.length === 0) return;
      console.log(`[trash] purgeExpired(${trigger}): 永久清理 ${purged.length} 个超期任务`);
      for (const projectId of new Set(purged.flatMap(result => result.projectId ? [result.projectId] : []))) {
        broadcastToWindows(DbIpc.projectTaskChanged, { projectId });
        notifyProjectAttention(projectId);
      }
    } catch (error) {
      console.warn(`[trash] purgeExpired(${trigger}) 失败`, error);
    }
  };
  mainTimerRegistry.mark("trash-purge", "background-maintenance", mainRolePolicy.ownsTrashPurgeTimer);
  if (mainRolePolicy.ownsTrashPurgeTimer) {
    setInterval(() => void purgeExpiredTrash("interval"), 6 * 60 * 60 * 1000).unref();
    setTimeout(() => void purgeExpiredTrash("startup"), 5_000).unref();
  }
  professionalToolService = new ProfessionalToolRuntimeService({
    providerEnabled: (providerId) =>
      mcpService
        .listServers()
        .some((server) => server.name === providerId && server.installed && !server.disabled),
    ops: {
      openInApp: async (url) => {
        // Let the renderer select the right task tab and own the single navigation.
        const win = botManagementWindow;
        if (!win || win.isDestroyed() || win.webContents.isDestroyed()) throw new Error("内置浏览器尚未就绪");
        win.webContents.send(BrowserIpc.openRequest, { url });
      },
    },
  });
  agentService.setProfessionalToolRuntime(professionalToolService);
  // runtime requirement 状态 push：主进程广播到所有窗口（renderer 事件驱动展示）
  agentService.setRuntimeStateListener((state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(AgentIpc.runtimeRequirementStateChanged, state);
      }
    }
    if (state.phase === "failed") {
      notificationService.post({
        type: "runtime.failed",
        level: "error",
        title: "运行环境启动失败",
        body: `${state.providerId}${state.detail ? ` · ${state.detail}` : ""}`,
        sourceType: "runtime",
        sourceId: state.providerId,
        dedupeKey: `runtime:${state.providerId}:failed:${state.lastReadyAt ?? "never"}:${state.detail ?? "unknown"}`,
      });
    }
  });
  // 4D：SelectionStore 装配（唯一 Selection truth；纯数据，无 CDP 引用）
  selectionStore = new SelectionStore();
  selectionPopover = new SelectionPopover(() => selectionStore!.getState());
  htmlEditService = new HtmlEditService({
    draftDir: join(getMyBuddyDir(), "html-edit-drafts"),
    resolve: async (request) => {
      const surface = request.target === "browser" ? browserHost.captureSurface : artifactPreviewHost.captureSurface;
      if (!surface || (request.target === "browser" ? !browserHost.visible : !surface.view.getVisible())) throw new Error("请先打开要编辑的 HTML 页面");
      if (request.target === "browser") return surface;
      const active = surfaceCoordinator.getState(SURFACE_MAIN);
      if (!request.artifactId || active?.artifactId !== request.artifactId) throw new Error("产物已切换，请重新进入编辑");
      const previewUrl = new URL(surface.view.webContents.getURL());
      if (previewUrl.protocol !== "mybuddy-artifact:" || previewUrl.pathname !== `/${encodeURIComponent(request.artifactId)}/`) throw new Error("请返回产物入口页后编辑；内部子页面暂不支持写回");
      const artifact = await artifactDomainService?.readDescriptor(request.artifactId);
      const path = artifact ? artifactDomainService?.entryPathOfDescriptor(artifact) : null;
      if (!artifact || artifact.kind !== "html" || !path) throw new Error("HTML 产物源文件不可用");
      return { ...surface, artifactId: artifact.id, path, version: artifact.version };
    },
    exitCapture: () => { captureModeController?.exit(); browserHost.exitCapture(); selectionPopover?.close(false); },
    contentSaved: (path) => artifactDomainService?.notifyHtmlSaved(path),
    ai: (modelId, html, instruction, signal) => agentService.proposeHtmlEdit(modelId, html, instruction, signal),
  });
  ipcMain.handle(HtmlEditIpc.start, (event, request: HtmlEditStart) => htmlEditService!.start(request, event.sender));
  ipcMain.handle(HtmlEditIpc.stop, async (event) => {
    const surface = browserHost.captureSurface ?? artifactPreviewHost.captureSurface;
    if (surface?.window.webContents === event.sender) await htmlEditService?.stop();
  });
  const showSelectionPopover = (descriptor: import("../shared/capture-mode").SelectionDescriptor, editing = false): void => {
    const isBrowser = descriptor.artifactId === BROWSER_CAPTURE_ARTIFACT_ID;
    const surface = isBrowser ? browserHost.captureSurface : artifactPreviewHost.captureSurface;
    if (!surface) return;
    void selectionPopover?.show({
      ...surface,
      selection: descriptor,
      resume: () => { void (isBrowser ? browserHost.resumeCapture() : captureModeController?.startInspect())?.catch(() => undefined); },
      attach: (comment) => surface.window.webContents.send(SelectionEvent.attach, { selection: descriptor, comment }),
    }, editing);
  };
  reopenSelectionComment = () => {
    const current = selectionStore?.getState();
    if (current?.status === "active" && current.descriptor) {
      const descriptor = current.descriptor;
      const pause = descriptor.artifactId === BROWSER_CAPTURE_ARTIFACT_ID ? browserHost.pauseCapture() : captureModeController?.stopInspect();
      void Promise.resolve(pause).then(() => showSelectionPopover(descriptor, true)).catch(() => undefined);
    }
  };
  selectionStore.onChange((state) => {
    selectionPopover?.invalidate(state);
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(SelectionEvent.changed, { state });
      }
    }
  });
  // 4E：PromptContextService 装配（依赖 Domain 合法读取路径 + SelectionStore）
  // Workspace Shared Context（Phase 2B）：memories 复用 + 分层 digest 注入 prompt chain（最小接入，保持其它上下文顺序）
  workspaceSharedContextService = new WorkspaceSharedContextService(db);
  promptContextService = new PromptContextService({
    getArtifact: async (artifactId) => {
      if (artifactId === BROWSER_CAPTURE_ARTIFACT_ID && browserHost.url) {
        return {
          id: BROWSER_CAPTURE_ARTIFACT_ID,
          taskId: BROWSER_CAPTURE_ARTIFACT_ID,
          kind: "html",
          source: { type: "managed-content", storagePath: "", rootDir: "" },
          version: browserHost.captureVersion,
          capabilities: { capture: true, externalUrl: true },
          title: browserHost.url,
          mimeType: "text/html",
          createdAt: 0,
          updatedAt: Date.now(),
        };
      }
      return (await artifactDomainService?.readDescriptor(artifactId)) ?? null;
    },
    readContent: async (artifactId) => {
      if (artifactId === BROWSER_CAPTURE_ARTIFACT_ID) {
        const content = await browserHost.readDocumentHtml();
        return content === null
          ? null
          : { content, language: "text/html", kind: "html", path: browserHost.url };
      }
      return artifactDomainService?.readContent(artifactId) ?? null;
    },
    getSelection: () => selectionStore?.getState() ?? { descriptor: null, status: "empty", updatedAt: 0 },
    resolveSelection: (ref) => selectionStore?.resolveSelection(ref) ?? null,
    getWorkspaceSharedContext: async (artifactId) => {
      try {
        // 统一 memoryEnabled 门控：两条链语义一致，复用 settings 真相，不引入第二开关
        if (!agentService.getAppSettings().memoryEnabled) return null;
        if (artifactId === BROWSER_CAPTURE_ARTIFACT_ID) return null;
        if (!workspaceSharedContextService) return null;
        const artifact = await artifactDomainService?.readDescriptor(artifactId);
        const taskId = artifact?.taskId ?? null;
        // standalone / missing artifact -> no workspace context (真实 AppDatabase 链路)
        if (!taskId) return null;
        return await workspaceSharedContextService.readDigestForTask(taskId);
      } catch {
        return null;
      }
    },
  });
  // 「加入聊天」闭环：发送时 AgentService 经 collectForChat 解析 selection 引用
  agentService.setSelectionContextResolver((refs) =>
    promptContextService ? promptContextService.collectManyForChat(refs) : Promise.resolve(null),
  );
  // Artifact Domain 装配（双系统施工态收口：3C 后 Agent 产物创建/刷新已回 Domain）
  // extraSink：artifact updated/removed → SelectionStore（4D stale/clear 事件源）
  artifactDomain = createArtifactDomain(db.fixtureConnection, {
    created: (e) => remoteAccessController?.publishArtifactChanged(e.taskId),
    updated: (e) => { selectionStore?.onArtifactUpdated(e); remoteAccessController?.publishArtifactChanged(e.taskId); },
    removed: (e) => { selectionStore?.onArtifactRemoved(e); remoteAccessController?.publishArtifactChanged(e.taskId); },
  }, db.runtimeAuditReader);
  artifactDomainService = artifactDomain.service;
  // Construct only after the real Artifact Domain exists; never capture undefined.
  conversationBranchService = new ConversationBranchService({
    db,
    agent: agentService,
    brancher: new TaskWorkspaceBrancher(),
    artifactService: artifactDomainService,
  });
  agentService.setArtifactDomain(artifactDomain.service, artifactDomain.coordinator);
  const gadgetRepository = new GadgetRepository({ core: db.runtimeAuditReader });
  const gadgetStorage = new GadgetStorage(getGadgetsDir(), db.runtimeAuditReader);
  const gadgetRegistry = new GadgetRegistry();
  const gadgetRuntime = new GadgetRuntime(gadgetStorage, gadgetRegistry, (state) => {
    broadcastToWindows(GadgetIpc.changed, { type: "runtime", gadgetId: state.gadgetId });
  }, db.runtimeAuditReader, { idleTimeoutMs: 5 * 60_000 });
  const readyGadgetService = new GadgetService({
    repository: gadgetRepository,
    storage: gadgetStorage,
    registry: gadgetRegistry,
    runtime: gadgetRuntime,
    workspaceExists: async (id) => {
      const space = db.coreIdentity ? await db.readSpace(id) : db.getSpace(id);
      return Boolean(space);
    },
    workspaceEffectiveArchived: async (id) => {
      const space = db.coreIdentity ? await db.readSpace(id) : db.getSpace(id);
      return space?.effectiveArchived === true;
    },
    taskExists: async (id) => {
      const task = db.coreIdentity ? await db.readTask(id, { includeExpertBinding: false }) : db.getTask(id);
      return Boolean(task);
    },
    taskWorkspaceId: async (id) => {
      const task = db.coreIdentity ? await db.readTask(id, { includeExpertBinding: false }) : db.getTask(id);
      return task?.spaceId ?? null;
    },
    resolveTaskDirectoryAsync: (id) => agentService.resolveTaskExecutionWorkspaceCwdAsync(id),
    workspaceAncestors: async (id) => {
      if (!db.coreIdentity) {
        return db.getSpaceAncestors(id).filter((space) => !space.effectiveArchived).map((space) => space.id);
      }
      const spaces = new Map((await db.readSpaces()).map((space) => [space.id, space]));
      const out: string[] = [];
      const visited = new Set<string>([id]);
      let cursor = spaces.get(id)?.parentId ?? null;
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        const anc = spaces.get(cursor);
        if (!anc) break;
        if (!anc.effectiveArchived) out.push(anc.id);
        cursor = anc.parentId ?? null;
      }
      return out;
    },
    onChanged: (event) => {
      if (event.type === "updated" && event.sourceChanged) browserHost.markGadgetUpdated(event.gadgetId);
      broadcastToWindows(GadgetIpc.changed, event);
    },
    artifacts: {
      read: async (artifactId) => {
        const descriptor = await artifactDomainService.readDescriptor(artifactId);
        const content = await artifactDomainService.readContent(artifactId);
        if (!descriptor || !content) return null;
        return { taskId: descriptor.taskId, title: descriptor.title ?? "HTML Gadget", kind: descriptor.kind, content: content.content };
      },
      write: async ({ taskId, title, content }) => {
        const artifact = await artifactDomainService.register({ taskId, kind: "html", title, content });
        return { artifactId: artifact.id };
      },
      writeFromGadget: async ({ taskId, title, source }, readOnHost) => {
        const artifact = await artifactDomainService.registerGadgetHtml(taskId, title, { source, readOnHost });
        return { artifactId: artifact.id };
      },
    },
  });
  await readyGadgetService.recoverStorage();
  gadgetService = readyGadgetService;
  agentService.setGadgetDomain(gadgetService);
  // Blueprint 复用 project-template capability resolver，并仅协调既有 Workspace/Task/Library/Gadget 服务。
  blueprintService = new BlueprintService({
    repository: new BlueprintRepository({ core: db.runtimeAuditReader }),
    resolver: new BlueprintResolver(),
    planner: new BlueprintInstantiationPlanner(),
    db,
    gadgetService,
    libraryBindings: workspaceLibraryBindingService,
    memoryService: memoryKernel,
    librarySpaceExists: (id) => Boolean(libraryService.getSpace(id)),
    workspaceInstancesRoot: getBlueprintWorkspaceInstancesDir(),
    onChanged: (event) => broadcastToWindows(BlueprintIpc.changed, event),
  });
  await blueprintService.recoverStorage();
  // 4B：WebArtifactRuntime + ArtifactProtocol 装配——资源解析唯一入口是 Domain
  // （ArtifactSourceResolver 注入；PreviewHost 不再接触 resolver/协议/磁盘路径）
  artifactRuntime = new WebArtifactRuntime({
    filePathOf: async (artifactId) => {
      const descriptor = await artifactDomainService?.readDescriptor(artifactId);
      return descriptor?.source.type === "workspace-file" ? descriptor.source.entryFile : null;
    },
    contentOf: async (artifactId) => {
      const descriptor = await artifactDomainService?.readDescriptor(artifactId);
      if (!descriptor) return null;
      // workspace-file：入口即磁盘文件，返回 null 让 Runtime 走 filePathOf 读盘
      if (descriptor.source.type === "workspace-file") return null;
      const content = await artifactDomainService.readContent(artifactId);
      return content?.content ?? null;
    },
    rootOf: async (artifactId) => (await artifactDomainService?.readRootOf(artifactId)) ?? null,
  });
  artifactProtocol = new ArtifactProtocol(artifactRuntime, async (artifactId, variant, options) =>
    artifactDomainService?.openImageVariant(artifactId, variant, options) ?? null,
  );
  // 4D：surface generation 变化（load/reload/close）→ SelectionStore stale 事件源
  surfaceCoordinator.onSurfaceChanged((info) => {
    htmlEditService?.invalidate("artifact");
    if (selectionStore?.getState().descriptor?.artifactId === BROWSER_CAPTURE_ARTIFACT_ID) return;
    selectionStore?.onSurfaceChanged(info);
  });
  browserHost.onSurfaceChanged = (change) => {
    htmlEditService?.invalidate("browser");
    if (selectionStore?.getState().descriptor?.artifactId !== BROWSER_CAPTURE_ARTIFACT_ID) return;
    selectionStore?.validateAgainst({
      artifactId: BROWSER_CAPTURE_ARTIFACT_ID,
      artifactVersion: change.generation,
      surfaceGeneration: change.generation,
      surfaceClosed: change.reason === "close" || change.reason === "destroy",
    });
  };
  browserHost.onCaptureStateChanged = (state, error) => {
    if (state === "exited" || state === "error") selectionPopover?.close(false);
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(CaptureModeEvent.state, {
          state,
          artifactId: BROWSER_CAPTURE_ARTIFACT_ID,
          error,
        });
      }
    }
  };
  browserHost.onSelection = (descriptor) => {
    selectionStore?.setSelection(descriptor);
    showSelectionPopover(descriptor);
  };
  // 4C：Capture Mode 状态机装配（依赖 4A Coordinator + PreviewHost debugger + Domain version）
  captureModeController = new CaptureModeController(
    {
      addBlocker: (token) => surfaceCoordinator.addBlocker(SURFACE_MAIN, token),
      removeBlocker: (token) => surfaceCoordinator.removeBlocker(SURFACE_MAIN, token),
      getWebContents: () => artifactPreviewHost.webContentsView?.webContents ?? null,
      getArtifactVersion: async (artifactId) => (await artifactDomainService?.readDescriptor(artifactId))?.version ?? null,
      getSurfaceGeneration: () => surfaceCoordinator.getState(SURFACE_MAIN)?.generation ?? 0,
      onSurfaceChanged: (listener) =>
        surfaceCoordinator.onSurfaceChanged((info) =>
          listener({ generation: info.generation, artifactId: info.artifactId, reason: info.reason }),
        ),
    },
    {
      onStateChange: (state, artifactId, error) => {
        if (state === "exited" || state === "error") selectionPopover?.close(false);
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send(CaptureModeEvent.state, { state, artifactId, error });
          }
        }
      },
      onSelection: (descriptor) => {
        // 4D：唯一写入源 = SelectionStore（store 经 selection:changed 广播投影；
        // 不再发 CaptureModeEvent.selection 双通道，避免多份 truth）
        selectionStore?.setSelection(descriptor);
        showSelectionPopover(descriptor);
      },
    },
  );
  // 3B.2：legacy artifact 数据源（session jsonl + artifact-index.json），首次 hydrate 时一次性迁移
  if (!app.isPackaged) artifactLegacySource = {
    loadLegacyArtifacts: async (taskId) => {
      const row = taskId === DOTS_TASK_ID ? undefined : await db.readTask(taskId, { includeExpertBinding: false });
      if (!row?.sessionFile) return null;
      const history = await agentService.loadTaskHistory(taskId);
      return { artifacts: history.artifacts ?? [], cwd: history.cwd };
    },
  };
  // 外部输入适配器（首个：IM/Gateway 投递指令 `@项目 <名>：内容` → 项目事件；fail-open）
  gatewayService = new GatewayService(db, agentService, (msg) => {
    const directive = parseProjectMessageDirective(msg.text);
    if (!directive) return;
    void projectService.readProjectByName(directive.projectName).then((project) => {
      if (!project) return;
      try {
        projectEventIngestor.ingest(project.id, {
          source: "gateway",
          kind: "message",
          title: `外部消息（${msg.senderName ?? msg.channelId}）`,
          body: directive.content || undefined,
          ref: msg.messageId,
        });
      } catch (err) {
        console.warn(`[index] 项目事件投递失败 ${project.id}：`, err);
      }
    }).catch((err) => {
      console.warn(`[index] 项目名称解析失败 ${directive.projectName}：`, err);
    });
  });
  gatewayService.setTrashedWorkspaceRestorer(async (taskId) => {
    await taskLifecycle.restoreFromTrash(taskId);
    broadcastToWindows(AgentIpc.event, { type: "gateway_conversation_restored", taskId });
  });
  await agentService.init();
  // User-requested design retirement: use the same recoverable deletion as the task UI.
  for (const legacy of (await db.readNonTrashedTasks({ includeExpertBindings: false })).filter(task => (task.welcomeMode as string) === "design")) {
    await taskLifecycle.trash(legacy.id);
  }
  registerIpc(memoryKernel);
  // Subagent 是编译内建能力：直接把 backend 接入稳定 IPC host，不扫描用户目录。
  try {
    installBuiltinSubagentIpc();
    agentService.builtinCapabilities.setSubagentAvailable(true);
  } catch (err) {
    console.warn(`[index] 内建 Subagent IPC 初始化失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  // 产物预览协议路由（4B：protocol.handle 只挂 ArtifactProtocol → WebArtifactRuntime）
  artifactProtocol?.register();
  libraryProtocol?.register();

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "编辑",
        submenu: [
          { role: "undo", label: "撤销" },
          { role: "redo", label: "重做" },
          { type: "separator" },
          { role: "cut", label: "剪切" },
          { role: "copy", label: "复制" },
          { role: "paste", label: "粘贴" },
          { role: "selectAll", label: "全选" },
        ],
      },
      {
        label: "窗口",
        submenu: [
          { role: "minimize", label: "最小化" },
          { role: "zoom", label: "缩放" },
          { role: "reload", label: "重新加载" },
          { role: "toggleDevTools", label: "开发者工具" },
        ],
      },
      {
        label: "帮助",
        submenu: [{ role: "about", label: "关于 MyBuddy" }],
      },
    ]),
  );
  compositionReady = true;
  if (!residentLifecycle.resident || interfaceRequested) createWindow();
  else {
    trayService = new TrayService();
    trayService.initialize(null, { onShow: showClientInterface,
      onExitInterface: () => residentLifecycle.exitInterface(), onStopAssistant: () => residentLifecycle.stop(),
      residentEnabled: () => true,
      coreControls: createTrayCoreControls() });
    notificationService?.setDesktopDelivery(presentDesktopNotification, () => false);
    console.log(`[ResidentHost] online pid=${process.pid} storage=${getMyBuddyDir()}`);
  }

  mainTimerRegistry.mark("snapshot-compaction", "background-maintenance", mainRolePolicy.ownsSnapshotCompaction);
  if (mainRolePolicy.ownsSnapshotCompaction) {
    setTimeout(() => {
      void db.runtimeAuditReader?.compactSnapshots().then(migrated => {
        if (migrated > 0) console.log(`[RuntimeAudit] Deduplicated ${migrated} saved snapshots`);
      });
    }, 2_000).unref();
  }

  await agentService.resumePersistedTasks();
  startupMark("restoreDelivered");
  mainTimerRegistry.mark("dots-cron-loops", "background-maintenance", false);
  void db.runtimeAuditReader?.dotsScheduler?.({
    action: "start",
    paused: agentService.getAppSettings().dotsSettings?.followupMode === "paused",
  }).catch(error => console.warn("[Dots] Core dotsScheduler start failed:", error));
  startupMark("cronReady");
  // 启动时恢复上次已连接的 IM 通道（Telegram 长轮询 / 飞书 / 企微 / 微信）
  void gatewayService.restoreChannels().catch(error => {
    console.warn("[Gateway] 渠道恢复失败", error);
  }).finally(() => startupMark("gatewayRestored"));
  await Promise.all([
    memoryGatewayController?.start().then(status => {
      if (status.running) {
        console.log(`[MemoryGateway] listening ${status.mcpUrl} (${status.writeEnabled ? "read-write" : "read-only"})`);
      }
      startupMark("memoryGatewayReady");
    }).catch(error => {
      console.warn(`[MemoryGateway] 启动失败，MyBuddy 将继续运行：${error instanceof Error ? error.message : String(error)}`);
    }),
    remoteAccessController?.start().then(status => {
      if (status.running) console.log(`[RemoteAccess] listening http://127.0.0.1:${status.port}`);
      startupMark("remoteAccessReady");
    }).catch(error => {
      console.warn(`[RemoteAccess] 启动失败，MyBuddy 将继续运行：${error instanceof Error ? error.message : String(error)}`);
    }),
  ]);

  app.on("activate", () => {
    showClientInterface();
  });
});

app.on("child-process-gone", (_event, details) => {
  if (details.type !== "GPU" && details.type !== "Utility") return;
  console.error("[process] child-process-gone", details);
  // 应用正在退出时子进程随之结束是正常现象：写日志即可，不触发用户通知。
  if (quitCleanupPromise || quitCleanupComplete) {
    runtimeLogger.warn("process", `child-process-gone during shutdown：type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`);
    return;
  }
  reportProcessGone("child", details);
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    win.webContents.invalidate();
  }
});

app.on("window-all-closed", () => {
  if (residentLifecycle.resident) return;
  // 托盘存活时驻留后台，不退出；macOS 始终驻留。平台差异收在 platform/lifecycle.ts。
  if (shouldQuitOnAllWindowsClosed({ suppressQuit: trayService?.shouldSuppressQuit() ?? false })) app.quit();
});

app.on("before-quit", (event) => {
  if (quitCleanupComplete) return;
  event.preventDefault();
  if (quitCleanupPromise) return;
  quitCleanupPromise = (async () => {
    try { await officeUseHost?.flush(); }
    catch (error) {
      dialog.showErrorBox("Office 草稿未保存", String(error));
      return false;
    }
    const semanticIndexStopped = libraryService?.stopSemanticIndexing();
    try { browserHost.dispose(); } catch { /* best effort */ }
    try { trayService?.dispose(); } catch { /* best effort */ }
    dotsDelegations?.close();
    await dotsActions?.closeFileWatches();
    await Promise.allSettled([dotsGoogleAccounts?.close()]);
    try { cadenceEngine?.shutdown(); } catch { /* best effort */ }
    try { surfaceCoordinator.dispose(); } catch { /* best effort */ }
    try { captureModeController?.dispose(); } catch { /* best effort */ }
    try { artifactPreviewHost.dispose(); } catch { /* best effort */ }
    try { terminalHost?.dispose(); } catch { /* best effort */ }
    try { professionalToolService?.stopOwned(); } catch { /* best effort */ }
    try { externalAgentRuntime?.dispose(); } catch { /* best effort */ }
    try { computerUseOverlayService.dispose(); } catch { /* best effort */ }
    try { await gatewayService?.suspend(); } catch { /* best effort */ }
    try { await Promise.all([agentService?.closeDurableBots(), closeOfficeNativeSessions()]); } catch { /* best effort */ }
    try { agentService?.dispose(); } catch { /* best effort */ }
    // Gadget 进程必须真正退出后才关闭 DB / 允许 Electron 结束。
    // 退出路径不得因参数列表求值失败产生未处理 rejection（同函数其余 cleanup 均已包 try/catch）。
    const shouldStopSharedHostGadgets = !db?.runtimeAuditReader?.supervised || residentLifecycle.isStopping();
    try {
      await Promise.allSettled([
        gatewayService?.stop(),
        memoryGatewayController?.stop(),
        remoteAccessController?.dispose(),
        shouldStopSharedHostGadgets ? gadgetService?.disposeAll() : undefined,
        dotsDesktopPreview.close(),
        computerAutomationService.shutdown(),
      ].filter((pending): pending is Promise<void> => Boolean(pending)));
    } catch { /* best effort */ }
    try { await semanticIndexStopped; } catch { /* best effort */ }
    await dotsActions?.flushWrites();
    await dotsDelegations?.flushWrites();
    await dotsReporting?.flushWrites();
    await agentService?.closeAuditWrites();
    await artifactDomainService?.flushWrites();
    await libraryService?.flushPendingTextWrites();
    await libraryService?.flushPendingFileMutations();
    await libraryService?.flushWrites();
    await db?.flushPersistenceWrites();
    await notificationService?.flushWrites();
    await coreUiClient?.close();
    coreUiClient = undefined;
    await uiReconnect?.closeUiSession().catch(() => undefined);
    uiReconnect = undefined;
    if (residentLifecycle.isStopping() && runtimeAuditExecutablePath && db?.databasePath && db.databasePath !== ":memory:") {
      try {
        const stopClient = await CoreBusinessClient.connect(runtimeAuditExecutablePath, db.databasePath, {
          dataDirectory: getMyBuddyDir(),
          role: "background-service",
          clientId: `stop-fence-${process.pid}`,
          timeoutMs: 2_000,
        });
        await stopClient.cronScheduler({ action: "stop" }).catch(() => undefined);
        await stopClient.dotsScheduler({ action: "stop" }).catch(() => undefined);
        await stopClient.gatewayScheduler({ action: "stop" }).catch(() => undefined);
        await stopClient.maintenanceScheduler({ action: "stop" }).catch(() => undefined);
        await stopClient.piHost({ action: "stop", reason: "tray_stop" }).catch(() => undefined);
        await stopClient.assistantLifecycle("stop", { reason: "tray_stop" });
        await stopClient.close();
      } catch { /* best effort */ }
      await syncCoreAutostart({
        executable: runtimeAuditExecutablePath,
        dataDirectory: getMyBuddyDir(),
        dbPath: db.databasePath,
        autostartEnabled: false,
        stoppedExplicitly: true,
      }).catch(() => undefined);
      await shutdownCoreWorker(getMyBuddyDir(), db.databasePath).catch(() => undefined);
    }
    await db?.runtimeAuditReader?.close();
    // Keep the data-directory mutex held until the last database writer is closed.
    db?.close();
    hostDataLease?.release();
    return true;
  })().catch(error => {
    console.error("[shutdown] 退出清理失败", error);
    return true;
  }).then(ready => {
    if (!ready) { quitCleanupPromise = null; return; }
    try { if (!db?.isOpen) residentLifecycle.afterCleanup(); }
    catch (error) { console.error("[ResidentHost] handoff failed; assistant is offline", error); }
    quitCleanupComplete = true;
    app.quit();
  });
});
