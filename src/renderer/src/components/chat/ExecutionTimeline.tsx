import { nativeRunPhaseLabel } from "../../../../shared/generation-stats";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, MessageBlock, ToolStatus } from "@/types";
import MessageBlockView from "./MessageBlockView";
import WebSearchCard from "./WebSearchCard";
import { isCapabilityTool } from "./CapabilityResultCard";
import { IconChevronRight } from "@/components/common/icons";
import "./ChatReadability.css";
import {
  computeFocusView,
  findActiveThinkingGroupIndex,
  groupTimelineBlocks,
  shouldRenderGroup,
} from "./timelineFocus";
import { thinkingConclusion } from "@shared/thinking-conclusion";

/**
 * Thinking 文本规范化：推理草稿只按自然宽度换行，不保留上游硬换行。
 *
 * 部分 OpenAI-compatible provider 会把 reasoning token 拼成 `\n\n token`；
 * 这与正常 Markdown 段落无法可靠区分。思考区本来就是纯文本预览，因此统一折叠
 * 所有空白，避免单换行、双换行、跨 block 及混合 CRLF 再次造成逐词竖排。
 */
function normalizeThinkingText(text: string): string {
  if (!text) return text;
  return text.replace(/\s+/gu, " ").trim();
}

interface Props {
  message: ChatMessage;
  taskId?: string;
  focusTool?: boolean;
  compact?: boolean;
}

/**
 * 思考区内部滚动：仅「当前活跃段」贴底。
 * max-height 固定，避免整页消息区被顶着往下刷。
 */
function useReasoningScroll(active: boolean): {
  containerRef: React.RefObject<HTMLDivElement | null>;
  onScroll: (e: React.UIEvent<HTMLDivElement>) => void;
  scrollToBottom: () => void;
} {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const programmaticTargetRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);

  // 段重新激活时重置贴底策略（第二段思考要有自己的滚动条状态）
  useLayoutEffect(() => {
    if (!active) return;
    autoScrollRef.current = true;
    programmaticTargetRef.current = null;
    lastScrollTopRef.current = 0;
  }, [active]);

  const scrollToBottom = useCallback((): void => {
    const el = containerRef.current;
    if (!el || !autoScrollRef.current) return;
    const target = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - target) < 1) return;
    programmaticTargetRef.current = target;
    el.scrollTop = target;
    lastScrollTopRef.current = target;
  }, []);

  const onScroll = useCallback((e: React.UIEvent<HTMLDivElement>): void => {
    const target = e.currentTarget;
    if (programmaticTargetRef.current !== null) {
      const expected = programmaticTargetRef.current;
      const resolved =
        Math.abs(target.scrollTop - expected) <= 2 ||
        expected > Math.max(0, target.scrollHeight - target.clientHeight);
      programmaticTargetRef.current = null;
      if (resolved) {
        lastScrollTopRef.current = target.scrollTop;
        return;
      }
    }
    const currentScrollTop = target.scrollTop;
    const distanceFromBottom = target.scrollHeight - target.scrollTop - target.clientHeight;
    const delta = currentScrollTop - lastScrollTopRef.current;
    lastScrollTopRef.current = currentScrollTop;
    if (delta < 0) {
      // 用户主动上滚（哪怕小幅上滚）立即暂停贴底，避免继续往下拽
      autoScrollRef.current = false;
    } else if (delta > 0 && distanceFromBottom <= 10) {
      autoScrollRef.current = true;
    }
  }, []);

  useLayoutEffect(() => {
    if (!active) return;
    scrollToBottom();
  }, [active, scrollToBottom]);

  return { containerRef, onScroll, scrollToBottom };
}

/**
 * 单段深度思考。
 * - active：当前活跃段（工具打断后仍保持展开，直到下一段新思考开始或最终回复开始才收起）
 * - messageStreaming：整条助手消息是否仍在生成
 */
