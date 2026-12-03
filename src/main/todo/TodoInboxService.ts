import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { AppSettingsStore, type AppSettings } from "../AppSettingsStore";
import type { RuntimeAuditReader } from "../platform/runtime-audit";
import {
  DOTS_TODO_TITLE_MAX_CHARS,
  DOTS_TODO_BODY_MAX_CHARS,
  normalizeDotsTodoSettings,
  type DotsTodoCounts,
  type DotsTodoDto,
  type DotsTodoListRequest,
  type DotsTodoSettings,
  type DotsTodoStatus,
} from "../../shared/todo-domain";

/** Core 侧只需要两条粗粒度接口：一条读、一条在一个事务里写。 */
type TodoCore = Pick<RuntimeAuditReader, "readDotsTodoData" | "writeDotsTodoData">;

export interface TodoInboxSource {
  core?: TodoCore;
  /** 测试夹具：与 Core 同构的 SQLite 连接。 */
  fixture?: Database.Database;
}

export interface CreateTodoInput {
  title: string;
  body?: string;
  dueAt?: number;
}

export interface UpdateTodoInput {
  id: string;
  title?: string;
  body?: string;
  dueAt?: number;
  priority?: "high";
  expectedUpdatedAt?: number;
}

const OPEN: readonly DotsTodoStatus[] = ["inbox", "doing"];
const STATUSES = new Set<DotsTodoStatus>(["inbox", "doing", "done", "archived"]);
const SELECT_ROW = `SELECT id,title,body,source_kind,source_id,merge_key,source_ref,status,priority,
  due_at,snoozed_until,read_at,claimed_at,last_reminded_at,follow_up_count,merged_count,
  task_id,project_todo_id,created_at,updated_at,done_at FROM dots_todos`;

/** 夹具（better-sqlite3）返回 SQL 列名；Core 返回 camelCase DTO。两种形状分开映射。 */
interface Row {
  id: string; title: string; body: string | null; source_kind: string; source_id: string | null;
  merge_key: string | null; source_ref: string | null; status: string; priority: string | null;
  due_at: number | null; snoozed_until: number | null; read_at: number | null; claimed_at: number | null;
  last_reminded_at: number | null; follow_up_count: number; merged_count: number; task_id: string | null;
  project_todo_id: string | null; created_at: number; updated_at: number; done_at: number | null;
}

interface CoreRow {
  id: string; title: string; body?: string | null; sourceKind: string; sourceId?: string | null;
  mergeKey?: string | null; sourceRef?: string | null; status: string; priority?: string | null;
  dueAt?: number | null; snoozedUntil?: number | null; readAt?: number | null; claimedAt?: number | null;
  lastRemindedAt?: number | null; followUpCount: number; mergedCount: number; taskId?: string | null;
  projectTodoId?: string | null; createdAt: number; updatedAt: number; doneAt?: number | null;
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
    taskId: optional(row.task_id),
    projectTodoId: optional(row.project_todo_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    doneAt: optional(row.done_at),
  };
}

/** Core 的 JSON 已经是 camelCase，读错了会得到 undefined（例如日期变 Invalid Date）。 */
function mapCoreRow(row: CoreRow): DotsTodoDto {
  return {
    id: row.id,
    title: row.title,
    body: optional(row.body),
    sourceKind: row.sourceKind as DotsTodoDto["sourceKind"],
    sourceId: optional(row.sourceId),
    mergeKey: optional(row.mergeKey),
    sourceRef: optional(row.sourceRef),
    status: row.status as DotsTodoStatus,
    priority: optional(row.priority) as DotsTodoDto["priority"],
    dueAt: optional(row.dueAt),
    snoozedUntil: optional(row.snoozedUntil),
    readAt: optional(row.readAt),
    claimedAt: optional(row.claimedAt),
    lastRemindedAt: optional(row.lastRemindedAt),
    followUpCount: row.followUpCount,
    mergedCount: row.mergedCount,
    taskId: optional(row.taskId),
    projectTodoId: optional(row.projectTodoId),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    doneAt: optional(row.doneAt),
  };
}

function validatedTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new Error("待办标题不能为空");
  if (title.length > DOTS_TODO_TITLE_MAX_CHARS) {
    throw new Error(`待办标题不能超过 ${DOTS_TODO_TITLE_MAX_CHARS} 字符`);
  }
  return title;
}

function validatedBody(raw: string | undefined): string | undefined {
  const body = raw?.trim();
  if (!body) return undefined;
  if (body.length > DOTS_TODO_BODY_MAX_CHARS) throw new Error(`待办正文不能超过 ${DOTS_TODO_BODY_MAX_CHARS} 字符`);
  return body;
}

/**
 * Dots 待办（收件箱）业务入口。
 *
 * 待办的**捕获**不在这里：它发生在 Core 写通知的同一事务里，所以关窗、崩溃、
 * 错过对话都不会丢。这里只负责读取和用户发起的动作。
 */
