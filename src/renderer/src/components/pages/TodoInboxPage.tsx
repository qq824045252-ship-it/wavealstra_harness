import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildDotsTodoBrief,
  DEFAULT_DOTS_TODO_SETTINGS,
  formatDotsTodoTitle,
  type DotsTodoCounts,
  type DotsTodoDto,
  type DotsTodoFollowUpMode,
  type DotsTodoSettings,
  type DotsTodoSourceKind,
  type DotsTodoStatus,
} from "../../../../shared/todo-domain";
import { useAppStore } from "@/store/appStore";
import {
  DesktopSectionRow, DesktopSectionSidebar, useDesktopSectionState, useDesktopShell,
} from "@/components/desktop/DesktopSection";
import {
  IconArchive, IconCheck, IconClock, IconX, IconMail, IconPlus, IconZap,
} from "@/components/common/icons";
import {
  defaultSnoozeUntil, filterTodos, formatTodoTime, isDuePast, isOpen, isOverdue,
  sortTodos, TODO_FILTERS, TODO_SOURCE_LABELS, TODO_SOURCE_ORDER, todoMetaLine, type TodoFilter,
} from "@/lib/dotsTodoPresentation";
import "./TodoInboxPage.css";

const SOURCE_ACCENT: Record<DotsTodoSourceKind, string> = {
  reminder: "var(--accent)",
  digest: "var(--success)",
  task: "var(--warning)",
  manual: "var(--fg-muted)",
};

const FOLLOW_LABEL: Record<DotsTodoFollowUpMode, string> = {
  off: "不补提醒",
  once: "跟进一次",
  daily: "每天跟进",
};

function api() {
  return window.api?.dotsTodo;
}

/** 邮箱插画：箱体 + 投递口 + 小旗 + 立柱，随主题换色，不引图标资源。 */
function Mailbox({ invalid }: { invalid: number }): React.JSX.Element {
  return (
    <svg className="todo-mailbox" viewBox="0 0 132 112" role="img" aria-label={invalid ? "邮箱，有待办逾期" : "邮箱"}>
      <rect x="60" y="82" width="10" height="28" rx="3" fill="var(--todo-post)" />
      <path className="todo-mailbox-body" d="M20 66c0-25 21-42 46-42s46 17 46 42v16c0 6-4 10-10 10H30c-6 0-10-4-10-10z" fill="var(--todo-box)" />
      <path d="M20 66c0-25 21-42 46-42 12 0 23 4 31 11-8-4-18-6-28-6-25 0-45 16-45 39v22c-3-3-4-7-4-11z" fill="rgb(255 255 255 / 12%)" />
      <rect x="30" y="70" width="58" height="6" rx="3" fill="var(--todo-box-dark)" />
      <rect className="todo-mailbox-slot" x="38" y="71" width="42" height="4" rx="2" fill="var(--fg)" opacity=".82" />
      <ellipse cx="66" cy="92" rx="46" ry="5" fill="rgb(0 0 0 / 10%)" />
      <g className="todo-mailbox-flag">
        <rect x="110" y="42" width="4.5" height="30" rx="2.2" fill="var(--todo-box-dark)" />
        <path d="M114 42h16l-5 8 5 8h-16z" fill={invalid ? "var(--danger)" : "var(--todo-box-dark)"} />
      </g>
    </svg>
  );
}

/**
 * 投递动画：信封淡入 → 沿小弧线落进投递口 → 箱体回弹。
 * 只用 120/160/200ms 三档；reduced-motion 下整段跳过，只留卡片淡入。
 */
async function flyEnvelope(box: HTMLElement | null): Promise<void> {
  if (!box) return;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const slot = box.querySelector<SVGElement>(".todo-mailbox-slot")?.getBoundingClientRect();
  if (!slot) return;
  const envelope = document.createElement("div");
  envelope.className = "todo-envelope";
  document.body.appendChild(envelope);
  const startX = slot.left + slot.width / 2 + 22;
  const startY = Math.max(8, slot.top - 108);
  try {
    await envelope.animate(
      [{ opacity: 0, transform: `translate(${startX}px, ${startY - 12}px) rotate(-12deg) scale(.94)` },
        { opacity: 1, transform: `translate(${startX}px, ${startY}px) rotate(-10deg) scale(1)` }],
      { duration: 120, easing: "ease-out", fill: "forwards" },
    ).finished;
    const dx = slot.left + slot.width / 2 - startX;
    const dy = slot.top + slot.height / 2 - startY;
    await envelope.animate(
      [{ transform: `translate(${startX}px, ${startY}px) rotate(-10deg) scale(1)` },
        { transform: `translate(${startX + dx * 0.55}px, ${startY + dy * 0.4 - 26}px) rotate(-4deg) scale(.98)` },
        { transform: `translate(${startX + dx}px, ${startY + dy}px) rotate(0deg) scale(.82)` }],
      { duration: 220, easing: "cubic-bezier(.35,.6,.2,1)", fill: "forwards" },
    ).finished;
    await envelope.animate(
      [{ opacity: 1, transform: `translate(${startX + dx}px, ${startY + dy}px) scale(.82)` },
        { opacity: 0, transform: `translate(${startX + dx}px, ${startY + dy}px) scale(.5)` }],
      { duration: 100, easing: "ease-in" },
    ).finished;
    box.classList.add("is-dinging");
    window.setTimeout(() => box.classList.remove("is-dinging"), 220);
  } catch {
    /* 动画被打断不算失败 */
  } finally {
    envelope.remove();
  }
}

