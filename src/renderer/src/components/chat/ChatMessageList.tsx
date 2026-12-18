import { Component, lazy, memo, Suspense, useEffect, useState, type ReactNode, type RefObject } from "react";
import { DOTS_TASK_ID, isDotsAutomaticInput, type DotsDelegation, type DotsLiveReport, type DotsTaskDelivery } from "@shared/dots";
import type { Artifact, ChatMessage } from "@/types";
import { useAppStore } from "@/store/appStore";
import { isQuietDotsReply } from "@/lib/botMessagePresentation";
import { pendingDotsRetryQuestions } from "@/lib/dotsQuestionPending";
const ChatMarkdown = lazy(() => import("./ChatMarkdown"));
import { DotsDeliveryFiles, DotsResult } from "./DotsResult";
import MessageItem from "./MessageItem";

function DotsProgressHistory({ entries }: { entries: readonly ChatMessage[] }) {
  const [open, setOpen] = useState(false);
  return <details className="dots-progress-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>阶段进展 · {entries.length} 条</summary>
    {open && entries.map(({ dotsDelivery: delivery }) => delivery && <div key={delivery.deliveryKey} className="dots-progress-history-item">
      <strong>{delivery.title}</strong>
      {delivery.text && <Suspense fallback={<span className="md-chat-fallback">{delivery.text}</span>}>
        <ChatMarkdown text={delivery.text} streaming={false} resolveTaskFiles={false} />
      </Suspense>}
      {delivery.artifacts.length > 0 && <DotsDeliveryFiles row={delivery} />}
    </div>)}
  </details>;
}

function DotsStreamingReport({ messages }: { messages: readonly ChatMessage[] }) {
  const conversationId = useAppStore(state => state.tasks.find(task => task.id === DOTS_TASK_ID)?.durable?.conversationId);
  const [draft, setDraft] = useState<DotsLiveReport | null>(null);
  useEffect(() => {
    const api = window.api?.dots;
    if (!api?.onReport) return;
    let received = false;
    let mounted = true;
    const remove = api.onReport(report => { received = true; setDraft(report); });
    void api.report().then(report => { if (mounted && !received) setDraft(report); }).catch(() => {});
    return () => { mounted = false; remove(); };
  }, []);
  if (!draft || (draft.origin && String(draft.origin.conversationId) !== conversationId)
    || messages.some(message => message.dotsDelivery?.deliveryKey === draft.deliveryKey)) return null;
  const message: ChatMessage = {
    id: draft.deliveryKey, role: "assistant", createdAt: 0, blocks: [], streaming: true,
    finalBlocks: [{ type: "text", text: draft.text }],
    dotsDelivery: { ...draft, presentation: "report", artifacts: [] },
  };
  return <div data-dots-live-report={draft.operationId}>
    <MessageItem message={message} taskId={DOTS_TASK_ID} />
  </div>;
}

type MessageRow = {
  key: string;
  message: ChatMessage;
  progress?: ChatMessage[];
  sourceQuestion?: ChatMessage;
  deliveryQuestion?: ChatMessage;
  deliveryKey?: string;
  delegations?: DotsDelegation[];
  hideMessage?: boolean;
};

