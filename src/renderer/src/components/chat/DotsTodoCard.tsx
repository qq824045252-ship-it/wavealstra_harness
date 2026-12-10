import { useCallback, useState } from "react";
import { defaultSnoozeUntil, formatDue, isDuePast } from "@/lib/dotsTodoPresentation";
import { TODO_SOURCE_LABELS } from "@/lib/dotsTodoPresentation";
import { useAppStore } from "@/store/appStore";
import type { DotsTodoRef } from "../../../../shared/todo-domain";
import { OPEN_TODO_INBOX_EVENT } from "./DotsTodoInbox";
import "./DotsTodoCard.css";

type CardState = "idle" | "busy" | "read" | "snoozed" | "stale";

/**
 * 跟催消息上的待办卡片。
 *
 * 消息是历史：卡片不改写气泡，只给四个动作入口。
 * 动作落在 Core 的同一套命令上，所以页面与这里的结果永远一致；
 * 条目已被处理时返回 missing，卡片显示「已经处理过了」并禁用，而不是报错。
 */
export default function DotsTodoCard({ todo }: { todo: DotsTodoRef }): React.JSX.Element {
  const [state, setState] = useState<CardState>("idle");
  const [note, setNote] = useState("");
  const openDots = useAppStore((s) => s.openDots);
  const fillComposer = useAppStore((s) => s.fillComposer);
  const client = window.api?.dotsTodo;
  const busy = state === "busy";
  const settled = state === "read" || state === "snoozed" || state === "stale";

  const act = useCallback(async (run: () => Promise<string>, ok: CardState, okText: string, staleText: string) => {
    setState("busy");
    try {
      const result = await run();
      if (result === "missing" || result === "skipped") {
        setState("stale");
        setNote(staleText);
        return;
      }
      setState(ok);
      setNote(okText);
    } catch (cause) {
      setState("idle");
      setNote(cause instanceof Error ? cause.message : "操作失败");
    }
  }, []);

  const markRead = (): void => {
    if (!client) return;
    void act(() => client.markRead(todo.id), "read", "已读，这条不会再提醒", "这条已经处理过了");
  };
  const snooze = (): void => {
    if (!client) return;
    void act(() => client.snooze(todo.id, defaultSnoozeUntil()), "snoozed", "明天 09:00 再出现", "这条已经处理过了");
  };
  const handOff = (): void => {
    void openDots({ showLatest: true }).then(() => {
      fillComposer(`把这条待办交办出去：\n\n${todo.title}`);
      setState("stale");
      setNote("已把待办填进 Dots 输入框，确认后发出");
    }).catch(() => setNote("打开 Dots 失败"));
  };

  const overdue = todo.dueAt != null && isDuePast(todo.dueAt);

  return (
    <div className={`dots-todo-card${settled ? " is-settled" : ""}`} data-source={todo.sourceKind} data-state={state}
      data-overdue={overdue ? "true" : undefined}>
      <div className="dots-todo-card-head">
        <span className="dots-todo-card-kind">{TODO_SOURCE_LABELS[todo.sourceKind]}</span>
        <span className="dots-todo-card-title">{todo.title}</span>
        {overdue && <span className="dots-todo-card-flag">逾期</span>}
      </div>
      {todo.dueAt != null && <p className="dots-todo-card-meta">{formatDue(todo.dueAt)}</p>}
      <div className="dots-todo-card-actions">
        <button type="button" onClick={markRead} disabled={busy || settled}
          aria-label={`标记已读：${todo.title}`}>已读</button>
        <button type="button" onClick={snooze} disabled={busy || settled}
          aria-label={`明天再说：${todo.title}`}>稍后</button>
        <button type="button" onClick={handOff} disabled={busy || settled}
          aria-label={`交给 Dots：${todo.title}`}>转任务</button>
        <button type="button" onClick={() => window.dispatchEvent(new Event(OPEN_TODO_INBOX_EVENT))}
          aria-label="展开 Dots 头部的待办收件箱">打开待办</button>
      </div>
      {note && <p className="dots-todo-card-note" role="status">{note}</p>}
    </div>
  );
}