export class TodoInboxService {
  constructor(
    private readonly source: TodoInboxSource,
    private readonly settingsStore: { read(): Pick<AppSettings, "dotsTodoSettings">; write(partial: Partial<AppSettings>): AppSettings } = new AppSettingsStore(),
  ) {}

  private get core(): TodoCore | undefined {
    return this.source.core;
  }

  private get fixture(): Database.Database | undefined {
    return this.source.fixture;
  }

  private async readCore<T>(query: Record<string, unknown>): Promise<T> {
    const core = this.core;
    if (!core) throw new Error("Dots 待办需要 Core 数据库");
    const reply = await core.readDotsTodoData<T>(query);
    if (reply === undefined) throw new Error("Core 未确认 Dots 待办读取");
    return reply;
  }

  private async writeCore<T>(command: Record<string, unknown>): Promise<T> {
    const core = this.core;
    if (!core) throw new Error("Dots 待办需要 Core 数据库");
    const reply = await core.writeDotsTodoData<T>(command);
    if (reply === undefined) throw new Error("Core 未确认 Dots 待办写入");
    return reply;
  }

  readSettings(): DotsTodoSettings {
    return normalizeDotsTodoSettings(this.settingsStore.read().dotsTodoSettings);
  }

  /** 设置同时落宿主配置和 Core 控制表：捕获在 Core 事务里读，不能只改宿主内存。 */
  async writeSettings(next: Partial<DotsTodoSettings>): Promise<DotsTodoSettings> {
    const merged = normalizeDotsTodoSettings({ ...this.readSettings(), ...next });
    this.settingsStore.write({ dotsTodoSettings: merged });
    const command = {
      kind: "settings",
      enabled: merged.enabled,
      followUp: merged.followUp,
      followUpHours: merged.followUpHours,
    };
    if (this.core) await this.writeCore({ ...command });
    else this.fixture?.prepare(
      "INSERT INTO core_dots_control_config(key,value_json) VALUES ('todoInbox',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
    ).run(JSON.stringify({ enabled: merged.enabled, followUp: merged.followUp, followUpHours: merged.followUpHours }));
    return merged;
  }

  async listAsync(request: DotsTodoListRequest = {}): Promise<DotsTodoDto[]> {
    const statuses = (request.statuses ?? []).filter((status) => STATUSES.has(status));
    const limit = Math.min(Math.max(request.limit ?? 100, 1), 200);
    if (this.core) {
      const rows = await this.readCore<CoreRow[] | null>({ kind: "list", statuses, query: request.query ?? null, limit });
      return (rows ?? []).map(mapCoreRow);
    }
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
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
    const rows = fixture.prepare(`${SELECT_ROW}${where} ORDER BY
      CASE status WHEN 'doing' THEN 0 WHEN 'inbox' THEN 1 WHEN 'done' THEN 2 ELSE 3 END,
      coalesce(snoozed_until,0), created_at DESC, id DESC LIMIT ?`)
      .all(...(args as never[]), limit) as Row[];
    return rows.map(mapRow);
  }

  async countAsync(): Promise<DotsTodoCounts> {
    if (this.core) return (await this.readCore<DotsTodoCounts>({ kind: "count" }));
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
    const now = Date.now();
    const open = `status IN ('inbox','doing')`;
    const scalar = (sql: string, args: unknown[] = []): number =>
      (fixture.prepare(sql).get(...(args as never[])) as { n: number }).n;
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
    let id: string | undefined;
    if (this.core) {
      const reply = await this.writeCore<{ status: string; id?: string | null }>({ kind: "create", title, body: body ?? null, dueAt: input.dueAt ?? null });
      if (reply.status !== "saved") throw new Error("Core 未确认 Dots 待办写入");
      id = optional(reply.id);
    } else {
      const fixture = this.fixture;
      if (!fixture) throw new Error("Dots 待办需要数据源");
      const now = Date.now();
      id = `todo-${randomUUID().replaceAll("-", "")}`;
      fixture.prepare(`INSERT INTO dots_todos(id,title,body,source_kind,source_id,status,follow_up_count,merged_count,
        due_at,created_at,updated_at) VALUES (?,?,?,'manual',?,'inbox',0,1,?,?,?)`)
        .run(id, title, body ?? null, `manual:${randomUUID()}`, input.dueAt ?? null, now, now);
    }
    const created = id ? await this.getAsync(id) : undefined;
    if (!created) throw new Error("待办已写入但读取失败");
    return created;
  }

  async getAsync(id: string): Promise<DotsTodoDto | undefined> {
    if (this.core) {
      const row = await this.readCore<CoreRow | null>({ kind: "get", id });
      return row ? mapCoreRow(row) : undefined;
    }
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
    const row = fixture.prepare(`${SELECT_ROW} WHERE id=?`).get(id) as Row | undefined;
    return row ? mapRow(row) : undefined;
  }

