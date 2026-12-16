import { DURABLE_ARTIFACT_ENTRY_KIND as DOTS_ARTIFACT_KIND, durableArtifactRegistrationSchema, durableRegisteredArtifact as registeredDotsArtifact } from "./DurableArtifactRegistration";
import { durableGoalAdmission, nativeGoalParentGeneration } from "./DurableGoalLineage";
import { durableGoalToolEvidence } from "./DurableGoalToolEvidence";
import { dotsInputVersion, DotsIntentChanged } from "../../dots/DotsNativeIntent";
import { appendDurableDotsReply } from "./DurableDotsReply";
import { appendDurableDotsProactive } from "./DurableDotsProactive";
import { DurableToolLoopGuard } from "./DurableLoopGuard";
import { DOTS_TASK_END, readDurableDotsTerminal } from "./DurableDotsWorker";
import { PROJECT_VERIFY_TOOL } from "./DurableProjectVerification";
import { DURABLE_TURN_LIMIT_MESSAGE } from "./DurableRunLimits";
import { readDotsWorkerOutcome, recoverDotsNarrativeReply } from "../../dots/DotsWorkerOutcome";
import { DOTS_TASK_ID, isDotsAutomaticInput, type DotsAssistantReply } from "../../../shared/dots";
import { OFFICE_USE_TOOLS } from "../../../shared/office-use";
import { FILE_MUTATION_TARGET_MEMO, resolveFileMutationTarget, withAdmittedFileMutationPath, withWindowsBashWorkspacePath,
  type FileMutationTarget } from "../../platform/bash-workspace-path";
import { withShellTerminalGuidance } from "./DurableShellTerminal";
import { durableToolDiagnosticMessages } from "./DurableToolDiagnostics";
import { emptyUsageEvidence, usagePresence, type ProviderUsageEvidence, type ProviderUsagePresence } from "../../../shared/provider-usage-evidence";
import { supportsUsageObservation, withUsageEvidence } from "../../usage/provider-usage-evidence";
import { createDurableArtifactRegistrationTool, registerNativeMutation, withDurableArtifactRegistration } from "./DurableArtifactRegistration";
import { NATIVE_FILE_EVIDENCE_MEMO } from "./DurableEffectRecovery";
import { withDurableToolCoordination } from "./DurableToolCoordination";
import { prioritizeInputAfterDeferredGoal } from "./DurableInputFreshness";
import { DurableNativeHooks, type DurableHookBinding } from "./DurableNativeHooks";
import { withNativeToolOrigin } from "./DurableToolLifecycle";
import { nativeExecutionSucceeded, nativeFileReadAttemptSchema, readNativeExecutionReceipt } from "../../../shared/native-execution-receipt";
import { bindDotsConversationWorkspace, canRebindDurableWorkspace, migrateDurableWorkspace, WorkspaceMigrationBusyError } from "./DurableWorkspaceMigration";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolvedPathKey } from "../../platform/paths";
import { isPathInsideOrEqual } from "../../task/TaskExecutionWorkspace";
import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import type { Models, Message, AssistantMessage } from "@earendil-works/pi-ai";
import {
  Harness, SessionFailed, StorageRequestError, NestedCallDoc, createRegistry, defineExtension, section, AgentDoc, LiveDoc, hook, CompactionTask, GenerationTask, ToolTask, defineDoc, InboxDoc,
  type Conversation, type ConversationWatch, type ConversationView, type EntryRecord, type EnvTarget, type JsonObject,
  type LiveState, type InboxState, type Storage, type TaskId, type ToolRegistration, type ToolTaskInput, type UserInput, type Cursor, type UsageState, type Submission, type ToolHooks, type EntryId, type HookApi,
} from "@earendil-works/pi-durable";
import { CodingTools, createReadTool } from "@earendil-works/pi-durable/tools";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { getPiImageProcessor } from "../../platform/pi-images";
import { capabilityResultFromDetails } from "../../../shared/capability-result";
import { searchReportFromDetails } from "../../../shared/web-search";
import { consultReportFromDetails } from "../../../shared/multi-model-consult";
import { DurableExecutionEnv } from "./DurableExecutionEnv";
import type { CodemodeSandboxOptions } from "@earendil-works/pi-codemode";
import type { ChatMessageDto, TaskHistoryTarget, TaskUserQuestionsDto, TaskUserQuestionsQuery } from "../../../shared/agent-ipc";
import { durableHistoryIdentity } from "./DurableHistoryIdentity";
import { summarizeToolInput } from "../../../shared/pi-event-mapper";
import type { BotToolMode, DurableBotSnapshot, DurableHistoryBlock } from "../../../shared/durable-bot";
import { createDurableCodeMode } from "./DurableCodeMode";
import { seedDurableBranch, type DurableBranchSeed } from "./DurableTaskBranch";
import type { DurableContextHook, DurableDomainTools } from "./DurableDomainTools";
import { openDurableStorage } from "./DurableStorage";
import type { DurableStorageLease } from "./DurableStorageLease";
import { durableStorageOwnerState } from "./DurableStorageLease";
import { durableCompletedTurns } from "./DurableTurnProjection";
import { activityTimeOrUndefined, latestActivityTime } from "../../../../shared/src/activity-time";
import { NATIVE_FILE_READ_ATTEMPT, withDurableFileReadEvidence } from "./DurableFileReadEvidence";
import { withMissingFileRecovery } from "./DurableMissingFile";
import { createAgentSettingsManager, getAgentBashShellPath } from "../../agent-shell-settings";
import { getMyBuddyDir } from "../../paths";
import { createPlatformShellTools } from "../../platform/shell-tools";
import { DurableHistoryProjection, assistantRow, durableToolStatus, nestedToolRow, toolMessageReceipt, durableContentText as contentText, type NestedCallDetail, type DurableInputMetadata, type DurableResponseSpeed } from "./DurableHistoryProjection";
import { estimateTextTokens } from "../../../shared/token-format";
import { identifyModelInvocation, requestTraceBoundary, setRequestTraceBoundary, withModelInvocationSettings } from "../ModelInvocationAdmission";
import type { CacheTraceBoundary, CacheTraceOperation } from "../CacheRequestTracer";
import { DurableSubagentIdentity, resolveDurableExecutionCwd } from "./DurableSubagents";
import { recoverChildMeasurements } from "./DurableChildMeasurements";
import { DurableEvidenceProjection, type DurableEvidenceOptions } from "./DurableEvidenceProjection";
import { projectAnswerRule, type TurnAnswerRouting } from "./DurableAnswerRouting";
import { projectToolImageWindow } from "./DurableToolImageWindow";
import { startAnswerRoutingTiming, withAnswerRoutingTimings } from "../AnswerRoutingTimings";
import { DurableContextManager } from "./context/DurableContextManager";
import { DurableContextStateDoc, type DurableContextPersistedState } from "./context/DurableContextState";
import { captureContextBranchAt } from "./context/DurableContextBranch";
import { contextStatusFromStorage } from "./context/DurableContextStatus";
import { createDurableContextTools } from "./context/DurableContextTools";
import { resolveDurableCompactionSettings } from "./context/CompactionPolicy";
import type { DurableCompactionOutcome, DurableContextManagementOptions } from "./context/types";
import type { ContextManagementEngine, ContextManagementStatusDto } from "../../../shared/context-management";
import { ActiveDurableConversation, forkDurableConversation, resolveActiveDurableConversation, type DurableRegenerationInput, type DurableRegenerationState } from "./DurableConversationBranch";
import { DurableConsultIdentity } from "./DurableConsultSession";
import type { DiagnosticSource, ToolDiagnosticEvent } from "../../../shared/task-diagnostics";
import { gatewayBotOriginSchema } from "../work/BotTurnOrigins";
import { durableInputAuditSchema, type DurableInputAudit } from "./DurableSkillProjection";
import { mergeContextUsage } from "../../usage/context-usage-merge";
import { GenerationTiming, generationContentTokens } from "../../usage/generation-timing";
import { deepseekCitationMarkdown } from "../../../shared/deepseek";
/**
 * Durable leaves the platform shell tool opt-in：Windows 额外暴露 PowerShell 的原生 argv 执行
 * （两个 Tag 都生效），Linux/macOS 复用 CodingTools 自带的 bash。
 * 平台判定见 `platform/shell-tools.ts`（业务侧不再直接判断 process.platform）。
 */
