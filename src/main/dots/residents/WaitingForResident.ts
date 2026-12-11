import type Database from "better-sqlite3";
import type { DotsWaitingForSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export type WaitingKind = "mail" | "review" | "delegation";

export interface WaitingItem {
  kind: WaitingKind;
  /** 稳定 id：来源 + 原始 id，用来做待办去重。 */
  key: string;
  title: string;
  /** 发出/等待开始的时间戳。 */
  since: number;
  /** 对方是否已回应：回应后这一条自动消失。 */
  replied?: boolean;
  /** 这件事发给了谁（邮件来源用），提醒里要写清楚，用户才好判断真假。 */
  to?: string;
}

/** 一轮来源扫描的排除账；自检用它回答「为什么这条不算」。 */
export interface WaitingSourceNotes {
  sent?: number;
  skippedSelf?: number;
  skippedAutomated?: number;
  skippedNoRecipient?: number;
  skippedStale?: number;
  replied?: number;
  bounced?: number;
  autoReplied?: number;
}

/** 来源可以只回条目，也可以连带回一份排除账。 */
export interface WaitingSourceScan {
  items: WaitingItem[];
  notes?: WaitingSourceNotes;
}

export interface WaitingPorts {
  sentMails(signal: AbortSignal): Promise<WaitingItem[] | WaitingSourceScan>;
  reviewRequests(signal: AbortSignal): Promise<WaitingItem[] | WaitingSourceScan>;
  delegations(signal: AbortSignal): Promise<WaitingItem[] | WaitingSourceScan>;
  /** 建/顶一条跟进待办；已存在时只更新正文，不重复建。 */
  upsertTodo(input: { key: string; title: string; body: string; dueAt: number }): Promise<"created" | "updated">;
  /** 对方已回应：把对应待办标完成；title 用来认领老版本留下的、还没写 key 标记的待办。 */
  completeTodo?(key: string, title?: string): Promise<void>;
}

/**
 * 跨重启的对账表：记住哪些事项已经建过待办。
 * 没有它就只能靠内存 Map，重启后老待办永远不会在对方回信时自动销号。
 */
export interface WaitingStateStore {
  /** 仍记为「超期、等销号」的事项（key 与当时的待办标题）。 */
  openItems(): Array<{ key: string; title: string }>;
  /** 已为这条建过待办：同 key 不再重复建。 */
  markOpened(key: string, todoTitle: string, at: number): void;
  /** 销号（回信 / 事项消失 / 能力关闭）。 */
  markClosed(key: string, status: "replied" | "closed", at: number): void;
}

const HOUR = 3_600_000;

const label: Record<WaitingKind, string> = { mail: "邮件未回复", review: "PR 未 Review", delegation: "委派未结" };

function unwrap(value: WaitingItem[] | WaitingSourceScan): WaitingSourceScan {
  return Array.isArray(value) ? { items: value } : value;
}

function describeNotes(notes: WaitingSourceNotes | undefined): string | undefined {
  if (!notes) return undefined;
  const parts = [
    typeof notes.sent === "number" ? `发件箱 ${notes.sent} 封` : undefined,
    notes.skippedSelf ? `发给自己 ${notes.skippedSelf}` : undefined,
    notes.skippedAutomated ? `自动地址 ${notes.skippedAutomated}` : undefined,
    notes.skippedNoRecipient ? `无收件人 ${notes.skippedNoRecipient}` : undefined,
    notes.skippedStale ? `超出回看窗口 ${notes.skippedStale}` : undefined,
    notes.replied ? `已回音 ${notes.replied}` : undefined,
    notes.bounced ? `退信 ${notes.bounced}` : undefined,
    notes.autoReplied ? `自动回复 ${notes.autoReplied}` : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join("，") : undefined;
}

function waitingLine(item: WaitingItem, now: number): string {
  const days = Math.max(0, Math.round((now - item.since) / 86_400_000));
  const waited = days >= 1 ? `已等 ${days} 天` : `已等 ${Math.max(1, Math.round((now - item.since) / HOUR))} 小时`;
  return item.to ? `发给 ${item.to}，${waited}` : waited;
}

/**
 * #16「发出去了没回音」跟进哨兵。
 *
 * 扫三类来源：已发邮件没有后续回复、未获 Review 的 PR、超时未结的委派。
 * 超过阈值就建一条跟进待办（同一 key 只建一次）；对方回应后自动把待办标完成。
 *
 * 判据本身不在这里：邮件来源的「什么算回音」在 `waiting-for/EchoPolicy.ts`，
 * 设计说明见 `docs/dots-waiting-for.md`。扫描只读，写盘只发生在建待办与销号两处。
 */
export class WaitingForResident {
  constructor(private readonly dependencies: {
    settings: () => DotsWaitingForSettings | undefined;
    ports: WaitingPorts;
    store?: WaitingStateStore;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private threshold(): number {
    return (this.dependencies.settings()?.hours ?? 48) * HOUR;
  }

  /** 本会话里已开过待办的事项（key → 待办标题）；没有 store 时用它兜底。 */
  private readonly opened = new Map<string, string>();

  /** 最近一轮邮件来源的排除账，自检用它解释「为什么不算」。 */
  private notes: WaitingSourceNotes | undefined;

  /** 汇总三类来源；超期与即将超期分开返回，供自检和推送使用。 */
  async scan(signal: AbortSignal): Promise<{ overdue: WaitingItem[]; soon: WaitingItem[]; waiting: number }> {
    const settings = this.dependencies.settings()!;
    const [mails, reviews, delegations] = await Promise.all([
      settings.trackMails ? this.dependencies.ports.sentMails(signal).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
      settings.trackReviews ? this.dependencies.ports.reviewRequests(signal).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
      settings.trackDelegations ? this.dependencies.ports.delegations(signal).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
    ]);
    const mailScan = unwrap(mails);
    this.notes = mailScan.notes;
    const items = [...mailScan.items, ...unwrap(reviews).items, ...unwrap(delegations).items].filter(item => !item.replied);
    const now = this.now();
    const threshold = this.threshold();
    const overdue = items.filter(item => now - item.since >= threshold);
    const soon = items.filter(item => now - item.since < threshold && now - item.since >= threshold / 2);
    return { overdue, soon, waiting: items.length };
  }

  /** dots_resident_read(source: "waiting-for")：超期与即将超期的事项。 */
  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { overdue: [], soon: [], message: "未回音跟进常驻能力当前未开启。" };
    const { overdue, soon, waiting } = await this.scan(signal);
    const project = (item: WaitingItem) => ({ kind: label[item.kind], title: item.title,
      hours: Math.round((this.now() - item.since) / HOUR), ...(item.to ? { to: item.to } : {}) });
    return { waiting, overdue: overdue.map(project), soon: soon.map(project) };
  }

  async selfTest(signal: AbortSignal): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "未回音跟进已开启" : "这项常驻能力当前未开启" },
      { name: "追踪来源", ok: true, detail: [
        settings?.trackMails ? "邮件" : undefined, settings?.trackReviews ? "PR Review" : undefined,
        settings?.trackDelegations ? "委派" : undefined].filter(Boolean).join("、") || "未勾选任何来源" }];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    try {
      const { overdue, soon, waiting } = await this.scan(signal);
      checks.push({ name: "扫描", ok: true, detail: `等待中 ${waiting} 条，超期 ${overdue.length} 条` });
      const notes = describeNotes(this.notes);
      if (notes) checks.push({ name: "排除", ok: true, detail: notes });
      checks.push({ name: "只读", ok: true, detail: "测试没有创建或修改任何待办" });
      const samples = [...overdue, ...soon].slice(0, 3).map(item => ({
        title: `${label[item.kind]} · ${item.title.slice(0, 60)}`, subtitle: waitingLine(item, this.now()) }));
      return { status: overdue.length ? "pass" : "warn",
        summary: overdue.length ? `${overdue.length} 条已超期，会建成跟进待办。` : "暂时没有超期条目。",
        checks, samples };
    } catch (error) {
      return { status: "fail", summary: "扫描来源失败。",
        checks: [...checks, { name: "扫描", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认邮件与任务服务可用后重试。" };
    }
  }

  private previouslyOpened(): Map<string, string> {
    const store = this.dependencies.store;
    return store ? new Map(store.openItems().map(item => [item.key, item.title])) : new Map(this.opened);
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "WaitingFor" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    const { overdue, waiting } = await this.scan(signal);
    const live = new Set(overdue.map(item => item.key));
    const opened = this.previouslyOpened();
    // 回应后自动销号：本轮不再超期的（回信了、删了、进了别的文件夹）直接把待办标完成。
    for (const [key, title] of opened) {
      if (live.has(key)) continue;
      await this.dependencies.ports.completeTodo?.(key, title).catch(() => undefined);
      this.dependencies.store?.markClosed(key, "replied", this.now());
      this.opened.delete(key);
    }
    const fresh = overdue.filter(item => !opened.has(item.key)).slice(0, 10);
    if (!fresh.length) return;
    const created: string[] = [];
    for (const item of fresh) {
      const todoTitle = `跟进：${item.title.slice(0, 80)}`;
      // key 写进正文，重启后仍能按 key 对账；标题可能重名（两封都叫「test」），不能拿标题当身份。
      const body = `${label[item.kind]}，${waitingLine(item, this.now())}。\n[[dots-waiting:${item.key}]]`;
      const result = await this.dependencies.ports.upsertTodo({ key: item.key, title: todoTitle, body, dueAt: this.now() });
      this.dependencies.store?.markOpened(item.key, todoTitle, this.now());
      this.opened.set(item.key, todoTitle);
      created.push(`${result === "created" ? "新建" : "更新"} · ${item.title.slice(0, 60)}${item.to ? `（发给 ${item.to}）` : ""}`);
    }
    const still = overdue.filter(item => opened.has(item.key));
    const lines = [...created];
    if (still.length) {
      const titles = still.slice(0, 3).map(item => item.title.slice(0, 30)).join("、");
      lines.push(`仍未回音 ${still.length} 条：${titles}${still.length > 3 ? "…" : ""}`);
      const longest = Math.max(...still.map(item => this.now() - item.since));
      if (longest >= 7 * 86_400_000) lines.push("最久的一条已超过 7 天，建议换个渠道，或把它标成「不用等了」。");
    }
    // 同一批新增只提醒一次：key 里带当天首条事项，重复扫描不会刷屏，新冒出来的仍会单独提示。
    const day = new Date(this.now()).toISOString().slice(0, 10);
    deliver({ key: `waiting-for:${day}:${fresh[0]?.key ?? "batch"}`, source: "WaitingFor", title: "Dots · 还没回音的事",
      body: `新增 ${created.length} 条超过 ${settings.hours} 小时没有回音（等待中 ${waiting} 条）：\n${lines.join("\n")}` });
  }
}

/**
 * 生产存储：`dots_waiting_items` 表（`IF NOT EXISTS` 自建，不动 `user_version`）。
 * 只记「建过待办 / 已销号」的状态，邮件内容一个字都不落。
 */
export class SqliteWaitingStore implements WaitingStateStore {
  constructor(private readonly connection: Database.Database) {
    connection.exec(`CREATE TABLE IF NOT EXISTS dots_waiting_items(
      item_key TEXT PRIMARY KEY,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting',
      todo_title TEXT NOT NULL DEFAULT '',
      closed_at INTEGER)`);
  }

  openItems(): Array<{ key: string; title: string }> {
    return (this.connection.prepare("SELECT item_key, todo_title FROM dots_waiting_items WHERE status='waiting' ORDER BY first_seen_at")
      .all() as Array<{ item_key: string; todo_title: string }>)
      .map(row => ({ key: row.item_key, title: row.todo_title }));
  }

  markOpened(key: string, todoTitle: string, at: number): void {
    this.connection.prepare(`INSERT INTO dots_waiting_items(item_key,first_seen_at,last_seen_at,status,todo_title)
      VALUES (?,?,?,'waiting',?)
      ON CONFLICT(item_key) DO UPDATE SET last_seen_at=excluded.last_seen_at, todo_title=excluded.todo_title,
        status='waiting', closed_at=NULL`).run(key, at, at, todoTitle);
  }

  markClosed(key: string, status: "replied" | "closed", at: number): void {
    this.connection.prepare("UPDATE dots_waiting_items SET status=?, closed_at=?, last_seen_at=? WHERE item_key=?")
      .run(status, at, at, key);
  }
}
