import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  DOTS_TODO_LIST_LIMIT,
  dotsTodoBodyText,
  dotsTodoExcerpt,
  formatDotsTodoTitle,
  type DotsTodoCounts,
  type DotsTodoDto,
  type DotsTodoFollowUpMode,
  type DotsTodoSettings,
} from "../../../../shared/todo-domain";
import { IconCheck, IconClock, IconMail, IconX } from "@/components/common/icons";
import { defaultSnoozeUntil, formatTodoTime, isOpen, todoOriginLabel, todoTimeLine } from "@/lib/dotsTodoPresentation";
import { useBlockNativeSurfaces } from "@/hooks/useBlockNativeSurfaces";
import { DOTS_TASK_ID } from "../../../../shared/dots";
import { useAppStore } from "@/store/appStore";
import { resolveTodoJumpTarget } from "@/lib/wave1Navigation";
import { Mailbox, useMailboxDelivery } from "./MailboxArt";
import "./DotsActivity.css";
import "./DotsTodoInbox.css";

const INITIAL_LIMIT = 8;
/** 列表里一行摘要最多这么多字：够看清「这条说什么」，又不把下一行顶走。 */
const EXCERPT_MAX = 140;
/** 面板可能一直开着；到期整行变红要自己走时钟，不能等下一次加载。 */
const OVERDUE_TICK_MS = 30_000;
const EMPTY_COUNTS: DotsTodoCounts = { open: 0, unread: 0, overdue: 0, archived: 0 };
const FOLLOW_LABEL: Record<DotsTodoFollowUpMode, string> = { off: "不补提醒", once: "跟进一次", daily: "每天跟进" };
/** DotsTodoCard 的「打开待办」把面板拉起来：跨组件只用事件，不共享 store。 */
export const OPEN_TODO_INBOX_EVENT = "dots-todo-inbox:open";

/**
 * Dots 聊天头部的待办收件箱，「所有任务」旁边。
 *
 * 待办本来就该长在 Dots 里：错过提醒后 Dots 说了一句，用户不换页面就能处理。
 * 这里也是邮箱本体——新内容到达时信封落进投递口，和最初要的样子一致。
 */