/** Group before taking the window so an offscreen question can still own a visible reply. */
export function buildChatMessageRows(taskId: string | undefined, messages: readonly ChatMessage[],
  delegations: DotsDelegation[], taskDelivery?: DotsTaskDelivery): MessageRow[] {
  const grouped = new Map<string, typeof delegations>();
  if (delegations.length) {
    const anchors = new Map<string, string>();
    let question: ChatMessage | undefined;
    const delivered = new Set<string>();
    for (const msg of messages) {
      if (msg.dotsDelivery?.kind === "progress") continue;
      if (msg.dotsDelivery) delivered.add(msg.dotsDelivery.operationId);
      if (msg.role === "user") question = msg;
      else if (question && !msg.dotsDelivery) {
        anchors.set(question.id, msg.id);
        if (question.inputRequestId) anchors.set(question.inputRequestId, msg.id);
      }
      anchors.set(msg.id, msg.id);
      if (msg.inputRequestId) anchors.set(msg.inputRequestId, msg.id);
      for (const id of msg.sourceMessageIds ?? []) anchors.set(id, msg.id);
    }
    for (const entry of delegations) {
      if (entry.status === "pending" || entry.status === "running" || entry.status === "superseded") continue;
      if (delivered.has(entry.id)) continue;
      const key = anchors.get(entry.sourceMessageId);
      if (key) grouped.set(key, [...grouped.get(key) ?? [], entry]);
    }
  }
  const progressBySource = new Map<string, ChatMessage[]>();
  const dotsQuestions = new Map<string, ChatMessage>();
  if (taskId === DOTS_TASK_ID) for (const message of messages) {
    if (message.role === "user") {
      dotsQuestions.set(message.id, message);
      if (message.inputRequestId) dotsQuestions.set(message.inputRequestId, message);
    }
    const delivery = message.dotsDelivery;
    if (delivery?.kind !== "progress" || delivery.presentation === "report") continue;
    const entries = progressBySource.get(delivery.sourceMessageId) ?? [];
    entries.push(message);
    progressBySource.set(delivery.sourceMessageId, entries);
  }
  const rows: MessageRow[] = [];
  let precedingUser: ChatMessage | undefined;
  for (const message of messages) {
    const delivery = taskId === DOTS_TASK_ID ? message.dotsDelivery : undefined;
    if (delivery?.kind === "progress" && delivery.presentation !== "report") {
      const progress = progressBySource.get(delivery.sourceMessageId);
      if (progress?.at(-1) === message) rows.push({ key: `dots-progress:${delivery.sourceMessageId}`, message, progress });
      continue;
    }
    if (message.role === "user") precedingUser = message;
    const automatic = taskId === DOTS_TASK_ID && isDotsAutomaticInput(precedingUser?.inputRequestId ?? "");
    const hideMessage = !message.dotsDelivery && ((automatic && message.role === "user") || isQuietDotsReply(message, automatic));
    const deliveries = grouped.get(message.id);
    if (hideMessage && !deliveries) continue;
    rows.push({
      key: message.presentationKey ?? message.id,
      message,
      hideMessage,
      sourceQuestion: !automatic && !delivery && !message.dotsProactive && message.role === "assistant" ? precedingUser : undefined,
      deliveryQuestion: delivery?.kind === "conclusion" ? dotsQuestions.get(delivery.sourceMessageId) : undefined,
      deliveryKey: taskDelivery && message.role === "assistant" && !message.streaming
        && precedingUser?.inputRequestId === taskDelivery.operationId ? taskDelivery.deliveryKey : undefined,
      delegations: deliveries,
    });
  }
  return rows;
}

type PrependAnchorSnapshot = {
  scroller: HTMLDivElement;
  rowId: string;
  offset: number;
};

type ReadingAnchor = {
  node: HTMLElement;
  layoutTop: number;
  scrollTop: number;
};

/**
 * Scroll-independent layout offset of `el` relative to `container`.
 * Using `offsetTop` avoids subpixel `scrollTop + getBoundingClientRect().top`
 * jitter on Windows fractional DPI scaling during active wheel/trackpad scrolling.
 */
function layoutTopIn(el: HTMLElement, container: HTMLElement): number {
  const sumTop = (target: HTMLElement): number => {
    let top = 0;
    let cur: HTMLElement | null = target;
    while (cur) {
      top += cur.offsetTop;
      cur = cur.offsetParent as HTMLElement | null;
    }
    return top;
  };
  return sumTop(el) - sumTop(container);
}

/**
 * Picks the visual anchor inside `.message-list`:
 * - When the user has scrolled past the top of an assistant row into its prose
 *   (or `.assistant-card` is visible below an active ExecutionTimeline), anchor
 *   to `.assistant-card` so timeline expand/collapse above the prose keeps the
 *   prose motionless.
 * - Otherwise anchor to the topmost visible `[role="listitem"]`.
 */
