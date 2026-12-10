import { useEffect, useId, useRef, useState } from "react";
import { DOTS_TASK_ID, dotsActivityCounts, dotsActivityDismissible, type DotsActivityItem } from "@shared/dots";
import {
  IconAlert,
  IconArrowUpRight,
  IconCheck,
  IconChevronRight,
  IconCircle,
  IconCircleCheck,
  IconCirclePause,
  IconClock,
  IconConversation,
  IconDiagnostics,
  IconLink,
  IconListTodo,
  IconStop,
  IconX,
} from "@/components/common/icons";
import { refreshDotsActivity, useDotsActivity } from "@/lib/dotsActivityFeed";
import { openDotsActivityTarget } from "@/lib/taskBoardVisits";
import { useBlockNativeSurfaces } from "@/hooks/useBlockNativeSurfaces";
import "./DotsActivity.css";

const INITIAL_LIMIT = 8;
const MORE_LIMIT = 20;
const states = {
  waiting: "等待你回复", running: "运行中", dependency: "等待依赖", blocked: "遇到阻碍", failed: "执行失败",
  paused: "已暂停", stopped: "已停止", delivered: "已交付", undelivered: "尚未交付", superseded: "已改向",
  completed: "已完成", planned: "待开始",
};
const stateIcons = {
  waiting: IconConversation,
  running: IconDiagnostics,
  dependency: IconLink,
  blocked: IconAlert,
  failed: IconX,
  paused: IconCirclePause,
  stopped: IconStop,
  delivered: IconCircleCheck,
  undelivered: IconClock,
  superseded: IconArrowUpRight,
  completed: IconCheck,
  planned: IconCircle,
};
const priority = Object.keys(states) as DotsActivityItem["state"][];
/** 已交付与已完成都是终态：同级，按最近活动时间区分前后。 */
const rank = new Map(priority.map((state, index) =>
  [state, state === "completed" ? priority.indexOf("delivered") : index]));
const phases = { queued: "排队中", working: "执行中", following: "等待 Dots 跟进" };
const presentationLabels = { details: "任务详情", streaming: "流式", summary: "总结" };
const date = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const badgeText = (value: number): string => (value > 99 ? "99+" : String(value));

function openActivityItem(item: DotsActivityItem, signal: AbortSignal): Promise<void> {
  if (item.state === "waiting") {
    const { taskId, messageId, interactionId } = item.target;
    return openDotsActivityTarget(taskId, { messageId, interactionId }, signal);
  }
  if (item.state === "delivered") return openDotsActivityTarget(DOTS_TASK_ID, { messageId: item.deliveryKey }, signal);
  return openDotsActivityTarget(item.taskId, undefined, signal);
}

