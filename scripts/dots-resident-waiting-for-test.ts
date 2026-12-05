/**
 * #16 未回音跟进：超期捕获、建/顶待办、回复后自动销号、dry-run 零写入。
 */
import { WaitingForResident, type WaitingItem } from "../src/main/dots/residents/WaitingForResident";
import { normalizeDotsWaitingFor } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = Date.parse("2026-12-05T12:00:00Z");
const HOUR = 3_600_000;
const settings = normalizeDotsWaitingFor({ enabled: true, hours: 48 });
let replied = false;
const mails: WaitingItem[] = [
  { kind: "mail", key: "sent:1", title: "周报确认", since: now - 60 * HOUR },
  { kind: "mail", key: "sent:2", title: "合同盖章", since: now - 30 * HOUR },
];
const writes: Array<{ op: string; key: string }> = [];
const ports = {
  sentMails: async () => mails.map(item => ({ ...item, replied })),
  reviewRequests: async () => [] as WaitingItem[],
  delegations: async () => [] as WaitingItem[],
  upsertTodo: async (input: { key: string }) => { writes.push({ op: "upsert", key: input.key }); return "created" as const; },
  completeTodo: async (key: string) => { writes.push({ op: "complete", key }); },
};
const resident = () => new WaitingForResident({ settings: () => settings, ports, now: () => now });

const selfTest = await resident().selfTest(new AbortController().signal);
check("只读扫描不写待办", selfTest.status === "pass" && writes.length === 0);
check("自检说明没有创建待办", selfTest.checks.some(item => item.name === "只读" && item.ok));
check("超期与即将超期分开计数", selfTest.summary.includes("1 条已超期"));

const delivered: Array<{ key: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("只对超期条目建待办", writes.length === 1 && writes[0]!.key === "sent:1");
check("推送列出未回音事项", delivered.length === 1 && delivered[0]!.body.includes("周报确认") && !delivered[0]!.body.includes("合同盖章"));

replied = true;
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("对方回复后自动把待办标完成", writes.some(write => write.op === "complete" && write.key === "sent:1"));

const disabled = new WaitingForResident({ settings: () => ({ ...settings, enabled: false }), ports, now: () => now });
await disabled.runCycle(new AbortController().signal, () => { throw new Error("关闭时不应投递"); });
check("能力关闭 → 自检 fail 且不写", (await disabled.selfTest(new AbortController().signal)).status === "fail");

console.log(`\ndots-resident-waiting-for: ${passed} checks PASS`);
