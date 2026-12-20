import { UiIcon } from "@mybuddy/shared/icons";
import { DOTS_TASK_ID } from "@shared/dots";
import { stripDotsCardMarker } from "@shared/dots-resident-card";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { readReplyCitations } from "@shared/chat-reply-content";
import { providedReplySources, replyToolSources } from "@shared/chat-reply-sources";
import type { Attachment, ChatMessage } from "@/types";
import type { Artifact } from "@/types";
import { clockTime, nonEmptyFinalTextBlocks, useAppStore } from "@/store/appStore";
import { ScopedLibraryOperations } from "@/lib/scopedLibraryOperations";
import { allowsDotsProseLayout, layoutDotsProse } from "@/lib/dotsReplyLayout";
import { ChatReplyOutline } from "./ChatReplyOutline";
import { DotsDeliveryLink } from "./DotsResult";
import { DotsRetryApproval } from "./DotsRetryApproval";
import { DotsDeliveryCard } from "@/components/dots/DotsDeliveryCard";
import { DotsNoteReceiptStrip } from "@/components/dots/DotsNoteReceiptStrip";
import { sendCardPrompt } from "@/lib/sendCardPrompt";
import DotsTodoCard from "./DotsTodoCard";
import { stripInjectedUserPromptTail, userPromptDisplayText } from "@shared/user-prompt-display";
import { EXTERNAL_AGENT_ERROR_LABELS, isExternalAgentBudgetStopReason } from "@shared/external-agent";
import { selectionLabelsFromPrompt } from "@shared/selection-display";
import { requestUserInputDisplayText } from "@shared/request-user-input-fallback";
import { useDismissOnClickOutside } from "@/hooks/useDismissOnClickOutside";
import { layoutRect, layoutViewportSize, placeFixedMenu, type FixedMenuPlacement } from "@/lib/placeFixedMenu";
import { taskHasActiveExecution } from "@/utils/taskFilters";
import { ArtifactChipRow, FileBadge } from "@/components/common/FileBadge";
import ConfirmDialog from "@/components/common/ConfirmDialog";
import AnswerRoutingReceipt from "@/components/answer-routing/AnswerRoutingReceipt";
import ExecutionTimeline, { executionFailureReason } from "./ExecutionTimeline";
import MessageBlockView from "./MessageBlockView";
import { ChatImageScope, MessageImages } from "./ChatImage";
import { ConversationInteractionCard } from "./ConversationRuntimeCards";
import {
  IconCopy,
  IconBlocks,
  IconDots,
  IconPiLogo,
  IconChevronDown,
  IconChevronUp,
  IconGitBranch,
  IconLink,
  IconMore,
  IconPencil,
  IconRefresh,
  IconSparkles,
  IconTarget,
  IconThumbsDown,
  IconThumbsUp,
  IconZap,
  IconCheck,
  IconList,
} from "@/components/common/icons";

interface Props {
  message: ChatMessage;
  focusTool?: boolean;
  sourceQuestion?: ChatMessage;
  deliveryQuestion?: ChatMessage;
  deliveryProgressHistory?: ChatMessage[];
  deliveryFiles?: React.ReactNode;
  dotsDeliveryKey?: string;
  /** 这一条 Dots 提问还在等用户回答：给出可点的回答入口，而不是只留文字。 */
  pendingQuestion?: boolean;
  /** 普通提问是否仍等待用户回复（用于卡片退火；重试确认由 pendingQuestion 控制按钮）。 */
  questionPending?: boolean;
  /** Only task chat supplies a local image scope; Gateway/BTW must not inherit activeTaskId. */
  taskId?: string;
  artifacts?: Artifact[];
  /** 与产物面板同一套可见列表：芯片与「查看所有产物」都按场景黑白名单过滤 */
  visibleArtifacts?: Artifact[];
  /**
   * BTW 面板内渲染：隐藏任务级产物/变更入口与重新生成/分享等主任务操作，
   * 数据源仍是 BTW 自己的临时消息集合（与主任务管道无任何写入关系）。
   */
  btw?: boolean;
  /** Gateway records do not carry task execution outcomes. Never infer completion. */
  gatewayStatus?: string;
}

/** 超过该字符数默认折叠（长总结/大表一次输出） */
const COLLAPSE_CHAR_THRESHOLD = 480;
/** 折叠时最大可视高度（约 4 行正文，避免气泡仍占半屏） */
const COLLAPSE_MAX_HEIGHT_PX = 96;

const EMPTY_ARTIFACTS: Artifact[] = [];

function formatDotsMessageTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const time = clockTime(ts);
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return time;
  }
  const md = `${date.getMonth() + 1}/${date.getDate()} ${time}`;
  return date.getFullYear() === now.getFullYear() ? md : `${date.getFullYear()}/${md}`;
}

/**
 * 从完整 prompt 抽出技能 / MCP / 连接器名（历史恢复用；当前会话优先读 message 字段）。
 */
