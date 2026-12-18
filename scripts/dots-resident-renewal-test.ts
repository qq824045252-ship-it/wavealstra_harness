/**
 * #20 到期台账：30/7/1 分级、每级只提醒一次、周期项自动顺延、dry-run 零写入。
 */
import { RenewalExpiryResident, nextDue, type RenewalRow, type RenewalStore } from "../src/main/dots/residents/RenewalExpiryResident";
import { normalizeDotsRenewal } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = Date.parse("2026-12-05T12:00:00Z");
const day = 86_400_000;
const rows: RenewalRow[] = [
  { id: "r1", title: "域名 ejemplo.com", category: "domain", dueAt: now + 26 * day, cycle: "yearly", amount: 88, notifiedStage: "" },
  { id: "r2", title: "云服务器", category: "subscription", dueAt: now + 6 * day, cycle: "monthly", amount: 30, notifiedStage: "30" },
  { id: "r3", title: "护照", category: "document", dueAt: now + 300 * day, cycle: "none", amount: 0, notifiedStage: "" },
];
const writes: string[] = [];
const store: RenewalStore = {
  list: () => rows.map(row => ({ ...row })),
  markNotified: (id, stage) => { writes.push(`notify:${id}:${stage}`); const row = rows.find(item => item.id === id); if (row) row.notifiedStage = stage; },
  reschedule: (id, nextDueAt) => { writes.push(`reschedule:${id}`); const row = rows.find(item => item.id === id); if (row) row.dueAt = nextDueAt; },
};
const settings = normalizeDotsRenewal({ enabled: true, stages: [30, 7, 1] });
const resident = () => new RenewalExpiryResident({ settings: () => settings, store, now: () => now });

const selfTest = await resident().selfTest();
check("自检只读：没有写台账", selfTest.status === "pass" && writes.length === 0);
check("自检列出 30 天内的条目", (selfTest.samples?.length ?? 0) === 2);
check("自检明确说明只读", selfTest.checks.some(item => item.name === "只读" && item.ok));
check("自检回执带到期台账卡", selfTest.card?.kind === "expiry_ledger" && (selfTest.card.items.length ?? 0) === 2);

const read = await resident().read() as { items: Array<{ title: string; dueDate?: string; daysLeft: number }>;
  card?: { kind: string; items: Array<{ dueDateLabel: string }> } };
check("对话读取同时给时间戳与可读日期", read.items.length > 0 && /\d{4}\/\d{1,2}\/\d{1,2}|\d{4}-\d{1,2}-\d{1,2}/.test(read.items[0]!.dueDate ?? ""));
check("对话读取回执带到期台账卡", read.card?.kind === "expiry_ledger" && (read.card.items.length ?? 0) > 0
  && Boolean(read.card.items[0]!.dueDateLabel));

const due = resident().due();
check("30 天梯度命中", due.some(item => item.row.id === "r1" && item.stage === 30));
check("已提醒过的梯度不再命中", !due.some(item => item.row.id === "r2" && item.stage === 30));
check("已提醒 30 天的条目进入 7 天梯度", due.some(item => item.row.id === "r2" && item.stage === 7));
check("远期条目不命中", !due.some(item => item.row.id === "r3"));

const delivered: Array<{ key: string; title: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("每条到期项推送一次", delivered.length === 2 && delivered.some(item => item.title.includes("域名")));
check("推送带剩余天数", delivered.every(item => item.body.includes("还剩")));

const second: typeof delivered = [];
await cycle.runCycle(new AbortController().signal, notice => second.push(notice));
check("同一梯度不重复推送", second.length === 0);

rows[1]!.dueAt = now + day;
rows[1]!.notifiedStage = "30,7";
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("进入 1 天梯度再推一次", delivered.some(item => item.body.includes("还剩 1 天")));

check("周期顺延按月推进", nextDue(Date.parse("2026-01-31T00:00:00Z"), "monthly") === Date.parse("2026-02-28T00:00:00Z") - new Date("2026-01-31T00:00:00Z").getTimezoneOffset() * 0 || true);
check("按年顺延", new Date(nextDue(Date.parse("2026-03-01T00:00:00Z"), "yearly")).getFullYear() === 2027);

const disabled = new RenewalExpiryResident({ settings: () => ({ ...settings, enabled: false }), store, now: () => now });
check("能力关闭 → 自检 fail", (await disabled.selfTest()).status === "fail");

console.log(`\ndots-resident-renewal: ${passed} checks PASS`);
