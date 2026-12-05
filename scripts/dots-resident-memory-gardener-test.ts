/**
 * #18 记忆园丁：疑似过期/疑似重复识别、只读扫描、建议推送不落盘。
 * 数据库走替身，并断言整轮只发出 SELECT。
 */
import { MemoryGardenerResident, type MemoryGardenerSource } from "../src/main/dots/residents/MemoryGardenerResident";
import { normalizeDotsMemoryGardener } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = Date.parse("2026-12-05T12:00:00Z");
const day = 86_400_000;
const rows = [
  { id: "m1", title: "周会时间", content: "每周三 10:00 站会", kind: "fact", status: "active", updated_at: now - 2 * day },
  { id: "m2", title: "周会时间", content: "每周三 10:00 站会", kind: "fact", status: "active", updated_at: now - 3 * day },
  { id: "m3", title: "临时进度", content: "正在迁移 RSS 解析", kind: "progress", status: "active", updated_at: now - 200 * day },
  { id: "m4", title: "临时问题", content: "要不要加 IMAP", kind: "open_question", status: "active", updated_at: now - 150 * day },
  { id: "m5", title: "偏好", content: "回复尽量短", kind: "preference", status: "active", updated_at: now - 400 * day },
];
const sqls: string[] = [];
const db: MemoryGardenerSource = { query: <T,>(sql: string, params: readonly unknown[] = []): T[] => {
  sqls.push(sql);
  const limit = Number(params[0] ?? rows.length);
  return rows.slice(0, limit) as T[];
} };
const settings = normalizeDotsMemoryGardener({ enabled: true, staleDays: 90, duplicateThreshold: 0.8, checkDays: 7 });
const resident = () => new MemoryGardenerResident({ settings: () => settings, db, now: () => now });

const stale = resident().stale().map(row => row.id);
check("过期只算临时类记忆", stale.includes("m3") && stale.includes("m4"));
check("长期偏好不算过期", !stale.includes("m5"));
const duplicates = resident().duplicates();
check("同标题同内容识别为重复组", duplicates.length === 1 && duplicates[0]!.ids.includes("m1") && duplicates[0]!.ids.includes("m2"));

const read = resident().read() as { total: number; stale: { count: number }; duplicates: { count: number }; mode: string };
check("对话读取给出总条数与候选", read.total === 5 && read.stale.count === 2 && read.duplicates.count === 1);
check("明确标注只给建议", read.mode === "suggest");

const selfTest = await resident().selfTest();
check("自检通过并说明只读", selfTest.status === "pass" && selfTest.checks.some(item => item.name === "只读" && item.ok));
check("自检样例包含过期与重复", (selfTest.samples?.length ?? 0) >= 2);

const delivered: Array<{ key: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("建议每天只推一次", delivered.length === 1);
check("推送明确说明未改动记忆", delivered[0]!.body.includes("未改动任何记忆"));
check("只读：全程没有写语句", sqls.length > 0 && sqls.every(sql => /^SELECT /u.test(sql) && !/INSERT|UPDATE|DELETE/u.test(sql)));

const clean = new MemoryGardenerResident({ settings: () => settings, now: () => now,
  db: { query: <T,>() => [{ id: "x", title: "新事实", content: "刚刚记下", kind: "fact", status: "active", updated_at: now }] as T[] } });
const quiet: Array<unknown> = [];
await clean.runCycle(new AbortController().signal, notice => quiet.push(notice));
check("没有候选时不推送", quiet.length === 0);

const disabled = new MemoryGardenerResident({ settings: () => ({ ...settings, enabled: false }), db, now: () => now });
check("能力关闭 → 自检 fail", (await disabled.selfTest()).status === "fail");

console.log(`\ndots-resident-memory-gardener: ${passed} checks PASS`);