export default function TodoInboxPage(): React.JSX.Element {
  const desktop = useDesktopShell();
  const [todos, setTodos] = useState<DotsTodoDto[] | null>(null);
  const [counts, setCounts] = useState<DotsTodoCounts>({ open: 0, unread: 0, overdue: 0, archived: 0 });
  const [filter, setFilter] = useDesktopSectionState<TodoFilter>("todo-filter", "inbox");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [settings, setSettings] = useState<DotsTodoSettings>(DEFAULT_DOTS_TODO_SETTINGS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const [newIds, setNewIds] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const openDots = useAppStore((s) => s.openDots);
  const fillComposer = useAppStore((s) => s.fillComposer);
  const boxRef = useRef<HTMLDivElement>(null);
  const known = useRef<Set<string>>(new Set());
  const seeded = useRef(false);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;

  const refresh = useCallback(async (options: { animate?: boolean } = {}) => {
    const client = api();
    if (!client) {
      setError("待办服务尚未就绪。");
      setTodos([]);
      return;
    }
    try {
      const [rows, next] = await Promise.all([client.list({ limit: 200 }), client.count()]);
      const fresh = rows.filter((row) => !known.current.has(row.id) && isOpen(row));
      for (const row of rows) known.current.add(row.id);
      setTodos(rows);
      setCounts(next);
      setError("");
      if (!seeded.current) {
        // 首次渲染不重放历史：只登记，不播动画。
        seeded.current = true;
        return;
      }
      if (fresh.length && options.animate !== false) {
        const ids = new Set(fresh.map((row) => row.id));
        setNewIds(ids);
        setAnnouncement(`新到 ${fresh.length} 条待办：${fresh.slice(0, 3).map((row) => formatDotsTodoTitle(row)).join("、")}`);
        await flyEnvelope(boxRef.current);
        window.setTimeout(() => setNewIds(new Set()), 1200);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    void api()?.readSettings().then(setSettings).catch(() => setSettings(DEFAULT_DOTS_TODO_SETTINGS));
  }, []);

  useEffect(() => {
    void refresh({ animate: false });
    const unsubscribe = api()?.onChanged(() => { void refresh(); });
    return () => unsubscribe?.();
  }, [refresh]);

  const run = useCallback(async (action: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    try {
      await action();
      await refresh({ animate: false });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback);
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const openTodo = useCallback((todo: DotsTodoDto) => {
    setSelectedId(todo.id);
    if (todo.readAt == null) void api()?.markRead(todo.id).then(() => refresh({ animate: false })).catch(() => undefined);
    else void refresh({ animate: false });
  }, [refresh]);

  const setStatus = useCallback((todo: DotsTodoDto, status: DotsTodoStatus) => {
    setSelectedId((current) => (current === todo.id && status !== "doing" ? null : current));
    void run(async () => {
      const result = await api()?.setStatus(todo.id, status, todo.updatedAt);
      if (result === "stale") throw new Error("这条待办刚在别处被改过，已为你刷新。");
    }, "更新待办失败");
  }, [run]);

  const snooze = useCallback((todo: DotsTodoDto) => {
    setSelectedId((current) => (current === todo.id ? null : current));
    void run(() => api()!.snooze(todo.id, defaultSnoozeUntil()), "稍后失败");
  }, [run]);

  /**
   * 交给 Dots：把待办 brief 填进 Dots 的输入框，由用户确认后发出。
   * 不直接建任务——误触会产生真实执行与花费，确认这一步值得留。
   */
  const handOff = useCallback((todo: DotsTodoDto) => {
    setSelectedId((current) => (current === todo.id ? null : current));
    void openDots({ showLatest: true })
      .then(() => { fillComposer(`把这条待办交办出去：\n\n${buildDotsTodoBrief(todo)}`); })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "打开 Dots 失败"));
  }, [fillComposer, openDots]);

  const create = useCallback((event: React.FormEvent) => {
    event.preventDefault();
    const title = draft.trim();
    if (!title) return;
    setDraft("");
    void run(async () => { await api()!.create({ title }); }, "记一条失败");
  }, [draft, run]);

  const saveSettings = useCallback((next: Partial<DotsTodoSettings>) => {
    void run(async () => {
      const saved = await api()!.writeSettings(next);
      setSettings(saved);
    }, "保存提醒节奏失败");
  }, [run]);

  const visible = useMemo(() => {
    const now = Date.now();
    return sortTodos(filterTodos(todos ?? [], filter, now), now);
  }, [todos, filter]);

  const selected = useMemo(() => (todos ?? []).find((todo) => todo.id === selectedId) ?? null, [todos, selectedId]);

  const sourceRows = TODO_SOURCE_ORDER.map((kind) => ({
    kind,
    label: TODO_SOURCE_LABELS[kind],
    count: (todos ?? []).filter((todo) => isOpen(todo) && todo.sourceKind === kind
      && (todo.snoozedUntil == null || todo.snoozedUntil <= Date.now())).length,
  }));

  const filterRows = TODO_FILTERS.map((entry) => {
    const list = (todos ?? []).filter((todo) => (entry.id === "archive" ? !isOpen(todo) : isOpen(todo)));
    return <DesktopSectionRow key={entry.id} active={filter === entry.id} onClick={() => setFilter(entry.id)}
      meta={entry.id === "inbox" ? counts.open : list.length}>
      {entry.label}
    </DesktopSectionRow>;
  });

  const sidebar = (
    <DesktopSectionSidebar title="待办" scrollKey="todo" actions={
      <button type="button" className="icon-btn" aria-label="提醒节奏" title="提醒节奏"
        aria-expanded={settingsOpen} onClick={() => setSettingsOpen((open) => !open)}>
        <IconClock size={16} />
      </button>
    }>
      {filterRows}
      <div className="desktop-section-group">来源</div>
      {sourceRows.map((row) => (
        <DesktopSectionRow key={row.kind} active={filter === `src:${row.kind}`} meta={row.count}
          icon={<span className={`todo-source-dot todo-source-${row.kind}`} />}
          onClick={() => setFilter(`src:${row.kind}`)}>
          {row.label}
        </DesktopSectionRow>
      ))}
    </DesktopSectionSidebar>
  );

  return (
    <div className="content-col">
      {desktop && sidebar}
      <div className="page-scroll">
        <div className="page-container todo-page">
          <header className="todo-head">
            <div className="todo-head-art" ref={boxRef} aria-hidden="true"><Mailbox invalid={counts.overdue} /></div>
            <div className="todo-head-copy">
              <h1 className="page-title">待办</h1>
              <p className="page-sub">错过的提醒，替你收着。</p>
              <div className="todo-stats">
                <span className="todo-stat">未处理 <b>{counts.open}</b></span>
                <span className="todo-stat">新到 <b>{counts.unread}</b></span>
                {counts.overdue > 0 && <span className="todo-stat is-alert">逾期 <b>{counts.overdue}</b></span>}
                <span className="todo-stat">已归档 <b>{counts.archived}</b></span>
              </div>
            </div>
          </header>

          {settingsOpen && (
            <section className="todo-settings" aria-label="提醒节奏">
              <header>
                <strong>提醒节奏</strong>
                <button type="button" className="icon-btn" aria-label="关闭提醒节奏" onClick={() => setSettingsOpen(false)}>
                  <IconX size={14} />
                </button>
              </header>
              <p>只管「你还没读」时 Dots 要不要补一句；你点开读过之后一律停止。</p>
              <label className="todo-setting-row">
                <input type="checkbox" checked={settings.enabled} disabled={busy}
                  onChange={(event) => saveSettings({ enabled: event.target.checked })} />
                <span>提醒进待办<small>关闭后不再新增待办，已有的保留。来源跟随常驻能力。</small></span>
              </label>
              <div className="todo-setting-modes" role="group" aria-label="跟催节奏">
                {(["off", "once", "daily"] as const).map((mode) => (
                  <button key={mode} type="button" aria-pressed={settings.followUp === mode} disabled={busy}
                    onClick={() => saveSettings({ followUp: mode })}>{FOLLOW_LABEL[mode]}</button>
                ))}
              </div>
              <div className="todo-setting-modes" role="group" aria-label="跟催间隔">
                {[12, 24, 48].map((hours) => (
                  <button key={hours} type="button" aria-pressed={settings.followUpHours === hours} disabled={busy}
                    onClick={() => saveSettings({ followUpHours: hours })}>{hours} 小时</button>
                ))}
              </div>
            </section>
          )}

          <form className="todo-composer" onSubmit={create} autoComplete="off">
            <IconMail size={15} />
            <input aria-label="随手记一条待办" placeholder="投递一封…（回车记一条待办）" maxLength={200}
              value={draft} onChange={(event) => setDraft(event.target.value)} />
            <button type="submit" className="btn primary" disabled={busy || !draft.trim()}>
              <IconPlus size={14} /> 投递
            </button>
          </form>

          {error && <div role="alert" className="todo-error">{error}</div>}

          <div className="todo-list-head">
            <span>{filter === "archive" ? "已归档" : filter === "today" ? "今天"
              : filter.startsWith("src:") ? TODO_SOURCE_LABELS[filter.slice(4) as DotsTodoSourceKind] : "收件箱"}</span>
            <span className="todo-list-rule" />
            <span>{visible.length} 封</span>
          </div>

          {todos === null ? (
            <p className="todo-empty" role="status">正在加载待办…</p>
          ) : visible.length === 0 ? (
            <div className="todo-empty-block">
              <Mailbox invalid={0} />
              <h3>投递口空着</h3>
              <p>没有待处理的提醒了。有事随手记一条，Dots 会替你收好。</p>
            </div>
          ) : (
            <ul className="todo-letters">
              {visible.map((todo) => {
                const overdue = isOverdue(todo);
                const selectedNow = todo.id === selectedId;
                return (
                  <li key={todo.id}
                    className={`todo-letter${todo.readAt == null ? " is-unread" : ""}${selectedNow ? " is-selected" : ""}`
                      + `${newIds.has(todo.id) ? " is-new" : ""}`}
                    data-source={todo.sourceKind}>
                    <span className="todo-letter-bar" style={{ background: SOURCE_ACCENT[todo.sourceKind] }} />
                    <button type="button" className="todo-letter-check" aria-label={`完成：${formatDotsTodoTitle(todo)}`}
                      onClick={() => setStatus(todo, "done")}><IconCheck size={11} /></button>
                    <button type="button" className="todo-letter-body" aria-label={`打开：${formatDotsTodoTitle(todo)}`}
                      onClick={() => openTodo(todo)}>
                      <span className="todo-letter-title">{formatDotsTodoTitle(todo)}</span>
                      {todo.body && <span className="todo-letter-excerpt">{todo.body.replace(/\s+/gu, " ")}</span>}
                      <span className="todo-letter-meta">
                        <span className="todo-chip">{todoMetaLine(todo)}</span>
                        {overdue && <span className="todo-chip is-overdue">逾期</span>}
                      </span>
                    </button>
                    <span className="todo-letter-actions">
                      <button type="button" className="icon-btn" title="交给 Dots" aria-label={`交给 Dots：${formatDotsTodoTitle(todo)}`}
                        onClick={() => handOff(todo)}><IconZap size={15} /></button>
                      <button type="button" className="icon-btn" title="归档" aria-label={`归档：${formatDotsTodoTitle(todo)}`}
                        onClick={() => setStatus(todo, "archived")}><IconArchive size={15} /></button>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}

          {selected && (
            <aside className="todo-detail" aria-label="待办详情">
              <header>
                <h2>{formatDotsTodoTitle(selected)}</h2>
                <button type="button" className="icon-btn" aria-label="关闭详情" onClick={() => setSelectedId(null)}>
                  <IconX size={16} />
                </button>
              </header>
              <div className="todo-detail-body">
                {selected.body && <p>{selected.body}</p>}
                <dl>
                  <div><dt>来源</dt><dd>{TODO_SOURCE_LABELS[selected.sourceKind]}</dd></div>
                  <div><dt>到达</dt><dd>{formatTodoTime(selected.createdAt)}</dd></div>
                  <div><dt>状态</dt><dd>{isOpen(selected) ? "未处理" : selected.status === "done" ? "已完成" : "已归档"}</dd></div>
                  <div><dt>跟进</dt><dd>{selected.readAt != null ? "已读，Dots 不再提醒这条"
                    : settings.followUp === "off" ? "未读，按设置不补提醒"
                      : settings.followUp === "daily" ? "未读，Dots 每天提醒一次"
                        : `未读，Dots ${settings.followUpHours} 小时后提醒一次`}</dd></div>
                  {selected.dueAt != null && <div><dt>截止</dt><dd>{isDuePast(selected.dueAt) ? "已逾期" : "未到期"} · {formatTodoTime(selected.dueAt)}</dd></div>}
                </dl>
              </div>
              <footer>
                <button type="button" className="btn primary" onClick={() => setStatus(selected, "done")}>完成</button>
                <button type="button" className="btn" onClick={() => handOff(selected)}>交给 Dots</button>
                <button type="button" className="btn" onClick={() => snooze(selected)}>明天再说</button>
                <button type="button" className="btn ghost" onClick={() => setStatus(selected, "archived")}>归档</button>
              </footer>
            </aside>
          )}

          <p className="todo-sr-only" role="status" aria-live="polite">{announcement}</p>
        </div>
      </div>
    </div>
  );
}
