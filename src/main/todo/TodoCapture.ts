import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  DOTS_TODO_BODY_MAX_CHARS,
  DOTS_TODO_TITLE_MAX_CHARS,
  type DotsTodoSettings,
} from "../../shared/todo-domain";

/** The notification row fields capture needs; never the whole DTO. */
export interface CapturedNotification {
  id: string;
  type: string;
  sourceId?: string;
  taskId?: string;
  dedupeKey?: string;
  title: string;
  body?: string;
  createdAt?: number;
}

export function taskIdFromNotificationDedupeKey(dedupeKey: string | undefined): string | undefined {
  if (!dedupeKey) return undefined;
  const match = /^task:(.+?):(?:tool|interaction):/u.exec(dedupeKey);
  return match?.[1]?.trim() || undefined;
}

const OPEN = "'inbox','doing'";
const cronMerge = "cron:";

/**
 * 从通知推导 (source_kind, merge_key)。返回 undefined 表示这条通知不进待办。
 * 只收 Dots 自己推动的事件；普通任务通知仍留在通知中心。
 */
function classify(
  db: Database.Database,
  type: string,
  sourceId: string | undefined,
  dedupeKey: string | undefined,
): { sourceKind: "reminder" | "digest" | "task" | "manual"; mergeKey?: string } | undefined {
  const source = sourceId ?? "";
  const dedupe = dedupeKey ?? "";
  const merge = mergeKeyFor(dedupe);
  if (type === "task.action_required") return { sourceKind: "task" };
  if (type === "reminder.due") {
    const owned = source === "dots-google" || source.startsWith("dots-timer")
      || dedupe.startsWith("dots-timer:") || dedupe.startsWith("dots-watch:") || dedupe.startsWith("dots-checkpoint:");
    return owned ? { sourceKind: "reminder", mergeKey: merge ?? cronPlanMerge(db, dedupeKey) } : undefined;
  }
  if (type === "automation.completed" && source === "dots-discovery") return { sourceKind: "digest", mergeKey: merge };
  return undefined;
}

/** 同类聚合键：`dots-google:<account>:<sha>:gmail:<hist>` → `gmail:<account>`。 */
function mergeKeyFor(dedupe: string): string | undefined {
  if (dedupe.startsWith("dots-google:")) {
    const parts = dedupe.slice("dots-google:".length).split(":");
    const account = parts[0] ?? "";
    if (parts.includes("gmail") && account) return `gmail:${account}`;
    return undefined; // 日历按时间各自成条，不折叠。
  }
  if (dedupe.startsWith("rss-")) {
    const feed = dedupe.slice(4).split(":")[0]?.trim();
    return feed ? `rss:${feed}` : undefined;
  }
  if (dedupe.startsWith("dream:")) return "dream";
  return undefined;
}

/** 一次性 Dots 计划的触发通知还原到预建卡的合并键；周期计划仍按次成条。 */
function cronPlanMerge(db: Database.Database, dedupeKey: string | undefined): string | undefined {
  if (!dedupeKey?.startsWith("dots-timer:")) return undefined;
  const plan = dedupeKey.slice("dots-timer:".length).split(":")[0]?.trim();
  if (!plan) return undefined;
  const row = db.prepare(`SELECT execution_json FROM cron_jobs WHERE id=? AND schedule_type='at'`)
    .get(plan) as { execution_json: string | null } | undefined;
  if (!row?.execution_json) return undefined;
  try {
    const execution = JSON.parse(row.execution_json) as { sourceTaskId?: string; target?: { taskId?: string } };
    if (execution.sourceTaskId !== "mybuddy-dots" || execution.target?.taskId !== "mybuddy-dots") return undefined;
    return `${cronMerge}${plan}`;
  } catch {
    return undefined;
  }
}

const truncate = (text: string, max: number): string => text.length <= max ? text : text.slice(0, max - 1) + "…";

/**
 * 在通知写入的同一事务里捕获待办。
 * 写路径只有这一处：通知存在，待办一定先被幂等或合并处理过。
 */
export function captureDotsTodo(
  db: Database.Database,
  record: CapturedNotification,
  settings: DotsTodoSettings,
): void {
  if (!settings.enabled) return;
  const classified = classify(db, record.type, record.sourceId, record.dedupeKey);
  if (!classified) return;
  const title = record.title.trim();
  if (!title) return;
  const normalizedTitle = truncate(title, DOTS_TODO_TITLE_MAX_CHARS);
  const normalizedBody = record.body?.trim() ? truncate(record.body.trim(), DOTS_TODO_BODY_MAX_CHARS) : undefined;
  const sourceKey = record.dedupeKey;

  // 1. 单条幂等：同一条通知重放直接跳过。
  if (sourceKey) {
    const exists = db.prepare("SELECT EXISTS(SELECT 1 FROM dots_todos WHERE source_id=?)").pluck().get(sourceKey) as number;
    if (exists) return;
  }

  // 2. 同类合并：只命中活跃态。已读的重新变未读，但跟进配额不重置。
  if (classified.mergeKey) {
    const active = db.prepare(`SELECT id,snoozed_until FROM dots_todos
      WHERE merge_key=? AND status IN (${OPEN}) LIMIT 1`).get(classified.mergeKey) as
      { id: string; snoozed_until: number | null } | undefined;
    if (active) {
      const now = Date.now();
      const due = classified.mergeKey.startsWith(cronMerge);
      const keepSnooze = !due && (active.snoozed_until ?? 0) > now;
      db.prepare(`UPDATE dots_todos SET merged_count=merged_count+1, title=?, body=?, updated_at=?,
        source_ref=?, read_at=CASE WHEN ? THEN read_at ELSE NULL END,
        snoozed_until=CASE WHEN ? THEN NULL ELSE snoozed_until END WHERE id=?`)
        .run(normalizedTitle, normalizedBody ?? null, now, record.id, keepSnooze ? 1 : 0, due ? 1 : 0, active.id);
      return;
    }
  }

  // 3. 新建。
  const now = Date.now();
  const createdAt = record.createdAt && record.createdAt > 0 ? record.createdAt : now;
  const taskId = record.taskId?.trim() || taskIdFromNotificationDedupeKey(sourceKey) || null;
  db.prepare(`INSERT INTO dots_todos(id,title,body,source_kind,source_id,merge_key,source_ref,task_id,status,
    follow_up_count,merged_count,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,'inbox',0,1,?,?)
    ON CONFLICT DO NOTHING`)
    .run(`todo-${randomUUID().replaceAll("-", "").toLowerCase()}`, normalizedTitle, normalizedBody ?? null,
      classified.sourceKind, sourceKey ?? null, classified.mergeKey ?? null, record.id, taskId, createdAt, now);
}
