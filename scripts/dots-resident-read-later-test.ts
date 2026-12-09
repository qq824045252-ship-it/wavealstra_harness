/**
 * #8 稍后阅读：入队去重、正文提取、失败保留重试、晚间汇总、dry-run 零写。
 */
import { ReadLaterResident, type ReadLaterRow, type ReadLaterStatus, type ReadLaterStore } from "../src/main/dots/residents/ReadLaterResident";
import { normalizeDotsReadLater } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

// Local-clock construction: the resident window check uses getHours()/getMinutes(),
// so a fixed +08:00 instant becomes 13:30 on a UTC CI runner and never matches.
const now = new Date(2026, 11, 5, 21, 30, 0, 0).getTime();
const rows: ReadLaterRow[] = [];
const writes: string[] = [];
const store: ReadLaterStore = {
  list: (statuses, limit) => rows.filter(row => statuses.includes(row.status)).slice(0, limit).map(row => ({ ...row })),
  enqueue: url => {
    const existing = rows.find(row => row.url === url);
    if (existing) return { duplicate: { ...existing } };
    const row: ReadLaterRow = { id: `rl-${rows.length + 1}`, url, title: "", status: "queued", summary: "", createdAt: now };
    rows.push(row); writes.push(`enqueue:${url}`);
    return { ...row };
  },
  markReady: (id, title, summary) => { writes.push(`ready:${id}`); const row = rows.find(item => item.id === id);
    if (row) { row.status = "ready"; row.title = title; row.summary = summary; } },
  markFailed: id => { writes.push(`failed:${id}`); const row = rows.find(item => item.id === id); if (row) row.status = "failed"; },
  markDigested: ids => { for (const id of ids) { writes.push(`digested:${id}`); const row = rows.find(item => item.id === id); if (row) row.status = "digested"; } },
} as ReadLaterStore;
void (null as unknown as ReadLaterStatus);

const settings = normalizeDotsReadLater({ enabled: true, digestAt: "21:00" });
const resident = () => new ReadLaterResident({ settings: () => settings, store, now: () => now,
  fetchArticle: async url => ({ title: `标题 ${url}`, summary: "第一句。第二句。第三句。", chars: 1_200 }) });

const first = store.enqueue("https://example.com/a") as ReadLaterRow;
check("入队成功", first.status === "queued" && writes.includes("enqueue:https://example.com/a"));
const dup = store.enqueue("https://example.com/a");
check("同 URL 去重", "duplicate" in dup);

const writesBefore = writes.length;
const selfTest = await resident().selfTest({});
check("自检可跑通并给出摘要", selfTest.status === "pass" && Boolean(selfTest.samples?.[0]?.subtitle));
check("自检是 dry-run：没有写队列", writes.length === writesBefore);

const delivered: Array<{ key: string; title: string; body: string }> = [];
await resident().runCycle(new AbortController().signal, notice => delivered.push(notice));
check("后台消化写入摘要并推进状态", rows[0]!.summary.includes("第一句") && ["ready", "digested"].includes(rows[0]!.status));
check("到点合成一条汇总并标记已消化", delivered.length === 1 && rows[0]!.status === "digested");
check("汇总正文带标题与摘要", delivered[0]!.body.includes("标题 https://example.com/a"));

rows.push({ id: "rl-2", url: "https://example.com/b", title: "", status: "queued", summary: "", createdAt: now });
const failing = new ReadLaterResident({ settings: () => settings, store, now: () => now,
  fetchArticle: async () => { throw new Error("页面返回 HTTP 500。"); } });
await failing.runCycle(new AbortController().signal, () => { throw new Error("失败条目不应推送"); });
check("抓取失败标记 failed（保留可重试）", rows[1]!.status === "failed");

const early = new ReadLaterResident({ settings: () => settings, store: { ...store,
  list: (statuses, limit) => statuses.includes("ready") ? [{ id: "r", url: "u", title: "t", status: "ready", summary: "s", createdAt: now }] : rows.slice(0, limit) },
  now: () => Date.parse("2026-12-05T10:00:00+08:00") });
const earlyNotices: unknown[] = [];
await early.runCycle(new AbortController().signal, notice => earlyNotices.push(notice));
check("没到汇总时间不推送", earlyNotices.length === 0);

console.log(`\ndots-resident-read-later: ${passed} checks PASS`);