function pickVisualAnchor(scroller: HTMLElement): HTMLElement | null {
  const scrollerRect = scroller.getBoundingClientRect();
  const scrollerTop = scrollerRect.top;
  const scrollerBottom = scrollerRect.bottom;
  for (const row of scroller.querySelectorAll<HTMLElement>('.message-list > [role="listitem"]')) {
    const rowRect = row.getBoundingClientRect();
    if (rowRect.bottom <= scrollerTop + 1) continue;
    if (rowRect.top < scrollerTop - 2) {
      const card = row.querySelector<HTMLElement>(".assistant-card");
      if (card) {
        const cardRect = card.getBoundingClientRect();
        if (cardRect.height > 8 && cardRect.bottom > scrollerTop + 1 && cardRect.top < scrollerBottom) {
          return card;
        }
      }
    }
    return row;
  }
  return null;
}

interface PrependScrollAnchorProps {
  readingKey: string | undefined;
  rows: readonly MessageRow[];
  suppress: boolean;
  suppressRef?: RefObject<boolean>;
  isUserInteractingRef?: RefObject<boolean>;
  listRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  anchorSyncRef?: RefObject<(() => void) | null>;
  writeScrollTop: (top: number) => void;
  children: ReactNode;
}

/**
 * Preserves the exact visual reading anchor inside `.message-scroll`
 * (`overflow-anchor: none`):
 * 1. Across React's commit boundary (before paint) when older messages are prepended.
 * 2. Across layout changes strictly ABOVE the current anchor node (including
 *    ExecutionTimeline expand/collapse above `.assistant-card` prose, images,
 *    collapsible messages, or side-panel width changes), while doing zero writes
 *    during normal scrolling or streaming growth inside/below the anchor node.
 */
class PrependScrollAnchor extends Component<PrependScrollAnchorProps> {
  private settleFrame: number | null = null;
  private anchor: ReadingAnchor | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private observedScroller: HTMLDivElement | null = null;
  private observedList: HTMLDivElement | null = null;

  private cancelSettle(): void {
    if (this.settleFrame !== null) {
      cancelAnimationFrame(this.settleFrame);
      this.settleFrame = null;
    }
  }

  private isSuppressed(): boolean {
    return this.props.suppress || Boolean(this.props.suppressRef?.current);
  }

  private captureAnchor = (): void => {
    const scroller = this.props.scrollRef.current;
    const list = this.props.listRef.current;
    if (!scroller || !list || this.isSuppressed() || scroller.scrollTop < 1) {
      this.anchor = null;
      return;
    }
    const node = pickVisualAnchor(scroller);
    if (!node) {
      this.anchor = null;
      return;
    }
    this.anchor = {
      node,
      layoutTop: layoutTopIn(node, list),
      scrollTop: scroller.scrollTop,
    };
  };

  private handleListResize = (): void => {
    const scroller = this.props.scrollRef.current;
    const list = this.props.listRef.current;
    if (!scroller || !list || this.isSuppressed()) {
      this.anchor = null;
      return;
    }
    if (this.props.isUserInteractingRef?.current) {
      this.captureAnchor();
      return;
    }
    const current = this.anchor;
    if (!current || !current.node.isConnected || !list.contains(current.node)) {
      this.captureAnchor();
      return;
    }
    const currScrollTop = scroller.scrollTop;
    const currLayoutTop = layoutTopIn(current.node, list);
    const aboveDelta = currLayoutTop - current.layoutTop;
    if (Math.abs(aboveDelta) >= 1) {
      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      // When content above shrinks and the browser already clamped scrollTop to the
      // new maxScrollTop, compensate relative to the pre-clamp scrollTop so we do not
      // double-subtract the clamped portion.
      const clampedShrink =
        aboveDelta < 0 &&
        currScrollTop >= maxScrollTop - 1 &&
        current.scrollTop > maxScrollTop;
      const target = clampedShrink
        ? Math.min(currScrollTop, current.scrollTop + aboveDelta)
        : currScrollTop + aboveDelta;
      this.props.writeScrollTop(target);
      this.anchor = {
        node: current.node,
        layoutTop: currLayoutTop,
        scrollTop: scroller.scrollTop,
      };
      return;
    }
    this.anchor = {
      node: current.node,
      layoutTop: currLayoutTop,
      scrollTop: currScrollTop,
    };
  };