export function codingTools(directory: string, readonlyShell?: () => boolean): ToolRegistration[] {
  // Pi 1.8：read 自己用 ImageProcessor 处理图片（流式解码、EXIF 摆正、BMP→PNG、按模型上限缩放），
  // 取代原先「先让 read 报 unsupported_image，再手写重读一遍文件 + Photon resizeImage」的补偿。
  const read = createReadTool({ images: getPiImageProcessor() });
  return [
    ...(CodingTools.tools ?? []).map(tool => {
      if (tool.name === "write" || tool.name === "edit") return withAdmittedFileMutationPath(tool);
      if (tool.name === "read") return withWindowsBashWorkspacePath(withMissingFileRecovery(withDurableFileReadEvidence(read)));
      return withDurableArtifactRegistration(tool, directory);
    }),
    ...createPlatformShellTools().map(tool => withDurableArtifactRegistration(tool, directory)),
    withWindowsBashWorkspacePath(createDurableArtifactRegistrationTool(directory)),
  ].map(withShellTerminalGuidance);
}

export async function durableExecutionEnv(target: EnvTarget, context: Context, rootCwd: string,
  shellInactivityMs?: () => number): Promise<DurableExecutionEnv> {
  const cwd = await resolveDurableExecutionCwd(target, context, rootCwd);
  if (!statSync(cwd).isDirectory()) throw new Error("任务工作目录失效，请修复项目目录后继续");
  return new DurableExecutionEnv({ cwd, shellPath: getAgentBashShellPath(cwd, getMyBuddyDir()),
    ...(shellInactivityMs ? { shellInactivityMs } : {}) });
}

/** Shared image fitting extension: adapts every tool-produced image to the current model. */
export function createDurableImageFitExtension() {
  return createFitImagesExtension(getPiImageProcessor());
}
