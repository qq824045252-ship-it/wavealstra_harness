import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { DotsActivity } from "../src/main/dots/DotsActivity";
import { dotsActivityCounts, type DotsActivityItem } from "../src/shared/dots";

/**
 * 「所有任务」= Dots 委派 + 我自己发布、Dots 能读到的任务。
 * 这里用真实 SQLite 建最小表结构，只验证列表投影本身：状态、去重与权限过滤。
 */
const db = new Database(":memory:");
db.exec(`
  CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL,space_id TEXT,status TEXT,updated_at INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT NOT NULL);
  CREATE TABLE conversation_interactions(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,assistant_message_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'confirm',title TEXT NOT NULL,description TEXT,status TEXT NOT NULL,created_at INTEGER NOT NULL);
  CREATE TABLE dots_delegations(seq INTEGER PRIMARY KEY,operation_id TEXT NOT NULL,task_id TEXT NOT NULL,status TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',files TEXT NOT NULL DEFAULT '[]',created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
    interaction_id TEXT,goal_id TEXT);
  CREATE TABLE dots_target_controls(task_id TEXT PRIMARY KEY,state TEXT NOT NULL,operation_id TEXT NOT NULL);
  CREATE TABLE dots_tool_observations(operation_id TEXT PRIMARY KEY,at INTEGER NOT NULL,tool TEXT NOT NULL,phase TEXT NOT NULL);
  CREATE TABLE dots_dependency_waits(operation_id TEXT PRIMARY KEY,prerequisite_id TEXT NOT NULL,title TEXT NOT NULL,
    deadline_at INTEGER NOT NULL);
  CREATE TABLE dots_reply_events(event_key TEXT,operation_id TEXT,task_id TEXT,status TEXT,settled INTEGER,
    interaction_id TEXT,snapshot TEXT,reply TEXT);
  CREATE TABLE dots_followup_plans(operation_id TEXT PRIMARY KEY,plan TEXT);
  CREATE TABLE works(work_id TEXT PRIMARY KEY,lifecycle TEXT,closure_conclusion TEXT);
  CREATE TABLE dots_tracked_tasks(task_id TEXT PRIMARY KEY NOT NULL,created_at INTEGER NOT NULL);
`);

const space = db.prepare("INSERT INTO spaces(id,name) VALUES(?,?)");
const task = db.prepare("INSERT INTO tasks(id,title,space_id,status,updated_at) VALUES(?,?,?,?,?)");
const interaction = db.prepare(`INSERT INTO conversation_interactions(id,task_id,assistant_message_id,title,description,status,created_at)
  VALUES(?,?,?,?,?,'pending',?)`);
const delegation = db.prepare(`INSERT INTO dots_delegations(seq,operation_id,task_id,status,text,created_at,updated_at)
  VALUES(?,?,?,?,?,?,?)`);
const now = Date.now();
const at = offset => now - offset * 1_000;
space.run("sp-own", "运营工作");
task.run("delegated-task", "为恒逸能源整理方案", "sp-own", "completed", at(9));
task.run("delegated-delivered", "已交付的委派", "sp-own", "completed", at(10));
task.run("mine-completed", "我自己发布的任务", "sp-own", "completed", at(1));
task.run("mine-stopped", "我自己停下的任务", "sp-own", "stopped", at(2));
task.run("mine-failed", "我自己失败的任务", "sp-own", "failed", at(3));
task.run("mine-planned", "还没开始的任务", "sp-own", null, at(4));
task.run("mine-waiting", "等我回答的任务", "sp-own", "in_progress", at(5));
task.run("bound-task", "工作流绑定的任务", "sp-own", "completed", at(6));
task.run("hidden-task", "看不见的任务", "sp-own", "completed", at(7));
task.run("archived-task", "归档任务", "sp-own", "completed", at(8));
db.prepare("UPDATE tasks SET archived=1 WHERE id='archived-task'").run();
interaction.run("ask-1", "mine-waiting", "answer-1", "按含税口径审阅吗？", "合同口径待确认", at(5));
delegation.run(1, "operation-1", "delegated-task", "running", "正在整理方案", at(9), at(9));
delegation.run(2, "operation-2", "delegated-delivered", "completed", "已确认交付内容", at(10), at(10));
db.prepare(`INSERT INTO dots_reply_events(event_key,operation_id,task_id,status,settled,interaction_id,snapshot,reply)
  VALUES(?,?,?,?,1,NULL,?,NULL)`).run("event-2", "operation-2", "delegated-delivered", "completed",
  JSON.stringify({ delivered: "conclusion", deliveryKey: "delivery-2", deliveredAt: at(10), fileCount: 0 }));
