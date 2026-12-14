/**
 * Dots 待办（收件箱）领域契约。
 *
 * 定位：通知是事件流（发生了什么），待办是动作清单（要我做什么），任务是执行单元。
 * 待办由 Core 在通知写入的同一事务里捕获，宿主只读，状态变更走 Core 命令。
 */

export const DOTS_TODO_TITLE_MAX_CHARS = 200;
export const DOTS_TODO_BODY_MAX_CHARS = 4000;
export const DOTS_TODO_BRIEF_MAX_CHARS = 1500;
/** 列表里一屏最多回多少条，超过折叠成「还有 N 条」。 */
export const DOTS_TODO_LIST_LIMIT = 100;
/** 待办回链的最大长度；格式固定为 `<kind>:<id>`，只用于跳回来源，不参与权限判断。 */
export const DOTS_TODO_SOURCE_REF_MAX_CHARS = 200;

const todoSourceRefPattern = /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._~:@/-]{1,180}$/u;
const NOTE_TODO_REF_PREFIX = "note:";

/** 笔记待办的回链：`note:<LibraryItemDto.id>`。 */
export function noteTodoSourceRef(itemId: string): string {
  return NOTE_TODO_REF_PREFIX + itemId.trim();
}

export function noteIdFromTodoSourceRef(ref: string | undefined): string | undefined {
  const value = ref?.trim();
  if (!value?.startsWith(NOTE_TODO_REF_PREFIX)) return undefined;
  const id = value.slice(NOTE_TODO_REF_PREFIX.length);
  return id || undefined;
}

/** 创建待办时校验回链；其他来源不能借这个字段塞任意字符串。 */
export function normalizeTodoSourceRef(value: unknown): string | undefined {
  const ref = typeof value === "string" ? value.trim() : "";
  if (!ref) return undefined;
  if (ref.length > DOTS_TODO_SOURCE_REF_MAX_CHARS || !todoSourceRefPattern.test(ref)) throw new Error("待办回链无效");
  return ref;
}

export const dotsTodoSourceKinds = ["reminder", "digest", "task", "manual"] as const;
export type DotsTodoSourceKind = (typeof dotsTodoSourceKinds)[number];

export const dotsTodoStatuses = ["inbox", "doing", "done", "archived"] as const;
export type DotsTodoStatus = (typeof dotsTodoStatuses)[number];

export const dotsTodoFollowUpModes = ["off", "once", "daily"] as const;
export type DotsTodoFollowUpMode = (typeof dotsTodoFollowUpModes)[number];

export const dotsTodoFollowUpHoursOptions = [12, 24, 48] as const;

export const dotsTodoSourceLabels: Record<DotsTodoSourceKind, string> = {
  reminder: "提醒",
  digest: "订阅",
  task: "任务",
  manual: "随手记",
};

export interface DotsTodoDto {
  id: string;
  /** 事件原文标题（通知标题），不是动作化标题。 */
  title: string;
  body?: string;
  sourceKind: DotsTodoSourceKind;
  sourceId?: string;
  mergeKey?: string;
  sourceRef?: string;
  status: DotsTodoStatus;
  priority?: "high";
  dueAt?: number;
  snoozedUntil?: number;
  readAt?: number;
  claimedAt?: number;
  lastRemindedAt?: number;
  followUpCount: number;
  mergedCount: number;
  taskId?: string;
  /**
   * 来源是 Dots 主动推送时，原始对话里的 messageId（用于收件箱直达）。
   * 其它来源为 undefined。
   */
  messageId?: string;
  projectTodoId?: string;
  createdAt: number;
  updatedAt: number;
  doneAt?: number;
}

export interface DotsTodoListRequest {
  statuses?: DotsTodoStatus[];
  query?: string;
  limit?: number;
}

export interface DotsTodoCounts {
  /** 未处理（inbox + doing，不含 snooze 尚未到期的）。
   * 说明：snooze 期间的条目仍算未处理，只是不在「今天」里重复出现。 */
  open: number;
  unread: number;
  overdue: number;
  archived: number;
}