  async updateAsync(input: UpdateTodoInput): Promise<"saved" | "stale" | "missing"> {
    const title = input.title === undefined ? null : validatedTitle(input.title);
    const body = input.body === undefined ? null : (validatedBody(input.body) ?? null);
    if (this.core) {
      const reply = await this.writeCore<{ status: string }>({
        kind: "update", id: input.id, title, body,
        dueAt: input.dueAt ?? null, priority: input.priority ?? null,
        expectedUpdatedAt: input.expectedUpdatedAt ?? null,
      });
      return reply.status as "saved" | "stale" | "missing";
    }
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
    const current = fixture.prepare("SELECT updated_at FROM dots_todos WHERE id=?").get(input.id) as { updated_at: number } | undefined;
    if (!current) return "missing";
    if (input.expectedUpdatedAt != null && input.expectedUpdatedAt !== current.updated_at) return "stale";
    fixture.prepare(`UPDATE dots_todos SET title=coalesce(?,title), body=coalesce(?,body),
      due_at=coalesce(?,due_at), priority=?, updated_at=? WHERE id=?`)
      .run(title, body, input.dueAt ?? null, input.priority ?? null, Date.now(), input.id);
    return "saved";
  }

  async setStatusAsync(id: string, status: DotsTodoStatus, expectedUpdatedAt?: number): Promise<"saved" | "stale" | "missing" | "unchanged"> {
    if (!STATUSES.has(status)) throw new Error("待办状态无效");
    if (this.core) {
      const reply = await this.writeCore<{ status: string }>({
        kind: "setStatus", id, status, expectedUpdatedAt: expectedUpdatedAt ?? null,
      });
      return reply.status as "saved" | "stale" | "missing" | "unchanged";
    }
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
    const current = fixture.prepare("SELECT updated_at,status FROM dots_todos WHERE id=?").get(id) as
      { updated_at: number; status: string } | undefined;
    if (!current) return "missing";
    if (expectedUpdatedAt != null && expectedUpdatedAt !== current.updated_at) return "stale";
    if (current.status === status) return "unchanged";
    const now = Date.now();
    fixture.prepare("UPDATE dots_todos SET status=?, done_at=coalesce(?,done_at), updated_at=? WHERE id=?")
      .run(status, status === "done" ? now : null, now, id);
    return "saved";
  }

  /** 已读即停：写 read_at 后 Dots 不再跟进这条，但待办仍在收件箱等用户处理。 */
  async markReadAsync(id: string): Promise<"saved" | "missing"> {
    if (this.core) {
      const reply = await this.writeCore<{ status: string }>({ kind: "markRead", id, at: Date.now() });
      return reply.status as "saved" | "missing";
    }
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
    const changed = fixture.prepare("UPDATE dots_todos SET read_at=coalesce(read_at,?) WHERE id=?").run(Date.now(), id).changes;
    return changed ? "saved" : "missing";
  }

  /** 稍后 ≠ 已读：只写 snoozed_until，期间不被认领，到期仍未读才按设置跟进。 */
  async snoozeAsync(id: string, until: number): Promise<"saved" | "missing"> {
    if (!Number.isFinite(until) || until <= Date.now()) throw new Error("稍后时间必须晚于现在");
    if (this.core) {
      const reply = await this.writeCore<{ status: string }>({ kind: "snooze", id, until });
      return reply.status as "saved" | "missing";
    }
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
    const changed = fixture.prepare("UPDATE dots_todos SET snoozed_until=?, updated_at=? WHERE id=? AND status='inbox'")
      .run(until, Date.now(), id).changes;
    return changed ? "saved" : "missing";
  }

  /** 未处理口径：inbox + doing。用于徽标与「今天」以外的计数。 */
  static isOpen(todo: DotsTodoDto): boolean {
    return OPEN.includes(todo.status);
  }

  /**
   * 认领候选：只含 Dots 自己推送的（reminder / digest），未读、未 snooze、配额没用完、间隔到了。
   * 口径必须与 `dotsTodoClaimable` 一致——时间锚点 COALESCE 到 created_at，
   * 否则从没被催过的新待办永远不满足条件。
   */
  async claimableAsync(settings: DotsTodoSettings, now = Date.now(), limit = 3): Promise<DotsTodoDto[]> {
    const hours = Math.max(1, settings.followUpHours);
    if (this.core) {
      const rows = await this.readCore<CoreRow[] | null>({ kind: "claimable", mode: settings.followUp, hours, now, limit });
      return (rows ?? []).map(mapCoreRow);
    }
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
    const budget = settings.followUp === "off" ? 0 : settings.followUp === "once" ? 1 : Number.MAX_SAFE_INTEGER;
    if (!budget) return [];
    const rows = fixture.prepare(`${SELECT_ROW}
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
    if (this.core) {
      const reply = await this.writeCore<{ status: string }>({ kind: "claim", id, at });
      return reply.status === "saved" ? "saved" : "skipped";
    }
    const fixture = this.fixture;
    if (!fixture) throw new Error("Dots 待办需要数据源");
    const changed = fixture.prepare(`UPDATE dots_todos
      SET claimed_at=?, last_reminded_at=?, follow_up_count=follow_up_count+1
      WHERE id=? AND status='inbox' AND read_at IS NULL`).run(at, at, id).changes;
    return changed ? "saved" : "skipped";
  }
}
