/**
 * #16 未回音跟进：超期捕获、建/顶待办、回复后自动销号、dry-run 零写入、重启后仍能对账。
 */
import { WaitingForResident, type WaitingItem, type WaitingStateStore } from "../src/main/dots/residents/WaitingForResident";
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
  { kind: "mail", key: "sent:1", title: "周报确认", since: now - 9 * 24 * HOUR, to: "zhang@x.com" },
  { kind: "mail", key: "sent:2", title: "合同盖章", since: now - 30 * HOUR, to: "sun@x.com" },
];
const writes: Array<{ op: string; key: string; title?: string; body?: string }> = [];
const ports = {
  sentMails: async () => ({ items: mails.map(item => ({ ...item, replied })),
    notes: { sent: 5, skippedSelf: 2, replied: replied ? 1 : 0 } }),
  reviewRequests: async () => [] as WaitingItem[],
  delegations: async () => [] as WaitingItem[],
  upsertTodo: async (input: { key: string; title: string; body: string }) => {
    writes.push({ op: "upsert", key: input.key, title: input.title, body: input.body });
    return "created" as const;
  },
  completeTodo: async (key: string) => { writes.push({ op: "complete", key }); },
};
/** 内存版对账表：重启后用同一份 store，验证老待办还能被销号。 */
const store: WaitingStateStore & { items: Map<string, string> } = {
  items: new Map<string, string>(),
  openItems() { return [...this.items].map(([key, title]) => ({ key, title })); },
  markOpened(key: string, title: string) { this.items.set(key, title); },
  markClosed(key: string) { this.items.delete(key); },
};
const resident = () => new WaitingForResident({ settings: () => settings, ports, now: () => now });

const selfTest = await resident().selfTest(new AbortController().signal);
check("只读扫描不写待办", selfTest.status === "pass" && writes.length === 0);
check("自检说明没有创建待办", selfTest.checks.some(item => item.name === "只读" && item.ok));
check("自检解释为什么不算", selfTest.checks.some(item => item.name === "排除" && item.detail.includes("发给自己 2")));
check("超期与即将超期分开计数", selfTest.summary.includes("1 条已超期"));

const delivered: Array<{ key: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("只对超期条目建待办", writes.length === 1 && writes[0]!.key === "sent:1");
check("待办正文带收件人与 key 标记", writes[0]!.body?.includes("发给 zhang@x.com") === true
  && writes[0]!.body?.includes("[[dots-waiting:sent:1]]") === true);
check("推送列出未回音事项", delivered.length === 1 && delivered[0]!.body.includes("周报确认") && !delivered[0]!.body.includes("合同盖章"));
check("推送带上发给了谁", delivered[0]!.body.includes("发给 zhang@x.com"));

const before = writes.length;
await cycle.runCycle(new AbortController().signal, () => { throw new Error("同一件事不该再推一次"); });
check("同一件事不重复建也不重复推", writes.length === before);

// 又有一封新的超期：这次只列新增，旧的归到「仍未回音」，超过 7 天给换渠道建议。
mails.push({ kind: "mail", key: "sent:3", title: "预算确认", since: now - 50 * HOUR, to: "li@x.com" });
const deliveredNext: Array<{ body: string }> = [];
await cycle.runCycle(new AbortController().signal, notice => deliveredNext.push(notice));
check("新一轮只把新增列成「新建」", deliveredNext.length === 1 && deliveredNext[0]!.body.includes("新建 · 预算确认")
  && !deliveredNext[0]!.body.includes("新建 · 周报确认"));
check("旧事单独归到「仍未回音」", deliveredNext[0]!.body.includes("仍未回音 1 条：周报确认"));
check("超过 7 天建议换渠道", deliveredNext[0]!.body.includes("建议换个渠道"));

const stored = new WaitingForResident({ settings: () => settings, ports, store, now: () => now });
await stored.runCycle(new AbortController().signal, () => undefined);
check("建过待办的事项记进对账表", store.items.has("sent:1"));
replied = true;
writes.length = 0;
const afterRestart = new WaitingForResident({ settings: () => settings, ports, store, now: () => now });
await afterRestart.runCycle(new AbortController().signal, () => undefined);
check("重启后对方回信仍能自动销号", writes.some(write => write.op === "complete" && write.key === "sent:1"));
check("销号后对账表不再留这条", !store.items.has("sent:1"));

const disabled = new WaitingForResident({ settings: () => ({ ...settings, enabled: false }), ports, now: () => now });
await disabled.runCycle(new AbortController().signal, () => { throw new Error("关闭时不应投递"); });
check("能力关闭 → 自检 fail 且不写", (await disabled.selfTest(new AbortController().signal)).status === "fail");

console.log(`\ndots-resident-waiting-for: ${passed} checks PASS`);
