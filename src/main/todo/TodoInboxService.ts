import type Database from "better-sqlite3";
import { taskIdFromNotificationDedupeKey } from "./TodoCapture";
import { randomUUID } from "node:crypto";
import type { AppSettings } from "../AppSettingsStore";
import {
  DOTS_TODO_TITLE_MAX_CHARS,
  DOTS_TODO_BODY_MAX_CHARS,
  normalizeDotsTodoSettings,
  normalizeTodoSourceRef,
  type DotsTodoCounts,
  type DotsTodoDto,
  type DotsTodoListRequest,
  type DotsTodoSettings,
  type DotsTodoStatus,
} from "../../shared/todo-domain";

export interface TodoInboxSource {
  /** Single-process Electron owns SQLite directly; the fixture name is kept for tests. */
  fixture: Database.Database;
}

/** The host settings store slice this service needs; tests pass an in-memory object. */
export interface TodoSettingsStore {
  read(): Pick<AppSettings, "dotsTodoSettings">;
  write(partial: Pick<AppSettings, "dotsTodoSettings">): AppSettings;
}

export interface CreateTodoInput {
  title: string;
  body?: string;
  dueAt?: number;
  /** 回链：`note:<LibraryItemDto.id>` 之类，只用于跳回来源。 */
  sourceRef?: string;
}

export interface UpdateTodoInput {
  id: string;
  title?: string;
  body?: string;
  dueAt?: number;
  /** 明确清掉截止日期；缺省时 dueAt 为空保持原值。 */
  clearDueAt?: boolean;
  priority?: "high";
  expectedUpdatedAt?: number;
}

const OPEN: readonly DotsTodoStatus[] = ["inbox", "doing"];
const STATUSES = new Set<DotsTodoStatus>(["inbox", "doing", "done", "archived"]);
// 主动推送来源的待办带上原始 messageId（delivery_key 是主键，等值左连接走索引，不新增扫描）：
// 收件箱点击后可直达 Dots 原对话里的那条消息。
const SELECT_ROW = `SELECT id,title,body,source_kind,source_id,merge_key,source_ref,status,priority,
  due_at,snoozed_until,read_at,claimed_at,last_reminded_at,follow_up_count,merged_count,
  task_id,project_todo_id,created_at,updated_at,done_at,d.message_id AS delivery_message_id
  FROM dots_todos t LEFT JOIN dots_proactive_delivery d ON d.delivery_key = t.source_id`;

interface Row {
  id: string; title: string; body: string | null; source_kind: string; source_id: string | null;
  merge_key: string | null; source_ref: string | null; status: string; priority: string | null;
  due_at: number | null; snoozed_until: number | null; read_at: number | null; claimed_at: number | null;
  last_reminded_at: number | null; follow_up_count: number; merged_count: number; task_id: string | null;
  project_todo_id: string | null; created_at: number; updated_at: number; done_at: number | null;
  delivery_message_id: string | null;
}

const optional = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

function mapRow(row: Row): DotsTodoDto {
  return {
    id: row.id,
    title: row.title,
    body: optional(row.body),
    sourceKind: row.source_kind as DotsTodoDto["sourceKind"],
    sourceId: optional(row.source_id),
    mergeKey: optional(row.merge_key),
    sourceRef: optional(row.source_ref),
    status: row.status as DotsTodoStatus,
    priority: optional(row.priority) as DotsTodoDto["priority"],
    dueAt: optional(row.due_at),
    snoozedUntil: optional(row.snoozed_until),
    readAt: optional(row.read_at),
    claimedAt: optional(row.claimed_at),
    lastRemindedAt: optional(row.last_reminded_at),
    followUpCount: row.follow_up_count,
    mergedCount: row.merged_count,
    taskId: optional(row.task_id) ?? (row.source_kind === "task" ? taskIdFromNotificationDedupeKey(optional(row.source_id)) : undefined),
    messageId: optional(row.delivery_message_id),
    projectTodoId: optional(row.project_todo_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    doneAt: optional(row.done_at),
  };
}

function validatedTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new Error("待办标题不能为空");
  if (title.length > DOTS_TODO_TITLE_MAX_CHARS) throw new Error(`待办标题不能超过 ${DOTS_TODO_TITLE_MAX_CHARS} 字符`);
  return title;
}

function validatedBody(raw: string | undefined): string | undefined {
  const body = raw?.trim();
  if (!body) return undefined;
  if (body.length > DOTS_TODO_BODY_MAX_CHARS) throw new Error(`待办正文不能超过 ${DOTS_TODO_BODY_MAX_CHARS} 字符`);
  return body;
}

const cronMerge = "cron:";

function linkedPlan(db: Database.Database, todoId: string): string | undefined {
  const row = db.prepare("SELECT merge_key FROM dots_todos WHERE id=?").get(todoId) as { merge_key: string | null } | undefined;
  return row?.merge_key?.startsWith(cronMerge) ? row.merge_key.slice(cronMerge.length) : undefined;
}

