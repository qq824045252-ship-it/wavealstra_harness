import { normalizeSubject } from "../waiting-for/EchoPolicy";

/**
 * 晨报 / 晚间复盘里各板块的纯格式化：不读库、不联网。
 *
 * 设计说明见 `docs/dots-daily-briefing.md`。两条原则：
 * 1. 标题必须和内容对得上——「紧急待办」只放今天到期或已逾期的，邮件放「邮箱」。
 * 2. 数字必须能落到具体东西上——「other 461 分钟」不是答案，应用名和分类中文名才是。
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;

const pad = (value: number): string => String(value).padStart(2, "0");
const clock = (at: number): string => {
  const date = new Date(at);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const startOfDay = (at: number): number => {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};
const endOfDay = (at: number): number => {
  const date = new Date(at);
  date.setHours(23, 59, 59, 999);
  return date.getTime();
};

/** 489 → `8 小时 9 分`；45 → `45 分钟`。 */
export function formatDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  if (total < 60) return `${total} 分钟`;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
}

// ---------------------------------------------------------------- 紧急待办

export interface BriefingTodo {
  title: string;
  dueAt?: number;
  /** 一句话说清这条待办是什么；列表里跟在到期时间后面。 */
  note?: string;
}

function dueLabel(dueAt: number, now: number): string {
  const overdueDays = Math.round((startOfDay(now) - startOfDay(dueAt)) / DAY);
  if (overdueDays >= 1) return `逾期 ${overdueDays} 天`;
  const due = new Date(dueAt);
  // 只填了日期的待办落在 00:00，别写成「今天 00:00 到期」。
  if (due.getHours() === 0 && due.getMinutes() === 0) return "今天到期";
  return `今天 ${clock(dueAt)} 到期`;
}

/** 一条待办一行时最多列几条：再多就该去「待办」里看，简报不是清单。 */
const URGENT_SHOWN = 4;
/** 没排期的只列标题，最多列这么多条。 */
const UNSCHEDULED_SHOWN = 3;

/**
 * 「紧急待办」= 今天结束前到期（含已逾期）的待办，按到期时间从早到晚，一条一行。
 *
 * 一行只写标题时，用户只知道「有事」，不知道「是什么事」，还得逐条点开；
 * 所以每条后面补一句正文摘要（`note`）。没排期的不算紧急，但也别只报个数字——
 * 列出前三条标题，剩下的给总数。
 */
export function formatUrgentTodos(items: readonly BriefingTodo[], now: number): string {
  const cutoff = endOfDay(now);
  const hasDue = (item: BriefingTodo): boolean => typeof item.dueAt === "number" && Number.isFinite(item.dueAt);
  const due = items.filter(item => hasDue(item) && item.dueAt! <= cutoff)
    .sort((left, right) => (left.dueAt ?? 0) - (right.dueAt ?? 0));
  const unscheduled = items.filter(item => !hasDue(item) || item.dueAt! > cutoff);
  if (!due.length) {
    const lines = ["今天没有到期或逾期的待办"];
    if (unscheduled.length) lines.push(unscheduledLine(unscheduled));
    return lines.join("\n");
  }
  const lines = [`${due.length} 条到期：`];
  for (const item of due.slice(0, URGENT_SHOWN)) {
    const note = item.note?.trim();
    lines.push(`- ${item.title}（${dueLabel(item.dueAt ?? now, now)}）${note ? `— ${clip(note, 60)}` : ""}`);
  }
  if (due.length > URGENT_SHOWN) lines.push(`- 还有 ${due.length - URGENT_SHOWN} 条没列出`);
  if (unscheduled.length) lines.push(unscheduledLine(unscheduled));
  return lines.join("\n");
}

function unscheduledLine(items: readonly BriefingTodo[]): string {
  const names = items.slice(0, UNSCHEDULED_SHOWN).map(item => item.title.trim()).filter(Boolean).join("、");
  const tail = items.length > UNSCHEDULED_SHOWN ? ` 等 ${items.length} 条` : "";
  return `另有 ${items.length} 条没排期：${names}${tail}`;
}

// ---------------------------------------------------------------- 邮箱

export interface BriefingMail {
  subject: string;
  /** 显示名或地址。 */
  from: string;
  receivedAt: number;
  unread: boolean;
}

