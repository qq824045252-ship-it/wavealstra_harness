/**
 * #10 模型用量与额度哨兵：聚合、预算占用、突增判定、去重推送、关闭时不推。
 * 数据库用替身（真实 SQL 的索引路径由 test:db-query-plan 覆盖）。
 */
import { UsageBudgetResident, type UsageCurrencySource } from "../src/main/dots/residents/UsageBudgetResident";
import { normalizeDotsUsageBudget } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = Date.parse("2026-12-05T12:00:00Z");
const events = [
  { task_id: "task-a", cost: 3.2, tokens: 90_000, ts: now - 60_000 },
  { task_id: "task-b", cost: 1.1, tokens: 30_000, ts: now - 3_600_000 },
  { task_id: "task-a", cost: 2.4, tokens: 70_000, ts: now - 26 * 3_600_000 },
];
const sqls: string[] = [];
const db: UsageCurrencySource = { query: <T,>(sql: string, params: readonly unknown[] = []): T[] => {
  sqls.push(sql);
  const since = Number(params[0] ?? 0);
  const limit = Number(params[1] ?? 3);
  const scoped = events.filter(event => event.ts >= since);
  if (sql.includes("GROUP BY task_id")) {
    const byTask = new Map<string, { cost: number; tokens: number; calls: number }>();
    for (const event of scoped) {
      const current = byTask.get(event.task_id) ?? { cost: 0, tokens: 0, calls: 0 };
      byTask.set(event.task_id, { cost: current.cost + event.cost, tokens: current.tokens + event.tokens, calls: current.calls + 1 });
    }
    return [...byTask].map(([task_id, total]) => ({ task_id, ...total }))
      .sort((a, b) => b.cost - a.cost).slice(0, limit) as T[];
  }
  return [{ cost: scoped.reduce((sum, event) => sum + event.cost, 0), tokens: scoped.reduce((sum, event) => sum + event.tokens, 0),
    calls: scoped.length }] as T[];
} };

const settings = normalizeDotsUsageBudget({ enabled: true, dailyCostUsd: 3, weeklyCostUsd: 10,
  taskSurgeCostUsd: 2, surgeWindowMinutes: 30, checkMinutes: 10 });
const resident = () => new UsageBudgetResident({ settings: () => settings, db, now: () => now });

const today = resident().totals(now - 86_400_000);
check("今日合计按时间窗口聚合", today.calls === 2 && Math.abs(today.cost - 4.3) < 1e-9);
const week = resident().totals(now - 7 * 86_400_000);
check("近 7 日合计包含更早事件", week.calls === 3 && Math.abs(week.cost - 6.7) < 1e-9);
check("今日 Top 任务排序正确", resident().topTasks(now - 86_400_000)[0]!.taskId === "task-a");

const occupancy = resident().occupancy();
check("日预算占用按上限计算", occupancy.daily === Math.round((4.3 / 3) * 100));
check("周预算占用按上限计算", occupancy.weekly === Math.round((6.7 / 10) * 100));

const breaches = resident().breaches().map(item => item.key.split(":")[1]);
check("超日上限触发", breaches.includes("daily"));
check("单任务突增触发", breaches.includes("surge"));

const delivered: Array<{ key: string; title: string; body: string; source: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("同一天同一类只推一次", delivered.length > 0 && delivered.length === new Set(delivered.map(item => item.key)).size);
check("推送带 Top 任务", delivered.some(item => item.body.includes("task-a")));

const off = new UsageBudgetResident({ settings: () => ({ ...settings, enabled: false }), db, now: () => now });
await off.runCycle(new AbortController().signal, () => { throw new Error("关闭时不应投递"); });
check("能力关闭时不投递", true);
const closed = await off.selfTest();
check("能力关闭 → 自检 fail", closed.status === "fail");

const read = resident().read() as { today: { cost: number }; occupancyPercent: { daily: number | null } };
check("对话读取返回今日消耗与占用", Math.abs(read.today.cost - 4.3) < 1e-9 && read.occupancyPercent.daily === 143);
check("查询语句都是只读聚合", sqls.every(sql => /^SELECT /u.test(sql) && !/DELETE|UPDATE|INSERT/u.test(sql)));

console.log(`\ndots-resident-usage: ${passed} checks PASS`);
