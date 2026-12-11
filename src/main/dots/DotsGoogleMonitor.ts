import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { dotsGoogleAccounts, dotsGoogleSources, type DotsGoogleAccount, type DotsGoogleRule, type DotsGoogleRules,
  type DotsGoogleSource, type DotsGoogleStatus } from "../../shared/dots-google";
import { atomicWriteJson } from "../task/TaskExecutionWorkspace";
import { DotsGoogleAccounts, DotsGoogleError, runDotsGoogle } from "./DotsGoogleAccounts";

interface Reminder { id: string; title: string; dueAt: number; endAt: number; startsAt: number; allDay: boolean }
interface MailHead { from?: string; subject: string }
interface ScanState {
  stamp?: string;
  nextAt?: number;
  checkedAt?: number;
  message?: string;
  cursor?: string;
  events?: Reminder[];
  delivered?: Record<string, number>;
}
interface Notice { key: string; title: string; body: string; link?: { label: string; href: string } }
const minute = 60_000;
const day = 86_400_000;
const accountLabel = { personal: "个人", company: "公司" } as const;

/** 提醒里最多点名几封新邮件：只做「看哪封」的线索，不替代邮箱列表。 */
const headLimit = 3;

export function nextDotsGoogleCheck(rule: DotsGoogleRule, now: number): number {
  if (rule.mode === "interval") return now + rule.intervalMinutes * minute;
  const [hour, min] = rule.dailyTime.split(":").map(Number);
  const date = new Date(now);
  date.setHours(hour, min, 0, 0);
  if (date.getTime() <= now) {
    date.setDate(date.getDate() + 1);
    date.setHours(hour, min, 0, 0);
  }
  return date.getTime();
}

