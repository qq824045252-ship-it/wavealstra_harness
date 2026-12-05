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
}

export interface WaitingPorts {
  sentMails(signal: AbortSignal): Promise<WaitingItem[]>;
  reviewRequests(signal: AbortSignal): Promise<WaitingItem[]>;
  delegations(signal: AbortSignal): Promise<WaitingItem[]>;
  /** 建/顶一条跟进待办；已存在时只更新正文，不重复建。 */
  upsertTodo(input: { key: string; title: string; body: string; dueAt: number }): Promise<"created" | "updated">;
  /** 对方已回应：把对应待办标完成。 */
  completeTodo?(key: string): Promise<void>;
}

const HOUR = 3_600_000;

const label: Record<WaitingKind, string> = { mail: "邮件未回复", review: "PR 未 Review", delegation: "委派未结" };

/**
 * #16「发出去了没回音」跟进哨兵。
 *
 * 扫三类来源：已发邮件没有后续回复、未获 Review 的 PR、超时未结的委派。
 * 超过阈值就建/顶一条 dots_todos（同一 key 不重复建）；对方回应后自动把待办标完成。
 * 扫描本身只读，写入只发生在被判定超期的条目上。
 */
export class WaitingForResident {
  constructor(private readonly dependencies: {
    settings: () => DotsWaitingForSettings | undefined;
    ports: WaitingPorts;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private threshold(): number {
    return (this.dependencies.settings()?.hours ?? 48) * HOUR;
  }

  /** 汇总三类来源；超期与即将超期分开返回，供自检和推送使用。 */
  async scan(signal: AbortSignal): Promise<{ overdue: WaitingItem[]; soon: WaitingItem[]; waiting: number }> {
    const settings = this.dependencies.settings()!;
    const [mails, reviews, delegations] = await Promise.all([
      settings.trackMails ? this.dependencies.ports.sentMails(signal).catch(() => []) : Promise.resolve([]),
      settings.trackReviews ? this.dependencies.ports.reviewRequests(signal).catch(() => []) : Promise.resolve([]),
      settings.trackDelegations ? this.dependencies.ports.delegations(signal).catch(() => []) : Promise.resolve([]),
    ]);
    const items = [...mails, ...reviews, ...delegations].filter(item => !item.replied);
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
      hours: Math.round((this.now() - item.since) / HOUR) });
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
      checks.push({ name: "只读", ok: true, detail: "测试没有创建或修改任何待办" });
      const hours = (item: WaitingItem): number => Math.round((this.now() - item.since) / HOUR);
      const samples = [...overdue, ...soon].slice(0, 3).map(item => ({
        title: `${label[item.kind]} · ${item.title.slice(0, 60)}`, subtitle: `已等待 ${hours(item)} 小时` }));
      return { status: overdue.length ? "pass" : "warn",
        summary: overdue.length ? `${overdue.length} 条已超期，会建成跟进待办。` : "暂时没有超期条目。",
        checks, samples };
    } catch (error) {
      return { status: "fail", summary: "扫描来源失败。",
        checks: [...checks, { name: "扫描", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认邮件与任务服务可用后重试。" };
    }
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "WaitingFor" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    const { overdue, waiting } = await this.scan(signal);
    // 回应后自动销号：本次扫描里没出现的（或已 replied 的）直接标完成。
    const live = new Set(overdue.map(item => item.key));
    for (const [key, wasOverdue] of this.opened) {
      if (live.has(key) || !wasOverdue) continue;
      await this.dependencies.ports.completeTodo?.(key).catch(() => undefined);
      this.opened.delete(key);
    }
    if (!overdue.length) return;
    const created: string[] = [];
    for (const item of overdue.slice(0, 10)) {
      const result = await this.dependencies.ports.upsertTodo({ key: item.key,
        title: `跟进：${item.title.slice(0, 80)}`,
        body: `${label[item.kind]}，已等待 ${Math.round((this.now() - item.since) / HOUR)} 小时。`,
        dueAt: this.now() });
      this.opened.set(item.key, true);
      created.push(`${result === "created" ? "新建" : "更新"} · ${item.title.slice(0, 60)}`);
    }
    deliver({ key: `waiting-for:${new Date(this.now()).toISOString().slice(0, 10)}:${overdue.length}`,
      source: "WaitingFor", title: "Dots · 还没回音的事",
      body: `${overdue.length} 条超过 ${settings.hours} 小时没有回音（等待中 ${waiting} 条）：\n${created.join("\n")}` });
  }

  private readonly opened = new Map<string, boolean>();
}
