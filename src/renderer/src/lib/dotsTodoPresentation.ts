import { taskTodoParts, type DotsTodoDto, type DotsTodoSourceKind } from "../../../shared/todo-domain";

export type TodoFilter = "inbox" | "today" | "archive" | `src:${DotsTodoSourceKind}`;

export const TODO_FILTERS: readonly { id: TodoFilter; label: string }[] = [
  { id: "inbox", label: "收件箱" },
  { id: "today", label: "今天" },
  { id: "archive", label: "已归档" },
];

export const TODO_SOURCE_ORDER: readonly DotsTodoSourceKind[] = ["reminder", "digest", "task", "manual"];

export const TODO_SOURCE_LABELS: Record<DotsTodoSourceKind, string> = {
  reminder: "提醒",
  digest: "订阅",
  task: "任务",
  manual: "随手记",
};

export function isOpen(todo: DotsTodoDto): boolean {
  return todo.status === "inbox" || todo.status === "doing";
}

export function isArchived(todo: DotsTodoDto): boolean {
  return todo.status === "done" || todo.status === "archived";
}

export function isOverdue(todo: DotsTodoDto, now = Date.now()): boolean {
  return isOpen(todo) && todo.dueAt != null && todo.dueAt < now;
}

export function isSnoozed(todo: DotsTodoDto, now = Date.now()): boolean {
  return todo.snoozedUntil != null && todo.snoozedUntil > now;
}

export function isToday(todo: DotsTodoDto, now = Date.now()): boolean {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return todo.createdAt >= start.getTime();
}

export function filterTodos(todos: DotsTodoDto[], filter: TodoFilter, now = Date.now()): DotsTodoDto[] {
  if (filter === "archive") return todos.filter(isArchived);
  const open = todos.filter(isOpen);
  const shown = open.filter((todo) => !isSnoozed(todo, now));
  if (filter === "today") return shown.filter((todo) => isToday(todo, now));
  if (filter.startsWith("src:")) {
    const kind = filter.slice(4);
    return shown.filter((todo) => todo.sourceKind === kind);
  }
  return shown;
}

/** 排序：doing 优先，其次逾期，再按到达时间倒序。 */
export function sortTodos(todos: DotsTodoDto[], now = Date.now()): DotsTodoDto[] {
  const rank = (todo: DotsTodoDto): number => (todo.status === "doing" ? 0 : isOverdue(todo, now) ? 1 : isOpen(todo) ? 2 : 3);
  return [...todos].sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const stamp = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** 当天只显示时间，其余显示日期；一年以上不显示年份差异（与通知中心一致）。 */
export function formatTodoTime(at: number, now = Date.now()): string {
  const date = new Date(at);
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate();
  return sameDay ? `今天 ${clock.format(date)}` : stamp.format(date);
}

export function formatDue(at: number | undefined, now = Date.now()): string | undefined {
  if (at == null) return undefined;
  return isDuePast(at, now) ? `已逾期 · ${stamp.format(new Date(at))}` : `截止 ${stamp.format(new Date(at))}`;
}

export function isDuePast(at: number, now = Date.now()): boolean {
  return at < now;
}

/** 「明天再说」的默认落点：明天 09:00。 */
export function defaultSnoozeUntil(now = Date.now()): number {
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

/**
 * 列表第二行的来源：任务来源写清是哪个任务（标题已经被让给「要你回答什么」），
 * 其余来源仍按类别显示。
 */
export function todoOriginLabel(todo: Pick<DotsTodoDto, "sourceKind"> & { body?: string }): string {
  const parts = taskTodoParts(todo);
  return parts?.task ? `来自「${parts.task}」` : TODO_SOURCE_LABELS[todo.sourceKind];
}

/** 列表里一条待办的副标题：来源 · 时间（逾期优先）。 */
export function todoMetaLine(todo: DotsTodoDto, now = Date.now()): string {
  const parts: string[] = [todoOriginLabel(todo)];
  if (todo.mergedCount > 1) parts.push(`合 ${todo.mergedCount} 条`);
  const due = formatDue(todo.dueAt, now);
  parts.push(due ?? formatTodoTime(todo.createdAt, now));
  if (todo.taskId) parts.push("已转任务");
  return parts.join(" · ");
}

/**
 * 收件箱一行的时间列：有到期时间就显示到期，没有才退回到达时间。
 * `overdue` 同时决定整行是否标红，所以文案和状态必须由同一次判断得出。
 */
export function todoTimeLine(todo: DotsTodoDto, now = Date.now()): { text: string; at: number; overdue: boolean } {
  const overdue = isOverdue(todo, now);
  if (todo.dueAt != null) return { text: formatDue(todo.dueAt, now) ?? "", at: todo.dueAt, overdue };
  return { text: formatTodoTime(todo.createdAt, now), at: todo.createdAt, overdue };
}
