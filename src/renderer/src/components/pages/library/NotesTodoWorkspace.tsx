import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DOTS_TODO_LIST_LIMIT,
  dotsTodoExcerpt,
  dotsTodoSourceLabels,
  noteIdFromTodoSourceRef,
  type DotsTodoDto,
} from "@shared/todo-domain";
import { defaultSnoozeUntil, formatDue, formatTodoTime, isOpen, todoOriginLabel } from "@/lib/dotsTodoPresentation";
import { dateInputToMs, msToDateInput } from "@/lib/projectPlanSchedule";
import { IconCheck, IconClock, IconListTodo, IconSearch, IconX } from "@/components/common/icons";
import LightweightSelect from "@/components/common/LightweightSelect";
import "./NotesTodoWorkspace.css";

type Filter = "all" | "open" | "overdue" | "done";
type Sort = "recent" | "due";

const FILTERS: ReadonlyArray<{ id: Filter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "open", label: "未完成" },
  { id: "overdue", label: "逾期" },
  { id: "done", label: "已完成" },
];
const END_OF_DAY = 86_400_000 - 60_000;

function matches(todo: DotsTodoDto, filter: Filter, now: number): boolean {
  if (filter === "open") return isOpen(todo);
  if (filter === "done") return !isOpen(todo);
  if (filter === "overdue") return isOpen(todo) && todo.dueAt != null && todo.dueAt < now;
  return true;
}

/**
 * 笔记模块的「待办」视图：左列是可检索的待办清单，右侧是选中待办的正文与动作。
 *
 * 数据仍只有一份（dots_todos）；这里负责检索、状态流转和回链跳转，
 * 不复制存储，也不接管 Dots 的提醒与跟催。
 */
