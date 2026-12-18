import type { DotsRenewalSettings } from "../../../shared/dots-residents";
import type { DotsRenewalCategory, DotsRenewalCycle, DotsRenewalDto } from "../../../shared/dots-renewals";
import type { DotsExpiryLedgerCardData } from "../../../shared/dots-resident-card";
import type Database from "better-sqlite3";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export type RenewalCategory = "subscription" | "domain" | "document" | "contract";
export type RenewalCycle = "none" | "monthly" | "yearly";

export interface RenewalRow {
  id: string;
  title: string;
  category: RenewalCategory;
  dueAt: number;
  cycle: RenewalCycle;
  amount: number;
  notifiedStage: string;
}

/** 台账存储：生产是 SQLite，测试注入内存实现。 */
export interface RenewalStore {
  list(): RenewalRow[];
  /** 记录已经提醒过的梯度（逗号分隔，如 "30,7"）。 */
  markNotified(id: string, stage: string): void;
  /** 周期顺延到下一个到期日。 */
  reschedule(id: string, nextDueAt: number): void;
}

const label: Record<RenewalCategory, string> = {
  subscription: "订阅", domain: "域名", document: "证件", contract: "合同",
};

/** 卡片里的周期说明：一次性项不写，避免“每月”／“每年”之外的噪声。 */
const cycleLabels: Record<RenewalCycle, string> = { none: "", monthly: "每月", yearly: "每年" };

const day = 86_400_000;

/** 周期顺延：按自然月/自然年推进，跨月末时收到当月最后一天。 */
export function nextDue(dueAt: number, cycle: RenewalCycle): number {
  if (cycle === "none") return dueAt;
  const date = new Date(dueAt);
  if (cycle === "monthly") {
    const dayOfMonth = date.getDate();
    const next = new Date(dueAt);
    next.setMonth(next.getMonth() + 1, 1);
    const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(dayOfMonth, lastDay));
    return next.getTime();
  }
  const next = new Date(dueAt);
  next.setFullYear(next.getFullYear() + 1);
  return next.getTime();
}

/**
 * 生产存储：dots_renewals 表（当前 schema only 的规矩下用 IF NOT EXISTS 自建，
 * 不动 AppDatabase 的 user_version，避免为一个功能重建整库）。
 */
export class SqliteRenewalStore implements RenewalStore {
  constructor(private readonly connection: Database.Database) {
    connection.exec(`CREATE TABLE IF NOT EXISTS dots_renewals(
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      cycle TEXT NOT NULL DEFAULT 'none',
      amount REAL NOT NULL DEFAULT 0,
      notified_stage TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_dots_renewals_due ON dots_renewals(due_at)`);
  }

  private project(row: Record<string, unknown>): RenewalRow {
    return { id: String(row.id), title: String(row.title), category: String(row.category) as RenewalCategory,
      dueAt: Number(row.due_at), cycle: String(row.cycle) as RenewalCycle, amount: Number(row.amount),
      notifiedStage: String(row.notified_stage ?? "") };
  }

  list(): RenewalRow[] {
    return (this.connection.prepare("SELECT id,title,category,due_at,cycle,amount,notified_stage FROM dots_renewals ORDER BY due_at")
      .all() as Array<Record<string, unknown>>).map(row => this.project(row));
  }

  markNotified(id: string, stage: string): void {
    this.connection.prepare("UPDATE dots_renewals SET notified_stage=?, updated_at=? WHERE id=?")
      .run(stage, Date.now(), id);
  }

  reschedule(id: string, nextDueAt: number): void {
    this.connection.prepare("UPDATE dots_renewals SET due_at=?, notified_stage='', updated_at=? WHERE id=?")
      .run(nextDueAt, Date.now(), id);
  }

  create(input: { id: string; title: string; category: DotsRenewalCategory; dueAt: number; cycle: DotsRenewalCycle; amount: number }): DotsRenewalDto {
    this.connection.prepare("INSERT INTO dots_renewals(id,title,category,due_at,cycle,amount,notified_stage,updated_at) VALUES (?,?,?,?,?,?,'',?)")
      .run(input.id, input.title, input.category, input.dueAt, input.cycle, input.amount, Date.now());
    return { id: input.id, title: input.title, category: input.category, dueAt: input.dueAt,
      cycle: input.cycle, amount: input.amount, notifiedStage: "" };
  }

  remove(id: string): void {
    this.connection.prepare("DELETE FROM dots_renewals WHERE id=?").run(id);
  }
}

/**
 * #20 订阅续费与证件 / 合同到期哨兵。
 *
 * 台账在 dots_renewals 表里（见 RenewalStore 的生产实现），按 30/7/1 天分级提醒，
 * 每个梯度只提醒一次（notified_stage 记录已提醒的梯度）；周期项提醒后自动顺延到下一期。
 * 自检严格只读：只统计与预览，不改任何行。
 */