function ThinkingSection({
  blocks,
  active,
  complete,
  messageStreaming,
}: {
  blocks: MessageBlock[];
  active: boolean;
  complete: boolean;
  messageStreaming: boolean;
}): React.JSX.Element {
  // 仅活跃段默认展开；被打断 / 进入最终回复 / 整轮结束 → 收起
  const [collapsed, setCollapsed] = useState(!active);
  const live = active && messageStreaming && !complete;
  const followText = active && messageStreaming && !collapsed;
  const { containerRef, onScroll, scrollToBottom } = useReasoningScroll(followText);
  // Provider/工具边界可能把同一段活跃思考拆成多个 thinking/text block。
  // 流式态必须合并成滚动容器里的单一直接文本节点：若逐 block 渲染为 div，
  // 很短的增量会各占一行，视觉上就会退化成逐字/逐词竖排。
  const liveText = blocks.reduce((text, block) => {
    if (block.type === "thinking" || block.type === "text") return text + block.text;
    return text;
  }, "");
  const thinkingText = blocks.find(block => block.type === "thinking")?.text;
  const progressText = blocks.findLast(block => block.type === "text")?.text;
  const conclusion = useMemo(
    () => complete && thinkingText ? thinkingConclusion(thinkingText, progressText) : undefined,
    [complete, thinkingText, progressText],
  );

  useLayoutEffect(() => {
    if (active && messageStreaming) {
      // 当前段正在写入 → 展开
      setCollapsed(false);
    } else {
      // 非活跃（被新思考段取代 / 最终回复已开始 / 整轮结束）→ 收起
      setCollapsed(true);
    }
  }, [active, messageStreaming]);

  // 仅活跃段在内容增量时贴底
  useLayoutEffect(() => {
    if (followText) scrollToBottom();
  }, [blocks, followText, scrollToBottom]);

  return (
    <section
      className={`assistant-reasoning ${collapsed ? "collapse" : ""} ${
        live ? "streaming" : "complete"
      }`}
    >
      <button
        type="button"
        className={`assistant-reasoning-header ${live ? "loading" : ""}`}
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((v) => !v)}
      >
        <span>Thinking</span>
        <span className="assistant-reasoning-icon" aria-hidden="true">
          <IconChevronRight size={12} />
        </span>
      </button>
      {!collapsed && (
        <div
          className="assistant-reasoning-content"
          ref={containerRef}
          onScroll={onScroll}
          onWheel={(e) => {
            const el = e.currentTarget;
            if (el.scrollHeight > el.clientHeight) e.stopPropagation();
          }}
        >
          {/* 无论是流式态还是定稿态、单 block 还是多 block，一律合并为单一直接
              文本节点并规范化 token 级换行。逐 block 渲染为独立 div 会在多 block
              场景下退化为竖排，长对话中最常见。 */}
          <div className="timeline-text">{normalizeThinkingText(liveText)}</div>
        </div>
      )}
      {conclusion && (
        <p className="assistant-reasoning-conclusion timeline-text">{conclusion}</p>
      )}
    </section>
  );
}

function messageHasFinalOutput(message: ChatMessage): boolean {
  const finals = message.finalBlocks ?? [];
  for (const b of finals) {
    if (b.type === "text" && b.text.trim().length > 0) return true;
    if (b.type === "thinking" && b.text.trim().length > 0) return true;
    if (b.type !== "text" && b.type !== "thinking") return true;
  }
  return false;
}

/** 执行过程时间线：默认折叠为「已完成 xx」；展开可见多段思考与工具。
 *  流式期间启用「聚焦最新」：只显示最新活跃思考 + 当前运行工具，旧内容退入
 *  可展开历史摘要（historyOpen）；assistant_end 后沿用整体折叠。 */
export function executionFailureReason(message: ChatMessage): string | undefined {
  if (message.streaming || message.generationStats?.outcome !== "error") return;
  const failure = message.blocks.findLast(block => block.type === "tool" && block.toolCall.status === "error");
  const text = message.generateError?.trim() || (failure?.type === "tool" ? failure.toolCall.output?.trim() : undefined);
  const reason = text?.split(/\r?\n/, 1)[0]?.trim();
  if (!reason || message.finalBlocks?.some(block => block.type === "text" && block.text.includes(reason))) return;
  return reason.length <= 180 ? reason : `${reason.slice(0, 180)}…`;
}