type PageRequest = (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
async function readPages(request: PageRequest, params: Record<string, unknown>,
  visit: (page: Record<string, unknown>) => void) {
  let pageToken: string | undefined;
  const visited = new Set<string>();
  do {
    const page = await request(pageToken ? { ...params, pageToken } : params);
    visit(page);
    pageToken = typeof page.nextPageToken === "string" ? page.nextPageToken : undefined;
    if (!pageToken) return;
    if (visited.has(pageToken) || visited.size >= 49)
      throw new DotsGoogleError("Google 查询结果过多或分页异常，已保留上次检查进度。");
    visited.add(pageToken);
  } while (pageToken);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DotsGoogleError("Google 返回的数据格式无效。");
  return value as Record<string, unknown>;
}

function rows(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new DotsGoogleError("Google 返回的数据列表无效。");
  return value;
}

const formatTime = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

function reminder(value: unknown): Reminder | undefined {
  const item = record(value);
  const start = record(item.start);
  const end = record(item.end);
  const allDay = typeof start.date === "string";
  const startsAt = Date.parse(allDay ? `${start.date}T09:00:00` : String(start.dateTime));
  const endAt = Date.parse(allDay ? `${end.date}T00:00:00` : String(end.dateTime));
  if (typeof item.id !== "string" || !Number.isFinite(startsAt) || !Number.isFinite(endAt) || endAt <= startsAt) return;
  return {
    id: `${item.id}:${startsAt}`, title: typeof item.summary === "string" ? item.summary.slice(0, 160) : "无标题日程",
    startsAt, endAt, allDay, dueAt: startsAt - (allDay ? 0 : 30 * minute),
  };
}

/** `From` 可能是 `"财务部" <finance@example.test>`：提醒里只留发件人名字。 */
function senderName(value: string): string {
  return value.replace(/<[^>]*>/gu, "").replace(/["']/gu, "").trim().slice(0, 40);
}

function mailHead(value: Record<string, unknown>): MailHead | undefined {
  const payload = value.payload;
  if (!payload || typeof payload !== "object") return;
  const headers = (payload as { headers?: unknown }).headers;
  if (!Array.isArray(headers)) return;
  const header = (name: string): string => {
    for (const entry of headers) {
      const item = entry as { name?: unknown; value?: unknown };
      if (typeof item?.name !== "string" || item.name.toLowerCase() !== name || typeof item.value !== "string") continue;
      return item.value.replace(/\s+/g, " ").trim();
    }
    return "";
  };
  const subject = header("subject").slice(0, 120);
  if (!subject) return;
  const from = senderName(header("from"));
  return { ...(from ? { from } : {}), subject };
}

/**
 * 提醒正文先说清「哪个邮箱、有几封」，再点名最新几封。
 * 用户此前只看到「公司邮箱」和一个数字，既不知道地址，也不知道该去哪里看。
 */
function gmailBody(count: number, heads: MailHead[]): string {
  const lines = [`收件箱有 ${count} 封新邮件。`];
  if (heads.length) {
    lines.push("", ...heads.map(head => `- ${[head.from, head.subject].filter(Boolean).join(" · ")}`));
    if (count > heads.length) lines.push("", `另有 ${count - heads.length} 封未列出。`);
  }
  return lines.join("\n");
}

export class DotsGoogleMonitor {
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();

  constructor(
    private readonly accounts: DotsGoogleAccounts,
    private readonly rules: () => DotsGoogleRules,
    private readonly paused: () => boolean,
    private readonly deliver: (notice: Notice) => void,
    private readonly run = runDotsGoogle,
    private readonly now = Date.now,
  ) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.runCycle().catch(() => undefined); }, 15_000);
    this.timer.unref();
    void this.runCycle().catch(() => undefined);
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
    const pending = [...this.active.values()];
    for (const { controller } of pending) controller.abort();
    await Promise.allSettled(pending.map(({ done }) => done));
  }

  private identity(email: string) {
    return createHash("sha256").update(email.toLowerCase()).digest("hex");
  }

  private statePath(directory: string, email: string, source: DotsGoogleSource) {
    return join(dirname(directory), `${source}-${this.identity(email)}.json`);
  }

  private state(file: string): ScanState {
    try { return JSON.parse(readFileSync(file, "utf8")) as ScanState; }
    catch { return {}; }
  }

  status(): DotsGoogleStatus["sources"] {
    const status: DotsGoogleStatus["sources"] = { gmail: {}, calendar: {} };
    const rules = this.rules();
    for (const source of dotsGoogleSources) {
      for (const account of rules[source].accounts) {
        const current = this.accounts.current(account);
        if (!current) continue;
        const { checkedAt, nextAt, message } = this.state(this.statePath(current.directory, current.email, source));
        status[source][account] = { checkedAt, nextAt, message };
      }
    }
    return status;
  }

  refresh() {
    if (!this.timer) return;
    void this.runCycle().catch(() => undefined);
  }

  async runCycle(): Promise<void> {
    if (this.closed || this.paused()) return;
    const rules = this.rules();
    const tasks: Promise<void>[] = [];
    for (const source of dotsGoogleSources) {
      const rule = rules[source];
      for (const account of dotsGoogleAccounts) {
        if (!rule.accounts.includes(account)) continue;
        const connection = this.accounts.current(account);
        if (!connection?.access[source].ready) continue;
        const key = `${account}:${source}`;
        const existing = this.active.get(key);
        if (existing) { tasks.push(existing.done); continue; }
        const controller = new AbortController();
        const done = this.scan(account, source, rule, connection.directory, connection.email, controller.signal)
          .finally(() => { this.active.delete(key); });
        this.active.set(key, { controller, done });
        tasks.push(done);
      }
    }
    const settled = await Promise.allSettled(tasks);
    const failed = settled.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  private async scan(account: DotsGoogleAccount, source: DotsGoogleSource, rule: DotsGoogleRule,
    directory: string, email: string, signal: AbortSignal) {
    const stamp = JSON.stringify(rule);
    const current = () => {
      if (signal.aborted || this.paused() || JSON.stringify(this.rules()[source]) !== stamp) return false;
      const connection = this.accounts.current(account);
      return connection?.directory === directory && connection.access[source].ready;
    };
    const now = this.now();
    const file = this.statePath(directory, email, source);
    const identity = `dots-google:${account}:${this.identity(email)}`;
    const state = this.state(file);
    let gmailNotice: Notice | undefined;
    const query = (args: string[], params: Record<string, unknown>) =>
      this.run(directory, [...args, "--params", JSON.stringify(params)], { signal });
    if (state.stamp !== stamp || state.nextAt === undefined || state.nextAt <= now) {
      try {
        if (source === "gmail") {
          const gmail = await this.scanGmail(query, state, now, signal);
          if (!current()) return;
          if (gmail.count) gmailNotice = {
            key: `${identity}:gmail:${state.cursor}`,
            title: `Dots · ${accountLabel[account]}邮箱 · ${email}`,
            body: gmailBody(gmail.count, gmail.heads),
            link: { label: "打开收件箱查看 →", href: `mybuddy://mailbox/${encodeURIComponent(email)}` },
          };
          state.cursor = gmail.cursor;
        } else {
          const events = await this.scanCalendar(query, now);
          if (!current()) return;
          state.events = events;
        }
        state.checkedAt = now;
        state.nextAt = nextDotsGoogleCheck(rule, now);
        state.message = undefined;
      } catch (error) {
        if (!current()) return;
        state.nextAt = Math.min(nextDotsGoogleCheck(rule, now), now + 5 * minute);
        state.message = error instanceof DotsGoogleError ? error.message : "检查失败，将稍后重试。";
      }
      state.stamp = stamp;
      atomicWriteJson(file, state);
    }
    if (gmailNotice) this.deliver(gmailNotice);
    if (source === "calendar" && current() && !state.message) this.deliverCalendar(file, state, account, identity, now);
  }

  /** 新邮件只看「有几封」不够用：顺带取最新几封的发件人与主题，失败就不列。 */
  private async readHeads(ids: string[], query: (args: string[], params: Record<string, unknown>) => Promise<Record<string, unknown>>,
    signal: AbortSignal): Promise<MailHead[]> {
    const heads: MailHead[] = [];
    for (const id of ids) {
      if (signal.aborted) break;
      try {
        const value = await query(["gmail", "users", "messages", "get"],
          { userId: "me", id, format: "metadata", metadataHeaders: ["Subject", "From"], fields: "payload/headers" });
        const head = mailHead(value);
        if (head) heads.push(head);
      } catch { /* 取不到摘要不影响「有几封新邮件」这条提醒。 */ }
    }
    return heads;
  }

  private async scanGmail(query: (args: string[], params: Record<string, unknown>) => Promise<Record<string, unknown>>,
    state: ScanState, now: number, signal: AbortSignal) {
    const profile = async () => {
      const value = await query(["gmail", "users", "getProfile"], { userId: "me", fields: "historyId" });
      if (typeof value.historyId !== "string" || !/^\d+$/.test(value.historyId)) throw new DotsGoogleError("Gmail 同步回执无效。");
      return value.historyId;
    };
    if (!state.cursor) return { cursor: await profile(), count: 0, heads: [] as MailHead[] };
    let cursor: string | undefined;
    const ids = new Set<string>();
    try {
      await readPages(params => query(["gmail", "users", "history", "list"], params),
        { userId: "me", startHistoryId: state.cursor, labelId: "INBOX", historyTypes: ["messageAdded"],
          fields: "historyId,nextPageToken,history(messagesAdded(message(id)))" }, page => {
          if (typeof page.historyId === "string" && /^\d+$/.test(page.historyId)) cursor = page.historyId;
          for (const entry of rows(page.history)) for (const added of rows(record(entry).messagesAdded)) {
            const id = record(record(added).message).id;
            if (typeof id === "string") ids.add(id);
          }
        });
    } catch (error) {
      if (!(error instanceof DotsGoogleError) || error.status !== 404) throw error;
      const baseline = await profile();
      const after = Math.floor((state.checkedAt ?? now) / 1000);
      ids.clear();
      await readPages(params => query(["gmail", "users", "messages", "list"], params),
        { userId: "me", labelIds: ["INBOX"], q: `after:${after} before:${Math.ceil(now / 1000)}`, fields: "messages(id),nextPageToken" }, page => {
          for (const entry of rows(page.messages)) {
            const id = record(entry).id;
            if (typeof id === "string") ids.add(id);
          }
        });
      return { cursor: baseline, count: ids.size, heads: await this.readHeads([...ids].slice(-headLimit).reverse(), query, signal) };
    }
    if (!cursor) throw new DotsGoogleError("Gmail 同步回执缺少检查进度。");
    return { cursor, count: ids.size, heads: await this.readHeads([...ids].slice(-headLimit).reverse(), query, signal) };
  }

  private async scanCalendar(query: (args: string[], params: Record<string, unknown>) => Promise<Record<string, unknown>>, now: number) {
    const events: Reminder[] = [];
    await readPages(params => query(["calendar", "events", "list"], params),
      { calendarId: "primary", timeMin: new Date(now).toISOString(), timeMax: new Date(now + 2 * day).toISOString(),
        singleEvents: true, showDeleted: false, fields: "nextPageToken,items(id,summary,start,end)" }, page => {
        for (const value of rows(page.items)) {
          const event = reminder(value);
          if (event) events.push(event);
        }
      });
    return events;
  }

  private deliverCalendar(file: string, state: ScanState, account: DotsGoogleAccount, identity: string, now: number) {
    const delivered = Object.fromEntries(Object.entries(state.delivered ?? {}).filter(([, end]) => end > now - day));
    const due = state.events?.filter(event => event.dueAt <= now && (event.allDay ? event.endAt : event.startsAt) > now && !delivered[event.id]) ?? [];
    if (!due.length) return;
    for (const event of due) {
      this.deliver({
        key: `${identity}:calendar:${event.id}`, title: `Dots · ${accountLabel[account]}日历`,
        body: event.allDay ? `今天 · ${event.title}` : `${formatTime.format(event.startsAt)} · ${event.title}`,
      });
      delivered[event.id] = event.endAt;
    }
    atomicWriteJson(file, { ...state, delivered });
  }
}