// 只有用户明确交给 Dots 的任务才进列表；绑定/隐藏/归档的任务即使登记了也不能出现。
const trackedTasks = new Set(["mine-completed", "mine-waiting", "mine-planned", "bound-task", "hidden-task", "archived-task"]);
const track = db.prepare("INSERT INTO dots_tracked_tasks(task_id,created_at) VALUES(?,?)");
for (const id of trackedTasks) track.run(id, now);

const store = new DotsActivity(db, id => id !== "hidden-task", () => undefined, {
  tracked: id => trackedTasks.has(id),
  tracks: id => id !== "bound-task",
  busy: () => false,
});
const items = store.list();
const byId = new Map(items.map(item => [item.taskId, item]));
const state = (id: string) => (byId.get(id) as DotsActivityItem | undefined)?.state;

assert.deepEqual([...byId.keys()].sort(), ["delegated-task", "delegated-delivered", "mine-completed", "mine-planned", "mine-waiting"].sort(),
  "只有 Dots 委派的任务和用户交给 Dots 追踪的任务进列表；没交给 Dots 的、绑定、隐藏与归档的任务都不出现");
assert.equal(items.filter(item => item.taskId === "delegated-task").length, 1, "有委派的任务不会被普通任务再列一次");
assert.equal(state("delegated-task"), "running");
assert.equal(state("delegated-delivered"), "delivered");
assert.equal(state("mine-completed"), "completed");
assert.equal(state("mine-waiting"), "waiting");
assert.equal(state("mine-planned"), "planned");
for (const id of ["mine-stopped", "mine-failed"])
  assert.equal(byId.has(id), false, `${id} 没交给 Dots，不应出现在所有任务里`);
const waiting = byId.get("mine-waiting");
assert.deepEqual(waiting && "target" in waiting ? waiting.target : undefined,
  { taskId: "mine-waiting", messageId: "answer-1", interactionId: "ask-1" }, "等待回复指向原任务里真正待回答的问题");
assert.match(waiting?.summary ?? "", /含税口径/, "等待回复的摘要就是问题本身");
assert.equal(byId.get("mine-completed")?.space, "运营工作");
assert.equal(byId.get("mine-completed")?.summary, "", "普通任务不编造 Dots 的交付摘要");
assert.deepEqual(items.map(item => item.updatedAt), [...items.map(item => item.updatedAt)].sort((a, b) => b - a),
  "列表按最近活动排序");
assert.deepEqual(dotsActivityCounts(items), { active: 3, completed: 2, other: 0 },
  "表头角标把运行中、等回复、待开始算作进行中，把已完成的普通任务算作已完成");
assert.deepEqual(dotsActivityCounts([{ state: "failed" }, { state: "stopped" }, { state: "superseded" }]),
  { active: 0, completed: 0, other: 3 }, "失败、已停止、已改向不冒充进行中");

// 清空已完成：只收起做完的条目，进行中照常留着；任务之后有新活动会回到列表。
assert.equal(store.clearCompleted(now), 2, "已交付的委派和已完成的普通任务一起收起");
const afterClear = store.list();
assert.equal(afterClear.some(item => item.taskId === "mine-completed"), false, "已完成的条目从列表里收起");
assert.equal(afterClear.some(item => item.taskId === "delegated-delivered"), false, "已交付的委派也从列表里收起");
assert.deepEqual(afterClear.map(item => item.state).sort(), ["planned", "running", "waiting"], "进行中的条目不受影响");
db.prepare("UPDATE tasks SET updated_at=? WHERE id='mine-completed'").run(now + 60_000);
assert.equal(store.list().some(item => item.taskId === "mine-completed"), true, "任务之后又有新活动时重新出现");