export function DotsAllTasks() {
  const { items, loading, error } = useDotsActivity();
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const navigation = useRef<AbortController | null>(null);
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState<number | undefined>(INITIAL_LIMIT);
  const [actionError, setActionError] = useState("");
  const [clearing, setClearing] = useState(false);
  const [dismissing, setDismissing] = useState<string | null>(null);
  useBlockNativeSurfaces(open);
  useEffect(() => () => navigation.current?.abort(), []);
  const waiting = items.filter(item => item.state === "waiting").length;
  const counts = dotsActivityCounts(items);
  const label = waiting ? `所有任务，${waiting} 项等待回复` : "所有任务";
  const shown = open ? items.toSorted((a, b) => (rank.get(a.state) ?? 0) - (rank.get(b.state) ?? 0)).slice(0, limit) : [];

  const visit = async (item: DotsActivityItem) => {
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    setActionError("");
    try {
      await openActivityItem(item, controller.signal);
      if (!controller.signal.aborted && popover.current?.matches(":popover-open")) popover.current.hidePopover();
    } catch (error) {
      if (!controller.signal.aborted) setActionError(String(error));
    }
  };

  /** 收起已完成：只写「看过」标记，任务、交付和原对话都不动。 */
  const clearCompleted = async (): Promise<void> => {
    // 老版本预加载没有这个通道：说清楚要重启，而不是假装清空了。
    if (typeof window.api?.dots?.clearCompleted !== "function") {
      setActionError("当前运行的版本还没有清空能力，重启应用后可用。");
      return;
    }
    setClearing(true);
    setActionError("");
    try {
      const cleared = await window.api.dots.clearCompleted();
      refreshDotsActivity();
      if (!cleared) setActionError("没有可收起的已完成任务。");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setClearing(false);
    }
  };

  /** 单独收起一条：只对已有最终结果的条目开放，进行中的不给藏。 */
  const dismissItem = async (item: DotsActivityItem): Promise<void> => {
    if (typeof window.api?.dots?.dismissActivity !== "function") {
      setActionError("当前运行的版本还没有收起能力，重启应用后可用。");
      return;
    }
    setDismissing(item.id);
    setActionError("");
    try {
      if (!(await window.api.dots.dismissActivity(item.id))) setActionError("这条任务现在不能收起。");
      refreshDotsActivity();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setDismissing(null);
    }
  };

  return <>
    <button type="button" className="dots-activity-entry" aria-label={label} title={label}
      popoverTarget={id} aria-expanded={open}>
      <IconListTodo size={18} />
      {(counts.active > 0 || counts.completed > 0) && <span className="dots-activity-badges" aria-hidden="true">
        {counts.active > 0 && <span className="dots-activity-badge is-active" title={`${counts.active} 项进行中`}>{badgeText(counts.active)}</span>}
        {counts.completed > 0 && <span className="dots-activity-badge is-done" title={`${counts.completed} 项已完成`}>{badgeText(counts.completed)}</span>}
      </span>}
    </button>
    <div id={id} ref={popover} className="dots-all-tasks" popover="auto" role="region" aria-labelledby={`${id}-title`}
      onToggle={event => {
        const next = event.newState === "open";
        setOpen(next);
        if (next) { setActionError(""); refreshDotsActivity(); }
        else { navigation.current?.abort(); setLimit(INITIAL_LIMIT); }
      }}>
      <header>
        <h2 id={`${id}-title`}>所有任务</h2>
        <span>{items.length} 项</span>
        {items.length > 0 && <span className="dots-all-tasks-counts" role="group" aria-label="任务进度角标">
          <span className="dots-all-tasks-count is-active" title="还在办的任务">{counts.active} 进行中</span>
          <span className="dots-all-tasks-count is-done" title="已交付或已完成">{counts.completed} 已完成</span>
          {counts.other > 0 && <span className="dots-all-tasks-count is-other"
            title="失败、已停止或已改向">{counts.other} 其他</span>}
        </span>}
        {counts.completed > 0 && <button type="button" className="dots-all-tasks-clear" disabled={clearing}
          title="把已交付和已完成的条目从列表收起；任务本身不会删除"
          onClick={() => void clearCompleted()}>{clearing ? "清空中…" : "清空已完成"}</button>}
      </header>
      {error && <p role="alert">任务加载失败。<button type="button" onClick={refreshDotsActivity}>重试</button></p>}
      {actionError && <p role="alert">{actionError}</p>}
      {!error && items.length === 0 && <p role="status">{loading ? "正在读取任务…" : "还没有交给 Dots 的任务"}</p>}
      {!error && !loading && items.length === 0 && <p className="dots-all-tasks-hint">在任务顶部点 Dots 图标，或直接跟 Dots 说「追踪这个任务」。</p>}
      {shown.length > 0 && <ul ref={list} aria-label="所有任务">
        {shown.map(item => {
          const state = item.state === "running" ? phases[item.phase] : states[item.state];
          const lastActivity = item.state === "running" ? item.lastActivityAt ?? item.updatedAt : item.updatedAt;
          const action = item.state === "waiting" ? "去回复" : item.state === "delivered" ? "查看交付" : "打开任务";
          const StateIcon = stateIcons[item.state];
          const presentation = item.presentation;
          const displayState = item.state === "running" && presentation ? presentationLabels[presentation.phase] : state;
          return <li key={item.id} data-state={item.state} data-operation-id={item.id} data-task-id={item.taskId} data-phase={presentation?.phase}>
            {/* 行容器自己负责横向排布：待办收件箱复用 .dots-all-tasks 外壳，不能靠 li 的 display 撑开。 */}
            <div className="dots-all-tasks-line">
              <button type="button" className="dots-all-tasks-row" aria-label={`${item.title}，${displayState}，${action}`} onClick={() => void visit(item)}>
                <span className="dots-task-state-icon" aria-hidden="true"><StateIcon size={15} /></span>
                <span className="dots-all-tasks-detail">
                  <span className="dots-all-tasks-heading"><strong>{item.title}</strong><span className="dots-all-tasks-state">{displayState}</span></span>
                  <small>{item.space}{item.state === "delivered" && item.fileCount > 0 ? ` · ${item.fileCount} 个文件` : ""}
                    <time dateTime={new Date(lastActivity).toISOString()}>{date.format(lastActivity)}</time>
                  </small>
                  {(presentation?.text ?? item.summary) && <span className="dots-all-tasks-summary">
                    {presentation?.text ?? item.summary}
                    {presentation?.phase === "streaming" && presentation.active && <span className="dots-output-cursor" aria-hidden="true" />}
                  </span>}
                </span>
                <IconChevronRight size={14} aria-hidden="true" />
              </button>
              {dotsActivityDismissible(item.state) && <button type="button" className="dots-all-tasks-dismiss"
                disabled={dismissing === item.id} aria-label={`收起：${item.title}`} title="从列表收起，不删除任务"
                onClick={() => void dismissItem(item)}><IconX size={12} /></button>}
            </div>
          </li>;
        })}
      </ul>}
      {items.length > INITIAL_LIMIT && <footer>
        <span aria-live="polite">已显示 {shown.length} / {items.length} 项</span>
        {limit !== INITIAL_LIMIT && <button type="button" onClick={() => { list.current?.scrollTo(0, 0); setLimit(INITIAL_LIMIT); }}>收起</button>}
        {limit !== undefined && shown.length < items.length && <button type="button" className="dots-all-tasks-more"
          onClick={() => setLimit(limit === INITIAL_LIMIT ? MORE_LIMIT : undefined)}>
          {limit === INITIAL_LIMIT ? `查看更多（${Math.min(MORE_LIMIT, items.length)} 项）` : `展开全部（${items.length} 项）`}
        </button>}
      </footer>}
    </div>
  </>;
}