/**
 * 跟催消息里携带的待办引用。
 * 是「写信那一刻的快照」：消息是历史，之后待办怎么变都不回改这条气泡，
 * 所以卡片上只给动作入口，状态以点的结果为准。
 */
export interface DotsTodoRef {
  id: string;
  /** 发送时的动作化标题。 */
  title: string;
  sourceKind: DotsTodoSourceKind;
  dueAt?: number;
  unread?: boolean;
  mergedCount?: number;
}

export interface DotsTodoSettings {
  /** 总开关：关掉后不再新增待办（已有的保留）。 */
  enabled: boolean;
  /** 未读时的跟催节奏。已读即停是铁律，不由此项控制。 */
  followUp: DotsTodoFollowUpMode;
  /** 跟催间隔（小时）。 */
  followUpHours: number;
}

export const DEFAULT_DOTS_TODO_SETTINGS: DotsTodoSettings = {
  enabled: true,
  followUp: "once",
  followUpHours: 24,
};

export function normalizeDotsTodoSettings(value: unknown, fallback: DotsTodoSettings = DEFAULT_DOTS_TODO_SETTINGS): DotsTodoSettings {
  const input = value && typeof value === "object" ? (value as Partial<DotsTodoSettings>) : {};
  const followUp = dotsTodoFollowUpModes.includes(input.followUp as DotsTodoFollowUpMode)
    ? (input.followUp as DotsTodoFollowUpMode)
    : fallback.followUp;
  const hours = input.followUpHours;
  const followUpHours = typeof hours === "number" && Number.isInteger(hours)
    && (dotsTodoFollowUpHoursOptions as readonly number[]).includes(hours)
    ? hours : fallback.followUpHours;
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : fallback.enabled,
    followUp,
    followUpHours,
  };
}

/** 一次跟催最多补几次：off=0、once=1、daily=不限（仍受间隔约束）。 */
export function dotsTodoFollowUpBudget(mode: DotsTodoFollowUpMode): number {
  return mode === "off" ? 0 : mode === "once" ? 1 : Number.POSITIVE_INFINITY;
}

/** 未读且未处理，才允许 Dots 认领。 */
export function dotsTodoClaimable(todo: DotsTodoDto, settings: DotsTodoSettings, now: number): boolean {
  if (settings.followUp === "off") return false;
  if (todo.sourceKind !== "reminder" && todo.sourceKind !== "digest") return false;
  if (todo.status !== "inbox") return false;
  if (todo.readAt != null) return false;
  if (todo.snoozedUntil != null && todo.snoozedUntil > now) return false;
  if (todo.followUpCount >= dotsTodoFollowUpBudget(settings.followUp)) return false;
  const anchor = todo.lastRemindedAt ?? todo.claimedAt ?? todo.createdAt;
  return now - anchor >= settings.followUpHours * 3_600_000;
}

/**
 * 任务来源的待办标题是固定文案（「任务需要你处理」），能区分它们的信息只在正文：
 * 「<任务名> · <要你回答什么>」。拆成两段——标题用后半句，来源行用前半句。
 */
export function taskTodoParts(
  todo: Pick<DotsTodoDto, "sourceKind"> & { body?: string },
): { task: string; ask: string } | undefined {
  if (todo.sourceKind !== "task") return undefined;
  const body = todo.body?.trim();
  if (!body) return undefined;
  const cut = body.indexOf(" · ");
  if (cut <= 0) return { task: "", ask: body };
  return { task: body.slice(0, cut).trim(), ask: body.slice(cut + 3).trim() };
}

/**
 * 动作化标题：DB 里存的是事件原文，列表上换成「要我做什么」。
 * 改文案只改这里，不动 Rust、不回填历史数据。
 */
