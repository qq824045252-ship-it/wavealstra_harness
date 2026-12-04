import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { DOTS_TASK_ID } from "../../shared/dots";
import type { CronJobDto } from "../../shared/agent-ipc";

const cronMerge = "cron:";

/** 一条 enabled 的 Dots 一次性提醒 → (title, body, fireAt)；其它计划返回 undefined。 */
export function dotsOnceReminder(job: CronJobDto | undefined): { title: string; body?: string; fireAt: number } | undefined {
  if (!job || job.scheduleType !== "at" || !job.enabled) return undefined;
  if (job.sourceTaskId !== DOTS_TASK_ID || job.target?.kind !== "task" || job.target.taskId !== DOTS_TASK_ID) return undefined;
  const title = job.name.trim();
  if (!title) return undefined;
  const fireAt = Date.parse(job.scheduleExpr);
  if (!Number.isFinite(fireAt)) return undefined;
  return { title, body: job.prompt || undefined, fireAt };
}

/**
 * 计划写入后，在同一个事务里把当前行同步成待办卡片（或归档）。
 * 调用方不必判断计划类型；通知触发时再由 capture 折叠回这张卡。
 */
export function syncCronReminderTodo(db: Database.Database, planId: string, now = Date.now()): void {
  const row = db.prepare("SELECT * FROM cron_jobs WHERE id=?").get(planId) as CronJobRow | undefined;
  const job = row ? toCronJob(row) : undefined;
  const reminder = dotsOnceReminder(job);
  if (!reminder) {
    archiveCronReminder(db, planId, now);
    return;
  }
  const title = reminder.title.slice(0, 200);
  const body = reminder.body?.slice(0, 4000) ?? null;
  const mergeKey = `${cronMerge}${planId}`;
  const active = db.prepare(`SELECT id FROM dots_todos WHERE merge_key=? AND status IN ('inbox','doing') LIMIT 1`)
    .get(mergeKey) as { id: string } | undefined;
  if (active) {
    db.prepare(`UPDATE dots_todos SET title=?, body=?, due_at=?, snoozed_until=?,
      source_ref=?, updated_at=? WHERE id=?`)
      .run(title, body, reminder.fireAt, reminder.fireAt, planId, now, active.id);
    return;
  }
  db.prepare(`INSERT INTO dots_todos(id,title,body,source_kind,merge_key,source_ref,status,due_at,
    snoozed_until,follow_up_count,merged_count,created_at,updated_at)
    VALUES (?,?,?,'reminder',?,?,'inbox',?,?,0,1,?,?)`)
    .run(`todo-${randomUUID().replaceAll("-", "").toLowerCase()}`, title, body, mergeKey, planId,
      reminder.fireAt, reminder.fireAt, now, now);
}

/** 计划被删除、停用或不再是 Dots 一次性提醒：归档活跃卡，别留一张永远不会到点的提醒。 */
export function archiveCronReminder(db: Database.Database, planId: string, now = Date.now()): void {
  db.prepare(`UPDATE dots_todos SET status='archived', updated_at=?
    WHERE merge_key=? AND status IN ('inbox','doing')`).run(now, `${cronMerge}${planId}`);
}

interface CronJobRow {
  id: string; name: string; prompt: string; schedule_type: string; schedule_expr: string;
  timezone: string; enabled: number; created_at: number; updated_at: number; execution_json: string | null;
}

function toCronJob(row: CronJobRow): CronJobDto {
  let execution: Record<string, unknown> = {};
  try { execution = row.execution_json ? JSON.parse(row.execution_json) as Record<string, unknown> : {}; } catch { /* invalid rows stay unrunnable */ }
  return {
    id: row.id, name: row.name, prompt: row.prompt,
    scheduleType: row.schedule_type as CronJobDto["scheduleType"], scheduleExpr: row.schedule_expr,
    timezone: row.timezone, enabled: row.enabled === 1,
    createdAt: row.created_at, updatedAt: row.updated_at,
    ...execution,
  } as CronJobDto;
}