function ExecutionTimeline({ message, taskId, focusTool, compact = false }: Props): React.JSX.Element | null {
  const toolCounts: Record<ToolStatus, number> = { pending_approval: 0, running: 0, success: 0, error: 0, denied: 0 };
  const activeToolNames: string[] = [];
  let toolTotal = 0;
  for (const block of message.blocks) {
    if (block.type !== "tool") continue;
    toolTotal += 1;
    toolCounts[block.toolCall.status] += 1;
    if (block.toolCall.status === "running") activeToolNames.push(block.toolCall.tool);
  }
  const hasPendingApproval = toolCounts.pending_approval > 0;
  const [open, setOpen] = useState((!compact && Boolean(message.streaming)) || hasPendingApproval);
  const wasStreamingRef = useRef(Boolean(message.streaming));
  const [bodyMounted, setBodyMounted] = useState((!compact && Boolean(message.streaming)) || hasPendingApproval);
  // 流式中用户展开历史后，本轮流式期间保持展开，允许再次收起；结束后重置
  const [historyOpen, setHistoryOpen] = useState(false);
  // assistant_end 首帧同步收起，避免先解析长 Markdown 再折叠造成卡顿
  const visibleOpen =
    focusTool || (!message.streaming && wasStreamingRef.current && !hasPendingApproval ? false : open);

  useLayoutEffect(() => {
    if (!focusTool) return;
    setOpen(true);
    setHistoryOpen(true);
  }, [focusTool]);

  useEffect(() => {
    const streaming = Boolean(message.streaming);
    if (!wasStreamingRef.current && streaming && !compact) setOpen(true);
    if (wasStreamingRef.current && !streaming && !hasPendingApproval) setOpen(false);
    if (hasPendingApproval) setOpen(true);
    if (wasStreamingRef.current && !streaming) setHistoryOpen(false);
    wasStreamingRef.current = streaming;
  }, [message.streaming, hasPendingApproval, compact]);

  // Keep the body mounted just long enough for the close animation, then remove
  // its potentially large Markdown/tool subtree while the timeline is collapsed.
  useEffect(() => {
    if (visibleOpen) {
      setBodyMounted(true);
      return;
    }
    if (!bodyMounted) return;
    const timer = window.setTimeout(() => setBodyMounted(false), 180);
    return () => window.clearTimeout(timer);
  }, [visibleOpen, bodyMounted]);

  const hasFinalOutput = messageHasFinalOutput(message);
  const outcome = message.generationStats?.outcome;
  const completionLabel = outcome === "aborted" ? "已停止"
    : outcome === "error" ? "执行失败" : "已完成";
  const failure = executionFailureReason(message);

  if (message.streaming && message.pendingBehavior) {
    return (
      <div className="execution-timeline timeline-preparing" role="status" aria-live="polite">
        <div className="timeline-header timeline-header-static">
          <span>{message.pendingBehavior === "followUp" ? "已排队，等待当前执行结束" : "引导已提交，等待当前步骤结束"}</span>
        </div>
      </div>
    );
  }

  // The renderer creates a streaming assistant shell before AgentService has
  // finished first-turn setup. Render a stable status immediately instead of a
  // blank assistant card that looks as if the send was missed.
  if (message.blocks.length === 0) {
    if (message.generationStats) {
      return <div className="execution-timeline timeline-preparing" role="status" aria-live="polite">
        <div className="timeline-header timeline-header-static">
          {message.streaming && <span className="streaming-dot" />}
          <span>{message.streaming ? nativeRunPhaseLabel(message.generationStats.phase, [], hasFinalOutput,
            message.generationStats.retry, message.generationStats.attempts)
            : `${completionLabel}${message.durationLabel ? ` ${message.durationLabel}` : ""}`}</span>
        </div>
        {failure && <p className="chat-execution-failure" title={failure}>{failure}</p>}
      </div>;
    }
    // 正文一出现，准备态立即退出；没有过程块时正文自身就是唯一进度反馈。
    if (!message.streaming || hasFinalOutput) return null;
    return (
      <div
        className="execution-timeline timeline-preparing"
        role="status"
        aria-live="polite"
        aria-label="正在准备回复"
      >
        <div className="timeline-header timeline-header-static">
          <span className="streaming-dot" />
          <span>正在准备回复…</span>
        </div>
      </div>
    );
  }

  const running = Boolean(message.streaming) && !hasPendingApproval;
  const lastAction = compact && message.blocks.findLast(block => block.type === "tool");
  const action = lastAction && lastAction.type === "tool" && lastAction.toolCall.tool === "dots_action" ? lastAction.toolCall : undefined;
  const runningLabel = action && !message.generationStats?.retry && !hasFinalOutput
    ? (action.status === "running" ? "正在" : action.status === "success" ? "已" : "") + action.summary
      + (action.status === "error" || action.status === "denied" ? "失败" : "")
    : nativeRunPhaseLabel(message.generationStats?.phase, activeToolNames, hasFinalOutput,
    message.generationStats?.retry, message.generationStats?.attempts);
  const isResultCard = (block: MessageBlock): boolean => block.type === "tool" && (block.toolCall.tool === "multi_model_consult" || Boolean(block.toolCall.webSearch) || isCapabilityTool(block.toolCall.tool));
  const resultBlocks = message.blocks.filter(isResultCard);
  const searchCalls = resultBlocks.flatMap(block => block.type === "tool" && block.toolCall.webSearch ? [block.toolCall] : []);
  const thinkingFinished = hasFinalOutput || (!message.streaming && outcome !== "aborted" && outcome !== "error");
  const groups = groupTimelineBlocks(message.blocks, thinkingFinished).filter(
    group => group.kind === "thinking" || !isResultCard(group.block),
  );
  const activeThinkingIdx = findActiveThinkingGroupIndex(
    groups,
    Boolean(message.streaming),
    hasFinalOutput,
  );
  // 聚焦最新：流式且用户未展开历史时，过滤旧思考段与已完成工具
  const focusActive = Boolean(message.streaming) && !historyOpen && !focusTool;
  const focus = computeFocusView(groups, activeThinkingIdx, Boolean(message.streaming));
  const hasHidden = focus.hiddenThinking > 0 || focus.hiddenTools > 0;

  return (
    <>
    <div className="execution-timeline" data-outcome={message.generationStats?.outcome}>
      <button type="button" className="timeline-header" aria-expanded={visibleOpen} onClick={() => setOpen(!open)}>
        {running && <span className="streaming-dot" aria-hidden="true" />}
        <span className={running && message.generationStats?.retry ? "timeline-status timeline-status--retry" : "timeline-status"}
          title={running ? runningLabel : undefined}>
          {running
            ? runningLabel
            : hasPendingApproval
              ? "等待授权"
              : `${completionLabel}${message.durationLabel ? ` ${message.durationLabel}` : ""}`}
        </span>
        {toolTotal > 0 && <span className="timeline-tools">
          <span>{toolTotal} 次调用</span>
          {toolCounts.pending_approval > 0 && <span className="timeline-tool-warning">{toolCounts.pending_approval} 待授权</span>}
          {toolCounts.error > 0 && <span className="timeline-tool-error">{toolCounts.error} 失败</span>}
          {toolCounts.denied > 0 && <span className="timeline-tool-warning">{toolCounts.denied} 已拒绝</span>}
        </span>}
        <span className={`chev ${visibleOpen ? "open" : ""}`} aria-hidden="true">
          <IconChevronRight size={12} />
        </span>
      </button>
      {failure && <p className="chat-execution-failure" title={failure}>{failure}</p>}

      {(visibleOpen || bodyMounted) && (
        <div
          className={`timeline-body-shell${visibleOpen ? " is-open" : " is-closed"}`}
          inert={!visibleOpen}
        >
          <div className="timeline-body-clip">
            <div className="timeline-body">
              {Boolean(message.streaming) && hasHidden && (
                <button
                  type="button"
                  className={`history-toggle${historyOpen ? " open" : ""}`}
                  aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen((v) => !v)}
                >
                  <span className="chev">
                    <IconChevronRight size={12} />
                  </span>
                  {historyOpen
                    ? "收起过程"
                    : `查看过程 · ${focus.hiddenThinking} 段思考 · ${focus.hiddenTools} 个工具`}
                </button>
              )}
              {groups.map((group, i) => {
                if (focusActive && !shouldRenderGroup(group, i, focusActive, focus.liveIdx)) {
                  return null;
                }
                if (group.kind === "thinking") {
                  // 聚焦视图下末段过程文本（无 thinking 块）也算活跃段，避免空窗
                  const isFocusLive = focusActive && i === focus.liveIdx;
                  return (
                    <ThinkingSection
                      key={group.key}
                      blocks={group.blocks}
                      active={i === activeThinkingIdx || isFocusLive}
                      complete={group.complete}
                      messageStreaming={Boolean(message.streaming)}
                    />
                  );
                }
                return (
                  <MessageBlockView
                    key={group.key}
                    block={group.block}
                    index={group.index}
                    messageId={message.id}
                    taskId={taskId}
                    streaming={message.streaming}
                  />
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
    {/* One stable search card per reply, including rounds separated by other tools or reasoning. */}
    {resultBlocks.map((block, index) => {
      if (block.type === "tool" && block.toolCall.webSearch) {
        return block.toolCall.id === searchCalls[0]?.id
          ? <WebSearchCard key={block.toolCall.id} toolCall={block.toolCall} toolCalls={searchCalls} /> : null;
      }
      return <MessageBlockView key={block.type === "tool" ? block.toolCall.id : index} block={block} index={index} messageId={message.id} taskId={taskId} streaming={message.streaming} />;
    })}
    </>
  );
}

export default memo(ExecutionTimeline);