/** 提前办完/归档：这条一次性计划不再到点打扰。 */
export function disableLinkedPlan(db: Database.Database, todoId: string, now = Date.now()): void {
  const plan = linkedPlan(db, todoId);
  if (!plan) return;
  db.prepare("UPDATE cron_jobs SET enabled=0, updated_at=? WHERE id=? AND schedule_type='at' AND enabled=1").run(now, plan);
}

/** 推后提醒：一次性计划的触发时间一起顺延。 */
export function retimeLinkedPlan(db: Database.Database, todoId: string, until: number, now = Date.now()): boolean {
  const plan = linkedPlan(db, todoId);
  if (!plan) return false;
  return db.prepare("UPDATE cron_jobs SET schedule_expr=?, updated_at=? WHERE id=? AND schedule_type='at' AND enabled=1")
    .run(new Date(until).toISOString(), now, plan).changes > 0;
}

export class TodoInboxService {
  private readonly db: Database.Database;
  private changedListener?: () => void;

  constructor(private readonly source: TodoInboxSource, private readonly settingsStore: TodoSettingsStore) {
    this.db = source.fixture;
    // 收件箱直达要读 dots_proactive_delivery.message_id。生产环境这张表由 DotsProactiveDelivery 建，
    // 但轻量测试夹具不一定有；这里补一次 IF NOT EXISTS，让服务自身可独立运行（与 DotsFileWatches 同做法）。
    this.db.exec(`CREATE TABLE IF NOT EXISTS dots_proactive_delivery(
      delivery_key TEXT PRIMARY KEY, source TEXT NOT NULL, text TEXT NOT NULL, queued_at INTEGER NOT NULL,
      todo_json TEXT, message_id TEXT, workspace TEXT, archived_at INTEGER, archive_retry_at INTEGER)`);
  }

  /** UI 刷新通知：Dots 工具与通知捕获都走这里，避免只刷新 IPC 路径。 */
  setChangedListener(listener: (() => void) | undefined): void {
    this.changedListener = listener;
  }

  private changed(): void {
    try { this.changedListener?.(); } catch { /* UI refresh is best effort */ }
  }

  readSettings(): DotsTodoSettings {
    return normalizeDotsTodoSettings(this.settingsStore.read().dotsTodoSettings);
  }

  writeSettings(next: Partial<DotsTodoSettings>): DotsTodoSettings {
    const merged = normalizeDotsTodoSettings({ ...this.readSettings(), ...next });
    this.settingsStore.write({ dotsTodoSettings: merged });
    return merged;
  }

  async listAsync(request: DotsTodoListRequest = {}): Promise<DotsTodoDto[]> {
    const statuses = (request.statuses ?? []).filter((status) => STATUSES.has(status));
    const limit = Math.min(Math.max(request.limit ?? 100, 1), 200);
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (statuses.length) {
      clauses.push(`status IN (${statuses.map(() => "?").join(",")})`);
      args.push(...statuses);
    }
    const term = request.query?.trim();
    if (term) {
      clauses.push("(title LIKE ? OR coalesce(body,'') LIKE ?)");
      args.push(`%${term}%`, `%${term}%`);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`${SELECT_ROW}${where} ORDER BY
      CASE status WHEN 'doing' THEN 0 WHEN 'inbox' THEN 1 WHEN 'done' THEN 2 ELSE 3 END,
      CASE WHEN due_at IS NOT NULL AND due_at < ? AND status IN ('inbox','doing') THEN 0 ELSE 1 END,
      coalesce(snoozed_until,0), created_at DESC, id DESC LIMIT ?`)
      .all(...(args as never[]), Date.now(), limit) as Row[];
    return rows.map(mapRow);
  }

  async countAsync(): Promise<DotsTodoCounts> {
    const now = Date.now();
    const open = `status IN ('inbox','doing')`;
    const scalar = (sql: string, args: unknown[] = []): number =>
      (this.db.prepare(sql).get(...(args as never[])) as { n: number }).n;
    return {
      open: scalar(`SELECT count(*) AS n FROM dots_todos WHERE ${open}`),
      unread: scalar(`SELECT count(*) AS n FROM dots_todos WHERE ${open} AND read_at IS NULL`),
      overdue: scalar(`SELECT count(*) AS n FROM dots_todos WHERE ${open} AND due_at IS NOT NULL AND due_at < ?`, [now]),
      archived: scalar(`SELECT count(*) AS n FROM dots_todos WHERE status IN ('done','archived')`),
    };
  }

  async createAsync(input: CreateTodoInput): Promise<DotsTodoDto> {
    const title = validatedTitle(input.title);
    const body = validatedBody(input.body);
    const sourceRef = normalizeTodoSourceRef(input.sourceRef);
    const now = Date.now();
    const id = `todo-${randomUUID().replaceAll("-", "")}`;
    this.db.prepare(`INSERT INTO dots_todos(id,title,body,source_kind,source_id,source_ref,status,follow_up_count,merged_count,
      due_at,created_at,updated_at) VALUES (?,?,?,'manual',?,?,'inbox',0,1,?,?,?)`)
      .run(id, title, body ?? null, `manual:${randomUUID()}`, sourceRef ?? null, input.dueAt ?? null, now, now);
    const created = await this.getAsync(id);
    if (!created) throw new Error("待办已写入但读取失败");
    this.changed();
    return created;
  }

