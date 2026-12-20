import { useMemo, useRef, useState } from "react";
import type { DotsActivityItem } from "@shared/dots";
import type { ChatMessage } from "@/types";
import { useDotsActivity } from "@/lib/dotsActivityFeed";
import { openDotsActivityItem } from "@/lib/dotsActivityNavigation";
import { dotsTaskAccentIndex } from "@/lib/dotsDeliveryGrouping";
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

/** 底部多任务并发追踪条：挂在 Dots composer 上方，一眼看清谁在跑、谁在等回复。 */
export function DotsActiveTasksBar({ rows }: Props): React.JSX.Element | null {
  const { items } = useDotsActivity();
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState("");
  const navigation = useRef<AbortController | null>(null);
  const active = useMemo(() => items
    .filter(item => ACTIVE_STATES.has(item.state))
    .toSorted((left, right) => {
      const priority = (PRIORITY[left.state] ?? 9) - (PRIORITY[right.state] ?? 9);
      return priority !== 0 ? priority : activityTime(right) - activityTime(left);
    }), [items]);

  if (!active.length) return null;

  const waiting = active.filter(item => item.state === "waiting").length;
  const shown = showAll ? active : active.slice(0, MAX_VISIBLE);
  const hiddenCount = active.length - shown.length;

  const findAnchor = (item: DotsActivityItem) =>
    rows.findLast(row => row.message.dotsDelivery?.operationId === item.id)
    ?? rows.findLast(row => row.message.dotsDelivery?.taskId === item.taskId);

  const locate = (anchor: { message: ChatMessage } | undefined): void => {
    if (!anchor) return;
    const node = document.getElementById(`msg-${anchor.message.id}`);
    if (!node) return;
    node.scrollIntoView({ behavior: "smooth", block: "start" });
    node.classList.add("dots-row-locate-highlight");
    window.setTimeout(() => node.classList.remove("dots-row-locate-highlight"), 1200);
  };

  const open = (item: DotsActivityItem): void => {
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    setError("");
    void openDotsActivityItem(item, controller.signal).catch(reason => {
      if (!controller.signal.aborted) setError(String(reason));
    });
  };

  const renderRow = (item: DotsActivityItem): React.JSX.Element => {
    const accent = dotsTaskAccentIndex(item.id);
    const label = STATE_LABELS[item.state] ?? item.state;
    const summary = summaryText(item);
    const anchor = findAnchor(item);
    return <div key={item.id} className="dots-active-task" data-accent={accent} data-state={item.state} data-operation-id={item.id}>
      <span className="dots-active-dot" aria-hidden="true" />
      <button type="button" className="dots-active-main" onClick={() => open(item)} title={summary || item.title}>
        <span className="dots-active-title">{item.space ? `${item.space} / ` : ""}{item.title}</span>
        <span className={`dots-active-state is-${item.state}`}>{label}</span>
        {summary && <span className="dots-active-summary">{summary}</span>}
      </button>
      {anchor && <button type="button" className="dots-active-action" onClick={() => locate(anchor)}>定位小结</button>}
      <button type="button" className="dots-active-action" aria-label={`打开：${item.title}`} onClick={() => open(item)}>打开 ↗</button>
    </div>;
  };

  if (active.length === 1) {
    return <div className="dots-active-bar is-single" role="region" aria-label="进行中的 Dots 任务">
      {renderRow(active[0]!)}
      {error && <span className="dots-active-error" role="alert">{error}</span>}
    </div>;
  }

  if (collapsed) {
    return <div className="dots-active-bar is-collapsed" role="region" aria-label="进行中的 Dots 任务">
      <button type="button" className="dots-active-collapsed" onClick={() => setCollapsed(false)}>
        <span className="dots-active-dots" aria-hidden="true">
          {active.slice(0, 4).map(item => <span key={item.id} className="dots-active-dot" data-accent={dotsTaskAccentIndex(item.id)} />)}
        </span>
        {active.length} 项进行中{waiting ? ` · ${waiting} 项待回复` : ""} ▸
      </button>
    </div>;
  }

  return <div className="dots-active-bar" role="region" aria-label="进行中的 Dots 任务">
    <div className="dots-active-head">
      <span>{active.length} 项进行中{waiting ? ` · ${waiting} 项待回复` : ""}</span>
      <span className="dots-active-head-actions">
        {hiddenCount > 0 && <button type="button" className="dots-active-action" onClick={() => setShowAll(true)}>还有 {hiddenCount} 项 · 展开</button>}
        {showAll && active.length > MAX_VISIBLE && <button type="button" className="dots-active-action" onClick={() => setShowAll(false)}>收起</button>}
        <button type="button" className="dots-active-action" onClick={() => {
          document.querySelector<HTMLButtonElement>(".dots-activity-entry")?.click();
        }}>全部任务</button>
        <button type="button" className="dots-active-action" onClick={() => setCollapsed(true)}>折叠</button>
      </span>
    </div>
    <div className="dots-active-list">{shown.map(renderRow)}</div>
    {error && <span className="dots-active-error" role="alert">{error}</span>}
  </div>;
}