  private handleScroll = (): void => {
    const scroller = this.props.scrollRef.current;
    // Ignore scroll events emitted by our own resize compensation so multi-frame
    // collapse transitions (e.g. ExecutionTimeline's 180ms close) do not overwrite
    // the anchor baseline before the next ResizeObserver tick compensates them.
    if (scroller && this.anchor && Math.abs(scroller.scrollTop - this.anchor.scrollTop) <= 1) {
      return;
    }
    this.captureAnchor();
  };

  private attachObservers(): void {
    const scroller = this.props.scrollRef.current;
    const list = this.props.listRef.current;
    if (this.observedScroller !== scroller) {
      this.observedScroller?.removeEventListener("scroll", this.handleScroll);
      this.observedScroller = scroller;
      scroller?.addEventListener("scroll", this.handleScroll, { passive: true });
    }
    if (this.observedList !== list) {
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;
      this.observedList = list;
      if (list && typeof ResizeObserver !== "undefined") {
        this.resizeObserver = new ResizeObserver(this.handleListResize);
        this.resizeObserver.observe(list);
      }
    }
    if (this.props.anchorSyncRef) {
      this.props.anchorSyncRef.current = this.captureAnchor;
    }
  }

  private detachObservers(): void {
    this.observedScroller?.removeEventListener("scroll", this.handleScroll);
    this.observedScroller = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.observedList = null;
    if (this.props.anchorSyncRef?.current === this.captureAnchor) {
      this.props.anchorSyncRef.current = null;
    }
  }

  override componentDidMount(): void {
    this.attachObservers();
    this.captureAnchor();
  }

  override componentWillUnmount(): void {
    this.cancelSettle();
    this.detachObservers();
  }

  override getSnapshotBeforeUpdate(prevProps: PrependScrollAnchorProps): PrependAnchorSnapshot | null {
    if (this.props.suppress) return null;
    if (!this.props.readingKey || prevProps.readingKey !== this.props.readingKey) return null;
    const prevFirst = prevProps.rows[0];
    const nextFirst = this.props.rows[0];
    if (!prevFirst || !nextFirst || prevFirst.key === nextFirst.key) return null;
    if (!this.props.rows.some(row => row.key === prevFirst.key)) return null;
    const scroller = this.props.scrollRef.current;
    if (!scroller) return null;
    const scrollerTop = scroller.getBoundingClientRect().top;
    let anchor: HTMLElement | null = null;
    for (const row of scroller.querySelectorAll<HTMLElement>('.message-list > [role="listitem"]')) {
      if (row.getBoundingClientRect().bottom > scrollerTop + 1) {
        anchor = row;
        break;
      }
    }
    if (!anchor?.id) return null;
    return {
      scroller,
      rowId: anchor.id,
      offset: anchor.getBoundingClientRect().top - scrollerTop,
    };
  }