export function DotsTodoInbox() {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const { artRef, deliver } = useMailboxDelivery();
  const known = useRef<Set<string>>(new Set());
  const seeded = useRef(false);

  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<DotsTodoDto[] | null>(null);
  const [counts, setCounts] = useState<DotsTodoCounts>(EMPTY_COUNTS);
  const [settings, setSettings] = useState<DotsTodoSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [limit, setLimit] = useState(INITIAL_LIMIT);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [note, setNote] = useState("");
  const [now, setNow] = useState(() => Date.now());
  /** 展开正文的行；按 id 记录，切视图时清空，避免带着上一屏的 id。 */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  /** 收件箱只列未完成；点掉之后要有地方回看，所以给已完成一个同层视图。 */
  const [scope, setScope] = useState<"open" | "done">("open");
  const setActiveTask = useAppStore((state) => state.setActiveTask);
  useBlockNativeSurfaces(open);

  const client = window.api?.dotsTodo;

  const load = useCallback(async (animate = true) => {
    if (!client) return;
    try {
      const [rows, next] = await Promise.all([
        client.list({ statuses: scope === "done" ? ["done", "archived"] : ["inbox", "doing"], limit: DOTS_TODO_LIST_LIMIT }),
        client.count(),
      ]);
      const arrived = rows.filter((todo) => !known.current.has(todo.id) && isOpen(todo));
      for (const todo of rows) known.current.add(todo.id);
      setItems(rows);
      setCounts(next);
      setError("");
      if (!seeded.current) { seeded.current = true; return; }
      if (!animate || arrived.length === 0) return;
      setFresh(new Set(arrived.map((todo) => todo.id)));
      await deliver();
      window.setTimeout(() => setFresh(new Set()), 1200);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "待办加载失败");
    }
  }, [client, deliver, scope]);

  useEffect(() => { void load(false); }, [load]);
  useEffect(() => { setExpanded(new Set()); }, [scope]);
  useEffect(() => (client ? client.onChanged(() => { void load(); }) : undefined), [client, load]);
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), OVERDUE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [open]);
  useEffect(() => {
    const show = (): void => {
      // 某些环境（DOM 测试）没有 popover API；面板内容仍然渲染。
      popover.current?.showPopover?.();
      void client?.readSettings().then(setSettings).catch(() => undefined);
    };
    window.addEventListener(OPEN_TODO_INBOX_EVENT, show);
    return () => window.removeEventListener(OPEN_TODO_INBOX_EVENT, show);
  }, [client]);

  const act = useCallback(async (todo: DotsTodoDto, run: () => Promise<string>) => {
    setBusy(todo.id);
    try {
      const result = await run();
      if (result === "missing" || result === "skipped") setError("这条已经处理过了");
      else if (result === "stale") setError("这条刚被改过，已刷新");
      await load(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败");
    } finally {
      setBusy(null);
    }
  }, [load]);

  const saveSettings = useCallback(async (next: Partial<DotsTodoSettings>) => {
    if (!client) return;
    try {
      setSettings(await client.writeSettings(next));
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存提醒节奏失败");
    }
  }, [client]);

  const rows = (items ?? []).slice(0, limit);
  const total = items?.length ?? 0;

  /**
   * 点标题直达原对话（#Dots 收件箱直达）。
   *
   * 三条路径：待办来自普通任务就直接切该任务；来自 Dots 主动推送就带着 messageId
   * 切回 Dots 并用既有通知锚点滚到那条消息；都对不上就温和提示，不装作跳成功。
   */
  const openTodo = useCallback((todo: DotsTodoDto) => {
    const target = resolveTodoJumpTarget(todo);
    if (target.kind === "message") {
      popover.current?.hidePopover?.();
      setOpen(false);
      setNote("");
      setActiveTask(DOTS_TASK_ID, { messageId: target.messageId });
      return;
    }
    if (target.kind === "task") {
      popover.current?.hidePopover?.();
      setOpen(false);
      setNote("");
      setActiveTask(target.taskId);
      return;
    }
    // 跳不出去就别收面板：提示就在面板里，关掉就看不到了。
    setNote("原对话已归档或无关联消息");
    window.setTimeout(() => setNote(""), 3000);
  }, [setActiveTask]);
  const label = counts.open > 0 ? `待办，${counts.open} 条未处理` : "待办";

  return <>
    <button type="button" className="dots-activity-entry" aria-label={label} title={label}
      popoverTarget={id} aria-expanded={open}>
      <IconMail size={18} />
      {counts.open > 0 && <span className="dots-activity-badge" aria-hidden="true">{counts.open > 99 ? "99+" : counts.open}</span>}
    </button>
    <div id={id} ref={popover} className="dots-all-tasks dots-todo-inbox" popover="auto" role="region"
      aria-labelledby={`${id}-title`}
      onToggle={(event) => {
        const next = event.newState === "open";
        setOpen(next);
        if (next) {
          setError("");
          setLimit(INITIAL_LIMIT);
          void load();
          void client?.readSettings().then(setSettings).catch(() => undefined);
        } else {
          setSettingsOpen(false);
        }
      }}>
      <header className="dots-todo-inbox-head">
        <div className="todo-mailbox-art" ref={artRef} aria-hidden="true">
          <Mailbox invalid={counts.overdue} compact />
        </div>
        <span className="dots-todo-inbox-title">
          <h2 id={`${id}-title`}>待办</h2>
          <small>{scope === "done"
            ? `${counts.archived} 条已完成`
            : `${counts.open} 条未处理${counts.overdue > 0 ? ` · ${counts.overdue} 条逾期` : ""}`}</small>
        </span>
        <button type="button" className="dots-todo-inbox-rhythm" aria-expanded={settingsOpen}
          title="提醒节奏" aria-label="提醒节奏"
          onClick={() => {
            setSettingsOpen((value) => !value);
            // 首次展开时补齐当前设置；失败不影响列表。
            void client?.readSettings().then(setSettings).catch(() => undefined);
          }}>
          <IconClock size={15} />
        </button>
      </header>

      {settingsOpen && settings && <section className="dots-todo-inbox-settings" aria-label="提醒节奏">
        <p>只管「你还没读」时 Dots 要不要补一句；你点开读过之后一律停止。</p>
        <div role="group" aria-label="跟催节奏">
          {(["off", "once", "daily"] as const).map((mode) => (
            <button key={mode} type="button" aria-pressed={settings.followUp === mode}
              onClick={() => void saveSettings({ followUp: mode })}>{FOLLOW_LABEL[mode]}</button>
          ))}
        </div>
        <div role="group" aria-label="跟催间隔">
          {[12, 24, 48].map((hours) => (
            <button key={hours} type="button" aria-pressed={settings.followUpHours === hours}
              onClick={() => void saveSettings({ followUpHours: hours })}>{hours} 小时</button>
          ))}
        </div>
        <label className="dots-todo-inbox-toggle">
          <input type="checkbox" checked={settings.enabled}
            onChange={(event) => void saveSettings({ enabled: event.target.checked })} />
          <span>提醒进待办</span>
        </label>
      </section>}

      {error && <p role="alert">{error}<button type="button" onClick={() => { setError(""); void load(false); }}>重试</button></p>}
      {!error && items === null && <p role="status">正在读取待办…</p>}
      {note && <p className="dots-todo-inbox-note" role="status">{note}</p>}
      {!error && items !== null && total === 0 && <p role="status">{scope === "done"
        ? "还没有已完成的待办。"
        : "投递口空着。有事可以让 Dots 记一条。"}</p>}
      {rows.length > 0 && <ul aria-label="Dots 待办">
        {rows.map((todo) => {
          const time = todoTimeLine(todo, now);
          const overdue = time.overdue;
          const done = scope === "done";
          const pending = busy === todo.id;
          const excerpt = dotsTodoExcerpt(todo, EXCERPT_MAX);
          const full = excerpt ? dotsTodoBodyText(todo) : undefined;
          const opened = expanded.has(todo.id);
          // 正文比摘要长（或本身多行）时才有得展开；否则点开只是重复同一句。
          const canExpand = Boolean(excerpt && full && (full.length > excerpt.length || full.includes("\n")));
          return <li key={todo.id} data-source={todo.sourceKind} data-unread={todo.readAt == null}
            data-overdue={overdue ? "true" : undefined}
            className={fresh.has(todo.id) ? "is-fresh" : undefined}>
            <div className="dots-todo-inbox-row">
              <span className={`todo-source-dot todo-source-${todo.sourceKind}`} aria-hidden="true" />
              <div className="dots-todo-inbox-detail">
                <button type="button" className="dots-todo-inbox-heading dots-todo-inbox-open"
                  title="打开原对话" aria-label={`打开原对话：${formatDotsTodoTitle(todo)}`}
                  onClick={() => openTodo(todo)}>
                  <strong>{formatDotsTodoTitle(todo)}</strong>
                  <span className="dots-todo-inbox-open-arrow" aria-hidden="true">↗</span>
                  {overdue && <span className="dots-todo-inbox-flag">逾期</span>}
                </button>
                {excerpt && <p className="dots-todo-inbox-excerpt" data-expanded={opened ? "true" : undefined}>
                  {opened ? full : excerpt}
                </p>}
                {canExpand && <button type="button" className="dots-todo-inbox-more" aria-expanded={opened}
                  aria-label={`${opened ? "收起" : "展开"}正文：${formatDotsTodoTitle(todo)}`}
                  onClick={() => setExpanded((previous) => {
                    const next = new Set(previous);
                    if (next.has(todo.id)) next.delete(todo.id); else next.add(todo.id);
                    return next;
                  })}>{opened ? "收起" : "展开"}</button>}
                <small>
                  {todoOriginLabel(todo)}
                  {todo.mergedCount > 1 ? ` · 合 ${todo.mergedCount} 条` : ""}
                  {done
                    ? <time dateTime={new Date(todo.doneAt ?? todo.updatedAt).toISOString()}>{formatTodoTime(todo.doneAt ?? todo.updatedAt, now)}</time>
                    : <time className={overdue ? "is-overdue" : undefined}
                      dateTime={new Date(time.at).toISOString()}>{time.text}</time>}
                </small>
              </div>
              <span className="dots-todo-inbox-actions">
                {done
                  ? <button type="button" className="dots-todo-inbox-restore" disabled={pending}
                    title="恢复为未完成" aria-label={`恢复：${formatDotsTodoTitle(todo)}`}
                    onClick={() => void act(todo, () => client!.setStatus(todo.id, "inbox", todo.updatedAt))}>恢复</button>
                  : <>
                    {todo.readAt == null && <button type="button" className="dots-todo-inbox-act" disabled={pending}
                      title="已读（不再提醒）" aria-label={`标记已读：${formatDotsTodoTitle(todo)}`}
                      onClick={() => void act(todo, () => client!.markRead(todo.id))}>
                      <IconX size={13} />
                    </button>}
                    <button type="button" className="dots-todo-inbox-act" disabled={pending}
                      title="明天再说" aria-label={`明天再说：${formatDotsTodoTitle(todo)}`}
                      onClick={() => void act(todo, () => client!.snooze(todo.id, defaultSnoozeUntil()))}>
                      <IconClock size={13} />
                    </button>
                    <button type="button" className="dots-todo-inbox-act is-done" disabled={pending}
                      title="完成" aria-label={`完成：${formatDotsTodoTitle(todo)}`}
                      onClick={() => void act(todo, () => client!.setStatus(todo.id, "done", todo.updatedAt))}>
                      <IconCheck size={13} />
                    </button>
                  </>}
              </span>
            </div>
          </li>;
        })}
      </ul>}
      <footer>
        <div className="dots-todo-inbox-modes" role="group" aria-label="待办范围">
          <button type="button" aria-pressed={scope === "open"} onClick={() => { setScope("open"); setLimit(INITIAL_LIMIT); }}>未完成</button>
          <button type="button" aria-pressed={scope === "done"} onClick={() => { setScope("done"); setLimit(INITIAL_LIMIT); }}>已完成</button>
        </div>
        <span>{scope === "done" ? `共 ${counts.archived} 条` : `未处理 ${counts.open} 条`}</span>
        {scope === "open" && total > limit && <button type="button" onClick={() => setLimit(limit + INITIAL_LIMIT)}>再看 {Math.min(INITIAL_LIMIT, total - limit)} 条</button>}
      </footer>
    </div>
  </>;
}