export default function NotesTodoWorkspace({ onOpenNote, onNotice }: {
  onOpenNote: (itemId: string) => void;
  onNotice?: (message: string) => void;
}): React.JSX.Element {
  const client = window.api?.dotsTodo;
  const [items, setItems] = useState<DotsTodoDto[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("open");
  const [sort, setSort] = useState<Sort>("recent");
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [newTitle, setNewTitle] = useState("");
  const [newDue, setNewDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftDue, setDraftDue] = useState("");

  const load = useCallback(async () => {
    if (!client) return;
    try {
      setItems(await client.list({ limit: DOTS_TODO_LIST_LIMIT }));
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "待办加载失败");
    }
  }, [client]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => (client ? client.onChanged(() => { void load(); }) : undefined), [client, load]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const selected = useMemo(() => items?.find(item => item.id === selectedId) ?? null, [items, selectedId]);
  useEffect(() => {
    if (!selected) return;
    setDraftTitle(selected.title);
    setDraftDue(selected.dueAt == null ? "" : msToDateInput(selected.dueAt));
  }, [selected?.id, selected?.updatedAt, selected]);

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    return (items ?? []).filter(todo => {
      if (!matches(todo, filter, now)) return false;
      if (!term) return true;
      const hay = `${todo.title} ${todo.body ?? ""} ${todoOriginLabel(todo)} ${dotsTodoSourceLabels[todo.sourceKind]}`.toLowerCase();
      return hay.includes(term);
    }).sort((a, b) => {
      if (filter === "done") return (b.doneAt ?? b.updatedAt) - (a.doneAt ?? a.updatedAt);
      if (sort === "due") {
        const aDue = a.dueAt ?? Number.MAX_SAFE_INTEGER;
        const bDue = b.dueAt ?? Number.MAX_SAFE_INTEGER;
        if (aDue !== bDue) return aDue - bDue;
      }
      return b.updatedAt - a.updatedAt;
    });
  }, [filter, items, now, query, sort]);

  const counts = useMemo(() => {
    const open = (items ?? []).filter(isOpen);
    return {
      open: open.length,
      done: (items ?? []).length - open.length,
      overdue: open.filter(todo => todo.dueAt != null && todo.dueAt < now).length,
    };
  }, [items, now]);

  const add = useCallback(async () => {
    const text = newTitle.trim();
    if (!client || !text || busy) return;
    setBusy(true);
    setError("");
    try {
      const day = dateInputToMs(newDue);
      await client.create({ title: text.slice(0, 200), ...(day === undefined ? {} : { dueAt: day + END_OF_DAY }) });
      setNewTitle("");
      setNewDue("");
      onNotice?.("已记下一条待办");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "记待办失败");
    } finally {
      setBusy(false);
    }
  }, [busy, client, load, newDue, newTitle, onNotice]);

  const run = useCallback(async (action: () => Promise<string>, ok?: string) => {
    setBusy(true);
    setError("");
    try {
      const result = await action();
      if (result === "missing") setError("这条已经不存在了");
      else if (result === "stale") setError("这条刚被改过，已刷新");
      else if (ok) onNotice?.(ok);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }, [load, onNotice]);

  const save = useCallback(async () => {
    if (!selected || !client) return;
    const title = draftTitle.trim().slice(0, 200);
    if (!title) { setError("标题不能为空"); return; }
    const day = dateInputToMs(draftDue);
    const clearDueAt = selected.dueAt != null && day === undefined;
    await run(() => client.update({
      id: selected.id, title,
      ...(day === undefined ? {} : { dueAt: day + END_OF_DAY }),
      ...(clearDueAt ? { clearDueAt: true } : {}),
      expectedUpdatedAt: selected.updatedAt,
    }), "已保存");
  }, [client, draftDue, draftTitle, run, selected]);

  const linkedNoteId = selected ? noteIdFromTodoSourceRef(selected.sourceRef) : undefined;
  const dirty = Boolean(selected) && (draftTitle !== selected!.title
    || draftDue !== (selected!.dueAt == null ? "" : msToDateInput(selected!.dueAt)));

  return <div className="notes-todo-workspace">
    <section className="notes-todo-list-pane" aria-label="待办列表">
      <label className="notes-todo-search"><IconSearch size={14} aria-hidden="true" />
        <input value={query} placeholder="搜索待办、正文或来源" aria-label="搜索待办"
          onInput={(event) => setQuery(event.currentTarget.value)} />
        {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}>×</button>}
      </label>
      <div className="notes-todo-filters" role="group" aria-label="按状态筛选">
        {FILTERS.map(entry => <button key={entry.id} type="button" aria-pressed={filter === entry.id}
          onClick={() => setFilter(entry.id)}>{entry.label}{entry.id === "open" && counts.open > 0 ? ` ${counts.open}` : ""}</button>)}
      </div>
      <form className="notes-todo-quick" onSubmit={(event) => { event.preventDefault(); void add(); }}>
        <input value={newTitle} maxLength={200} placeholder="记一条待办，回车保存" aria-label="新待办"
          onInput={(event) => setNewTitle(event.currentTarget.value)} />
        <input type="date" value={newDue} aria-label="截止日期" title="截止日期（可不填）"
          onInput={(event) => setNewDue(event.currentTarget.value)} />
        <button type="submit" disabled={busy || !newTitle.trim()}>添加</button>
      </form>
      {error && <p className="notes-todo-alert" role="alert">{error}<button type="button" onClick={() => { setError(""); void load(); }}>重试</button></p>}
      {items === null && !error && <p className="notes-todo-hint" role="status">正在读取待办…</p>}
      {items !== null && visible.length === 0 && <p className="notes-todo-hint" role="status">
        {query.trim() ? "没有匹配的待办。" : filter === "done" ? "还没有已完成的待办。" : "这里还没有待办。"}</p>}
      <header className="notes-todo-list-head">
        <strong>{FILTERS.find(entry => entry.id === filter)?.label}</strong>
        <span>{visible.length} 条</span>
        <LightweightSelect ariaLabel="待办排序" title="待办排序" value={sort}
          onChange={(next) => setSort(next as Sort)}
          options={[{ value: "recent", label: "最近活动" }, { value: "due", label: "截止优先" }]} />
      </header>
      <ul className="notes-todo-rows" aria-label="待办">
        {visible.map(todo => {
          const overdue = isOpen(todo) && todo.dueAt != null && todo.dueAt < now;
          const linked = noteIdFromTodoSourceRef(todo.sourceRef);
          const dueText = formatDue(todo.dueAt, now);
          // 左列只有标题时得先点开才知道这条是什么：补一行摘要，右侧仍是完整正文。
          const excerpt = dotsTodoExcerpt(todo, 80);
          return <li key={todo.id} data-selected={todo.id === selectedId} data-overdue={overdue ? "true" : undefined}>
            <button type="button" className="notes-todo-row" onClick={() => setSelectedId(todo.id)}>
              <span className={`notes-todo-dot${isOpen(todo) ? "" : " is-done"}`} aria-hidden="true" />
              <span className="notes-todo-row-text">
                <strong>{todo.title}</strong>
                {excerpt && <span className="notes-todo-row-excerpt">{excerpt}</span>}
                <small>{dotsTodoSourceLabels[todo.sourceKind]}{linked ? " · 笔记" : ""}{dueText ? ` · ${dueText}` : ""}
                  {" · "}{formatTodoTime(todo.doneAt ?? todo.createdAt, now)}</small>
              </span>
            </button>
          </li>;
        })}
      </ul>
    </section>
    <section className="notes-todo-detail-pane" aria-label="待办详情">
      {!selected && <div className="notes-todo-detail-empty">
        <IconListTodo size={26} aria-hidden="true" />
        <p>选择左侧一条待办，查看正文和处理。</p>
        <small>未完成 {counts.open} 条{counts.overdue > 0 ? ` · 逾期 ${counts.overdue} 条` : ""} · 已完成 {counts.done} 条</small>
      </div>}
      {selected && <>
        <header className="notes-todo-detail-head">
          <input className="notes-todo-detail-title" value={draftTitle} aria-label="待办标题" maxLength={200}
            onInput={(event) => setDraftTitle(event.currentTarget.value)} />
          <span className="notes-todo-detail-state" data-done={!isOpen(selected)}>{isOpen(selected) ? "未完成" : "已完成"}</span>
        </header>
        <div className="notes-todo-detail-meta">
          <span>{dotsTodoSourceLabels[selected.sourceKind]}</span>
          <span>创建 {formatTodoTime(selected.createdAt, now)}</span>
          {selected.doneAt != null && <span>完成 {formatTodoTime(selected.doneAt, now)}</span>}
          <label className="notes-todo-detail-due">截止
            <input type="date" value={draftDue} aria-label="截止日期" onInput={(event) => setDraftDue(event.currentTarget.value)} />
          </label>
        </div>
        <div className="notes-todo-detail-actions">
          <button type="button" className="is-primary" disabled={busy || !dirty} onClick={() => void save()}>保存修改</button>
          {isOpen(selected)
            ? <>
              <button type="button" disabled={busy} onClick={() => void run(() => client!.setStatus(selected.id, "done", selected.updatedAt), "已标记完成")}>
                <IconCheck size={13} />完成</button>
              <button type="button" disabled={busy} onClick={() => void run(() => client!.snooze(selected.id, defaultSnoozeUntil()), "明天 09:00 再提醒")}>
                <IconClock size={13} />明天再说</button>
              {selected.readAt == null && <button type="button" disabled={busy}
                onClick={() => void run(() => client!.markRead(selected.id), "已读，不再跟催")}><IconX size={13} />标记已读</button>}
            </>
            : <button type="button" disabled={busy} onClick={() => void run(() => client!.setStatus(selected.id, "inbox", selected.updatedAt), "已恢复为未完成")}>
              <IconCheck size={13} />恢复为未完成</button>}
          {linkedNoteId && <button type="button" onClick={() => onOpenNote(linkedNoteId)}>打开关联笔记</button>}
        </div>
        {selected.body
          ? <article className="notes-todo-body">{selected.body}</article>
          : <p className="notes-todo-hint">这条待办没有正文。</p>}
      </>}
    </section>
  </div>;
}