function parseAttachedMetaFromPrompt(raw: string): {
  skillCommands: string[];
  mcpNames: string[];
  connectorNames: string[];
} {
  let text = stripInjectedUserPromptTail(raw);
  if (!text) return { skillCommands: [], mcpNames: [], connectorNames: [] };

  const mcpNames: string[] = [];
  for (const m of text.matchAll(/【使用\s*MCP\s*[：:]([^】]*)】/g)) {
    for (const name of m[1]!.split(/[、,，;；]/).map((s) => s.trim()).filter(Boolean)) {
      if (!mcpNames.includes(name)) mcpNames.push(name);
    }
  }
  const connectorNames: string[] = [];
  for (const m of text.matchAll(/【使用连接器[：:]([^】]*)】/g)) {
    for (const part of m[1]!.split(/[;；]/).map((s) => s.trim()).filter(Boolean)) {
      const name = part.replace(/（[^）]*）/g, "").replace(/\([^)]*\)/g, "").trim();
      if (name && !connectorNames.includes(name)) connectorNames.push(name);
    }
  }

  text = text
    .replace(/\n*<!-- mybuddy:reference-context -->[\s\S]*?<!-- \/mybuddy:reference-context -->/g, "")
    .replace(/\n*## 引用任务：[\s\S]*$/g, "")
    .replace(/\n*## 引用文件：[\s\S]*$/g, "")
    .replace(/\n*## 用户附带的终端上下文[\s\S]*$/g, "")
    .replace(/【使用\s*MCP\s*[：:][^】]*】/g, "")
    .replace(/【使用连接器[：:][^】]*】/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const skillCommands: string[] = [];
  let rest = text;
  while (true) {
    const m = rest.match(/^\/([^\s/]+)(?:\s+|$)/);
    if (!m) break;
    skillCommands.push(m[1]!);
    rest = rest.slice(m[0].length).trim();
  }
  return { skillCommands, mcpNames, connectorNames };
}

/**
 * 用户气泡只展示真实说明文字：
 * 去掉注入的 Memory/附件/终端块、/skill 前缀、【使用 MCP：…】，并保留用户换行。
 */
function userDisplayText(raw: string): string {
  return userPromptDisplayText(raw);
}

/** 附件展示用短文件名，完整路径放 title */
function attachmentLabel(att: Attachment): string {
  const base = att.name?.trim();
  if (base && !/[\\/]/.test(base)) return base;
  const src = (att.path || att.name || "").trim();
  if (!src) return "文件";
  const parts = src.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || src;
}

/** 复制内容：优先最终答复的 Markdown 原文（不含思考过程）；无最终答复时退回时间线正文。 */
function assistantCopyText(message: ChatMessage): string {
  const hasStructuredInteraction = (message.interactions?.length ?? 0) > 0;
  const finalText = (message.finalBlocks ?? [])
    .filter((b) => b.type === "text")
    .map((b) => hasStructuredInteraction ? requestUserInputDisplayText(b.text, false) : b.text)
    .join("\n")
    .trim();
  // Dots 常驻卡片的隐藏标记不进粘贴板/输入框：用户要的是正文。
  if (finalText) return stripDotsCardMarker(finalText);
  // 思考文本 inline 规范化，不依赖外部函数
  const normalize = (t: string): string => {
    if (!t) return t;
    return t.replace(/\s+/gu, " ").trim();
  };
  return stripDotsCardMarker((message.blocks ?? [])
    .filter((b) => b.type === "text" || b.type === "thinking")
    .map((b) => (b.type === "thinking" ? normalize(b.text) : b.text))
    .join("\n")
    .trim());
}

function literalDotsJson(text: string | undefined): string | undefined {
  if (!text || !/^\s*(?:\{|\[|")/u.test(text)) return;
  try {
    JSON.parse(text);
    return text;
  } catch {
    return undefined;
  }
}

type CopyState = "idle" | "copied" | "failed" | "empty";

const COPY_FEEDBACK_MS = 1800;

/** 长文自动折叠：默认收起，底部可展开 */
function CollapsibleBody({
  textLength,
  streaming,
  children,
}: {
  textLength: number;
  streaming?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(textLength >= COLLAPSE_CHAR_THRESHOLD);
  const [expanded, setExpanded] = useState(false);

  // 流式结束或内容变化后，用实际高度判定是否需要折叠
  useLayoutEffect(() => {
    if (streaming) {
      setOverflows(false);
      setExpanded(true);
      return;
    }
    const el = bodyRef.current;
    if (!el) return;
    const measure = (): void => {
      const tall = el.scrollHeight > COLLAPSE_MAX_HEIGHT_PX + 16;
      const long = textLength >= COLLAPSE_CHAR_THRESHOLD;
      setOverflows(tall || long);
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [textLength, streaming, children]);

  // 新长文默认折叠（不在 streaming）
  useEffect(() => {
    if (streaming) return;
    if (textLength >= COLLAPSE_CHAR_THRESHOLD) setExpanded(false);
  }, [textLength, streaming]);

  const collapsed = overflows && !expanded && !streaming;

  return (
    <div className={`msg-collapse${collapsed ? " is-collapsed" : ""}${overflows ? " can-collapse" : ""}`}>
      <div
        ref={bodyRef}
        className="msg-collapse-body"
        style={collapsed ? { maxHeight: COLLAPSE_MAX_HEIGHT_PX } : undefined}
      >
        {children}
      </div>
      {overflows && !streaming && (
        <button
          type="button"
          className="msg-collapse-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? (
            <>
              收起 <IconChevronUp size={14} />
            </>
          ) : (
            <>
              展开全部 <IconChevronDown size={14} />
            </>
          )}
        </button>
      )}
    </div>
  );
}

/** 底部操作：复制 / 导入到输入框 / 更多 */
function MessageActionBar({
  copyText,
  moreItems,
  importable = true,
}: {
  copyText: string;
  moreItems?: Array<{ label: string; onClick: () => void; danger?: boolean }>;
  /** BTW 面板内隐藏「导入到输入框」（该操作语义属于主 Composer） */
  importable?: boolean;
}): React.JSX.Element {
  const fillComposer = useAppStore((s) => s.fillComposer);
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const [moreOpen, setMoreOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<FixedMenuPlacement>();
  const moreAnchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useDismissOnClickOutside(moreOpen, () => setMoreOpen(false), moreAnchorRef, [menuRef]);

  useLayoutEffect(() => {
    const anchor = moreAnchorRef.current;
    const menu = menuRef.current;
    if (!moreOpen || !anchor || !menu) return;
    const position = (): void => {
      setMenuPosition(placeFixedMenu({
        anchor: layoutRect(anchor), menuWidth: menu.offsetWidth,
        menuHeight: menu.scrollHeight + menu.offsetHeight - menu.clientHeight,
        viewport: layoutViewportSize(), maxHeight: 360,
      }));
    };
    const closeOnScroll = (event: Event): void => {
      if (!(event.target instanceof Node) || !menu.contains(event.target)) setMoreOpen(false);
    };
    position();
    window.addEventListener("resize", position);
    document.addEventListener("scroll", closeOnScroll, true);
    return () => {
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", closeOnScroll, true);
    };
  }, [moreOpen, moreItems?.length]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const onCopy = async (): Promise<void> => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    if (!copyText.trim()) {
      setCopyState("empty");
      copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), COPY_FEEDBACK_MS);
      return;
    }
    try {
      await navigator.clipboard.writeText(copyText);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), COPY_FEEDBACK_MS);
  };

  const onImport = (): void => {
    if (!copyText.trim()) return;
    fillComposer(copyText);
  };

  return (
    <div className="msg-action-bar">
      <button
        type="button"
        className={`msg-action-btn${copyState === "copied" ? " is-copied" : ""}`}
        onClick={() => void onCopy()}
        aria-label={
          copyState === "copied"
            ? "已复制"
            : copyState === "failed"
              ? "复制失败"
              : copyState === "empty"
                ? "没有可复制的内容"
                : "复制"
        }
        title={
          copyState === "copied"
            ? "已复制"
            : copyState === "failed"
              ? "复制失败"
              : copyState === "empty"
                ? "没有可复制的内容"
                : "复制"
        }
      >
        {copyState === "copied" ? <IconCheck size={15} /> : <IconCopy size={15} />}
      </button>
      <button
        type="button"
        className="msg-action-btn"
        onClick={onImport}
        aria-label="导入到输入框"
        title="导入到输入框"
        disabled={!copyText.trim()}
      >
        <IconPencil size={15} />
      </button>
      {importable === false && (!moreItems || moreItems.length === 0) ? null : (
        <div className="msg-action-more">
          <button
            ref={moreAnchorRef}
            type="button"
            className={`msg-action-btn${moreOpen ? " is-open" : ""}`}
            onClick={() => setMoreOpen((v) => !v)}
            aria-label="更多"
            title="更多"
            aria-expanded={moreOpen}
            aria-haspopup="menu"
          >
            <IconMore size={15} />
          </button>
          {moreOpen && createPortal(
            <div className="msg-action-more-menu" role="menu" ref={menuRef}
              style={menuPosition ? { top: menuPosition.top, left: menuPosition.left, maxHeight: menuPosition.maxHeight }
                : { top: 0, left: 0, visibility: "hidden" }}>
              {(moreItems ?? []).map((item) => (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  className={`msg-action-more-item${item.danger ? " is-danger" : ""}`}
                  onClick={() => {
                    setMoreOpen(false);
                    item.onClick();
                  }}
                >
                  {item.label}
                </button>
              ))}
              {(!moreItems || moreItems.length === 0) && (
                <div className="msg-action-more-empty">暂无更多操作</div>
              )}
            </div>, document.body,
          )}
        </div>
      )}
    </div>
  );
}

function TaskReferenceNotice({
  references,
}: {
  references: NonNullable<ChatMessage["taskReferences"]>;
}): React.JSX.Element {
  return (
    <div className="user-task-references">
      <div className="user-task-references-title">
        <IconList size={13} /> 已应用任务
      </div>
      {references.map((reference, index) => (
        <div
          key={reference.taskId ?? `${reference.title}-${index}`}
          className="user-task-reference-item"
        >
          <div className="user-task-reference-name">{reference.title || "未命名任务"}</div>
          {reference.spaceName && (
            <div className="user-task-reference-space">来源空间：{reference.spaceName}</div>
          )}
          {(reference.files ?? []).length > 0 && (
            <div className="user-task-reference-files">
              <span className="user-task-reference-files-label">引用文件：</span>
              <div className="user-task-reference-file-list">
                {(reference.files ?? []).map((file, fileIndex) => (
                  <span
                    key={file.id || `${file.name}-${fileIndex}`}
                    className="user-task-reference-file"
                    title={file.path || file.name}
                  >
                    <FileBadge name={file.name} size={14} />
                    <span>{file.name}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function MessageItem({ message, taskId, sourceQuestion, deliveryQuestion, deliveryProgressHistory, deliveryFiles, dotsDeliveryKey,
  artifacts = EMPTY_ARTIFACTS, visibleArtifacts, btw = false, gatewayStatus, focusTool, pendingQuestion = false, questionPending = false }: Props): React.JSX.Element {
  const replyBody = useRef<HTMLDivElement>(null);
  const dotsWorkerReply = !btw && message.finalAssistantReply && sourceQuestion?.inputRequestId?.startsWith("dots-input-");
  const workerFinals = dotsWorkerReply && !message.streaming ? nonEmptyFinalTextBlocks(message.finalBlocks) : [];
  const workerFinal = workerFinals.length === 1 ? workerFinals[0] : undefined;
  const exactDotsJson = literalDotsJson(message.dotsDelivery?.kind === "conclusion" ? message.dotsDelivery.text
    : workerFinal?.type === "text" ? workerFinal.text : undefined);
  const openLocalAbsoluteFile = useAppStore((s) => s.openLocalAbsoluteFile);
  const openWorkspaceFile = useAppStore((s) => s.openWorkspaceFile);
  const currentTask = useAppStore((s) => s.tasks.find((t) => t.id === (taskId || s.activeTaskId)));
  const sourceInputId = sourceQuestion?.inputRequestId ?? sourceQuestion?.id;
  const replySources = useMemo(() => {
    if (message.dotsDelivery) return readReplyCitations(message.dotsDelivery.citations).map(c => ({ ...c, text: c.excerpt }));
    return message.role === "assistant" ? [
      ...message.blocks.flatMap(block => block.type === "tool" ? replyToolSources(block.toolCall) : []),
      ...(sourceQuestion?.blocks ?? []).flatMap(block => block.type === "text" ? providedReplySources(block.text) : []),
    ] : [];
  }, [message.role, message.blocks, message.dotsDelivery, sourceQuestion]);
  const questionText = () => userPromptDisplayText(
    sourceQuestion?.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n") ?? "",
  );
  const isGeneral = useAppStore((s) => s.tasks.find(t => t.id === taskId)?.welcomeMode === "general");
  const regenerateMessage = useAppStore((s) => s.regenerateMessage);
  const continueExternalAgent = useAppStore((s) => s.continueExternalAgent);
  /** 回答提问就是发一条用户消息：走卡片统一通道，失败原因交给卡片显示，历史里也看得到用户原话。 */
  const answerDotsQuestion = useCallback((text: string) => sendCardPrompt(text, {
    expectedTaskId: taskId,
    sourceKey: `dots-retry:${message.id}`,
  }), [taskId, message.id]);
  const deleteUserMessage = useAppStore((s) => s.deleteUserMessage);
  const createBranchFromMessage = useAppStore((s) => s.createBranchFromMessage);
  const conversationBranchEnabled = useAppStore((s) => s.conversationBranchEnabled);
  const branchCreating = useAppStore(
    (s) => s.branchCreatingTaskId !== null && s.branchCreatingTaskId === s.activeTaskId,
  );
  /** 对话分支来源 chip：源自本任务（用于「查看分支」入口的 disable 判断；未用于本文件展示） */
  const canBranch = Boolean(
    !isGeneral && conversationBranchEnabled && !btw && !message.streaming && message.createdAt > 0,
  );
  const onBranchFromMessage = (): void => {
    if (!canBranch || branchCreating) return;
    void createBranchFromMessage(message.id, {
      role: message.role,
      entryId: message.entryId,
    });
  };
  /** 本条助手消息是否正作为「重新生成」的源（两阶段提交 pending 中）。 */
  const regenerating = useAppStore((s) =>
    Object.values(s.pendingRegenerations).some(
      (p) => p.taskId === s.activeTaskId && p.sourceAssistantMessageId === message.id,
    ),
  );
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** 任务执行中（流式/挂起交互/状态 in_progress）→ 删除与分支都会先停止当前运行 */
  const taskExecuting = useAppStore((s) => {
    const active = s.tasks.find((item) => item.id === s.activeTaskId) ?? null;
    return taskHasActiveExecution(active);
  });
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const copyTimerRef = useRef<number | null>(null);
  const aliveRef = useRef(true);
  /** 对话 → 笔记：拿本条消息正文落一篇个人范围的笔记，并留下对话回链。 */
  const [noteState, setNoteState] = useState<"idle" | "busy" | "done" | "failed">("idle");
  const noteTimerRef = useRef<number | null>(null);
  const receiveAsNote = (body: string): void => {
    if (noteState === "busy" || !body.trim()) return;
    const api = window.api?.library;
    if (!api) return;
    setNoteState("busy");
    const access = new ScopedLibraryOperations(() => api, { type: "personal" });
    void access.createItem({ spaceId: "", collectionId: null }, "markdown", "", body, {
      taskId: taskId ?? useAppStore.getState().activeTaskId ?? "",
      messageId: message.id,
      title: currentTask?.title || "当前对话",
    }).then(() => { if (aliveRef.current) setNoteState("done"); }, () => { if (aliveRef.current) setNoteState("failed"); }).finally(() => {
      if (!aliveRef.current) return;
      if (noteTimerRef.current !== null) window.clearTimeout(noteTimerRef.current);
      noteTimerRef.current = window.setTimeout(() => setNoteState("idle"), COPY_FEEDBACK_MS);
    });
  };

  useEffect(
    () => () => {
      aliveRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (noteTimerRef.current !== null) window.clearTimeout(noteTimerRef.current);
    },
    [],
  );

  const copyFinalText = useCallback(async (): Promise<void> => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    const rawCopy = assistantCopyText(message);
    const text = exactDotsJson ?? (
      rawCopy.includes("mybuddy-") || rawCopy.includes("](")
        ? (await import("@/lib/chatReplyMarkdown")).readableChatReply(rawCopy, replySources)
        : rawCopy
    );
    if (!text) {
      setCopyState("empty");
      copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), COPY_FEEDBACK_MS);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopyState("copied");
    } catch (err) {
      console.warn("[MessageItem] 复制失败", err);
      setCopyState("failed");
    }
    copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), COPY_FEEDBACK_MS);
  }, [message, replySources, exactDotsJson]);

  if (message.role === "user") {
    const rawText = message.blocks
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n")
      .trim();
    const text = userDisplayText(rawText);
    const attachments = message.attachments ?? [];
    const taskReferences = message.taskReferences ?? [];
    const selectionLabels = (
      message.selectionLabels?.length
        ? message.selectionLabels
        : message.selectionLabel
          ? [message.selectionLabel]
          : selectionLabelsFromPrompt(rawText)
    )
      .map((label) => label.trim())
      .filter(Boolean);
    const parsedMeta = parseAttachedMetaFromPrompt(rawText);
    const skillCommands =
      message.skillCommands?.length ? message.skillCommands : parsedMeta.skillCommands;
    const mcpNames = message.mcpNames?.length ? message.mcpNames : parsedMeta.mcpNames;
    const connectorNames =
      message.connectorNames?.length ? message.connectorNames : parsedMeta.connectorNames;
    const expert = message.expert?.name?.trim()
      ? message.expert
      : undefined;
    const hasMetaChips =
      attachments.length > 0 ||
      selectionLabels.length > 0 ||
      Boolean(expert) ||
      skillCommands.length > 0 ||
      mcpNames.length > 0 ||
      connectorNames.length > 0;
    // 仅技能/MCP、无说明文字时仍渲染芯片气泡（不再整行空白）
    if (!text && taskReferences.length === 0 && !hasMetaChips && !message.submitting && !message.submissionFailed) {
      return <div className="msg-row user" />;
    }
    return (
      <div className="msg-row user">
        <div className="user-bubble">
          {taskReferences.length > 0 && <TaskReferenceNotice references={taskReferences} />}
          {hasMetaChips && (
            <div className="user-bubble-meta">
              {expert && (
                <span
                  key={`expert-${expert.id}`}
                  className="user-attachment user-expert-ref"
                  title={`专家：${expert.name}`}
                >
                  <span className="user-expert-emoji" aria-hidden>
                    {expert.emoji?.trim() || <UiIcon name="expert" size="1em" />}
                  </span>
                  <span className="user-attachment-name">{expert.name}</span>
                </span>
              )}
              {skillCommands.map((cmd) => (
                <span
                  key={`skill-${cmd}`}
                  className="user-attachment user-skill-ref"
                  title={`技能 /${cmd}`}
                >
                  <IconSparkles size={13} />
                  <span className="user-attachment-name">/{cmd}</span>
                </span>
              ))}
              {mcpNames.map((name) => (
                <span
                  key={`mcp-${name}`}
                  className="user-attachment user-mcp-ref"
                  title={`MCP ${name}`}
                >
                  <IconBlocks size={13} />
                  <span className="user-attachment-name">{name}</span>
                </span>
              ))}
              {connectorNames.map((name) => (
                <span
                  key={`conn-${name}`}
                  className="user-attachment user-connector-ref"
                  title={`连接器 ${name}`}
                >
                  <IconLink size={13} />
                  <span className="user-attachment-name">{name}</span>
                </span>
              ))}
              {selectionLabels.map((selectionLabel, index) => (
                <span
                  key={`selection-${index}-${selectionLabel}`}
                  className="user-attachment user-selection-ref"
                  title={`抓取元素：${selectionLabel}`}
                >
                  <IconTarget size={14} />
                  <span className="user-attachment-name">{selectionLabel}</span>
                </span>
              ))}
              {attachments.map((att) => {
                const label = attachmentLabel(att);
                return (
                  <button
                    type="button"
                    key={att.path ?? att.name}
                    className="user-attachment user-attachment-file"
                    title={att.path ?? att.name}
                    disabled={!att.path?.trim() || btw}
                    onClick={() => {
                      const path = att.path?.trim();
                      if (!path || btw) return;
                      if (/^(?:[a-zA-Z]:[\\/]|[/\\]|file:)/.test(path)) void openLocalAbsoluteFile(path);
                      else void openWorkspaceFile(path, label);
                    }}
                  >
                    <FileBadge name={label} size={16} />
                    <span className="user-attachment-name">{label}</span>
                  </button>
                );
              })}
            </div>
          )}
          {text ? (
            <CollapsibleBody textLength={text.length}>
              <div className="user-bubble-text">{text}</div>
            </CollapsibleBody>
          ) : null}
          {message.submitting && <div className="bot-submission-status" role="status">发送中…</div>}
          {message.submissionFailed && <div className="bot-submission-status" role="status">未发送</div>}
        </div>
        {!btw && taskId === DOTS_TASK_ID && message.createdAt > 0 && (
          <time
            className="dots-msg-time dots-msg-time-user"
            dateTime={new Date(message.createdAt).toISOString()}
            title={new Date(message.createdAt).toLocaleString("zh-CN")}
          >
            {formatDotsMessageTime(message.createdAt)}
          </time>
        )}
        {/* 用户每条消息外侧右下角：复制 / 导入 / 更多（助手消息不显示） */}
        {!message.submitting && !message.submissionFailed && <MessageActionBar
          copyText={text}
          importable={!btw}
          moreItems={
            btw
              ? []
              : [
                  ...(canBranch
                    ? [
                        {
                          label: branchCreating ? "正在创建分支…" : "从这里创建分支",
                          onClick: onBranchFromMessage,
                        },
                      ]
                    : []),
                  {
                    label: noteState === "busy" ? "正在收到笔记…" : noteState === "done" ? "已收到笔记"
                      : noteState === "failed" ? "没收到，重试" : "收到笔记",
                    onClick: () => receiveAsNote(text),
                  },
                  {
                    label: "复制全文",
                    onClick: () => {
                      if (!text) return;
                      void navigator.clipboard.writeText(text).catch(() => undefined);
                    },
                  },
                  ...(!isGeneral ? [{
                    label: "删除此消息",
                    danger: true,
                    onClick: () => setDeleteConfirmOpen(true),
                  }] : []),
                ]
          }
        />}
        <ConfirmDialog
          open={deleteConfirmOpen}
          title="删除这条消息？"
          body={
            <>
              <div>这条消息以及它之后的对话将从当前会话分支中移除。</div>
              <div style={{ marginTop: 6 }}>后续模型上下文不会再包含这些内容。此操作不可撤销。</div>
              {taskExecuting && (
                <div style={{ marginTop: 6 }}>该任务正在执行，删除会先停止当前运行。</div>
              )}
            </>
          }
          confirmLabel={taskExecuting ? "停止并删除" : "删除消息"}
          danger
          onCancel={() => setDeleteConfirmOpen(false)}
          onConfirm={() => {
            setDeleteConfirmOpen(false);
            void deleteUserMessage(message.id).catch((cause) => {
              setDeleteError(cause instanceof Error ? cause.message : String(cause));
            });
          }}
        />
        <ConfirmDialog
          open={Boolean(deleteError)}
          title="无法删除消息"
          body={deleteError}
          confirmLabel="知道了"
          onCancel={() => setDeleteError(null)}
          onConfirm={() => setDeleteError(null)}
        />
      </div>
    );
  }

  const chipSource = visibleArtifacts ?? artifacts;
  const chipIds = (message.artifactIds ?? []).filter((id) =>
    chipSource.some((artifact) => artifact.id === id),
  );
  const artifactCount = chipIds.length;
  const dotsReply = !btw && taskId === DOTS_TASK_ID;
  const dotsFailure = dotsReply && !message.generateError ? executionFailureReason(message) : undefined;
  const layoutQuestion = message.dotsDelivery ? deliveryQuestion : sourceQuestion;
  const reflowProse = (dotsReply || dotsWorkerReply) && !message.streaming && !message.generateError && layoutQuestion
    && layoutQuestion.blocks.every(block => block.type !== "text" || allowsDotsProseLayout(block.text));
  const seedAnswerRule = (): void => {
    useAppStore.setState({ answerRuleSeed: { question: questionText(), answer: assistantCopyText(message), projectId: currentTask?.projectId,
      turn: { taskId: taskId ?? "", inputId: sourceInputId ?? "" },
      evidencePaths: sourceQuestion?.attachments?.flatMap(attachment => attachment.path ? [attachment.path] : []) } });
  };
  const interactionCards = (message.interactions ?? []).map((interaction) => (
    <ConversationInteractionCard key={interaction.id} interaction={interaction} />
  ));
  const renderedBlocks = exactDotsJson !== undefined
    ? <pre className="dots-literal-json">{exactDotsJson}</pre>
    : nonEmptyFinalTextBlocks(message.finalBlocks).map((block, i) => {
      const canHideRecoveredDirective = Boolean(message.streaming) || (message.interactions?.length ?? 0) > 0;
      let visibleBlock = block;
      if (block.type === "text") {
        const text = canHideRecoveredDirective ? requestUserInputDisplayText(block.text, Boolean(message.streaming)) : block.text;
        if (!text.trim()) return null;
        const presented = reflowProse ? layoutDotsProse(text) : text;
        if (presented !== block.text) visibleBlock = { ...block, text: presented };
      }
      return (
        <MessageBlockView
          key={i}
          block={visibleBlock}
          index={i}
          messageId={message.id}
          taskId={taskId}
          streaming={message.streaming}
          replySources={replySources}
        />
      );
    });
  const dotsDelivery = dotsReply ? message.dotsDelivery : undefined;

  if (dotsDelivery) {
    return (
      <div className={`msg-row${message.streaming ? " streaming" : ""}${message.presentationKey && message.streaming ? " bot-message-enter" : ""}`}>
        <ChatImageScope taskId={taskId ?? null}><div className="msg-body">
          <DotsDeliveryCard
            message={message}
            pendingQuestion={pendingQuestion}
            questionPending={questionPending}
            progressHistory={deliveryProgressHistory}
            files={(deliveryFiles || artifactCount > 0) ? <>{deliveryFiles}{artifactCount > 0 && <ArtifactChipRow ids={chipIds} allArtifacts={chipSource} />}</> : undefined}
            copyState={copyState}
            onCopy={() => void copyFinalText()}
            onAnswerRule={sourceInputId && !message.streaming ? seedAnswerRule : undefined}
            outline={<ChatReplyOutline reply={replyBody} streaming={message.streaming} />}
            timeLabel={message.createdAt > 0 ? formatDotsMessageTime(message.createdAt) : undefined}
            bodyRef={replyBody}
          >
            {interactionCards}
            {renderedBlocks}
            {!btw && <MessageImages message={message} />}
            {!btw && pendingQuestion && dotsDelivery.kind === "question" && <DotsRetryApproval send={answerDotsQuestion} />}
            {!message.streaming && <DotsNoteReceiptStrip blocks={message.blocks} />}
            {message.dotsTodo && <DotsTodoCard todo={message.dotsTodo} />}
            {message.externalAgent?.errorDiagnostic && !message.streaming && (
              <details className="msg-acp-diagnostic" style={{ margin: "8px 0 2px", fontSize: 12 }}>
                <summary style={{ cursor: "pointer", opacity: 0.72 }}>
                  诊断详情
                  {message.externalAgent.errorKind
                    ? ` · ${EXTERNAL_AGENT_ERROR_LABELS[message.externalAgent.errorKind] ?? message.externalAgent.errorKind}`
                    : ""}
                </summary>
                <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 240, overflow: "auto", margin: "6px 0 0", opacity: 0.78 }}>
                  {message.externalAgent.errorDiagnostic}
                </pre>
              </details>
            )}
            {!btw && taskId === DOTS_TASK_ID && sourceInputId && !sourceQuestion?.submitting && !sourceQuestion?.submissionFailed
              && !message.externalAgent && !message.streaming && (
              <AnswerRoutingReceipt key={JSON.stringify([taskId, sourceInputId, message.id])}
                taskId={taskId} inputId={sourceInputId} replyId={message.id}
                question={questionText()} replyStatus={message.generationStats?.outcome === "completed"
                  && !nonEmptyFinalTextBlocks(message.finalBlocks).length ? undefined : message.generationStats?.outcome} />
            )}
            {message.generateError && <div role="alert">{message.generateError}</div>}
          </DotsDeliveryCard>
        </div></ChatImageScope>
      </div>
    );
  }

  return (
    <div className={`msg-row${message.streaming ? " streaming" : ""}${message.presentationKey && message.streaming ? " bot-message-enter" : ""}`}>
      <ChatImageScope taskId={taskId ?? null}><div className="msg-body">
        <div className="assistant-avatar-row">
          <div
            className={`assistant-avatar${message.externalAgent ? " external-agent-avatar" : ""}`}
            title={message.externalAgent ? `${message.externalAgent.name} · ACP` : taskId === DOTS_TASK_ID ? "MyBuddy Dots" : "MyBuddy (Pi Agent)"}
          >
            {message.externalAgent ? <IconBlocks size={13} /> : taskId === DOTS_TASK_ID ? <IconDots size={13} /> : <IconPiLogo size={13} />}
          </div>
          <span className="assistant-name">
            {message.externalAgent ? (
              <>
                <span>{message.externalAgent.name}</span>
                <span className="assistant-source-badge">
                  ACP{message.externalAgent.continuationMode === "resume" || message.externalAgent.continuationMode === "load" ? " · 续聊" : message.externalAgent.continuationMode === "fallback_new" ? " · 新会话" : ""}
                </span>
                {message.externalAgent.recoveryState === "resume-available" && <span className="assistant-source-badge">可恢复</span>}
                {message.externalAgent.recoveryState === "new-run-required" && <span className="assistant-source-badge">需新执行</span>}
                {message.externalAgent.verificationStatus === "workspace_observed" && <span className="assistant-source-badge" title="仅表示 MyBuddy 已观察工作目录并登记产物，不表示业务结果正确">工作目录已观察</span>}
                {isExternalAgentBudgetStopReason(message.externalAgent.stopReason) && (
                  <span className="assistant-source-badge" title="本轮触达 ACP 单轮预算或 Agent 循环保护，任务可能尚未做完；可点「继续」在同一 session 上接着跑">
                    已暂停（达轮次上限）
                  </span>
                )}
                {(message.externalAgent.autoContinueCount ?? 0) > 0 && (
                  <span className="assistant-source-badge" title={`宿主在同一 ACP session 上自动续跑 ${message.externalAgent.autoContinueCount} 次`}>
                    自动续跑 {message.externalAgent.autoContinueCount} 次
                  </span>
                )}
              </>
            ) : (
              taskId === DOTS_TASK_ID ? <span>MyBuddy Dots</span> : <span className="brand-mybuddy"><span className="brand-my">My</span><span className="brand-buddy">Buddy</span></span>
            )}
          </span>
          {dotsReply && message.createdAt > 0 && (
            <time
              className="dots-msg-time"
              dateTime={new Date(message.createdAt).toISOString()}
              title={new Date(message.createdAt).toLocaleString("zh-CN")}
            >
              {formatDotsMessageTime(message.createdAt)}
            </time>
          )}
          <ChatReplyOutline reply={replyBody} streaming={message.streaming} />
          {dotsReply && !message.streaming && nonEmptyFinalTextBlocks(message.finalBlocks).length > 0 && (
            <button type="button" className="icon-btn" aria-label="复制回复" title="复制回复" onClick={() => void copyFinalText()}>
              {copyState === "copied" ? <IconCheck size={14} /> : <IconCopy size={14} />}
            </button>
          )}
          {dotsReply && sourceInputId && !message.streaming && <button type="button" className="icon-btn" aria-label="下次这样答" title="下次这样答" onClick={seedAnswerRule}><IconSparkles size={14} /></button>}
        </div>

        {dotsReply ? (
          message.streaming && !message.dotsDelivery ? <div className="dots-activity"><ExecutionTimeline message={message} taskId={taskId} focusTool={focusTool} compact /></div>
            : message.generationStats?.outcome === "error" ? <div role="alert">执行失败{dotsFailure && <p className="chat-execution-failure">{dotsFailure}</p>}</div>
            : message.generationStats?.outcome === "aborted" ? <div>已停止</div> : null
        ) : gatewayStatus ? <div className="assistant-source-badge">{gatewayStatus}</div> : <ExecutionTimeline message={message} taskId={taskId} focusTool={focusTool} />}

        {interactionCards}

        <div className={dotsReply ? "assistant-card dots-reply-body" : "assistant-card"} ref={replyBody}>
          {/* 助手回复不折叠，完整展示；仅用户消息长文折叠。
              正文区 = finalBlocks 的 prose 段（tool_start 冻结段，空段渲染过滤）。 */}
          {renderedBlocks}

          {deliveryFiles}
          {!btw && <MessageImages message={message} />}
          {artifactCount > 0 && (
            <ArtifactChipRow ids={chipIds} allArtifacts={chipSource} />
          )}

          {dotsReply && !message.streaming && <DotsNoteReceiptStrip blocks={message.blocks} />}
          {!btw && pendingQuestion && message.dotsDelivery?.kind === "question"
            && <DotsRetryApproval send={answerDotsQuestion} />}

          {/* 跟催消息自带待办引用时，给一排可直接操作的按钮，不用切到待办页。 */}
          {message.dotsTodo && <DotsTodoCard todo={message.dotsTodo} />}

          {message.externalAgent?.errorDiagnostic && !message.streaming && (
            <details className="msg-acp-diagnostic" style={{ margin: "8px 0 2px", fontSize: 12 }}>
              <summary style={{ cursor: "pointer", opacity: 0.72 }}>
                诊断详情
                {message.externalAgent.errorKind
                  ? ` · ${EXTERNAL_AGENT_ERROR_LABELS[message.externalAgent.errorKind] ?? message.externalAgent.errorKind}`
                  : ""}
              </summary>
              <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 240, overflow: "auto", margin: "6px 0 0", opacity: 0.78 }}>
                {message.externalAgent.errorDiagnostic}
              </pre>
            </details>
          )}

          {!btw && !dotsReply && Boolean(message.externalAgent?.runId && message.externalAgent.resumeSupported === true) && !message.streaming && (
            <div className="msg-links">
              {message.externalAgent?.runId && message.externalAgent.resumeSupported === true && !message.streaming && (
                <button
                  type="button"
                  className="msg-link"
                  onClick={() => continueExternalAgent({
                    runId: message.externalAgent!.runId!,
                    agentId: message.externalAgent!.id as import("@shared/external-agent").ExternalAgentId,
                    agentName: message.externalAgent!.name,
                  })}
                >
                  继续 {message.externalAgent.name}
                </button>
              )}
            </div>
          )}

          {!btw && taskId === DOTS_TASK_ID && sourceInputId && !sourceQuestion?.submitting && !sourceQuestion?.submissionFailed
            && !message.externalAgent && !message.streaming && (
            <AnswerRoutingReceipt key={JSON.stringify([taskId, sourceInputId, message.id])}
              taskId={taskId} inputId={sourceInputId} replyId={message.id}
              question={questionText()} replyStatus={message.generationStats?.outcome === "completed"
                && !nonEmptyFinalTextBlocks(message.finalBlocks).length ? undefined : message.generationStats?.outcome} />
          )}
          {/* footer 始终渲染占位（streaming 时 is-streaming 隐藏），避免 assistant_end 高度突变 */}
          {dotsReply && message.generateError && <div role="alert">{message.generateError}</div>}
          {!dotsReply && <div className={`msg-footer${message.streaming ? " is-streaming" : ""}`}>
            <button
              type="button"
              className={`icon-btn ${copyState === "copied" ? "copied" : ""}`}
              title={
                copyState === "copied"
                  ? "已复制到剪贴板"
                  : copyState === "failed"
                    ? "复制失败"
                    : copyState === "empty"
                      ? "没有可复制的内容"
                      : "复制"
              }
              onClick={() => void copyFinalText()}
            >
              {copyState === "copied" ? <IconCheck size={14} /> : <IconCopy size={14} />}
            </button>
            {btw ? null : (
              <>

                <button className="icon-btn" title="赞">
                  <IconThumbsUp size={14} />
                </button>
                <button className="icon-btn" title="踩">
                  <IconThumbsDown size={14} />
                </button>
                {!isGeneral && !message.externalAgent && (
                  <button
                    type="button"
                    className="icon-btn"
                    title={regenerating ? "正在重新生成…" : "重新生成"}
                    disabled={regenerating}
                    onClick={() => regenerateMessage(message.id)}
                  >
                    <IconRefresh size={14} />
                  </button>
                )}
                {canBranch && (                  <button
                    type="button"
                    className="icon-btn"
                    title={branchCreating ? "正在创建分支…" : "从这里创建分支"}
                    disabled={branchCreating}
                    onClick={onBranchFromMessage}
                  >
                    <IconGitBranch size={14} />
                  </button>
                )}
              </>
            )}
            {message.generateError && (
              <span className="msg-generate-error" title={message.generateError}>
                重新生成失败，原回复已保留
              </span>
            )}
            {regenerating && <span className="msg-regenerating">正在重新生成…</span>}
            {dotsDeliveryKey && <DotsDeliveryLink key={dotsDeliveryKey} deliveryKey={dotsDeliveryKey} />}
            {message.modelName && (
              <span className="msg-model-badge">
                <IconZap size={12} /> {message.modelName}
              </span>
            )}
            <span className="msg-time">{clockTime(message.createdAt)}</span>
          </div>}
        </div>
      </div></ChatImageScope>
    </div>
  );
}

export default memo(MessageItem);