  async getAsync(id: string): Promise<DotsTodoDto | undefined> {
    const row = this.db.prepare(`${SELECT_ROW} WHERE id=?`).get(id) as Row | undefined;
    return row ? mapRow(row) : undefined;
  }

  async updateAsync(input: UpdateTodoInput): Promise<"saved" | "stale" | "missing"> {
    const title = input.title === undefined ? null : validatedTitle(input.title);
    const body = input.body === undefined ? null : (validatedBody(input.body) ?? null);
    const current = this.db.prepare("SELECT updated_at FROM dots_todos WHERE id=?").get(input.id) as { updated_at: number } | undefined;
    if (!current) return "missing";
    if (input.expectedUpdatedAt != null && input.expectedUpdatedAt !== current.updated_at) return "stale";
    this.db.prepare(`UPDATE dots_todos SET title=coalesce(?,title), body=coalesce(?,body),
      due_at=CASE WHEN ? THEN NULL ELSE coalesce(?,due_at) END, priority=?, updated_at=? WHERE id=?`)
      .run(title, body, input.clearDueAt ? 1 : 0, input.dueAt ?? null, input.priority ?? null, Date.now(), input.id);
    this.changed();
    return "saved";
  }

  async setStatusAsync(id: string, status: DotsTodoStatus, expectedUpdatedAt?: number): Promise<"saved" | "stale" | "missing" | "unchanged"> {
    if (!STATUSES.has(status)) throw new Error("待办状态无效");
    return this.db.transaction(() => {
      const current = this.db.prepare("SELECT updated_at,status FROM dots_todos WHERE id=?").get(id) as
        { updated_at: number; status: string } | undefined;
      if (!current) return "missing";
      if (expectedUpdatedAt != null && expectedUpdatedAt !== current.updated_at) return "stale";
      if (current.status === status) return "unchanged";
      const now = Date.now();
      this.db.prepare("UPDATE dots_todos SET status=?, done_at=coalesce(?,done_at), updated_at=? WHERE id=?")
        .run(status, status === "done" ? now : null, now, id);
      if (status === "done" || status === "archived") disableLinkedPlan(this.db, id, now);
      this.changed();
      return "saved";
    })();
  }

  /** 已读即停：写 read_at 后 Dots 不再跟进这条，但待办仍在收件箱等用户处理。 */
  async markReadAsync(id: string): Promise<"saved" | "missing"> {
    const changed = this.db.prepare("UPDATE dots_todos SET read_at=coalesce(read_at,?) WHERE id=?").run(Date.now(), id).changes;
    if (changed) this.changed();
    return changed ? "saved" : "missing";
  }

  /** 稍后 ≠ 已读：只写 snoozed_until，期间不被认领，到期仍未读才按设置跟进。 */
  async snoozeAsync(id: string, until: number): Promise<"saved" | "missing"> {
    if (!Number.isFinite(until) || until <= Date.now()) throw new Error("稍后时间必须晚于现在");
    return this.db.transaction(() => {
      const now = Date.now();
      const changed = this.db.prepare("UPDATE dots_todos SET snoozed_until=?, updated_at=? WHERE id=? AND status='inbox'")
        .run(until, now, id).changes;
      if (!changed) return "missing";
      if (retimeLinkedPlan(this.db, id, until, now))
        this.db.prepare("UPDATE dots_todos SET due_at=? WHERE id=?").run(until, id);
      this.changed();
      return "saved";
    })();
  }

  static isOpen(todo: DotsTodoDto): boolean {
    return OPEN.includes(todo.status);
  }

  async claimableAsync(settings: DotsTodoSettings, now = Date.now(), limit = 3): Promise<DotsTodoDto[]> {
    const hours = Math.max(1, settings.followUpHours);
    const budget = settings.followUp === "off" ? 0 : settings.followUp === "once" ? 1 : Number.MAX_SAFE_INTEGER;
    if (!budget) return [];
    const rows = this.db.prepare(`${SELECT_ROW}
      WHERE source_kind IN ('reminder','digest')
        AND status='inbox'
        AND read_at IS NULL
        AND (snoozed_until IS NULL OR snoozed_until <= ?)
        AND follow_up_count < ?
        AND ? - coalesce(last_reminded_at, claimed_at, created_at) >= ?
      ORDER BY coalesce(last_reminded_at, claimed_at, created_at), created_at
      LIMIT ?`).all(now, budget, now, hours * 3_600_000, Math.min(Math.max(limit, 1), 20)) as Row[];
    return rows.map(mapRow);
  }

  /** 认领记账。用户在这期间已读或已处理时不记账，返回 skipped。 */
  async claimAsync(id: string, at = Date.now()): Promise<"saved" | "skipped"> {
    const changed = this.db.prepare(`UPDATE dots_todos
      SET claimed_at=?, last_reminded_at=?, follow_up_count=follow_up_count+1
      WHERE id=? AND status='inbox' AND read_at IS NULL`).run(at, at, id).changes;
    return changed ? "saved" : "skipped";
  }
}
