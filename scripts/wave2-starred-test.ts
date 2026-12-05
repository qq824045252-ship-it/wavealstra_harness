/**
 * W2-A：消息星标的存储与切换、摘录规范化。
 *
 * 用真实 better-sqlite3 内存库跑 store，避免只测假实现。
 */
import Database from "better-sqlite3";
import { StarredMessageStore } from "../src/main/starred/StarredMessageStore";
import { STARRED_EXCERPT_MAX, starredExcerpt } from "../src/shared/starred-message";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

check("摘录折叠空白", starredExcerpt("  第一行\n\n  第二行  ") === "第一行 第二行");
check("摘录截断到 160 字", starredExcerpt("字".repeat(400)).length === STARRED_EXCERPT_MAX);

const db = new Database(":memory:");
const store = new StarredMessageStore(db);

check("初始为空", store.list().length === 0);
check("首次切换收藏成功", store.toggle({ taskId: "t1", messageId: "m1", excerpt: "  一段\n 话  " }).starred);
const rows = store.list();
check("列表带摘录与时间", rows.length === 1 && rows[0]!.excerpt === "一段 话" && rows[0]!.createdAt > 0);
check("再次切换即取消", store.toggle({ taskId: "t1", messageId: "m1", excerpt: "一段话" }).starred === false);
check("取消后列表为空", store.list().length === 0);

store.toggle({ taskId: "t1", messageId: "m1", excerpt: "一" });
store.toggle({ taskId: "t1", messageId: "m2", excerpt: "二" });
store.toggle({ taskId: "t2", messageId: "m1", excerpt: "三" });
check("同消息在不同任务各存一条", store.list().length === 3);
check("按收藏时间倒序", store.list()[0]!.taskId === "t2");
check("remove 命中返回 true", store.remove({ taskId: "t1", messageId: "m2" }));
check("remove 未命中返回 false", store.remove({ taskId: "t1", messageId: "nope" }) === false);
check("列表上限生效", store.list(1).length === 1);

const plan = db.prepare("EXPLAIN QUERY PLAN SELECT task_id,message_id,excerpt,created_at FROM starred_messages ORDER BY created_at DESC LIMIT ?").all(200) as Array<{ detail: string }>;
check("列表查询走 created 索引而非全表扫", plan.some(row => row.detail.includes("idx_starred_messages_created")));
const keyPlan = db.prepare("EXPLAIN QUERY PLAN DELETE FROM starred_messages WHERE task_id=? AND message_id=?").all("t1", "m1") as Array<{ detail: string }>;
check("按复合主键删除", keyPlan.some(row => /SEARCH starred_messages USING (COVERING )?INDEX/.test(row.detail)));

db.close();
console.log(`\nwave2-starred: ${passed} checks PASS`);
