import type { DotsUsageBudgetSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

/** 只读查询口：生产走 better-sqlite3，测试注入替身。 */
export interface UsageCurrencySource {
  query<T>(sql: string, params?: readonly unknown[]): T[];
}

export interface UsageTotals {
  cost: number;
  tokens: number;
  calls: number;
}

export interface UsageTaskTotal extends UsageTotals {
  taskId: string;
}

const day = 24 * 60 * 60_000;

/** 金额小，统一按 4 位小数展示，避免 $0.00 把真实消耗抹成 0。 */
export const formatUsd = (value: number): string => `$${value.toFixed(4)}`;

/**
 * 模型用量与额度哨兵。
 *
 * 直接查现有 usage_events（`idx_usage_events_ts` / `idx_usage_events_task_ts` 覆盖），
 * 每轮只做 3 条聚合查询：今日合计、近 7 日合计、窗口内单任务消耗 Top。
 */
export class UsageBudgetResident {
  private readonly notified = new Map<string, string>();

  constructor(private readonly dependencies: {
    settings: () => DotsUsageBudgetSettings | undefined;
    db: UsageCurrencySource;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  totals(since: number): UsageTotals {
    const row = this.dependencies.db.query<{ cost: number | null; tokens: number | null; calls: number | null }>(
      "SELECT COALESCE(SUM(cost_total),0) AS cost, COALESCE(SUM(total_tokens),0) AS tokens, COUNT(*) AS calls "
      + "FROM usage_events WHERE ts >= ?", [since])[0];
    return { cost: Number(row?.cost ?? 0), tokens: Number(row?.tokens ?? 0), calls: Number(row?.calls ?? 0) };
  }

  topTasks(since: number, limit = 3): UsageTaskTotal[] {
    return this.dependencies.db.query<{ task_id: string; cost: number | null; tokens: number | null; calls: number | null }>(
      "SELECT task_id, COALESCE(SUM(cost_total),0) AS cost, COALESCE(SUM(total_tokens),0) AS tokens, COUNT(*) AS calls "
      + "FROM usage_events WHERE ts >= ? AND task_id IS NOT NULL GROUP BY task_id ORDER BY cost DESC LIMIT ?",
      [since, limit]).map(row => ({ taskId: String(row.task_id),
      cost: Number(row.cost ?? 0), tokens: Number(row.tokens ?? 0), calls: Number(row.calls ?? 0) }));
  }

  /** 预算占用：只有设了上限才给百分比，没设就是 null（不伪造 0%）。 */
  occupancy(): { daily: number | null; weekly: number | null; today: UsageTotals; week: UsageTotals } {
    const settings = this.dependencies.settings();
    const now = this.now();
    const today = this.totals(now - day);
    const week = this.totals(now - 7 * day);
    const dailyLimit = settings?.dailyCostUsd ?? 0;
    const weeklyLimit = settings?.weeklyCostUsd ?? 0;
    return {
      today, week,
      daily: dailyLimit > 0 ? Math.round((today.cost / dailyLimit) * 100) : null,
      weekly: weeklyLimit > 0 ? Math.round((week.cost / weeklyLimit) * 100) : null,
    };
  }

  /** 超过任何一条上限时的告警（同一天同一类只推一次）。 */
  breaches(): Array<{ key: string; headline: string }> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return [];
    const dayKey = new Date(this.now()).toISOString().slice(0, 10);
    const { today, week } = this.occupancy();
    const breaches: Array<{ key: string; headline: string }> = [];
    if (settings.dailyCostUsd > 0 && today.cost >= settings.dailyCostUsd)
      breaches.push({ key: `usage:daily:${dayKey}`,
        headline: `今日模型费用 ${formatUsd(today.cost)} 已达上限 ${formatUsd(settings.dailyCostUsd)}（${today.calls} 次调用 / ${today.tokens} tokens）` });
    if (settings.weeklyCostUsd > 0 && week.cost >= settings.weeklyCostUsd)
      breaches.push({ key: `usage:weekly:${dayKey}`,
        headline: `近 7 日模型费用 ${formatUsd(week.cost)} 已达上限 ${formatUsd(settings.weeklyCostUsd)}` });
    if (settings.taskSurgeCostUsd > 0) {
      const windowStart = this.now() - settings.surgeWindowMinutes * 60_000;
      const [top] = this.topTasks(windowStart, 1);
      if (top && top.cost >= settings.taskSurgeCostUsd)
        breaches.push({ key: `usage:surge:${dayKey}:${top.taskId}`,
          headline: `任务 ${top.taskId} 在 ${settings.surgeWindowMinutes} 分钟内消耗 ${formatUsd(top.cost)}` });
    }
    return breaches;
  }

  /** dots_resident_read(source: "usage")：今天的用量与预算占用。 */
  read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { message: "模型用量常驻能力当前未开启。" };
    const { today, week, daily, weekly } = this.occupancy();
    return {
      today: { cost: today.cost, tokens: today.tokens, calls: today.calls },
      week: { cost: week.cost, tokens: week.tokens, calls: week.calls },
      limits: { dailyCostUsd: settings.dailyCostUsd, weeklyCostUsd: settings.weeklyCostUsd,
        taskSurgeCostUsd: settings.taskSurgeCostUsd, surgeWindowMinutes: settings.surgeWindowMinutes },
      occupancyPercent: { daily, weekly },
      topTasks: this.topTasks(this.now() - day).map(task => ({ taskId: task.taskId, cost: task.cost, tokens: task.tokens, calls: task.calls })),
    };
  }

  async selfTest(): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "用量常驻能力已开启" : "这项常驻能力当前未开启" }];
    try {
      const { today, week, daily, weekly } = this.occupancy();
      const top = this.topTasks(this.now() - day);
      checks.push({ name: "用量查询", ok: true, detail: `今日 ${today.calls} 次调用 / ${today.tokens} tokens` });
      checks.push({ name: "预算判定", ok: settings?.dailyCostUsd !== undefined,
        detail: `日上限 ${settings?.dailyCostUsd ? formatUsd(settings.dailyCostUsd) : "未设置"} · 占用 ${daily === null ? "—" : `${daily}%`}`
          + ` · 7 日上限 ${settings?.weeklyCostUsd ? formatUsd(settings.weeklyCostUsd) : "未设置"} · 占用 ${weekly === null ? "—" : `${weekly}%`}` });
      const samples = [
        { title: `今日 ${formatUsd(today.cost)} · ${today.tokens} tokens`, subtitle: `${today.calls} 次调用` },
        { title: `近 7 日 ${formatUsd(week.cost)} · ${week.tokens} tokens`, subtitle: "含今日" },
        ...top.slice(0, 1).map(task => ({ title: `Top 任务 ${task.taskId}`,
          subtitle: `${formatUsd(task.cost)} · ${task.tokens} tokens · ${task.calls} 次` })),
      ];
      return { status: enabled ? "pass" : "fail",
        summary: enabled ? `今日 ${formatUsd(today.cost)}，近 7 日 ${formatUsd(week.cost)}。` : "这项常驻能力当前未开启。",
        checks, samples,
        ...(enabled ? {} : { remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" }) };
    } catch (error) {
      return { status: "fail", summary: "读取用量表失败。",
        checks: [...checks, { name: "用量查询", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认本地数据库可读（重启 MyBuddy 会重建损坏的日志库）后重试。" };
    }
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "Usage" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    for (const breach of this.breaches()) {
      if (this.notified.get(breach.key)) continue;
      const top = this.topTasks(this.now() - day);
      this.notified.set(breach.key, new Date(this.now()).toISOString());
      deliver({ key: breach.key, source: "Usage", title: "Dots · 模型用量提醒",
        body: `${breach.headline}。今日消耗最多的任务：`
          + (top.length ? top.map(task => `${task.taskId} ${formatUsd(task.cost)}`).join("、") : "暂无") });
    }
  }
}