export class RenewalExpiryResident {
  constructor(private readonly dependencies: {
    settings: () => DotsRenewalSettings | undefined;
    store: RenewalStore;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private stages(): number[] {
    const stages = this.dependencies.settings()?.stages ?? [30, 7, 1];
    return [...stages].sort((left, right) => right - left);
  }

  /** 命中「已进入某个梯度」的条目：daysLeft ≤ stage 且还没提醒过这个梯度。 */
  due(): Array<{ row: RenewalRow; daysLeft: number; stage: number }> {
    const now = this.now();
    const result: Array<{ row: RenewalRow; daysLeft: number; stage: number }> = [];
    for (const row of this.dependencies.store.list()) {
      const daysLeft = Math.ceil((row.dueAt - now) / day);
      if (daysLeft < 0) continue;
      const notified = new Set(row.notifiedStage.split(",").map(value => value.trim()).filter(Boolean));
      const stage = this.stages().find(candidate => daysLeft <= candidate && !notified.has(String(candidate)));
      if (stage !== undefined) result.push({ row, daysLeft, stage });
    }
    return result.sort((left, right) => left.daysLeft - right.daysLeft);
  }

  /** 台账 → 固定卡片：推送、自检、对话读取共用同一份构造（最多 6 条，一条提醒就能看完）。 */
  card(entries: Array<{ row: RenewalRow; daysLeft: number }>): DotsExpiryLedgerCardData {
    return { kind: "expiry_ledger", items: entries.slice(0, 6).map(item => ({
      id: item.row.id,
      title: item.row.title,
      categoryLabel: label[item.row.category],
      dueDateLabel: new Date(item.row.dueAt).toLocaleDateString(),
      daysLeft: item.daysLeft,
      ...(item.row.amount ? { amountCny: item.row.amount } : {}),
      cycleLabel: cycleLabels[item.row.cycle],
    })) };
  }

  async selfTest(): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "到期哨兵已开启" : "这项常驻能力当前未开启" }];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    try {
      const rows = this.dependencies.store.list();
      const now = this.now();
      const upcoming = rows.map(row => ({ row, daysLeft: Math.ceil((row.dueAt - now) / day) }))
        .filter(item => item.daysLeft >= 0 && item.daysLeft <= 30)
        .sort((left, right) => left.daysLeft - right.daysLeft);
      const overdue = rows.filter(row => row.dueAt < now);
      checks.push({ name: "台账", ok: true, detail: `${rows.length} 条记录` });
      checks.push({ name: "30 天内", ok: true, detail: `${upcoming.length} 条将触发提醒` });
      checks.push({ name: "已过期", ok: overdue.length === 0, detail: overdue.length ? `${overdue.length} 条已过期未处理` : "没有过期项" });
      checks.push({ name: "只读", ok: true, detail: "测试没有修改任何台账记录" });
      const samples = upcoming.slice(0, 3).map(item => ({ title: `${label[item.row.category]} · ${item.row.title}`,
        subtitle: `${item.daysLeft} 天后到期（${new Date(item.row.dueAt).toLocaleDateString()}）` }));
      return { status: overdue.length ? "warn" : "pass",
        summary: rows.length ? `台账 ${rows.length} 条，30 天内 ${upcoming.length} 条。` : "台账还是空的。",
        checks, samples, ...(upcoming.length ? { card: this.card(upcoming) } : {}) };
    } catch (error) {
      return { status: "fail", summary: "读取台账失败。",
        checks: [...checks, { name: "台账", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认本地数据库可读后重试。" };
    }
  }

  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { items: [], message: "到期哨兵当前未开启。" };
    const now = this.now();
    const rows = this.dependencies.store.list().map(row => ({ row, daysLeft: Math.ceil((row.dueAt - now) / day) }))
      .sort((left, right) => left.daysLeft - right.daysLeft);
    return { items: rows.map(item => ({ title: item.row.title, category: label[item.row.category],
      dueAt: item.row.dueAt,
      // 时间戳之外再给一个可读日期：模型不必自己把 epoch 换算成本地日期。
      dueDate: new Date(item.row.dueAt).toLocaleDateString("zh-CN"),
      daysLeft: item.daysLeft, cycle: item.row.cycle, amount: item.row.amount })),
      ...(rows.some(item => item.daysLeft >= 0) ? { card: this.card(rows.filter(item => item.daysLeft >= 0)) } : {}) };
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "Renewal";
    card?: DotsExpiryLedgerCardData }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    const due = this.due();
    if (!due.length) return;
    // 卡片列整本临近台账（最多 6 条），不只看本条：一条提醒里就能看完今天该续什么。
    const ledgerCard = this.card(due);
    for (const item of due) {
      const notified = item.row.notifiedStage ? `${item.row.notifiedStage},${item.stage}` : String(item.stage);
      this.dependencies.store.markNotified(item.row.id, notified);
      // 周期项：提醒到最末一级时顺延，避免过期后一直在「已过期」里躺着。
      if (item.row.cycle !== "none" && item.daysLeft <= Math.min(...this.stages()))
        this.dependencies.store.reschedule(item.row.id, nextDue(item.row.dueAt, item.row.cycle));
      deliver({ key: `renewal:${item.row.id}:${item.stage}`, source: "Renewal",
        title: `Dots · 到期提醒 · ${item.row.title}`,
        body: `${label[item.row.category]} · ${new Date(item.row.dueAt).toLocaleDateString()} 到期，还剩 ${item.daysLeft} 天`
          + `${item.row.amount ? `（¥${item.row.amount}）` : ""}。`,
        card: ledgerCard });
    }
  }
}