function mailTime(at: number, now: number): string {
  if (startOfDay(at) === startOfDay(now)) return clock(at);
  if (startOfDay(at) === startOfDay(now) - DAY) return `昨天 ${clock(at)}`;
  const date = new Date(at);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock(at)}`;
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * 「邮箱」= 最近 N 小时收到的邮件，按主题线程合并（一封 19 条的「回复：…」只占一行）。
 * 没有新邮件就不出现这一节，绝不拿历史邮件凑数。
 */
export function formatMailBriefing(
  items: readonly BriefingMail[], now: number,
  options: { hours?: number; limit?: number } = {},
): string | undefined {
  const hours = Math.max(1, Math.round(options.hours ?? 24));
  const limit = Math.max(1, Math.round(options.limit ?? 3));
  const since = now - hours * HOUR;
  const recent = items.filter(mail => mail.receivedAt >= since && mail.receivedAt <= now + 60_000);
  if (!recent.length) return undefined;
  const threads = new Map<string, { subject: string; from: string; at: number; count: number }>();
  for (const mail of [...recent].sort((left, right) => right.receivedAt - left.receivedAt)) {
    const key = normalizeSubject(mail.subject) || clip(mail.subject, 80).toLowerCase() || "(无主题)";
    const found = threads.get(key);
    if (found) { found.count += 1; continue; }
    threads.set(key, { subject: clip(mail.subject, 80) || "(无主题)",
      from: clip(mail.from, 40) || "未知发件人", at: mail.receivedAt, count: 1 });
  }
  const unread = recent.filter(mail => mail.unread).length;
  const lines = [`最近 ${hours} 小时 ${recent.length} 封${unread ? `（未读 ${unread}）` : ""}`];
  for (const thread of [...threads.values()].slice(0, limit)) {
    const same = thread.count > 1 ? `（同主题 ${thread.count} 封）` : "";
    lines.push(`${mailTime(thread.at, now)} ${thread.from}：${clip(thread.subject, 40)}${same}`);
  }
  return lines.join("\n");
}

export interface BriefingActionableMail {
  subject: string;
  from: string;
  receivedAt: number;
  /** 命中的请求词，例如「请确认」「could you」。 */
  reason: string;
}

/**
 * 「紧急待办」里的邮件行动项：一封一行，带时间和为什么算紧急。
 * 具体哪封算「需要回复」由 `MailActions.findActionableMails` 判定，这里只负责排版。
 */
export function formatActionableMails(items: readonly BriefingActionableMail[], now: number): string | undefined {
  if (!items.length) return undefined;
  const lines = [`${items.length} 封邮件等你回复：`];
  for (const item of items) {
    lines.push(`${mailTime(item.receivedAt, now)} ${clip(item.from, 20)}：${clip(item.subject, 32)}（${item.reason}）`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- 专注

export interface FocusBriefingCategory {
  /** 中文分类名：编码 / 会议 / 沟通 / 浏览 / 设计 / 文档 / 其他。 */
  label: string;
  minutes: number;
}

export interface FocusBriefingReport {
  totalMinutes: number;
  categories: readonly FocusBriefingCategory[];
  apps: ReadonlyArray<{ app: string; minutes: number }>;
}

/**
 * 「今日专注」= 总时长 + 分类（带中文名）+ 主要应用。
 * 只给分类数字时「other 461 分钟」等于没说；必须落到具体应用上。
 */
export function formatFocusBriefing(report: FocusBriefingReport | undefined, now: number): string | undefined {
  if (!report || !Number.isFinite(report.totalMinutes) || report.totalMinutes <= 0) return "今天还没有专注记录。";
  const lines = [`今天 ${formatDuration(report.totalMinutes)}（截至 ${clock(now)}）`];
  const categories = report.categories.filter(item => item.minutes > 0).slice(0, 4);
  if (categories.length) {
    lines.push(`分类：${categories.map(item => `${item.label} ${formatDuration(item.minutes)}`).join("、")}`);
  }
  const apps = report.apps.filter(item => item.minutes > 0).slice(0, 4);
  if (apps.length) {
    lines.push(`主要应用：${apps.map(item => `${clip(item.app, 24)} ${formatDuration(item.minutes)}`).join("、")}`);
  }
  return lines.join("\n");
}
