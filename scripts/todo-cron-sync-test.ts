/**
 * Dots 一次性提醒 ↔ 待办收件箱的单事务联动。
 *
 * 覆盖：计划创建即建卡、改时间同步、停用归档、到点通知折叠回原卡、
 * 推后顺延计划、提前完成停用计划。所有断言都直接读 SQLite 行，走真实写路径。
 */
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { captureDotsTodo } from "../src/main/todo/TodoCapture";
import { syncCronReminderTodo, archiveCronReminder } from "../src/main/todo/CronTodoSync";
import { disableLinkedPlan, retimeLinkedPlan } from "../src/main/todo/TodoInboxService";
import { DEFAULT_DOTS_TODO_SETTINGS } from "../src/shared/todo-domain";

const db = new Database(":memory:");
db.exec(`
CREATE TABLE dots_todos (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('reminder','digest','task','manual')),
  source_id TEXT, merge_key TEXT, source_ref TEXT,
  status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox','doing','done','archived')),
  priority TEXT, due_at INTEGER, snoozed_until INTEGER, read_at INTEGER,
  claimed_at INTEGER, last_reminded_at INTEGER,
  follow_up_count INTEGER NOT NULL DEFAULT 0, merged_count INTEGER NOT NULL DEFAULT 1,
  task_id TEXT, project_todo_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER
);
CREATE UNIQUE INDEX dots_todos_source ON dots_todos(source_id) WHERE source_id IS NOT NULL;
CREATE UNIQUE INDEX dots_todos_active_merge ON dots_todos(merge_key)
  WHERE merge_key IS NOT NULL AND status IN ('inbox','doing');
CREATE TABLE cron_jobs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL,
  schedule_type TEXT NOT NULL, schedule_expr TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  space_id TEXT, cwd TEXT, enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_run_at INTEGER, execution_json TEXT
);
`);

const now = new Date(2026, 11, 4, 10, 0).getTime();
const fire = now + 2 * 3_600_000;
const plan = "plan-site-record";

function saveOnce(id: string, name: string, prompt: string, at: number, target = "mybuddy-dots", enabled = 1) {
  db.prepare(`INSERT INTO cron_jobs(id,name,prompt,schedule_type,schedule_expr,timezone,enabled,created_at,updated_at,execution_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, name, prompt, "at", new Date(at).toISOString(), "Asia/Shanghai",
    enabled, now, now, JSON.stringify({ sourceTaskId: "mybuddy-dots", target: { kind: "task", taskId: target } }));
}

const card = () => db.prepare("SELECT * FROM dots_todos WHERE merge_key=?").get(`cron:${plan}`) as
  { id: string; title: string; body: string | null; status: string; due_at: number | null; snoozed_until: number | null; read_at: number | null; merged_count: number } | undefined;

saveOnce(plan, "网站备案提醒", "提醒我提交备案材料", fire);
syncCronReminderTodo(db, plan, now);
const created = card();
assert.ok(created, "计划创建即生成待办卡");
assert.equal(created.title, "网站备案提醒");
assert.equal(created.body, "提醒我提交备案材料");
assert.equal(created.status, "inbox");
assert.equal(created.due_at, fire);
assert.equal(created.snoozed_until, fire, "到点前用 snooze 顶住跟催");
assert.equal(created.read_at, null);

// 修改计划时间与文案：同一张卡原地更新，不产生第二张卡。
const later = fire + 3_600_000;
db.prepare("UPDATE cron_jobs SET schedule_expr=?, name=? WHERE id=?").run(new Date(later).toISOString(), "网站备案最后一天", plan);
syncCronReminderTodo(db, plan, now + 1_000);
const updated = card();
assert.ok(updated);
assert.equal(updated.id, created.id);
assert.equal(updated.title, "网站备案最后一天");
assert.equal(updated.due_at, later);
assert.equal((db.prepare("SELECT count(*) AS n FROM dots_todos").get() as { n: number }).n, 1);

// 到点通知：还原 cron 合并键，折叠回原卡并清掉 snooze。
const trigger = { id: "notification-fire", type: "reminder.due", sourceId: plan,
  dedupeKey: `dots-timer:${plan}:2026-12-04T15:00:00.000Z`, title: "网站备案最后一天", body: "定时跟进已到期。", createdAt: later };
captureDotsTodo(db, trigger, DEFAULT_DOTS_TODO_SETTINGS);
const fired = card();
assert.ok(fired);
assert.equal(fired.id, created.id, "触发通知不新开一张卡");
assert.equal(fired.snoozed_until, null, "到点后露出跟催");
assert.equal(fired.merged_count, 2);
assert.equal((db.prepare("SELECT count(*) AS n FROM dots_todos").get() as { n: number }).n, 1);

// 推后：同一事务里顺延一次性计划的触发时间。
const snoozed = later + 86_400_000;
assert.equal(retimeLinkedPlan(db, created.id, snoozed, now), true);
assert.equal((db.prepare("SELECT schedule_expr FROM cron_jobs WHERE id=?").get(plan) as { schedule_expr: string }).schedule_expr,
  new Date(snoozed).toISOString());

// 提前完成：停用一次性计划，不再到点打扰。
assert.equal(disableLinkedPlan(db, created.id, now), undefined);
assert.equal((db.prepare("SELECT enabled FROM cron_jobs WHERE id=?").get(plan) as { enabled: number }).enabled, 0);

// 停用/删除计划：归档活跃卡。
db.prepare("UPDATE cron_jobs SET enabled=1 WHERE id=?").run(plan);
db.prepare("UPDATE dots_todos SET status='inbox' WHERE id=?").run(created.id);
archiveCronReminder(db, plan, now);
assert.equal(card()?.status, "archived");

// 非 Dots 目标或不存在的计划不建卡。
saveOnce("plan-other", "普通提醒", "提醒我", fire, "task-1");
syncCronReminderTodo(db, "plan-other", now);
assert.equal((db.prepare("SELECT count(*) AS n FROM dots_todos WHERE merge_key='cron:plan-other'").get() as { n: number }).n, 0);
syncCronReminderTodo(db, "missing-plan", now);

console.log("PASS one-shot cron reminder creates, updates, folds trigger notices, snoozes, completes and archives one todo card");
