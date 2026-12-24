import { UiIcon } from "@mybuddy/shared/icons";
import { ModelMenu } from "./ModelMenu";
import { DOTS_TASK_ID } from "@shared/dots";
import { selectChatModelId } from "@/store/app/slices/activeContext";
import { ComposerAttachmentChips } from "./ComposerAttachmentChips";
import { composerFiles, mergeComposerAttachments, pickComposerAttachment } from "./composerAttachments";
import ChatComposer from "./ChatComposer";
import { useConsultSelection } from "./useConsultSelection";
import AcpAgentButton from "./AcpAgentButton";
import { AcpModelMenu } from "./AcpModelMenu";
import { acpModelOption as acpModelOptionOf, resolveComposerModels } from "@/lib/acpModels";
import { loadExternalAgentCatalog, updateExternalAgentCatalog, useExternalAgentCatalog } from "@/lib/externalAgentCatalog";
import { requestConsultForMessage } from "@shared/multi-model-consult";
import { createTaskWorktreeId, isTaskWorktreeId } from "@shared/task-worktree";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDismissOnClickOutside } from "@/hooks/useDismissOnClickOutside";
import { selectActiveTaskArtifacts, useAppStore, type StreamingSendMode } from "@/store/appStore";
import type {
  Attachment,
  ModelConfig,
  Skill,
  TaskReference,
  ThinkingLevel,
} from "@/types";
import type { ModeSkillPolicy } from "@shared/agent-ipc";
import type { ExternalAgentDescriptorDto } from "@shared/external-agent";
import { isSkillVisibleForMode, sortSkillsByModePolicy } from "@shared/mode-access-filter";
import { emptyModePolicy } from "@shared/mode-profile";
import { activeConnectorChips } from "@/lib/connectorChips";
import { taskHasActiveExecution } from "@/utils/taskFilters";
import { canTriggerEnhance } from "@/features/prompt-enhance/policy";
import { PromptEnhanceControl } from "@/features/prompt-enhance/PromptEnhanceControl";
import type { PromptEnhanceContext } from "@/features/prompt-enhance/types";
import { usePromptEnhance } from "@/features/prompt-enhance/usePromptEnhance";
import { useInputPrediction } from "@/features/input-prediction/useInputPrediction";
import { resolveStreamingSendPlan } from "@/utils/streamingSend";
import { heroPlaceholder } from "./heroCopy";
import { isHeroSuggestion } from "./heroSuggest";
import InputAddMenu, { type RefFileItem, type RefTaskItem } from "./InputAddMenu";
import { ExpertBindingModal } from "@/components/hub/ExpertBindingModal";
import BtwPanel from "./BtwPanel";
import { btwComposerSendInput, useBtwStore } from "@/store/btwStore";
import WorkspacePicker from "./WorkspacePicker";
import ContextUsageControl from "./ContextUsageControl";
import { isManualCompactionRunning } from "@shared/compaction";
import GenerationSpeed from "./GenerationSpeed";
import { FileBadge } from "@/components/common/FileBadge";
import { fileNameFromPath, isFileLikeDrag, isTaskDrag, pathsFromWorkspaceDrop } from "@/lib/workspaceFileDrag";
import {
  IconArrowUp,
  IconAt,
  IconBlocks,
  IconBot,
  IconBrain,
  IconBtw,
  IconCheck,
  IconChevronDown,
  IconGitBranch,
  IconLink,
  IconList,
  IconPencil,
  IconPin,
  IconPlus,
  IconSparkles,
  IconStop,
  IconTarget,
  IconUsers,
  IconX,
} from "@/components/common/icons";
import ModelBrandIcon from "@/components/common/ModelBrandIcon";
import {
  REFERENCE_CONTEXT_END,
  REFERENCE_CONTEXT_START,
  buildTaskReferenceBlock,
} from "@/lib/taskReference";
import {
  clearTaskComposerDraft,
  composerDraftScope,
  emptyTaskComposerDraft,
  loadTaskComposerDraft,
  saveTaskComposerDraft,
  type ComposerAttachedMcp,
  type ComposerAttachedSkill,
  type TaskComposerDraft,
} from "@/lib/taskComposerDraft";
import { dropDraft, persistDraft, recallStep, restoreDraft, RECALL_LIMIT } from "@/lib/composerRecall";

const STREAMING_SEND_MODE_LABELS: Record<StreamingSendMode, string> = {
  continue: "继续",
  steer: "引导",
  interrupt: "打断执行",
};

const STREAMING_SEND_MODE_DESCRIPTIONS: Record<StreamingSendMode, string> = {
  continue: "当前执行完成后继续处理这条消息",
  steer: "当前步骤结束后按最新指令调整方向",
  interrupt: "停止当前生成，再执行这条消息",
};

type ExternalAgentSelection = Pick<ExternalAgentDescriptorDto, "id" | "name" | "protocol"> & {
  commandLabel?: string;
  continueFromRunId?: string;
};

interface Props {
  variant?: "home" | "chat";
  /** 用户显式提交成功前通知聊天视图恢复跟随；区别于后台消息追加。 */
  onBeforeSend?: () => void;
  onSend?: (
    text: string,
    attachments?: Attachment[],
    taskReferences?: TaskReference[],
    streamingBehavior?: "steer" | "followUp",
    connectorIds?: string[],
    externalAgent?: ExternalAgentSelection,
    preparedTaskId?: string,
  ) => void;
  /** 外部填入草稿（如 HomeHero 场景 chip） */
  externalDraft?: string | null;
  onExternalDraftConsumed?: () => void;
  /** 首页与标题/建议共用的当前预设，避免和全局 modePresetId 各走各的 */
  scenePresetId?: string | null;
}

/** 输入框中展示的已加载技能（参考 MyBuddy skill tag） */
type AttachedSkill = ComposerAttachedSkill;
type AttachedMcp = ComposerAttachedMcp;

interface AttachedConnector {
  id: string;
  name: string;
  /** 安装时落盘的配套技能名，发送时尽量挂 /command */
  skillNames: string[];
}

function toAttachedSkill(skill: Skill): AttachedSkill {
  const command = (skill.command || skill.name).trim();
  return {
    id: skill.id,
    name: skill.name,
    command: command || skill.name,
    icon: skill.icon,
  };
}

/** 把引用任务的上下文拼进 prompt；任务正文只给 Agent，UI 只显示引用摘要。 */
function mergeAttachments(...lists: Attachment[][]): Attachment[] {
  const merged: Attachment[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const attachment of list) {
      const key = (attachment.path || attachment.name).toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(attachment);
    }
  }
  return merged;
}

function toTaskReference(task: RefTaskItem): TaskReference {
  return {
    taskId: task.id,
    title: task.title,
    spaceName: task.spaceName,
    files: (task.files ?? []).map((file) => ({
      id: file.id,
      name: file.name,
      path: file.path,
      source: file.source,
    })),
  };
}

function buildFileContentBlock(file: RefFileItem): string {
  const body = (file.content ?? "").trim();
  if (!body) return `## 引用文件：${file.name}\n（无可用内容，请在对话中查看产物）`;
  const clipped = body.length > 12_000 ? `${body.slice(0, 12_000)}\n…（已截断）` : body;
  return `## 引用文件：${file.name}\n\`\`\`\n${clipped}\n\`\`\``;
}

/** 芯片/气泡用短文件名，完整路径只放 title，避免盖住输入正文 */
function shortFileLabel(name: string, path?: string): string {
  const base = name?.trim();
  if (base && !/[\\/]/.test(base)) return base;
  const src = (path || name || "").trim();
  if (!src) return "文件";
  const parts = src.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || src;
}

