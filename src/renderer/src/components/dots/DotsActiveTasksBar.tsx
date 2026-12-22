import { useEffect, useMemo, useRef, useState } from "react";
import type { DotsActivityItem } from "@shared/dots";
import type { ChatMessage } from "@/types";
import { refreshDotsActivity, useDotsActivity } from "@/lib/dotsActivityFeed";
import { openDotsActivityItem } from "@/lib/dotsActivityNavigation";
import { dotsTaskAccentIndex } from "@/lib/dotsDeliveryGrouping";
import { useDismissOnClickOutside } from "@/hooks/useDismissOnClickOutside";
import { IconX } from "@/components/common/icons";
import "./dotsTaskAccent.css";
import "./DotsActiveTasksBar.css";

const ACTIVE_STATES = new Set<DotsActivityItem["state"]>(["waiting", "blocked", "running", "dependency"]);
const PRIORITY: Record<string, number> = { waiting: 0, blocked: 1, running: 2, dependency: 3 };
const STATE_LABELS: Record<string, string> = {
  waiting: "等待回复",
  blocked: "遇到阻碍",
  running: "运行中",
  dependency: "等待依赖",
};
const MAX_VISIBLE = 4;

function activityTime(item: DotsActivityItem): number {
  return item.state === "running" ? item.lastActivityAt ?? item.updatedAt : item.updatedAt;
}

function summaryText(item: DotsActivityItem): string {
  return item.presentation?.text ?? item.summary ?? "";
}

interface Props {
  rows: readonly { message: ChatMessage }[];
}

