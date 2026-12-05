/**
 * #5 会前备忘：5 行以内正文、每场只推一次、关联源命中数。
 */
import { MeetingPrepResident, type PrepEvent } from "../src/main/dots/residents/MeetingPrepResident";
import { normalizeDotsMeetingPrep } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = Date.parse("2026-12-05T12:00:00Z");
const event: PrepEvent = { id: "evt-1", title: "产品评审", startAt: now + 20 * 60_000,
  attendees: ["alice@example.com", "bob@example.com"] };
const settings = normalizeDotsMeetingPrep({ enabled: true, leadMinutes: 30 });
const resident = () => new MeetingPrepResident({ settings: () => settings, now: () => now, ports: {
  events: async () => [event],
  mails: async () => [{ subject: "评审材料 v2", from: "alice@example.com" }],
  memories: async () => [{ title: "评审关注性能" }],
  todos: async () => [{ title: "补齐埋点" }],
} });

const selfTest = await resident().selfTest(new AbortController().signal);
check("自检生成备忘并列出关联命中数", selfTest.status === "pass"
  && selfTest.checks.some(item => item.detail.includes("邮件 1") && item.detail.includes("待办 1")));
check("样例是 5 行以内的备忘卡", (selfTest.samples?.[0]?.subtitle?.split("\n").length ?? 9) <= 5);

const notices: Array<{ key: string; title: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("同一场会议只推一次", notices.length === 1 && notices[0]!.title.includes("产品评审"));
check("正文含参会人与关联条目", notices[0]!.body.includes("alice@example.com") && notices[0]!.body.includes("评审材料 v2"));

const farEvent = new MeetingPrepResident({ settings: () => settings, now: () => now, ports: {
  events: async () => [{ ...event, startAt: now + 3 * 3_600_000 }],
  mails: async () => [], memories: async () => [], todos: async () => [],
} });
const quiet: unknown[] = [];
await farEvent.runCycle(new AbortController().signal, notice => quiet.push(notice));
check("还没到提前窗口时不推", quiet.length === 0);

const empty = new MeetingPrepResident({ settings: () => settings, now: () => now, ports: {
  events: async () => [], mails: async () => [], memories: async () => [], todos: async () => [],
} });
const warn = await empty.selfTest(new AbortController().signal);
check("没有日程时给出 warn", warn.status === "warn");

const disabled = new MeetingPrepResident({ settings: () => ({ ...settings, enabled: false }), now: () => now,
  ports: { events: async () => [event], mails: async () => [], memories: async () => [], todos: async () => [] } });
check("能力关闭 → 自检 fail", (await disabled.selfTest(new AbortController().signal)).status === "fail");

console.log(`\ndots-resident-meeting-prep: ${passed} checks PASS`);