// 单条清理：任意状态都能收起，只影响指定的那条；有新活动会重新出现。
const beforeDismiss = store.list();
assert.equal(store.dismiss("mine-completed", now + 120_000), true, "已完成的条目可以收起");
assert.equal(store.dismiss("operation-1", now + 120_000), true, "运行中的条目也可以清理");
assert.equal(store.dismiss("mine-planned", now + 120_000), true, "待开始的条目也可以清理");
const afterDismiss = store.list();
assert.equal(afterDismiss.some(item => item.taskId === "mine-completed"), false, "指定的已完成条目从列表里收起");
assert.equal(afterDismiss.some(item => item.taskId === "delegated-task"), false, "运行中的条目也能从列表里清理");
assert.equal(afterDismiss.some(item => item.taskId === "mine-planned"), false, "待开始的条目也能从列表里清理");
assert.equal(afterDismiss.some(item => item.taskId === "mine-waiting"), true, "没有被清理的条目不受影响");
assert.equal(afterDismiss.length, beforeDismiss.length - 3, "只影响被清理的条目");
task.run("mine-late-failed", "后来失败的任务", "sp-own", "failed", now - 500);
db.prepare("INSERT INTO dots_tracked_tasks(task_id,created_at) VALUES(?,?)").run("mine-late-failed", now);
trackedTasks.add("mine-late-failed");
assert.equal(store.list().some(item => item.taskId === "mine-late-failed"), true, "失败的任务本来在列表里");
assert.equal(store.dismiss("mine-late-failed", now + 120_000), true, "失败的任务也能单独收起");
assert.equal(store.list().some(item => item.taskId === "mine-late-failed"), false);
assert.equal(store.dismiss("not-in-the-list", now + 120_000), false, "列表里没有的 id 不会有任何效果");

// 追踪中的普通任务应暴露流式实时预览与完成总结。
task.run("mine-streaming", "正在写的方案", "sp-own", "in_progress", now + 200_000);
db.prepare("INSERT INTO dots_tracked_tasks(task_id,created_at) VALUES(?,?)").run("mine-streaming", now + 200_000);
trackedTasks.add("mine-streaming");
task.run("mine-summarized", "刚做完的方案", "sp-own", "completed", now + 200_000);
db.prepare("INSERT INTO dots_tracked_tasks(task_id,created_at) VALUES(?,?)").run("mine-summarized", now + 200_000);
trackedTasks.add("mine-summarized");
const liveStore = new DotsActivity(db, id => id !== "hidden-task", () => undefined, {
  tracked: id => trackedTasks.has(id),
  tracks: id => id !== "bound-task",
  busy: id => id === "mine-streaming",
  liveOutput: id => id === "mine-streaming" ? { text: "正在生成镇海炼化对比章节…", active: true } : undefined,
  lastActivityAt: id => id === "mine-streaming" ? now + 205_000 : undefined,
  latestSummary: id => id === "mine-summarized" ? "已完成方案初稿并核对全部参数。" : undefined,
});
const liveById = new Map(liveStore.list().map(item => [item.taskId, item]));
const streamingItem = liveById.get("mine-streaming");
assert.equal(streamingItem?.state, "running");
assert.deepEqual(streamingItem?.presentation, { phase: "streaming", text: "正在生成镇海炼化对比章节…", active: true });
assert.equal(streamingItem && "lastActivityAt" in streamingItem ? streamingItem.lastActivityAt : undefined, now + 205_000);
const summarizedItem = liveById.get("mine-summarized");
assert.equal(summarizedItem?.state, "completed");
assert.deepEqual(summarizedItem?.presentation, { phase: "summary", text: "已完成方案初稿并核对全部参数。" });

db.close();
console.log("PASS All tasks lists Dots delegations and only the tasks the user handed to Dots, with their own state and no invented deliveries.");