/** 底部多任务并发追踪：左下角三点按钮，点击展开任务摘要列表。 */
export function DotsActiveTasksBar({ rows }: Props): React.JSX.Element | null {
  const { items } = useDotsActivity();
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [error, setError] = useState("");
  const navigation = useRef<AbortController | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const active = useMemo(() => items
    .filter(item => ACTIVE_STATES.has(item.state))
    .toSorted((left, right) => {
      const priority = (PRIORITY[left.state] ?? 9) - (PRIORITY[right.state] ?? 9);
      return priority !== 0 ? priority : activityTime(right) - activityTime(left);
    }), [items]);

  useDismissOnClickOutside(open, () => setOpen(false), dockRef);

  useEffect(() => {
    if (!active.length) setOpen(false);
  }, [active.length]);

  if (!active.length) return null;

  const waiting = active.filter(item => item.state === "waiting").length;
  const shown = showAll ? active : active.slice(0, MAX_VISIBLE);
  const hiddenCount = active.length - shown.length;
  const triggerLabel = `${active.length} 项进行中${waiting ? ` · ${waiting} 项待回复` : ""}`;
  const triggerDots = Array.from({ length: 3 }, (_, index) => dotsTaskAccentIndex((active[index] ?? active[0]!).id));

  const findAnchor = (item: DotsActivityItem) =>
    rows.findLast(row => row.message.dotsDelivery?.operationId === item.id)
    ?? rows.findLast(row => row.message.dotsDelivery?.taskId === item.taskId);

  const locate = (anchor: { message: ChatMessage } | undefined): void => {
    if (!anchor) return;
    const node = document.getElementById(`msg-${anchor.message.id}`);
    if (!node) return;
    setOpen(false);
    node.scrollIntoView({ behavior: "smooth", block: "start" });
    node.classList.add("dots-row-locate-highlight");
    window.setTimeout(() => node.classList.remove("dots-row-locate-highlight"), 1200);
  };

  const dismissItem = async (item: DotsActivityItem): Promise<void> => {
    if (typeof window.api?.dots?.dismissActivity !== "function") {
      setError("当前运行的版本还没有清理能力，重启应用后可用。");
      return;
    }
    setDismissing(item.id);
    setError("");
    try {
      if (!(await window.api.dots.dismissActivity(item.id))) setError("这条任务现在不能清理。");
      refreshDotsActivity();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setDismissing(null);
    }
  };

  const clearActive = async (): Promise<void> => {
    if (typeof window.api?.dots?.dismissActivity !== "function") {
      setError("当前运行的版本还没有清理能力，重启应用后可用。");
      return;
    }
    setClearing(true);
    setError("");
    try {
      let failed = 0;
      for (const item of active) {
        try {
          if (!(await window.api.dots.dismissActivity(item.id))) failed += 1;
        } catch {
          failed += 1;
        }
      }
      refreshDotsActivity();
      if (failed) setError(`有 ${failed} 项未能清理。`);
      else setOpen(false);
    } finally {
      setClearing(false);
    }
  };

  const openItem = (item: DotsActivityItem): void => {
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    setError("");
    setOpen(false);
    void openDotsActivityItem(item, controller.signal).catch(reason => {
      if (!controller.signal.aborted) {
        setError(String(reason));
        setOpen(true);
      }
    });
  };

  const renderRow = (item: DotsActivityItem): React.JSX.Element => {
    const accent = dotsTaskAccentIndex(item.id);
    const label = STATE_LABELS[item.state] ?? item.state;
    const summary = summaryText(item);
    const anchor = findAnchor(item);
    return <div key={item.id} className="dots-active-task" data-accent={accent} data-state={item.state} data-operation-id={item.id}>
      <span className="dots-active-dot" aria-hidden="true" />
      <button type="button" className="dots-active-main" onClick={() => openItem(item)} title={summary || item.title}>
        <span className="dots-active-headline">
          <span className="dots-active-title">{item.space ? `${item.space} / ` : ""}{item.title}</span>
          <span className={`dots-active-state is-${item.state}`}>{label}</span>
        </span>
        {summary && <span className="dots-active-summary">{summary}</span>}
      </button>
      <span className="dots-active-actions">
        {anchor && <button type="button" className="dots-active-action" onClick={() => locate(anchor)}>定位小结</button>}
        <button type="button" className="dots-active-action" aria-label={`打开：${item.title}`} onClick={() => openItem(item)}>打开 ↗</button>
        <button type="button" className="dots-active-clear" disabled={dismissing === item.id}
          aria-label={`清理：${item.title}`} title="从列表清理（不删除任务）" onClick={() => void dismissItem(item)}>
          <IconX size={12} />
        </button>
      </span>
    </div>;
  };

  return <div className="dots-active-dock" ref={dockRef}>
    <button
      type="button"
      className="dots-active-trigger"
      aria-label={triggerLabel}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={`${triggerLabel}（点击查看）`}
      onClick={() => setOpen(value => !value)}
    >
      <span className="dots-active-trigger-dots" aria-hidden="true">
        {triggerDots.map((accent, index) => (
          <span key={index} className="dots-active-trigger-dot" data-accent={accent} />
        ))}
      </span>
    </button>
    {open && <div className="dots-active-popover" role="dialog" aria-label="进行中的 Dots 任务">
      <div className="dots-active-head">
        <span>{triggerLabel}</span>
        <span className="dots-active-head-actions">
          {hiddenCount > 0 && <button type="button" className="dots-active-action" onClick={() => setShowAll(true)}>还有 {hiddenCount} 项 · 展开</button>}
          {showAll && active.length > MAX_VISIBLE && <button type="button" className="dots-active-action" onClick={() => setShowAll(false)}>收起</button>}
          <button type="button" className="dots-active-action" disabled={clearing}
            title="把进行中的任务从列表清理；有新活动时会重新出现"
            onClick={() => void clearActive()}>{clearing ? "清理中…" : "清理"}</button>
          <button type="button" className="dots-active-action" onClick={() => {
            setOpen(false);
            document.querySelector<HTMLButtonElement>(".dots-activity-entry")?.click();
          }}>全部任务</button>
        </span>
      </div>
      <div className="dots-active-list">{shown.map(renderRow)}</div>
      {error && <span className="dots-active-error" role="alert">{error}</span>}
    </div>}
  </div>;
}