  override componentDidUpdate(prevProps: PrependScrollAnchorProps, _prevState: unknown, snapshot: PrependAnchorSnapshot | null): void {
    this.attachObservers();
    if (prevProps.readingKey !== this.props.readingKey || this.props.suppress) {
      this.cancelSettle();
      this.anchor = null;
      return;
    }
    if (prevProps.suppress && !this.props.suppress) {
      this.captureAnchor();
    }
    if (!snapshot) return;
    this.cancelSettle();
    const { scroller, rowId, offset } = snapshot;
    const list = this.props.listRef.current;
    if (this.props.scrollRef.current !== scroller || !list || this.props.suppress) return;
    const adjust = (): boolean => {
      const node = document.getElementById(rowId);
      if (!node || !scroller.contains(node)) return false;
      const scrollerTop = scroller.getBoundingClientRect().top;
      const nodeTop = node.getBoundingClientRect().top;
      const drift = nodeTop - scrollerTop - offset;
      if (Math.abs(drift) >= 0.5) {
        this.props.writeScrollTop(scroller.scrollTop + drift);
        this.anchor = {
          node,
          layoutTop: layoutTopIn(node, list),
          scrollTop: scroller.scrollTop,
        };
        return true;
      }
      this.anchor = {
        node,
        layoutTop: layoutTopIn(node, list),
        scrollTop: scroller.scrollTop,
      };
      return false;
    };
    adjust();
    const expectedScrollTop = scroller.scrollTop;
    this.settleFrame = requestAnimationFrame(() => {
      this.settleFrame = null;
      if (this.props.scrollRef.current !== scroller || this.props.suppress) return;
      if (Math.abs(scroller.scrollTop - expectedScrollTop) > 2) return;
      adjust();
    });
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

export const ChatMessageList = memo(function ChatMessageList({ listRef, scrollRef, readingKey, rows, taskId, messages,
  suppressPrependAnchor, suppressAnchorRef, isUserInteractingRef, anchorSyncRef, writeScrollTop, artifacts, visibleArtifacts, toolFocusMessageId }: {
  listRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  readingKey: string | undefined;
  rows: readonly MessageRow[];
  taskId: string;
  messages: readonly ChatMessage[];
  suppressPrependAnchor: boolean;
  suppressAnchorRef?: RefObject<boolean>;
  isUserInteractingRef?: RefObject<boolean>;
  anchorSyncRef?: RefObject<(() => void) | null>;
  writeScrollTop: (top: number) => void;
  artifacts: Artifact[];
  visibleArtifacts: Artifact[];
  toolFocusMessageId?: string;
}) {
  /** 最新的 Dots 重试确认提问：提问之后再出现用户消息，就当作已经回答过。 */
  const retryQuestions = pendingDotsRetryQuestions(messages);
  return (
    <PrependScrollAnchor
      readingKey={readingKey}
      rows={rows}
      suppress={suppressPrependAnchor}
      suppressRef={suppressAnchorRef}
      isUserInteractingRef={isUserInteractingRef}
      listRef={listRef}
      scrollRef={scrollRef}
      anchorSyncRef={anchorSyncRef}
      writeScrollTop={writeScrollTop}
    >
      <div className="message-list" ref={listRef} role="list">
        {rows.map((row, index) => {
          const message = row.message;
          const delivery = taskId === DOTS_TASK_ID ? message.dotsDelivery : undefined;
          const pendingQuestion = retryQuestions.has(message.id);
          return (
            <div key={row.key} id={`msg-${message.id}`} role="listitem" aria-posinset={index + 1} aria-setsize={rows.length}>
              {row.progress ? <DotsProgressHistory entries={row.progress} /> : <>
                {!row.hideMessage && <MessageItem message={message} taskId={taskId} sourceQuestion={row.sourceQuestion}
                  dotsDeliveryKey={row.deliveryKey} deliveryQuestion={row.deliveryQuestion} pendingQuestion={pendingQuestion}
                  deliveryFiles={delivery && delivery.artifacts.length > 0 ? <DotsDeliveryFiles row={delivery} /> : undefined}
                  artifacts={artifacts} visibleArtifacts={visibleArtifacts}
                  focusTool={toolFocusMessageId === message.id} />}
                {row.delegations?.map(entry => <DotsResult key={entry.id} row={entry} />)}
              </>}
            </div>
          );
        })}
        {taskId === DOTS_TASK_ID && <DotsStreamingReport messages={messages} />}
      </div>
    </PrependScrollAnchor>
  );
});