export function formatDotsTodoTitle(
  todo: Pick<DotsTodoDto, "title" | "sourceKind" | "mergedCount"> & { mergeKey?: string; body?: string },
): string {
  // 任务来源的固定标题对用户没有信息量：换成「要你回答什么」，任务名进来源行。
  const taskTodo = taskTodoParts(todo);
  if (taskTodo?.ask) return taskTodo.ask;
  const n = todo.mergedCount > 1 ? todo.mergedCount : 0;
  if (!n) return todo.title;
  if (todo.mergeKey?.startsWith("gmail:")) return `处理 ${n} 封新邮件`;
  if (todo.mergeKey?.startsWith("rss:") || todo.mergeKey === "dream") return `读 ${n} 条订阅更新`;
  if (todo.sourceKind === "reminder") return `处理 ${n} 条提醒`;
  if (todo.sourceKind === "digest") return `读 ${n} 条订阅更新`;
  return todo.title;
}

const truncate = (text: string, max: number): string => {
  const value = text.trim();
  return value.length <= max ? value : value.slice(0, Math.max(0, max - 1)) + "…";
};

/** 正文里的机器标记（如 `[[dots-waiting:<key>]]`）：给人看的地方一律去掉。 */
const TODO_MARKER = /\[\[dots-[^\]\s]+\]\]/gu;

const oneLine = (text: string): string => text.replace(TODO_MARKER, " ").replace(/\s+/gu, " ").trim();

/**
 * 列表与提醒里那一句「这条待办到底说了什么」。
 *
 * 列表只给标题时，用户得逐条点开才知道要不要处理；这里把正文压成一行摘要补在标题下。
 * 任务来源除外：它的正文是「任务名 · 要你回答什么」，标题与来源行已经各显示一半。
 */
export function dotsTodoExcerpt(
  todo: Pick<DotsTodoDto, "title" | "sourceKind"> & { body?: string },
  max = 120,
): string | undefined {
  if (todo.sourceKind === "task") return undefined;
  const body = oneLine(todo.body ?? "");
  if (!body) return undefined;
  const title = oneLine(todo.title);
  // 正文以标题开头时（合并/重写过的提醒常这样），去掉重复的那半句。
  const rest = title && body.startsWith(title)
    ? body.slice(title.length).replace(/^[\s:：·—\-、，,。]+/u, "")
    : body;
  return rest ? truncate(rest, Math.max(8, max)) : undefined;
}

/** 展开视图用的正文：保留换行，只去掉机器标记、行尾空白与多余空行。 */
export function dotsTodoBodyText(todo: { body?: string }): string | undefined {
  const body = (todo.body ?? "").replace(TODO_MARKER, " ")
    .split(/\r?\n/u).map(line => line.replace(/[ \t]+$/u, "")).join("\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
  if (!body) return undefined;
  return body.length <= DOTS_TODO_BODY_MAX_CHARS ? body : truncate(body, DOTS_TODO_BODY_MAX_CHARS);
}

/**
 * 「转为任务」时要带给 Dots 的上下文。
 * 只带「这件事」，不把整个收件箱塞进去；超长按字段顺序截断。
 */
export function buildDotsTodoBrief(todo: DotsTodoDto): string {
  const lines: string[] = [formatDotsTodoTitle(todo)];
  const source = dotsTodoSourceLabels[todo.sourceKind];
  if (todo.mergedCount > 1) lines.push(`（由 ${todo.mergedCount} 条同类事件合并）`);
  if (todo.dueAt) lines.push(`截止：${new Date(todo.dueAt).toLocaleString("zh-CN", { hour12: false })}`);
  const body = todo.body?.trim();
  if (body) lines.push("", truncate(body, 800));
  const links = extractLinks(todo.body ?? "").slice(0, 8);
  if (links.length) lines.push("", "链接：", ...links.map((url) => `- ${url}`));
  lines.push("", `来源：${source}${todo.sourceRef ? ` · ${todo.sourceRef}` : ""}`);
  const brief = lines.join("\n");
  if (brief.length <= DOTS_TODO_BRIEF_MAX_CHARS) return brief;
  return truncate(brief, DOTS_TODO_BRIEF_MAX_CHARS - 6) + "\n（已截断）";
}

export function extractLinks(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>()\]]+/gu) ?? [];
  return [...new Set(found.map((url) => url.replace(/[.,;，。；]+$/u, "")))];
}
