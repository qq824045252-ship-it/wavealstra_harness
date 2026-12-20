import { useState, type ReactNode, type Ref } from "react";
import type { ChatMessage } from "@/types";
import { useDotsActivity } from "@/lib/dotsActivityFeed";
import { dotsTaskAccentIndex, resolveDotsTaskSpace } from "@/lib/dotsDeliveryGrouping";
import { openDotsTask } from "@/lib/taskNavigation";
import { useAppStore } from "@/store/appStore";
import { DotsMessageBody } from "./DotsMessageBody";
import { DotsDeliveryFiles } from "../chat/DotsResult";
import { IconCheck, IconCopy, IconSparkles } from "@/components/common/icons";
import "./dotsTaskAccent.css";
import "./DotsDeliveryCard.css";

export type DotsDeliveryCopyState = "idle" | "copied" | "failed" | "empty";

interface Props {
  message: ChatMessage;
  pendingQuestion?: boolean;
  questionPending?: boolean;
  progressHistory?: ChatMessage[];
  files?: ReactNode;
  copyState?: DotsDeliveryCopyState;
  onCopy?: () => void;
  onAnswerRule?: () => void;
  outline?: ReactNode;
  timeLabel?: string;
  bodyRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}

function DotsDeliveryProgressHistory({ entries }: { entries: readonly ChatMessage[] }) {
  const [open, setOpen] = useState(false);
  return <details className="dots-progress-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>过程记录 ({entries.length}) ▸</summary>
    {open && entries.map(entry => {
      const delivery = entry.dotsDelivery;
      if (!delivery) return null;
      return <div key={entry.id} className="dots-progress-history-item">
        <strong>{delivery.title}</strong>
        {delivery.text && <DotsMessageBody text={delivery.text} streaming={false} resolveTaskFiles={false} />}
        {delivery.artifacts.length > 0 && <DotsDeliveryFiles row={delivery} />}
      </div>;
    })}
  </details>;
}

/** Dots 委派/追踪消息的三级卡片外壳：小结轻条、总结交付卡、等待回复卡。 */
export function DotsDeliveryCard({
  message, pendingQuestion = false, questionPending = false, progressHistory, files, copyState = "idle", onCopy, onAnswerRule,
  outline, timeLabel, bodyRef, children,
}: Props): React.JSX.Element {
  const delivery = message.dotsDelivery!;
  const [error, setError] = useState("");
  const activity = useDotsActivity().items;
  const tasks = useAppStore(state => state.tasks);
  const spaces = useAppStore(state => state.spaces);
  const accent = dotsTaskAccentIndex(delivery.operationId || delivery.sourceMessageId || delivery.deliveryKey);
  const space = resolveDotsTaskSpace(delivery.operationId, delivery.taskId, activity, tasks, spaces);
  const tier = delivery.kind === "progress" ? "compact" : delivery.kind === "conclusion" ? "conclusion" : "question";
  const questionWaiting = tier === "question" && (pendingQuestion || questionPending);
  const badge = delivery.kind === "progress" ? "小结"
    : delivery.kind === "conclusion" ? (delivery.tracked ? "追踪总结" : "总结")
      : questionWaiting ? "等待回复" : "已回复";
  const taskLabel = space ? `${space} / ${delivery.title}` : delivery.title;
  const copyTitle = copyState === "copied" ? "已复制到剪贴板"
    : copyState === "failed" ? "复制失败"
      : copyState === "empty" ? "没有可复制的内容" : "复制回复";

  return <div
    className={`dots-delivery-card is-${tier}${message.streaming ? " is-streaming" : ""}${tier === "question" ? (questionWaiting ? " is-pending" : " is-resolved") : ""}`}
    data-accent={accent}
    data-kind={delivery.kind}
    data-operation-id={delivery.operationId}
    data-delivery-key={delivery.deliveryKey}
  >
    <div className="dots-delivery-head">
      <div className="dots-delivery-heading">
        <span className="dots-delivery-task" title={taskLabel}>{taskLabel}</span>
        <span className={`dots-delivery-badge is-${delivery.kind}${tier === "question" ? (questionWaiting ? " is-pending" : " is-resolved") : ""}`}>{badge}</span>
        {timeLabel && <time className="dots-delivery-time" dateTime={new Date(message.createdAt).toISOString()} title={new Date(message.createdAt).toLocaleString("zh-CN")}>{timeLabel}</time>}
      </div>
      <div className="dots-delivery-actions">
        {outline}
        {onAnswerRule && <button type="button" className="icon-btn" aria-label="下次这样答" title="下次这样答" onClick={onAnswerRule}>
          <IconSparkles size={14} />
        </button>}
        {onCopy && !message.streaming && <button type="button" className="icon-btn" aria-label="复制回复" title={copyTitle} onClick={onCopy}>
          {copyState === "copied" ? <IconCheck size={14} /> : <IconCopy size={14} />}
        </button>}
        <button type="button" className="dots-delivery-open" onClick={() => {
          setError("");
          void openDotsTask(delivery.taskId).catch(reason => setError(String(reason)));
        }}>{delivery.kind === "conclusion" ? "打开原任务 ↗" : "打开任务 ↗"}</button>
      </div>
    </div>
    {error && <div className="dots-delivery-error" role="alert">{error}</div>}
    <div ref={bodyRef} className="assistant-card dots-reply-body dots-delivery-body">
      {children}
      {files && <div className="dots-delivery-files">{files}</div>}
      {progressHistory && progressHistory.length > 0 && <DotsDeliveryProgressHistory entries={progressHistory} />}
    </div>
  </div>;
}