export default function ChatInput({
  variant = "chat",
  onBeforeSend,
  onSend,
  externalDraft,
  onExternalDraftConsumed,
  scenePresetId,
}: Props): React.JSX.Element {
  const activeTaskId = useAppStore((s) => s.activeTaskId);
  const composerId = useAppStore(s => s.draft?.composerId);
  const draftScope = composerDraftScope(variant, activeTaskId, composerId);
  const [text, setText] = useState("");
  /** ↑/↓ 回溯已发送输入：-1 表示正编辑草稿，>=0 是停在第几条历史（0 = 最近一条）。 */
  const [recallIndex, setRecallIndex] = useState(-1);
  const recallDraftRef = useRef("");
  /** BTW 激活时的独立输入草稿：与主 composer text 完全隔离，退出 BTW 即丢弃 */
  const [btwText, setBtwText] = useState("");
  /** text 的同步镜像：异步回调里判断“用户是否已在途中编辑”（Prompt Enhance stale 防护用） */
  const textRef = useRef(text);
  const interruptSendRef = useRef(false);
  textRef.current = text;
  // BTW（临时上下文分支）：与主任务 executing / streamingSendMode 完全独立；
  // 声明前置：composerDraft 暂停消费等 effect 依赖它
  const btwActive = useBtwStore((s) => s.active);
  const btwStreaming = useBtwStore((s) => s.streaming);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attachmentListRef = useRef(attachments);
  attachmentListRef.current = attachments;
  const attachmentScopeRef = useRef(draftScope);
  attachmentScopeRef.current = draftScope;
  /** 从「+ → 技能」或 `/` 菜单选中的技能，显示为输入框顶芯片 */
  const [attachedSkills, setAttachedSkills] = useState<AttachedSkill[]>([]);
  /** 从「+ → MCP」选中/导入的服务器，显示为输入框顶芯片 */
  const [attachedMcps, setAttachedMcps] = useState<AttachedMcp[]>([]);
  /** 引用对话中的文件（芯片 + 发送时注入） */
  const [refFiles, setRefFiles] = useState<RefFileItem[]>([]);
  /** 引用其它任务 */
  const [refTasks, setRefTasks] = useState<RefTaskItem[]>([]);
  /** One-turn ACP External Agent selection; cleared after send or task switch. */
  const [externalAgent, setExternalAgent] = useState<ExternalAgentSelection | null>(null);
  /** 任务级 ACP pin（持久）：存在时每轮自动路由该 Agent 并续接最近可恢复 run。 */
  const pinnedAgent = useAppStore((s) => {
    const taskId = s.activeTaskId;
    return (taskId ? s.tasks.find((t) => t.id === taskId)?.externalAgentPin : s.draft?.externalAgentPin) ?? null;
  });
  const setExternalAgentPin = useAppStore((s) => s.setExternalAgentPin);
  /** pin 态 chip 菜单（本轮新会话 / 解除固定）；瞬态选择时隐藏 pin chip。 */
  const [pinMenuOpen, setPinMenuOpen] = useState(false);
  const pinChipRef = useRef<HTMLSpanElement>(null);
  /** 生效的 ACP 路由（瞬态优先，pin 兜底）；仅用于提示抑制/chip 展示，发送解析在 store。 */
  const effectiveExternalAgent: ExternalAgentSelection | null = externalAgent
    ?? (pinnedAgent
      ? { id: pinnedAgent.id, name: pinnedAgent.name, protocol: "acp" as const, commandLabel: "已固定 · 逐轮续聊" }
      : null);
  const effectiveExternalAgentId = effectiveExternalAgent?.id ?? null;
  /** ACP 目录（与「+ → 外部 Agent」共用一份）：工具栏按钮与模型选择器都读它。 */
  const acpCatalogAgents = useExternalAgentCatalog((state) => state.agents);
  const acpCatalogLoading = useExternalAgentCatalog((state) => state.loading || (!state.loaded && !state.error));
  const acpAgents = useMemo(() => acpCatalogAgents.filter((agent) => agent.enabled !== false), [acpCatalogAgents]);
  const [acpMenuOpen, setAcpMenuOpen] = useState(false);
  useEffect(() => {
    void loadExternalAgentCatalog().catch(() => { /* 目录加载失败时按钮保持空态，不阻塞输入 */ });
  }, []);
  /** 当前生效 ACP 的目录条目；目录未加载/已停用时为 null。 */
  const acpAgent = useMemo(
    () => (effectiveExternalAgentId ? acpAgents.find((agent) => agent.id === effectiveExternalAgentId) ?? null : null),
    [acpAgents, effectiveExternalAgentId],
  );
  const effectiveExternalAgentRef = useRef(effectiveExternalAgent);
  effectiveExternalAgentRef.current = effectiveExternalAgent;
  const [dragOver, setDragOver] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const droppedTextCaret = useRef<number | null>(null);

  useLayoutEffect(() => {
    const caret = droppedTextCaret.current;
    const el = textareaRef.current;
    if (caret === null || !el) return;
    droppedTextCaret.current = null;
    el.focus();
    el.setSelectionRange(caret, caret);
  }, [text, btwText]);

  useEffect(() => {
    if (externalDraft == null || externalDraft === "") return;
    setText(externalDraft);
    onExternalDraftConsumed?.();
    textareaRef.current?.focus();
  }, [externalDraft, onExternalDraftConsumed]);

  /** 消息「导入到输入框」草稿（消费后清空） */
  const composerDraft = useAppStore((s) => s.composerDraft);
  const clearComposerDraft = useAppStore((s) => s.clearComposerDraft);
  const composerInsertion = useAppStore((s) => s.composerInsertion);
  const taskComposerId = variant === "chat" ? activeTaskId ?? undefined : undefined;
  const taskComposerInsertion = useAppStore((s) => taskComposerId ? s.composerInsertionsByTask[taskComposerId] : undefined);
  const clearComposerInsertion = useAppStore((s) => s.clearComposerInsertion);

  // 消息操作「导入到输入框」：写入正文并聚焦。
  // BTW 激活期间暂停消费（保留在 store）：退出 BTW 后自动注入主草稿，内容不丢；
  // 期间 BtwPanel 显示「主线草稿待同步」提示，避免用户误以为导入内容消失。
  useEffect(() => {
    if (btwActive) return;
    if (composerDraft == null || composerDraft === "") return;
    setText(composerDraft);
    clearComposerDraft();
    textareaRef.current?.focus();
  }, [composerDraft, clearComposerDraft, btwActive]);

  // 浏览器控制台等其它 Surface 使用“追加”语义，绝不覆盖用户已输入的草稿。
  useEffect(() => {
    if (btwActive) return;
    const state = useAppStore.getState();
    const currentTaskInsertion = taskComposerId && state.activeTaskId === taskComposerId
      ? state.composerInsertionsByTask[taskComposerId] : undefined;
    const insertion = [state.composerInsertion, currentTaskInsertion].filter(Boolean).join("\n\n");
    if (!insertion) return;
    setText((prev) => {
      const current = prev.replace(/\s+$/, "");
      return current ? `${current}\n\n${insertion}` : insertion;
    });
    if (state.composerInsertion) clearComposerInsertion();
    if (taskComposerId && currentTaskInsertion) clearComposerInsertion(taskComposerId);
    textareaRef.current?.focus();
  }, [composerInsertion, taskComposerInsertion, taskComposerId, clearComposerInsertion, btwActive]);
  const skills = useAppStore((s) => s.skills);
  const models = useAppStore((s) => s.models);
  const isDots = activeTaskId === DOTS_TASK_ID;
  const activeModelId = useAppStore(selectChatModelId);
  const dotsModelError = useAppStore(s => isDots ? s.dotsModelError : null);
  const modelPreferences = useAppStore((s) => s.modelPreferences);
  const welcomeMode = useAppStore((s) => s.welcomeMode);
  const modePresetId = useAppStore((s) => s.modePresetId);
  const resolvedPresetId = scenePresetId ?? modePresetId;
  const sceneKey = `${welcomeMode}:${resolvedPresetId ?? ""}`;
  const sceneKeyRef = useRef(sceneKey);
  useEffect(() => {
    if (variant !== "home") return;
    if (sceneKeyRef.current === sceneKey) return;
    sceneKeyRef.current = sceneKey;
    setText((prev) => (isHeroSuggestion(prev) ? "" : prev));
  }, [variant, sceneKey]);
  const setActiveModel = useAppStore((s) => s.setActiveModel);
  // F2：显式模型标记 + 复位「跟随场景建议」
  const modelExplicit = useAppStore((s) => isDots ? s.dotsModelId !== null : s.modelExplicit);
  const followSuggestedModel = useAppStore((s) => s.followSuggestedModel);
  // Active 连接器为任务级 store 状态（随任务切换/持久到 task.connectorIds），
  // 不再使用发送即清空的本地临时态。
  const connectors = useAppStore((s) => s.connectors);
  const activeConnectorIds = useAppStore((s) => s.activeConnectorIds);
  const setActiveConnectors = useAppStore((s) => s.setActiveConnectors);
  /** 当前任务 Active 连接器（任务级；随 setActiveTask/newTask 同步；停用连接器不显示为 active） */
  const attachedConnectors: AttachedConnector[] = useMemo(
    () =>
      activeConnectorChips(connectors, activeConnectorIds).map((c) => ({
        id: c.id,
        name: c.name,
        skillNames: c.installedSkillNames ?? [],
      })),
    [connectors, activeConnectorIds],
  );
  const setModelReasoningPreference = useAppStore((s) => s.setModelReasoningPreference);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const settingsOpen = useAppStore((state) => state.settingsOpen);
  const {
    requested: consultRequested, notice: consultNotice,
    needsConfiguration: consultNeedsConfiguration, select: selectConsult,
    clear: clearConsult, setNotice: setConsultNotice, openConfiguration: openConsultConfiguration,
  } = useConsultSelection({
    taskId: activeTaskId, externalAgentId: effectiveExternalAgent?.id, settingsOpen,
    openSettings: () => setSettingsOpen(true, "extensions"),
    focusComposer: () => focusComposerAfterPopupClose(),
  });
  const sendMessage = useAppStore((s) => s.sendMessage);
  const abortActiveTask = useAppStore((s) => s.abortActiveTask);
  const streamingSendMode = useAppStore((s) => s.streamingSendMode);
  const setStreamingSendMode = useAppStore((s) => s.setStreamingSendMode);
  /** 「加入聊天」的抓取元素（composer chips；发送时由 sendMessage 一次性消费） */
  const chatSelections = useAppStore((s) => s.chatSelections);
  const clearChatSelection = useAppStore((s) => s.clearChatSelection);
  /** 产物面板「发送到对话」挂起项（消费后清空） */
  const pendingRefFile = useAppStore((s) => s.pendingRefFile);
  const clearPendingRefFile = useAppStore((s) => s.clearPendingRefFile);
  /** 侧栏「分享任务」挂起项（消费后清空） */
  const pendingRefTask = useAppStore((s) => s.pendingRefTask);
  const clearPendingRefTask = useAppStore((s) => s.clearPendingRefTask);
  const pendingExternalAgentContinuation = useAppStore((s) => s.pendingExternalAgentContinuation);
  const clearPendingExternalAgentContinuation = useAppStore((s) => s.clearPendingExternalAgentContinuation);
  /** 递增信号：抓取元素加入聊天后聚焦输入框 */
  const chatFocusTick = useAppStore((s) => s.chatFocusTick);
  /** slash / 技能菜单：按场景 skillPolicy 过滤 */
  const [skillPolicy, setSkillPolicy] = useState<ModeSkillPolicy>(() => emptyModePolicy().skillPolicy);
  const [skillFilterOn, setSkillFilterOn] = useState(true);

  useEffect(() => {
    void window.api?.agent?.getModeProfile?.(welcomeMode).then((p) => {
      setSkillPolicy(p?.policy?.skillPolicy ?? emptyModePolicy().skillPolicy);
    });
  }, [welcomeMode]);

  useEffect(() => {
    void window.api?.agent?.getAppSettings?.().then((s) => {
      if (s && typeof s.skillModeFilterEnabled === "boolean") {
        setSkillFilterOn(s.skillModeFilterEnabled);
      }
    });
  }, []);
  const taskCompacting = useAppStore(s => isManualCompactionRunning(s.activeTaskId ? s.compactionByTask[s.activeTaskId] : undefined));
  const executing = useAppStore((s) => {
    if (variant === "home") return false;
    const activeTask = s.tasks.find((candidate) => candidate.id === s.activeTaskId) ?? null;
    return taskHasActiveExecution(activeTask);
  });
  const [stopNotice, setStopNotice] = useState<{ taskId: string; text: string } | null>(null);
  useEffect(() => {
    if (!executing) setStopNotice(null);
  }, [activeTaskId, executing]);
  const requestStop = async () => {
    if (!activeTaskId) return;
    const pendingNotice = { taskId: activeTaskId, text: "正在请求停止…" };
    setStopNotice(pendingNotice);
    try {
      const result = await abortActiveTask();
      setStopNotice(notice => notice === pendingNotice
        ? result === "stop_requested" ? { taskId: activeTaskId, text: "已请求停止，正在等待任务确认。" } : null
        : notice);
    } catch (error) {
      setStopNotice(notice => notice === pendingNotice
        ? { taskId: activeTaskId, text: error instanceof Error ? error.message : String(error) }
        : notice);
    }
  };
  // 父任务切换（或回首页）→ 销毁 BTW（不漂移、不恢复）
  useEffect(() => {
    useBtwStore.getState().destroyIfParentChanged(activeTaskId);
  }, [activeTaskId]);
  useEffect(() => {
    setExternalAgent(null);
  }, [activeTaskId]);
  const hasStreamingDraft =
    Boolean(text.trim()) ||
    attachments.length > 0 ||
    attachedSkills.length > 0 ||
    attachedMcps.length > 0 ||
    attachedConnectors.length > 0 ||
    refFiles.length > 0 ||
    refTasks.length > 0;
  const hasAttachChips =
    consultRequested ||
    chatSelections.length > 0 ||
    attachedSkills.length > 0 ||
    attachedMcps.length > 0 ||
    attachedConnectors.length > 0 ||
    attachments.length > 0 ||
    refFiles.length > 0 ||
    refTasks.length > 0 ||
    effectiveExternalAgent !== null;

  const [addOpen, setAddOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [tagOpen, setTagOpen] = useState(false);
  const [streamingModeOpen, setStreamingModeOpen] = useState(false);

  // 抓取元素「加入聊天」后：切回聊天输入框（attachSelectionToChat 递增 tick）
  useEffect(() => {
    if (chatFocusTick > 0) textareaRef.current?.focus();
  }, [chatFocusTick]);

  const modelAnchorRef = useRef<HTMLDivElement>(null);
  const addAnchorRef = useRef<HTMLDivElement>(null);
  const streamingModeAnchorRef = useRef<HTMLDivElement>(null);
  /** portal 到 body 的添加菜单根节点（含子菜单），需纳入 click-outside */
  const addMenuRootRef = useRef<HTMLDivElement>(null);

  useDismissOnClickOutside(addOpen, () => setAddOpen(false), addAnchorRef, [addMenuRootRef]);
  useDismissOnClickOutside(streamingModeOpen, () => setStreamingModeOpen(false), streamingModeAnchorRef);
  useDismissOnClickOutside(pinMenuOpen, () => setPinMenuOpen(false), pinChipRef);

  const experts = useAppStore((s) => s.experts);
  const switchExpert = useAppStore((s) => s.switchExpert);
  /** 当前激活任务（home 空草稿也可能带 expertId，如从专家中心召唤） */
  const activeTask = useAppStore((s) =>
    s.tasks.find((candidate) => candidate.id === s.activeTaskId) ?? null,
  );
  /** P0：已有历史消息/会话的任务禁止中途切换执行器（隐藏切换入口与解除固定）。 */
  const hasTaskHistory = Boolean(activeTask && (activeTask.messages.length > 0 || activeTask.sessionFile));
  /** ↑ 回溯：当前任务最近 20 条已发送的用户输入（最新在前）。 */
  const sentInputs = useMemo(
    () => (activeTask?.messages ?? [])
      .filter((message) => message.role === "user")
      .map((message) => message.blocks.filter((block) => block.type === "text").map((block) => block.text).join("").trim())
      .filter((value) => value.length > 0)
      .slice(-RECALL_LIMIT)
      .reverse()
      .map((value) => value),
    [activeTask?.messages],
  );
  /** 有主对话上下文（消息或会话文件）时才能基于当前对话发起 BTW */
  const canBtw =
    variant === "chat" &&
    activeTask !== null &&
    (activeTask.messages.length > 0 || Boolean(activeTask.sessionFile));
  /** 首页/草稿态：召唤专家选中的专家，materialize 前暂存于此 */
  const draft = useAppStore((s) => s.draft);
  const draftSpace = useAppStore((s) => s.spaces.find((space) => space.id === s.draft?.spaceId));
  const worktreeUnavailable = effectiveExternalAgent
    ? "切换到 MyBuddy 主模型后可使用工作树"
    : !draftSpace || draftSpace.pathMissing || (draftSpace.effectiveArchived ?? draftSpace.archived)
      ? "请先选择 Git 仓库所在的工作空间"
      : undefined;
  const [preparingWorktree, setPreparingWorktree] = useState(false);
  const worktreeFlight = useRef(false);
  const [worktreeError, setWorktreeError] = useState("");
  const worktreeTaskId = !activeTaskId ? draft?.worktreeTaskId : undefined;
  useEffect(() => setWorktreeError(""), [worktreeTaskId]);
  /** Prompt Enhance 上下文：双 surface 映射。
   *  chat（有 activeTaskId）：任务内增强，主进程从 taskId 解析受控环境；
   *  new-task（草稿态）：projectId/spaceId 取自 appStore draft（无 id 时主进程回退
   *  全局默认，纯只读无副作用），mode 传当前 welcomeMode，expertId 传当前草稿显式
   *  选中的 Expert（仅 id；随 IPC 发送，主进程校验存在/可用后注入，绝不拼文本），
   *  expertIds 是同一选中的指纹投影（仅参与 stale 指纹，不随 IPC 发送）。 */
  const enhanceContext = useMemo<PromptEnhanceContext>(
    () => {
      if (activeTaskId) {
        return { surface: "chat", taskId: activeTaskId };
      }
      return {
        surface: "new-task",
        ...(draft?.projectId ? { projectId: draft.projectId } : {}),
        ...(draft?.spaceId ? { spaceId: draft.spaceId } : {}),
        mode: welcomeMode,
        ...(draft?.expertId ? { expertId: draft.expertId, expertIds: [draft.expertId] } : {}),
      };
    },
    [activeTaskId, draft, welcomeMode],
  );
  const enhance = usePromptEnhance(enhanceContext, {
    onApply: (t) => {
      setText(t);
      textareaRef.current?.focus();
    },
    getCurrentText: () => textRef.current,
    // hook 内部防御性门控需要真实 BTW 态（不只依赖 UI disabled）
    isBtwActive: () => btwActive,
  });

  const [predictionEnabled, setPredictionEnabled] = useState(true);
  const [predictionComposing, setPredictionComposing] = useState(false);
  const [caretAtEnd, setCaretAtEnd] = useState(true);
  useEffect(() => {
    let alive = true;
    void window.api?.agent?.getAppSettings?.().then((s) => {
      if (alive && s) setPredictionEnabled(s.inputPredictionEnabled !== false);
    }).catch(() => undefined);
    const onSettingsChanged = () => {
      void window.api?.agent?.getAppSettings?.().then((s) => {
        if (alive && s) setPredictionEnabled(s.inputPredictionEnabled !== false);
      }).catch(() => undefined);
    };
    window.addEventListener("mybuddy:app-settings-changed", onSettingsChanged);
    return () => {
      alive = false;
      window.removeEventListener("mybuddy:app-settings-changed", onSettingsChanged);
    };
  }, []);
  /** 通过 + → 专家 选择；与 task.expertId / draft.expertId 同步，可 × 取消 */
  const [pendingExpertId, setPendingExpertId] = useState<string | null>(
    () => activeTask?.expertId ?? draft?.expertId ?? null,
  );
  const [expertManagerTaskId, setExpertManagerTaskId] = useState<string | null>(null);
  const [expertError, setExpertError] = useState("");

  useEffect(() => {
    setPendingExpertId(activeTask?.expertId ?? draft?.expertId ?? null);
  }, [activeTask?.id, activeTask?.expertId, draft?.expertId]);

  const taskExpertSnapshot = activeTask?.expertBinding?.desired ?? (activeTask?.expertBinding?.pending ? activeTask.expertBinding.active : null);
  const selectedExpert = taskExpertSnapshot
    ? { name: taskExpertSnapshot.name, emoji: experts.find((e) => e.id === taskExpertSnapshot.sourceExpertId)?.emoji }
    : (pendingExpertId && experts.find((e) => e.id === pendingExpertId)) || (pendingExpertId ? { name: pendingExpertId, emoji: undefined } : null);

  const attachExpert = (expertId: string): void => {
    setExpertError("");
    if (activeTask) {
      void useAppStore.getState().saveTaskExpertBinding({ taskId: activeTask.id, expertId, ...(activeTask.expertBinding ? { expectedRevision: activeTask.expertBinding.desired?.revision ?? null } : {}) }).catch((err) => setExpertError(String(err)));
    } else {
      setPendingExpertId(expertId);
      switchExpert(expertId);
    }
    textareaRef.current?.focus();
  };

  const clearExpert = (): void => {
    setExpertError("");
    if (activeTask) {
      void useAppStore.getState().saveTaskExpertBinding({ taskId: activeTask.id, expertId: null, ...(activeTask.expertBinding ? { expectedRevision: activeTask.expertBinding.desired?.revision ?? null } : {}) }).catch((err) => setExpertError(String(err)));
    } else {
      setPendingExpertId(null);
      switchExpert(null);
    }
    textareaRef.current?.focus();
  };

  const closeAllPopups = (): void => {
    setModelOpen(false);
    setAddOpen(false);
    setAcpMenuOpen(false);
    setWorkspaceOpen(false);
    setTagOpen(false);
  };

  /** ACP 当前生效的「model」类会话选项（select）；无模型声明时为 null。 */
  const acpModelOption = useMemo(() => acpModelOptionOf(acpAgent), [acpAgent]);
  /** 保存 ACP 模型选择到该 Agent 的配置（与 ACP 管理页同一通道）。 */
  const setAcpModel = (value: string): void => {
    const agentId = effectiveExternalAgent?.id;
    if (!agentId || !acpModelOption) return;
    const setter = window.api?.externalAgent?.setConfigOption;
    if (!setter) return;
    void setter({ agentId: agentId as never, configId: acpModelOption.id, value })
      .then((items) => { if (items) updateExternalAgentCatalog(items); })
      .catch(() => { /* 保存失败保留原选择，不破坏当前会话 */ });
  };

  /** MyBuddy 自带可选模型（非 ACP 路由使用；规则不变）。 */
  const ownModels = useMemo(() => {
    const seen = new Set<string>();
    return models.filter((model) => {
      if (model.enabled === false || (isDots && model.available === false)) return false;
      const id = model.id.trim();
      const name = model.name.trim();
      if (!id || !name || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }, [models, isDots]);

  /**
   * 模型选择器数据源：ACP 路由只列该 ACP 的模型（不混入自带模型），
   * 非 ACP 恢复自带列表；无模型/未连接给兼底文案。
   */
  const modelChoice = useMemo(
    () => resolveComposerModels({
      acp: acpAgent,
      acpSelected: Boolean(effectiveExternalAgentId),
      ownModels,
      ownModelId: activeModelId,
      ownModelUnavailable: isDots && Boolean(activeModelId) && !ownModels.some((model) => model.id === activeModelId),
    }),
    [acpAgent, effectiveExternalAgentId, ownModels, activeModelId, isDots],
  );
  const availableModels = modelChoice.models;
  const activeModel = availableModels.find((model) => model.id === modelChoice.modelId);
  const modelLabel = modelChoice.label;
  const acpModelFallback = modelChoice.fallback;
  const acpModelId = modelChoice.modelId;
  const modelUnavailable = !effectiveExternalAgent && isDots && Boolean(activeModelId) && !activeModel;

  const newDotsCommand = isDots && !btwActive && text.trim() === "/new";
  const slashQuery =
    btwActive || newDotsCommand || !text.startsWith("/") || text.includes(" ") ? null : text.slice(1);
  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    const matched = skills.filter(
      (s) =>
        s.installed &&
        s.enabled &&
        s.command &&
        isSkillVisibleForMode(s, welcomeMode, skillPolicy, {
          disableFilter: welcomeMode === "general" || !skillFilterOn,
        }) &&
        (slashQuery === "" || s.command.startsWith(slashQuery) || s.name.includes(slashQuery)),
    );
    return sortSkillsByModePolicy(matched, skillPolicy);
  }, [skills, slashQuery, welcomeMode, skillPolicy, skillFilterOn]);

  const attachSkill = (skill: Skill): void => {
    const next = toAttachedSkill(skill);
    setAttachedSkills((prev) => {
      if (prev.some((s) => s.id === next.id || s.command === next.command)) return prev;
      return [...prev, next];
    });
    // 若输入框还在用 / 选技能，清掉未完成的 slash 片段，保留后续说明文字
    setText((prev) => {
      if (!prev.startsWith("/")) return prev;
      const rest = prev.replace(/^\/\S*\s*/, "");
      return rest;
    });
    textareaRef.current?.focus();
  };

  const attachMcp = (server: AttachedMcp): void => {
    setAttachedMcps((prev) => {
      if (prev.some((m) => m.name === server.name)) return prev;
      return [...prev, server];
    });
    // 选中后尝试连接，便于本轮对话直接用工具
    void window.api?.mcp?.connect?.(server.name).catch(() => {
      /* 连接失败仍保留芯片，工具可在调用时再连 */
    });
  };

  /** 弹层状态提交并从 DOM 卸载后再恢复输入焦点，避免透明遮罩抢回本轮点击。 */
  const focusComposerAfterPopupClose = (): void => {
    requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
  };

  const attachRefFile = (file: RefFileItem): void => {
    // 发送前再从 store 取最新产物内容/路径，避免列表快照过期
    // 3E：产物直读 projection 派生视图（不再读 task.artifacts）
    const live = selectActiveTaskArtifacts(useAppStore.getState()).find(
      (a) => a.id === file.id || a.name === file.name,
    );
    const path = (live?.path || file.path)?.trim() || undefined;
    // 有 path 走附件读盘；二进制 data URI 绝不塞进 prompt（用调用方给的短说明或兜底文案）
    const liveContent = live?.content;
    const looksBinary =
      Boolean(liveContent?.startsWith("data:")) ||
      Boolean(file.content?.startsWith("data:")) ||
      /\.(png|jpe?g|gif|webp|svg|pdf|docx?|xlsx?|pptx?|fcstd|stl|step)$/i.test(
        live?.name || file.name,
      );
    let content: string | undefined;
    if (!path) {
      if (looksBinary) {
        content =
          file.content && !file.content.startsWith("data:")
            ? file.content
            : `（二进制产物 ${live?.name || file.name}；已在产物面板打开，请结合工作区路径读取）`;
      } else {
        content = liveContent || file.content;
      }
    }
    const merged: RefFileItem = {
      ...file,
      name: live?.name || file.name,
      path,
      content,
    };

    setRefFiles((prev) => {
      if (
        prev.some(
          (f) =>
            f.id === merged.id ||
            (merged.path && f.path === merged.path) ||
            f.name === merged.name,
        )
      ) {
        return prev;
      }
      return [...prev, merged];
    });
    // 有磁盘路径的一并作为附件，主进程会提示 Agent 用工具读取
    if (merged.path?.trim()) {
      setAttachments((prev) => {
        if (prev.some((a) => a.path === merged.path || a.name === merged.name)) return prev;
        return [...prev, { name: merged.name, path: merged.path }];
      });
    }
    textareaRef.current?.focus();
  };

  const attachRefTask = (task: RefTaskItem): void => {
    setRefTasks((prev) => {
      if (prev.some((t) => t.id === task.id)) return prev;
      return [...prev, task];
    });
    textareaRef.current?.focus();
  };

  const composerSnapshotRef = useRef<TaskComposerDraft>(emptyTaskComposerDraft());
  composerSnapshotRef.current = {
    text,
    attachments,
    attachedSkills,
    attachedMcps,
    refFiles,
    refTasks,
  };
  const mountedDraftScopeRef = useRef<string | null>(null);
  /** 同步把当前快照写进 localStorage：切任务与卸载前用，不等 800ms 防抖。 */
  const flushDraftToStorage = (scope: string | null, snapshot: TaskComposerDraft): void => {
    if (!scope) return;
    const hasContent = Boolean(snapshot.text.trim()) || snapshot.attachments.length > 0
      || snapshot.refFiles.length > 0 || snapshot.refTasks.length > 0;
    if (hasContent) persistDraft(scope, JSON.stringify(snapshot));
    else dropDraft(scope);
  };

  // 每个 Task 保留自己的未发送正文、文件与引用。切换只换作用域，不再销毁草稿。
  // Prompt Enhance 仍由 hook 按 context.taskId 清理在途结果，避免 A 的异步结果落入 B。
  useLayoutEffect(() => {
    const previousScope = mountedDraftScopeRef.current;
    if (previousScope && previousScope !== draftScope) {
      saveTaskComposerDraft(previousScope, composerSnapshotRef.current);
      // 切任务前先同步落盘：防抖定时器会被随后的卸载清掉，不等它。
      flushDraftToStorage(previousScope, composerSnapshotRef.current);
    }

    const next = loadTaskComposerDraft(draftScope);
    // 内存里没有内容时回落到落盘草稿（关窗/重启后仍在）。
    if (!next.text && next.attachments.length === 0 && next.attachedSkills.length === 0
      && next.attachedMcps.length === 0 && next.refFiles.length === 0 && next.refTasks.length === 0) {
      const stored = restoreDraft(draftScope);
      if (stored) {
        try {
          const parsed = JSON.parse(stored) as Partial<TaskComposerDraft>;
          if (typeof parsed.text === "string") next.text = parsed.text;
          if (Array.isArray(parsed.attachments)) next.attachments = parsed.attachments;
          if (Array.isArray(parsed.refFiles)) next.refFiles = parsed.refFiles;
          if (Array.isArray(parsed.refTasks)) next.refTasks = parsed.refTasks;
        } catch { /* 坏数据就当没有草稿 */ }
      }
    }
    setText(next.text);
    setAttachments(next.attachments);
    setAttachedSkills(next.attachedSkills);
    setAttachedMcps(next.attachedMcps);
    setRefFiles(next.refFiles);
    setRefTasks(next.refTasks);
    setBtwText("");
    composerSnapshotRef.current = next;
    mountedDraftScopeRef.current = draftScope;
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [draftScope]);

  useEffect(() => {
    return () => {
      const scope = mountedDraftScopeRef.current;
      if (scope) saveTaskComposerDraft(scope, composerSnapshotRef.current);
      flushDraftToStorage(scope, composerSnapshotRef.current);
    };
  }, []);

  // 草稿落盘：节流 800ms；附件与引用的变化同样触发（只盯 text 会漏掉纯附件草稿）。
  // 依赖里带上 draftScope：切任务时新作用域也会重新起一个定时器。
  useEffect(() => {
    const scope = draftScope;
    if (!scope) return;
    const timer = window.setTimeout(() => flushDraftToStorage(scope, composerSnapshotRef.current), 800);
    return () => window.clearTimeout(timer);
  }, [text, attachments, refFiles, refTasks, draftScope]);

  // 退出 BTW 时丢弃 BTW 输入草稿（不写回主 composer text）
  useEffect(() => {
    if (!btwActive && btwText) setBtwText("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [btwActive]);

  // 产物面板「发送到对话」：挂到 refFile 芯片（有 path 时同步附件），再清空挂起项
  useEffect(() => {
    if (!pendingRefFile) return;
    attachRefFile(pendingRefFile);
    clearPendingRefFile();
    // attachRefFile 每次 render 新引用；只响应 pending 信号
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingRefFile, clearPendingRefFile]);

  // 侧栏「分享任务」：挂到 refTask 芯片，再清空挂起项（须在 activeTaskId 清理 effect 之后）
  useEffect(() => {
    if (!pendingRefTask) return;
    attachRefTask(pendingRefTask);
    clearPendingRefTask();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingRefTask, clearPendingRefTask]);

  useEffect(() => {
    if (!pendingExternalAgentContinuation) return;
    if (pendingExternalAgentContinuation.taskId !== activeTaskId) {
      clearPendingExternalAgentContinuation();
      return;
    }
    setExternalAgent({
      id: pendingExternalAgentContinuation.agentId,
      name: pendingExternalAgentContinuation.agentName,
      protocol: "acp",
      commandLabel: "ACP session",
      continueFromRunId: pendingExternalAgentContinuation.runId,
    });
    setAttachedMcps([]);
    clearPendingExternalAgentContinuation();
  }, [pendingExternalAgentContinuation, activeTaskId, clearPendingExternalAgentContinuation]);

  const resetSentComposer = (): void => {
    const sentScope = mountedDraftScopeRef.current;
    if (sentScope) dropDraft(sentScope);
    setRecallIndex(-1);
    recallDraftRef.current = "";
    setText("");
    setAttachments([]);
    setAttachedSkills([]);
    setAttachedMcps([]);
    setRefFiles([]);
    setRefTasks([]);
    setExternalAgent(null);
    clearConsult();
    enhance.reset();
    if (variant === "home") setPendingExpertId(null);
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  const send = async (): Promise<void> => {
    if (interruptSendRef.current || worktreeFlight.current || (!newDotsCommand && !btwActive && taskCompacting)) return;
    // BTW 激活时：Enter/发送只消费独立草稿 btwText（经纯函数路由，绝不读取主 text）；
    // 主 composer 的 text/附件/引用原样保留，只清空 btwText
    if (btwActive) {
      const payload = btwComposerSendInput(btwActive, btwText);
      if (payload !== null) useBtwStore.getState().send(payload);
      setBtwText("");
      if (textareaRef.current) textareaRef.current.style.height = "auto";
      return;
    }
    const trimmed = text.trim();
    if (newDotsCommand) {
      interruptSendRef.current = true;
      clearTaskComposerDraft(draftScope);
      composerSnapshotRef.current = emptyTaskComposerDraft();
      resetSentComposer();
      try {
        const dots = window.api?.dots;
        if (!dots) throw new Error("Dots 会话服务不可用");
        await dots.newConversation();
        useAppStore.setState(state => ({
          tasks: state.tasks.map(task => task.id === DOTS_TASK_ID
            ? { ...task, botInputError: undefined, botPendingSubmissions: undefined }
            : task),
        }));
        const state = useAppStore.getState();
        if (state.page === "chat" && state.activeTaskId === DOTS_TASK_ID) {
          state.setActiveTask(DOTS_TASK_ID);
          useAppStore.setState(current => ({ chatFocusTick: current.chatFocusTick + 1 }));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        useAppStore.setState(state => ({
          tasks: state.tasks.map(task => task.id === DOTS_TASK_ID ? { ...task, botInputError: message } : task),
        }));
      } finally {
        interruptSendRef.current = false;
      }
      return;
    }
    // 增强进行中禁止发送（Enter 外还有流式 continue 按钮等直调 send() 的入口）：
    // 防止原文与增强结果竞争
    if (enhance.status === "enhancing") return;
    if (
      !trimmed &&
      attachments.length === 0 &&
      attachedSkills.length === 0 &&
      attachedMcps.length === 0 &&
      attachedConnectors.length === 0 &&
      refFiles.length === 0 &&
      refTasks.length === 0 &&
      chatSelections.length === 0
    ) {
      return;
    }

    if (variant === "home") {
      // P0 冻结：独立任务不因首页 WorkspacePicker 的 homeSpaceId 被静默绑定。
      // 空间归属仅由 draft.spaceId / 任务自身 spaceId 决定。
      if (pendingExpertId) {
        switchExpert(pendingExpertId);
      }
    }

    // 技能以 /command 前缀发给 Pi；ACP 则放到本轮消息尾部并附 mybuddy_read_skill 提示。
    const acpSkills = effectiveExternalAgent ? attachedSkills : [];
    const skillPrefix = (effectiveExternalAgent ? [] : attachedSkills)
      .map((s) => `/${s.command}`)
      .join(" ");
    // MCP 由运行时按配置挂载，不再往消息里拼无效的【使用 MCP：xxx】纯文本前缀。
    const mcpHint = "";
    // 连接器：提示本轮可用的 CLI 通道 + 配套技能名
    const connectorHint =
      !effectiveExternalAgent && attachedConnectors.length > 0
        ? `【使用连接器：${attachedConnectors
            .map((c) =>
              c.skillNames.length > 0
                ? `${c.name}（技能：${c.skillNames.join("、")}）`
                : c.name,
            )
            .join("；")}】`
        : "";
    // 无 path 的引用文件：把内容写入 prompt（有 path 的走附件读盘）
    const fileBlocks = refFiles.filter((f) => !f.path?.trim()).map((f) => buildFileContentBlock(f));
    // 引用任务：对话/空间/文件清单和产出物内容都只作为 Agent 上下文注入，用户气泡只显示摘要。
    const taskBlocks = refTasks.map((ref) => buildTaskReferenceBlock(ref));
    const contextBlocks = [...fileBlocks, ...taskBlocks].filter(Boolean).join("\n\n");
    const referencedAttachments = refTasks.flatMap((task) =>
      (task.files ?? [])
        .filter((file) => file.path?.trim())
        .map((file) => ({ name: file.name, path: file.path! })),
    );
    const allAttachments = mergeAttachments(attachments, referencedAttachments);
    const taskReferences = refTasks.map(toTaskReference);

    let body = trimmed;
    const prefixes = [skillPrefix, mcpHint, connectorHint]
      .filter(Boolean)
      .join(trimmed.includes("\n") ? "\n" : " ");
    if (prefixes) {
      const alreadyHasSkills =
        attachedSkills.length === 0 ||
        attachedSkills.every((s) => {
          const re = new RegExp(
            `(^|\\s)/${s.command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`,
          );
          return re.test(trimmed);
        });
      const alreadyHasConnector =
        attachedConnectors.length === 0 || trimmed.includes("【使用连接器：");
      if (alreadyHasSkills && alreadyHasConnector) {
        body = trimmed;
      } else {
        body = [prefixes, trimmed].filter(Boolean).join(trimmed.includes("\n") ? "\n" : " ");
      }
    }
    if (effectiveExternalAgent && acpSkills.length) {
      body = [body, `本轮显式选中的技能：${acpSkills.map((s) => s.command || s.name).join("、")}。可用 mybuddy_read_skill 读取对应技能说明。`]
        .filter(Boolean)
        .join("\n\n");
    }
    if (contextBlocks) {
      const hiddenContext = [
        REFERENCE_CONTEXT_START,
        contextBlocks,
        REFERENCE_CONTEXT_END,
      ].join("\n");
      body = [body, hiddenContext].filter(Boolean).join("\n\n");
    }
    const basePayload =
      body ||
      (allAttachments.length || refFiles.length
        ? "请查看附带/引用的文件"
        : refTasks.length
          ? "请结合引用任务的上下文继续"
            : chatSelections.length > 0
              ? "请查看附带的页面元素"
              : prefixes) ||
      "";

    if (consultRequested && effectiveExternalAgent) {
      setConsultNotice("当前选择的是外部 Agent，请切回 MyBuddy 主模型或移除多模型会诊标签。");
      return;
    }
    const payload = consultRequested ? requestConsultForMessage(basePayload) : basePayload;

    const origin = useAppStore.getState();
    const requestedWorktreeId = origin.activeTaskId ? undefined : origin.draft?.worktreeTaskId;
    if (requestedWorktreeId) {
      const spaceId = origin.draft?.spaceId;
      if (worktreeUnavailable || !spaceId) {
        setWorktreeError(worktreeUnavailable ?? "请先选择 Git 仓库所在的工作空间");
        return;
      }
      const preparation = window.api?.agent?.prepareTaskWorktree;
      if (!preparation) {
        setWorktreeError("工作树服务尚未就绪，请重启 MyBuddy");
        return;
      }
      worktreeFlight.current = true;
      closeAllPopups();
      setPreparingWorktree(true);
      setWorktreeError("");
      try {
        const result = await preparation({ taskId: requestedWorktreeId, spaceId });
        if (!result.ok) {
          setWorktreeError(result.error);
          return;
        }
      } catch (error) {
        console.warn("[Worktree] preparation IPC failed", error);
        setWorktreeError("无法连接工作树服务，请重试");
        return;
      } finally {
        worktreeFlight.current = false;
        setPreparingWorktree(false);
      }
      const current = useAppStore.getState();
      const snapshot = composerSnapshotRef.current;
      if (current.activeTaskId || current.page !== origin.page
        || !textareaRef.current) return;
      if (current.draft !== origin.draft || current.welcomeMode !== origin.welcomeMode
        || current.modePresetId !== origin.modePresetId || effectiveExternalAgentRef.current
        || snapshot.text !== text || snapshot.attachments !== attachments || snapshot.attachedSkills !== attachedSkills
        || snapshot.attachedMcps !== attachedMcps || snapshot.refFiles !== refFiles || snapshot.refTasks !== refTasks
        || current.chatSelections !== origin.chatSelections) {
        setWorktreeError("工作树创建期间草稿有更新，请重新发送");
        return;
      }
    }

    // 投递计划在任意 await 前一次性算出，防止 intent/Task/executing 在异步间隙漂移
    const plan = resolveStreamingSendPlan(executing, streamingSendMode);

    if (plan.abortBeforeSend) {
      interruptSendRef.current = true;
      try {
        await abortActiveTask();
      } finally {
        interruptSendRef.current = false;
      }
      // 停止期间可能切换 Task 或编辑草稿；不得向新任务发送旧内容或清掉新草稿。
      if (useAppStore.getState().activeTaskId !== activeTaskId || textRef.current !== text) return;
    }

    const streamingBehavior = plan.behavior;

    // sendMessage 可能同步 materialize 新任务并卸载 Home composer；先清缓存与同步镜像，
    // 避免卸载 cleanup 把刚发送的正文/附件重新写回草稿。
    const clearedDraft = emptyTaskComposerDraft();
    clearTaskComposerDraft(draftScope);
    composerSnapshotRef.current = clearedDraft;

    onBeforeSend?.();
    if (onSend) {
      onSend(
        payload,
        allAttachments.length ? allAttachments : undefined,
        taskReferences.length ? taskReferences : undefined,
        streamingBehavior,
        // 任务级 Active 连接器（发送后不清理：连接器随任务持续 active）
        activeConnectorIds,
        externalAgent
          ? { id: externalAgent.id, name: externalAgent.name, protocol: externalAgent.protocol, continueFromRunId: externalAgent.continueFromRunId }
          : undefined,
        requestedWorktreeId,
      );
    } else {
      sendMessage(
        payload,
        allAttachments.length ? allAttachments : undefined,
        taskReferences.length ? taskReferences : undefined,
        streamingBehavior,
        activeConnectorIds,
        undefined,
        externalAgent
          ? { id: externalAgent.id, name: externalAgent.name, protocol: externalAgent.protocol, continueFromRunId: externalAgent.continueFromRunId }
          : undefined,
        requestedWorktreeId,
      );
    }
    resetSentComposer();
  };

  const mergeAttachmentList = (incoming: Attachment[]): void => {
    if (!incoming.length) return;
    setAttachments((prev) => {
      const seen = new Set(prev.map((a) => a.path ?? a.name));
      const merged = [...prev];
      for (const a of incoming) {
        const key = a.path ?? a.name;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(a);
      }
      return merged;
    });
  };

  const [attachmentError, setAttachmentError] = useState("");
  const addFilesFromDrop = (files: FileList | File[]): void => {
    const scope = draftScope;
    void composerFiles(files).then(next => {
      if (attachmentScopeRef.current !== scope) return;
      const merged = mergeComposerAttachments(attachmentListRef.current, next);
      attachmentListRef.current = merged;
      setAttachments(merged);
      setAttachmentError("");
    }).catch(error => setAttachmentError(error instanceof Error ? error.message : String(error)));
  };
  const pickAttachment = async (): Promise<void> => {
    const scope = draftScope;
    try {
      const file = await pickComposerAttachment();
      if (attachmentScopeRef.current !== scope) return;
      if (file) {
        const merged = mergeComposerAttachments(attachmentListRef.current, [file]);
        attachmentListRef.current = merged; setAttachments(merged);
      }
      setAttachmentError("");
      textareaRef.current?.focus();
    } catch (error) { setAttachmentError(error instanceof Error ? error.message : String(error)); }
  };

  /** 是否有更高层弹层打开：BTW 的 Esc 不得与这些弹层抢（统一 dismiss 语义） */
  const btwOverlayOpen =
    addOpen ||
    modelOpen ||
    workspaceOpen ||
    tagOpen ||
    streamingModeOpen ||
    slashMatches.length > 0;

  /** Prompt Enhance 触发门控（与公共核心 policy 共用同一纯函数） */
  const gateOk = canTriggerEnhance({
    text,
    context: enhanceContext,
    enhancing: enhance.status === "enhancing",
    btwActive,
  });

  const hasPendingInteraction = Boolean(
    activeTask?.messages.some((m) => m.interactions?.some((item) => item.status === "pending")),
  );
  const predictionBlocked =
    variant === "home" ||
    btwActive ||
    btwOverlayOpen ||
    preparingWorktree ||
    enhance.status === "enhancing" ||
    hasPendingInteraction ||
    Boolean(activeTask && taskHasActiveExecution(activeTask)) ||
    attachments.length > 0 ||
    refFiles.length > 0 ||
    refTasks.length > 0 ||
    chatSelections.length > 0;
  const prediction = useInputPrediction({
    enabled: predictionEnabled,
    taskId: activeTaskId,
    messages: activeTask?.messages ?? [],
    draft: text,
    caretAtEnd,
    composing: predictionComposing,
    blocked: predictionBlocked,
    welcomeMode,
    modelId: activeModelId || undefined,
  });

  const syncCaretAtEnd = (el: HTMLTextAreaElement | null): void => {
    if (!el) return;
    setCaretAtEnd(el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length);
  };

  const onKeyDown = (e: React.KeyboardEvent): void => {
    // 仅在 BTW 输入语境下 Esc 关闭，且其它弹层打开时不抢 Esc
    // （useDismissOnClickOutside 在 window 监听 Esc，弹层优先自行关闭）
    if (e.key === "Escape" && btwActive && !btwOverlayOpen) {
      e.preventDefault();
      e.stopPropagation();
      useBtwStore.getState().close();
      return;
    }
    // Prompt Enhance 进行中：Esc 取消/忽略当前请求（结果经 requestId 代际防落地）；
    // 中文 IME 组合输入期间按 Esc 是取消拼音候选，不得误触
    if (e.key === "Escape" && enhance.status === "enhancing" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      enhance.cancelEnhance();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && slashMatches.length === 0) {
      // 增强进行中禁止发送：防止原文与增强结果竞争
      if (enhance.status === "enhancing") {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      void send();
    }
    // 空输入 + 光标在首行时 ↑ 回溯历史、↓ 回到草稿；有内容时不抢方向键。
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.ctrlKey && !e.metaKey
      && !e.altKey && !e.nativeEvent.isComposing && slashMatches.length === 0 && sentInputs.length > 0) {
      const target = e.currentTarget as HTMLTextAreaElement;
      const value = target.value;
      const atEdge = e.key === "ArrowUp"
        ? value === "" || (target.selectionStart === 0 && target.selectionEnd === 0)
        : recallIndex >= 0;
      if (atEdge) {
        const next = recallStep(sentInputs, recallIndex, e.key === "ArrowUp" ? "up" : "down");
        if (next !== recallIndex) {
          e.preventDefault();
          if (recallIndex === -1) recallDraftRef.current = value;
          setRecallIndex(next);
          setText(next === -1 ? recallDraftRef.current : sentInputs[next] ?? "");
        }
      }
    }
    if (e.key === "Tab" && slashMatches.length > 0) {
      e.preventDefault();
      attachSkill(slashMatches[0]!);
      return;
    }
    // 输入框幽灵文字预测：Tab / 末尾 → 全量采纳，Ctrl/Alt+→ 逐段采纳，Esc 清除
    if (prediction.ghostText && !e.nativeEvent.isComposing) {
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const next = prediction.acceptAll();
        if (next !== null) {
          e.preventDefault();
          setText(next);
          return;
        }
      }
      if (e.key === "ArrowRight" && (e.ctrlKey || e.altKey) && !e.shiftKey && !e.metaKey) {
        const next = prediction.acceptNextSegment();
        if (next !== null) {
          e.preventDefault();
          setText(next);
          return;
        }
      }
      if (e.key === "ArrowRight" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && caretAtEnd) {
        const next = prediction.acceptAll();
        if (next !== null) {
          e.preventDefault();
          setText(next);
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        prediction.dismiss();
        return;
      }
    }
  };

  return (
    <div
      className={`input-area ${variant === "home" ? "hero-input" : ""} ${dragOver ? "drag-over" : ""}`}
      onDragEnter={(e) => {
        const fileLike = isFileLikeDrag(e.dataTransfer.types);
        if (!fileLike
          && (!e.dataTransfer.types.includes("text/plain") || isTaskDrag(e.dataTransfer.types))) return;
        setDragOver(true);
        if (!fileLike && e.target === textareaRef.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      onDragOver={(e) => {
        const fileLike = isFileLikeDrag(e.dataTransfer.types);
        if (!fileLike
          && (!e.dataTransfer.types.includes("text/plain") || isTaskDrag(e.dataTransfer.types))) return;
        e.dataTransfer.dropEffect = "copy";
        setDragOver(true);
        // Native dragover positions the textarea caret for the subsequent drop.
        if (!fileLike && e.target === textareaRef.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragOver(false);
      }}
      onDrop={(e) => {
        e.stopPropagation();
        setDragOver(false);
        if (!isFileLikeDrag(e.dataTransfer.types)
          && e.dataTransfer.types.includes("text/plain") && !isTaskDrag(e.dataTransfer.types)) {
          // Textarea native drop inserts at the mouse caret and fires onChange.
          if (e.target === textareaRef.current) return;
          e.preventDefault();
          const dropped = e.dataTransfer.getData("text/plain");
          const el = textareaRef.current;
          if (!dropped || !el) return;
          const { value, selectionStart, selectionEnd } = el;
          const next = value.slice(0, selectionStart) + dropped + value.slice(selectionEnd);
          if (next === value) {
            el.focus();
            el.setSelectionRange(selectionStart + dropped.length, selectionStart + dropped.length);
            return;
          }
          droppedTextCaret.current = selectionStart + dropped.length;
          if (btwActive) setBtwText(next);
          else setText(next);
          return;
        }
        e.preventDefault();
        // BTW 临时对话仅文本：拖入文件不挂载到主 composer（避免静默忽略）
        if (btwActive) return;
        const workspacePaths = pathsFromWorkspaceDrop(e);
        if (workspacePaths.length) {
          mergeAttachmentList(
            workspacePaths.map((path) => ({ name: fileNameFromPath(path), path })),
          );
          return;
        }
        if (e.dataTransfer.files?.length) addFilesFromDrop(e.dataTransfer.files);
      }}
    >
      {attachmentError && <p role="alert">{attachmentError}</p>}
      {dotsModelError && <p role="alert">{dotsModelError}</p>}

      {slashMatches.length > 0 && (
        <div className="slash-menu">
          <div className="slash-menu-title">技能命令（Tab 补全）</div>
          {slashMatches.map((skill) => (
            <button
              key={skill.id}
              className="slash-item"
              onClick={() => attachSkill(skill)}
            >
              <span>{skill.icon}</span>
              <span className="slash-item-cmd">/{skill.command}</span>
              <span className="slash-item-desc">
                {skill.name} — {skill.description}
              </span>
            </button>
          ))}
        </div>
      )}

      {btwActive && (
        <BtwPanel
          overlayOpen={btwOverlayOpen}
          pendingMainItems={
            attachments.length > 0 ||
            attachedSkills.length > 0 ||
            attachedMcps.length > 0 ||
            attachedConnectors.length > 0 ||
            refFiles.length > 0 ||
            refTasks.length > 0 ||
            chatSelections.length > 0
          }
        />
      )}
      {consultNotice && <div className="consult-composer-notice" role="status">
        <span>{consultNotice}</span>{" "}
        {consultNeedsConfiguration
          ? <button type="button" className="btn btn--small" data-testid="consult-configure" onClick={openConsultConfiguration}>配置会诊</button>
          : <button type="button" className="btn btn--small" data-testid="consult-retry" onClick={() => void selectConsult()}>重试</button>}
      </div>}
      {preparingWorktree && <div className="consult-composer-notice" role="status">正在创建 Git 工作树…</div>}
      {stopNotice && stopNotice.taskId === activeTaskId && <div className="consult-composer-notice" role="status">{stopNotice.text}</div>}
      {worktreeTaskId && worktreeError && <div className="mcp-auth-error" role="alert">消息未发送。{worktreeError}</div>}
      <div className="input-box">
        {hasAttachChips && (
          <div className="input-top-row">
          <div className="input-attach-chips">
            {consultRequested && !effectiveExternalAgent && <span className="attach-chip" data-testid="consult-chip" title="仅当前消息；由主模型显式调用会诊工具">
              <IconUsers size={13} /><span className="attach-chip-name">多模型会诊 · 本条</span>
              <button type="button" className="attach-chip-x" aria-label="移除多模型会诊" onClick={() => { clearConsult(); }}><IconX size={12} /></button>
            </span>}
            {chatSelections.map((selection) => (
              <span
                key={`${selection.artifactId}:${selection.artifactVersion}:${selection.surfaceGeneration}:${selection.backendNodeId ?? "none"}`}
                className={`attach-chip file-chip selection-chip${selection.status === "stale" ? " stale" : ""}`}
                title={`抓取元素：${selection.label}${selection.comment ? `\n备注：${selection.comment}\n` : ""}${selection.status === "stale" ? "（已失效：页面已更新，发送时不会携带）" : "（发送时作为元素上下文随消息交给 Agent）"}`}
              >
                <span className="skill-chip-icon" aria-hidden>
                  <IconTarget size={13} />
                </span>
                <span className="attach-chip-name">{selection.label}{selection.comment ? `：${selection.comment}` : ""}</span>
                {selection.status === "stale" && (
                  <span className="selection-chip-state">已失效</span>
                )}
                <button
                  type="button"
                  className="attach-chip-x"
                  aria-label={`移除元素选择 ${selection.label}`}
                  onClick={() => clearChatSelection(selection)}
                >
                  <IconX size={12} />
                </button>
              </span>
            ))}
            {attachedSkills.map((s) => (
              <span key={s.id} className="skill-chip" title={s.name !== s.command ? s.name : s.command}>
                <span className="skill-chip-icon" aria-hidden>
                  {s.icon && s.icon.length <= 2 ? s.icon : <IconSparkles size={13} />}
                </span>
                <span className="skill-chip-name">{s.command || s.name}</span>
                <button
                  type="button"
                  className="attach-chip-x"
                  aria-label={`移除技能 ${s.name}`}
                  onClick={() => setAttachedSkills((prev) => prev.filter((x) => x.id !== s.id))}
                >
                  <IconX size={12} />
                </button>
              </span>
            ))}
            {attachedMcps.map((m) => (
              <span
                key={m.name}
                className="mcp-chip"
                title={m.endpoint ? `${m.name} · ${m.endpoint}` : m.name}
              >
                <span className="skill-chip-icon" aria-hidden>
                  <IconBlocks size={13} />
                </span>
                <span className="skill-chip-name">{m.name}</span>
                <button
                  type="button"
                  className="attach-chip-x"
                  aria-label={`移除 MCP ${m.name}`}
                  onClick={() => setAttachedMcps((prev) => prev.filter((x) => x.name !== m.name))}
                >
                  <IconX size={12} />
                </button>
              </span>
            ))}
            {attachedConnectors.map((c) => (
              <span
                key={c.id}
                className="mcp-chip"
                title={
                  c.skillNames.length > 0
                    ? `连接器 ${c.name} · 技能 ${c.skillNames.join("、")}`
                    : `连接器 ${c.name}`
                }
              >
                <span className="skill-chip-icon" aria-hidden>
                  <IconLink size={13} />
                </span>
                <span className="skill-chip-name">{c.name}</span>
                <button
                  type="button"
                  className="attach-chip-x"
                  aria-label={`移除连接器 ${c.name}`}
                  onClick={() =>
                    setActiveConnectors(activeConnectorIds.filter((x) => x !== c.id))
                  }
                >
                  <IconX size={12} />
                </button>
              </span>
            ))}
            {externalAgent && (
              <span
                className="skill-chip"
                title={`${externalAgent.name} · ACP · ${externalAgent.commandLabel}`}
              >
                <span className="skill-chip-icon" aria-hidden><IconBot size={13} /></span>
                <span className="skill-chip-name">{externalAgent.name} · ACP</span>
                <button
                  type="button"
                  className="attach-chip-x"
                  aria-label={`Remove external agent ${externalAgent.name}`}
                  onClick={() => setExternalAgent(null)}
                >
                  <IconX size={12} />
                </button>
              </span>
            )}
            {!externalAgent && pinnedAgent && (
              <span className="skill-chip acp-pin-chip" ref={pinChipRef}>
                <button
                  type="button"
                  className="acp-pin-trigger"
                  title={`${pinnedAgent.name} · ACP · 已固定：本任务每轮自动续接最近会话`}
                  aria-expanded={pinMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setPinMenuOpen((v) => !v)}
                >
                  <span className="skill-chip-icon" aria-hidden><IconPin size={11} /></span>
                  <span className="skill-chip-name">{pinnedAgent.name} · ACP</span>
                </button>
                {pinMenuOpen && (
                  <div className="streaming-mode-menu acp-pin-menu" role="menu">
                    <button
                      type="button"
                      className="streaming-mode-item"
                      role="menuitem"
                      onClick={() => {
                        // 本轮新会话 = 同 agent 的瞬态选择（不带续链）；发完自动回 pin。
                        setExternalAgent({
                          id: pinnedAgent.id,
                          name: pinnedAgent.name,
                          protocol: "acp",
                          commandLabel: "本轮新会话",
                        });
                        setPinMenuOpen(false);
                        textareaRef.current?.focus();
                      }}
                    >
                      <span>本轮新会话</span>
                      <small>仅此一轮开启新 ACP 会话；固定保留，后续轮次自动续接新会话</small>
                    </button>
                    {!hasTaskHistory && (
                      <button
                        type="button"
                        className="streaming-mode-item danger"
                        role="menuitem"
                        onClick={() => {
                          setExternalAgentPin(null);
                          setPinMenuOpen(false);
                          textareaRef.current?.focus();
                        }}
                      >
                        <span>解除固定</span>
                        <small>恢复 MyBuddy 主 Agent；仍可在「+」菜单单轮选用外部 Agent</small>
                      </button>
                    )}
                  </div>
                )}
              </span>
            )}
            {refTasks.map((t) => {
              const fileCount = t.files?.length ?? 0;
              const sourceLabel = [
                t.spaceName ? `来源：${t.spaceName}` : "任务",
                fileCount > 0 ? `${fileCount} 个文件` : "无文件",
              ].join(" · ");
              return (
                <span
                  key={t.id}
                  className="task-ref-chip"
                  title={`引用任务：${t.title}${t.spaceName ? ` · 来源空间：${t.spaceName}` : ""}${fileCount > 0 ? ` · ${fileCount} 个文件` : ""}`}
                >
                  <span className="skill-chip-icon" aria-hidden>
                    <IconList size={13} />
                  </span>
                  <span className="task-ref-chip-body">
                    <span className="task-ref-chip-name">{t.title}</span>
                    <span className="task-ref-chip-meta">{sourceLabel}</span>
                  </span>
                  <button
                    type="button"
                    className="attach-chip-x"
                    aria-label={`移除任务引用 ${t.title}`}
                    onClick={() => setRefTasks((prev) => prev.filter((x) => x.id !== t.id))}
                  >
                    <IconX size={12} />
                  </button>
                </span>
              );
            })}
            {refFiles.map((f) => {
              const label = shortFileLabel(f.name, f.path);
              return (
              <span key={f.id} className="attach-chip file-chip ref-file-chip" title={f.path ?? f.name}>
                <span className="skill-chip-icon" aria-hidden>
                  <IconAt size={12} />
                </span>
                <FileBadge name={label} size={16} />
                <span className="attach-chip-name">{label}</span>
                <button
                  type="button"
                  className="attach-chip-x"
                  aria-label={`移除引用 ${label}`}
                  onClick={() => {
                    setRefFiles((prev) => prev.filter((x) => x.id !== f.id));
                    // 同步去掉因引用而挂上的同名 path 附件
                    if (f.path) {
                      setAttachments((prev) => prev.filter((a) => a.path !== f.path));
                    }
                  }}
                >
                  <IconX size={12} />
                </button>
              </span>
              );
            })}
            <ComposerAttachmentChips attachments={attachments.filter(a => !refFiles.some(f => f.path && f.path === a.path))}
              onRemove={attachment => setAttachments(previous => previous.filter(item => (item.path ?? item.name) !== (attachment.path ?? attachment.name)))} />
          </div>
          </div>
        )}
        <ChatComposer
          ref={textareaRef}
          maxHeight={variant === "home" ? 220 : 180}
          className="input-textarea"
          rows={variant === "home" ? 3 : 2}
          ghostText={btwActive ? undefined : prediction.ghostText}
          onCompositionStart={() => setPredictionComposing(true)}
          onCompositionEnd={(e) => {
            setPredictionComposing(false);
            syncCaretAtEnd(e.currentTarget);
          }}
          onSelect={(e) => syncCaretAtEnd(e.currentTarget)}
          onClick={(e) => syncCaretAtEnd(e.currentTarget)}
          placeholder={
            btwActive
              ? "临时问一句…"
              : attachedSkills.length > 0 ||
                  attachedMcps.length > 0 ||
                  attachedConnectors.length > 0 ||
                  attachments.length > 0 ||
                  refFiles.length > 0 ||
                  refTasks.length > 0 ||
                  chatSelections.length > 0
                ? "补充说明（可选），或直接发送"
                : variant === "home"
                  ? heroPlaceholder(welcomeMode, resolvedPresetId)
                  : "继续，或 @ / 拖入文件"
          }
          value={btwActive ? btwText : text}
          readOnly={preparingWorktree}
          onChange={(e) => {
            // BTW 激活时写入独立 btwText，绝不触碰主 composer 草稿
            if (btwActive) {
              setBtwText(e.target.value);
            } else {
              setText(e.target.value);
            }
          }}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            const dt = e.clipboardData;
            if (!dt) return;
            // BTW 临时对话仅文本：粘贴图片/文件不挂载到主 composer（文本粘贴不受影响）
            if (btwActive) return;
            // 优先 files；部分环境截图只在 items 里
            const fromFiles = dt.files && dt.files.length > 0 ? Array.from(dt.files) : [];
            const fromItems: File[] = [];
            if (dt.items?.length) {
              for (const item of Array.from(dt.items)) {
                if (item.kind !== "file") continue;
                const f = item.getAsFile();
                if (f) fromItems.push(f);
              }
            }
            const files = fromFiles.length ? fromFiles : fromItems;
            if (files.length > 0) {
              e.preventDefault();
              addFilesFromDrop(files);
            }
          }}
          toolbar={<>
          <div className="input-popup-anchor add-menu-anchor" ref={addAnchorRef}>
            <button
              className={`input-tool-btn ${addOpen ? "active" : ""}`}
              title={btwActive ? "BTW 临时对话仅支持文本" : "添加"}
              disabled={btwActive || preparingWorktree}
              aria-expanded={addOpen}
              aria-haspopup="menu"
              onClick={() => {
                setModelOpen(false);
                setWorkspaceOpen(false);
                setStreamingModeOpen(false);
                setAddOpen(!addOpen);
              }}
            >
              <IconPlus size={16} />
            </button>
            {addOpen && (
              <InputAddMenu
                anchorRef={addAnchorRef}
                rootRef={addMenuRootRef}
                onClose={() => setAddOpen(false)}
                selectedExpertId={pendingExpertId}
                onManageExpert={activeTask ? () => setExpertManagerTaskId(activeTask.id) : undefined}
                onAttachFile={() => {
                  setAddOpen(false);
                  void pickAttachment();
                }}
                onSelectSkill={(skill) => {
                  attachSkill(skill);
                  setAddOpen(false);
                }}
                onSelectMcp={(server) => {
                  setAddOpen(false);
                  attachMcp(server);
                  focusComposerAfterPopupClose();
                }}
                onSelectRefFile={(file) => {
                  attachRefFile(file);
                  setAddOpen(false);
                }}
                onSelectRefTask={(task) => {
                  attachRefTask(task);
                  setAddOpen(false);
                }}
                lockExecutor={hasTaskHistory}
                onSelectExpert={(expertId) => {
                  attachExpert(expertId);
                  setAddOpen(false);
                }}
                onSelectExternalAgent={(agent) => {
                  clearConsult();
                  setExternalAgent({ id: agent.id, name: agent.name, protocol: agent.protocol, commandLabel: agent.commandLabel });
                  // MyBuddy MCP chips currently belong to Pi runtime; do not imply they are mounted in ACP.
                  setAttachedMcps([]);
                  setAddOpen(false);
                  focusComposerAfterPopupClose();
                }}
                onPinExternalAgent={(agent) => {
                  clearConsult();
                  // 任务级持久 pin：草稿态写入 draft，随首条消息落库；有任务时直接写 tasks 表
                  setExternalAgentPin({ id: agent.id, name: agent.name, pinnedAt: Date.now() });
                  setExternalAgent(null);
                  setAttachedMcps([]);
                  setAddOpen(false);
                  focusComposerAfterPopupClose();
                }}
              />
            )}
          </div>
          <AcpAgentButton
            open={acpMenuOpen}
            onToggle={() => {
              setModelOpen(false);
              setWorkspaceOpen(false);
              setStreamingModeOpen(false);
              setAddOpen(false);
              setAcpMenuOpen((v) => !v);
            }}
            onClose={() => setAcpMenuOpen(false)}
            agents={acpAgents}
            loading={acpCatalogLoading}
            selectedId={externalAgent?.id ?? null}
            pinnedId={pinnedAgent?.id ?? null}
            locked={hasTaskHistory}
            disabled={btwActive || preparingWorktree}
            onSelect={(agent) => {
              clearConsult();
              setExternalAgent({ id: agent.id, name: agent.name, protocol: agent.protocol, commandLabel: agent.commandLabel });
              // MyBuddy MCP chips currently belong to Pi runtime; do not imply they are mounted in ACP.
              setAttachedMcps([]);
              setAcpMenuOpen(false);
              focusComposerAfterPopupClose();
            }}
            onPin={(agent) => {
              clearConsult();
              setExternalAgentPin({ id: agent.id, name: agent.name, pinnedAt: Date.now() });
              setExternalAgent(null);
              setAttachedMcps([]);
              setAcpMenuOpen(false);
              focusComposerAfterPopupClose();
            }}
          />
          {!activeTaskId ? (
            <button
              type="button"
              className="input-tool-btn worktree-trigger"
              aria-label="Git 工作树"
              aria-description={!worktreeTaskId ? worktreeUnavailable : undefined}
              aria-pressed={Boolean(worktreeTaskId)}
              disabled={preparingWorktree}
              aria-disabled={Boolean(!worktreeTaskId && worktreeUnavailable)}
              title={worktreeTaskId ? "关闭 Git 工作树" : worktreeUnavailable ?? "在独立 Git 工作树中开始新对话"}
              onClick={() => {
                if (!worktreeTaskId && worktreeUnavailable) return;
                useAppStore.setState((state) => state.activeTaskId || !state.draft ? {} : ({
                  draft: { ...state.draft, worktreeTaskId: state.draft.worktreeTaskId ? undefined : createTaskWorktreeId() },
                }));
              }}
            >
              <IconGitBranch size={16} />
            </button>
          ) : isTaskWorktreeId(activeTaskId) && (
            <span className="input-tool-btn worktree-status" role="img"
              aria-label="当前对话使用独立 Git 工作树"
              title={activeTask?.cwd ?? "当前对话使用独立 Git 工作树"}>
              <IconGitBranch size={16} />
            </span>
          )}
          {canBtw && (
            <button
              type="button"
              className={`input-tool-btn btw-trigger${btwActive ? " active" : ""}`}
              title={
                btwActive
                  ? "退出 BTW 临时对话（关闭即销毁）"
                  : "BTW：基于当前对话临时问一句，不进入主线"
              }
              aria-label={
                btwActive
                  ? "退出 BTW 临时对话"
                  : "BTW 临时对话（不进入主线）"
              }
              aria-pressed={btwActive}
              onClick={() => {
                if (btwActive) {
                  useBtwStore.getState().close();
                } else {
                  // 进入 BTW 前收起其它弹层，避免与 BTW 状态条叠加；
                  // 并清增强态（reset：在途结果失效 + 清 undo/notice）——增强结果
                  // 不得写入 BTW 模式下被隐藏的主草稿
                  setAddOpen(false);
                  setModelOpen(false);
                  setStreamingModeOpen(false);
                  enhance.reset();
                  useBtwStore.getState().start();
                }
              }}
            >
              <IconBtw size={16} />
            </button>
          )}
          {selectedExpert && (
            <span
              className="input-expert-chip"
              title={`专家：${selectedExpert.name}${activeTask ? "（点击名称管理）" : ""}（点击 × 取消）`}
            >
              <button type="button" className="expert-editor-chip-button" disabled={!activeTask} onClick={() => activeTask && setExpertManagerTaskId(activeTask.id)}>
              <span className="input-expert-chip-emoji" aria-hidden>
                {selectedExpert.emoji || <UiIcon name="expert" size="1em" />}
              </span>
              <span className="input-expert-chip-name">{selectedExpert.name}</span>
              {activeTask?.expertBinding?.pending && <span className="expert-editor-notice">待生效</span>}
              </button>
              <button
                type="button"
                className="attach-chip-x"
                aria-label={`取消专家 ${selectedExpert.name}`}
                onClick={clearExpert}
              >
                <IconX size={12} />
              </button>
            </span>
          )}
          <div className="input-spacer" />
          {variant !== "home" && activeTaskId && (
            <GenerationSpeed taskId={activeTaskId} btw={btwActive} />
          )}
          {variant !== "home" && <ContextUsageControl executing={executing} />}
          <div className="input-popup-anchor" ref={modelAnchorRef}>

            <button
              type="button"
              className="pill-select ghost as-btn model-trigger"
              title={modelChoice.title}
              aria-label={activeModel ? `选择模型，当前 ${modelLabel}` : modelLabel}
              aria-expanded={modelOpen}
              aria-haspopup="listbox"
              onClick={() => {
                setAddOpen(false);
                setAcpMenuOpen(false);
                setWorkspaceOpen(false);
                setStreamingModeOpen(false);
                // ACP 路由下模型选择器只列该 ACP 的模型（来自目录快照）；打开时刷新一次目录。
                if (effectiveExternalAgent) void loadExternalAgentCatalog().catch(() => {});
                else void useAppStore.getState().refreshModelConfiguration();
                setModelOpen(!modelOpen);
              }}
            >
              {activeModel ? (
                <ModelBrandIcon modelName={activeModel.name} vendor={activeModel.vendor} size={16} />
              ) : (
                <IconBrain size={16} aria-hidden="true" />
              )}
              <span className="model-trigger-label">
                {activeModel?.name ?? (effectiveExternalAgent ? modelLabel : modelUnavailable ? "不可用" : "未选择")}
              </span>
              <IconChevronDown size={12} className="model-trigger-chevron" />
            </button>
            {modelOpen && (effectiveExternalAgent ? (
              <AcpModelMenu
                models={availableModels}
                modelId={acpModelId}
                emptyLabel={acpModelFallback ?? "该 ACP 未提供模型"}
                agentName={effectiveExternalAgent.name}
                onSelect={setAcpModel}
                onClose={() => setModelOpen(false)}
              />
            ) : (
              <ModelMenu models={availableModels} modelId={activeModelId} preferences={modelPreferences}
                explicit={modelExplicit} onSelect={setActiveModel} onPreference={setModelReasoningPreference}
                followLabel={isDots ? "跟随主模型" : undefined}
                onFollow={() => void followSuggestedModel()} onConfigure={() => setSettingsOpen(true, isDots ? "dots" : "models")}
                onClose={() => setModelOpen(false)} />
            ))}
          </div>
          {/* Prompt Enhance：工具栏内只放一个图标。
              无字默认隐藏；增强后 ✨ 换成恢复图标，hover 才出「恢复原文」。 */}
          <PromptEnhanceControl
            status={enhance.status}
            notice={enhance.notice}
            canUndo={enhance.undo != null && textRef.current === enhance.undo.applied}
            surface={enhanceContext.surface}
            disabled={!gateOk}
            empty={!text.trim()}
            onEnhance={() => enhance.requestEnhance(text, activeModelId)}
            onUndo={() => enhance.undoEnhance(text)}
          />
          {executing ? (
            <>
              {/* BTW 激活时隐藏主任务 continue/steer 按钮：Enter 一律走 BTW session，
                  避免按钮语义与实际路由不一致；主任务 stop 按钮保留（显式主任务控制）。
                  Enhance 进行中同样隐藏：continue 不得与增强并发（send() 内部另有防御） */}
              {hasStreamingDraft && !btwActive && !effectiveExternalAgent && enhance.status !== "enhancing" && (
                <div className="send-split-group" ref={streamingModeAnchorRef}>
                  <button
                    type="button"
                    className="send-btn send-split-main"
                    onClick={() => void send()}
                    title={`${STREAMING_SEND_MODE_LABELS[streamingSendMode]} (Enter)`}
                    aria-label={STREAMING_SEND_MODE_LABELS[streamingSendMode]}
                  >
                    <span className="send-split-label">{STREAMING_SEND_MODE_LABELS[streamingSendMode]}</span>
                    <IconArrowUp size={15} />
                  </button>
                  <button
                    type="button"
                    className="send-btn send-split-toggle streaming-mode-trigger"
                    aria-expanded={streamingModeOpen}
                    aria-haspopup="menu"
                    aria-label={`切换发送方式（当前：${STREAMING_SEND_MODE_LABELS[streamingSendMode]}）`}
                    title={STREAMING_SEND_MODE_DESCRIPTIONS[streamingSendMode]}
                    onClick={() => {
                      setModelOpen(false);
                      setAddOpen(false);
                      setWorkspaceOpen(false);
                      setStreamingModeOpen((v) => !v);
                    }}
                  >
                    <IconChevronDown size={13} />
                  </button>
                  {streamingModeOpen && (
                    <div className="streaming-mode-menu" role="menu">
                      {(["continue", "steer", "interrupt"] as StreamingSendMode[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          className={`streaming-mode-item${streamingSendMode === mode ? " active" : ""}`}
                          role="menuitem"
                          onClick={() => {
                            setStreamingSendMode(mode);
                            setStreamingModeOpen(false);
                            textareaRef.current?.focus();
                          }}
                        >
                          <span>{STREAMING_SEND_MODE_LABELS[mode]}</span>
                          <small>{STREAMING_SEND_MODE_DESCRIPTIONS[mode]}</small>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <button
                type="button"
                className="send-btn stop-btn"
                onClick={() => void requestStop()}
                title="停止生成"
                aria-label="停止生成"
              >
                <IconStop size={14} />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="send-btn"
              disabled={
                preparingWorktree || (!btwActive && taskCompacting) || enhance.status === "enhancing" ||
                (btwActive
                  ? btwStreaming || !btwText.trim()
                  : !text.trim() &&
                    attachments.length === 0 &&
                    attachedSkills.length === 0 &&
                    attachedMcps.length === 0 &&
                    attachedConnectors.length === 0 &&
                    refFiles.length === 0 &&
                    refTasks.length === 0 &&
                    chatSelections.length === 0)
              }
              onClick={() => void send()}
              title="发送 (Enter)"
            >
              <IconArrowUp size={16} />
            </button>
          )}
          </>}
        />
        {variant === "home" && (
          <div className="input-context-bar">
            <span className="input-context-label">工作空间</span>
            <WorkspacePicker
              mode="draft-workspace"
              open={workspaceOpen}
              onToggle={() => {
                setWorkspaceOpen(!workspaceOpen);
              }}
              onClose={() => setWorkspaceOpen(false)}
            />
          </div>
        )}
      </div>

      {/* 添加菜单已有 window capture click-outside；不要再用全屏透明层阻断输入。 */}
      {(modelOpen || workspaceOpen || tagOpen) && (
        <div className="input-popup-backdrop" onClick={closeAllPopups} />
      )}

      {expertError && <div className="mcp-auth-error" role="alert">{expertError}</div>}
      {expertManagerTaskId && <ExpertBindingModal taskId={expertManagerTaskId} onClose={() => setExpertManagerTaskId(null)} />}
    </div>
  );
}
