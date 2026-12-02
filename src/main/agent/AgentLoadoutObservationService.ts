import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../db/AppDatabase";
import { normalizeWelcomeMode } from "../../shared/mode-profile";
import type {
  AgentLoadoutCapabilityKind,
  AgentLoadoutObservationContextDto,
  AgentLoadoutObservationDto,
  AgentLoadoutObservationOutcome,
  AgentLoadoutRecommendationDto,
} from "../../shared/agent-loadout";

export const AGENT_LOADOUT_MAX_RECORDS_PER_TASK = 200;
export const AGENT_LOADOUT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export interface RuntimeLoadoutObservationRow {
  id: string;
  task_id: string;
  user_message_id: string;
  assistant_message_id: string;
  query_hash: string;
  context_json: string;
  recommended_json: string;
  actual_json: string;
  matched_actual_json: string;
  not_selected_json: string;
  blocked_json: string;
  used_skill_ids_json: string;
  outcome: AgentLoadoutObservationOutcome;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

interface AcceptedTurn {
  taskId: string;
  userMessageId: string;
  assistantMessageId: string;
  recommendation: Pick<AgentLoadoutRecommendationDto, "query" | "mode" | "projectId" | "workspaceId" | "tagId" | "context" | "capabilities">;
  at?: number;
}

function parseArray<T>(value: string): T[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function parseContext(value: string): AgentLoadoutObservationContextDto {
  try {
    const parsed = JSON.parse(value) as Partial<AgentLoadoutObservationContextDto> | null;
    if (!parsed || typeof parsed !== "object") throw new Error("invalid context");
    return {
      mode: normalizeWelcomeMode(parsed.mode) ?? "coding",
      projectId: typeof parsed.projectId === "string" && parsed.projectId ? parsed.projectId : undefined,
      workspaceId: typeof parsed.workspaceId === "string" && parsed.workspaceId ? parsed.workspaceId : undefined,
      tagId: typeof parsed.tagId === "string" && parsed.tagId ? parsed.tagId : undefined,
      memoryIds: Array.isArray(parsed.memoryIds) ? parsed.memoryIds.filter((id): id is string => typeof id === "string") : [],
      scenarioIds: Array.isArray(parsed.scenarioIds) ? parsed.scenarioIds.filter((id): id is string => typeof id === "string") : [],
      profileIds: Array.isArray(parsed.profileIds) ? parsed.profileIds.filter((id): id is string => typeof id === "string") : [],
    };
  } catch {
    return { mode: "coding", memoryIds: [], scenarioIds: [], profileIds: [] };
  }
}

function mapRow(row: RuntimeLoadoutObservationRow): AgentLoadoutObservationDto {
  return {
    id: row.id,
    taskId: row.task_id,
    userMessageId: row.user_message_id,
    assistantMessageId: row.assistant_message_id,
    queryHash: row.query_hash,
    context: parseContext(row.context_json),
    recommended: parseArray(row.recommended_json),
    actual: parseArray(row.actual_json),
    matchedActual: parseArray(row.matched_actual_json),
    notSelected: parseArray(row.not_selected_json),
    blocked: parseArray(row.blocked_json),
    usedSkillIds: parseArray<string>(row.used_skill_ids_json),
    outcome: row.outcome,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? undefined,
  };
}

function key(kind: AgentLoadoutCapabilityKind, id: string): string {
  return `${kind}:${id.toLowerCase()}`;
}

/** Observational only. Never changes Expert/Skill/Connector/MCP configuration. */
export class AgentLoadoutObservationService {
  private writeTail = Promise.resolve();

  constructor(private readonly db: AppDatabase) {}

  private get conn() {
    const conn = this.db.fixtureConnection;
    if (!conn) throw new Error("Core 模式下装配观测记录需经 Rust 核心读写");
    return conn;
  }

  flush(): Promise<void> {
    return this.writeTail;
  }

  private get rustRequired(): boolean {
    return this.db.readonly || Boolean(this.db.runtimeAuditReader?.supervised);
  }

  private enqueueRustWrite<T>(request: Record<string, unknown>): Promise<T> {
    const reader = this.db.runtimeAuditReader;
    if (!reader) throw new Error("AgentLoadoutObservationService 缺少 Rust 写入通道");
    const next = this.writeTail.then(async () => {
      const reply = await reader.batch1Write<T>(request);
      if (reply === undefined) throw new Error(`装配观测写入未获 Rust 确认: ${String(request.kind)}`);
      return reply;
    });
    this.writeTail = next.then(() => undefined, error => {
      console.warn(`[LoadoutObservations] Rust write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return next;
  }

  ensureAcceptedTurn(input: AcceptedTurn): void {
    if (!this.rustRequired && this.getByTurn(input.taskId, input.assistantMessageId)) return;
    this.recordTurn(input, true);
  }

  recordAcceptedTurn(input: AcceptedTurn): AgentLoadoutObservationDto {
    return this.recordTurn(input, false);
  }

  private recordTurn(input: AcceptedTurn, ifAbsent: boolean): AgentLoadoutObservationDto {
    const at = input.at ?? Date.now();
    const actual = input.recommendation.capabilities
      .filter((item) => item.actual)
      .map((item) => ({ kind: item.kind, id: item.id }));
    const actualKeys = new Set(actual.map((item) => key(item.kind, item.id)));
    const recommended = input.recommendation.capabilities
      .filter((item) => item.recommended)
      .map((item) => ({ kind: item.kind, id: item.id, score: item.score, evidence: item.evidence }));
    const blocked = input.recommendation.capabilities
      .filter((item) => item.recommended && item.blocked)
      .map((item) => ({ kind: item.kind, id: item.id, reason: item.blockReason ?? "policy_denied" }));
    const blockedKeys = new Set(blocked.map((item) => key(item.kind, item.id)));
    const matchedActual = recommended
      .filter((item) => actualKeys.has(key(item.kind, item.id)) && !blockedKeys.has(key(item.kind, item.id)))
      .map(({ kind, id }) => ({ kind, id }));
    const notSelected = recommended
      .filter((item) => !actualKeys.has(key(item.kind, item.id)) && !blockedKeys.has(key(item.kind, item.id)))
      .map(({ kind, id }) => ({ kind, id, reason: "not_selected" }));
    const queryHash = createHash("sha256").update(input.recommendation.query).digest("hex");
    const context: AgentLoadoutObservationContextDto = {
      mode: input.recommendation.mode,
      projectId: input.recommendation.projectId,
      workspaceId: input.recommendation.workspaceId,
      tagId: input.recommendation.tagId,
      memoryIds: input.recommendation.context.memoryIds,
      scenarioIds: input.recommendation.context.scenarioIds,
      profileIds: input.recommendation.context.profileIds,
    };
    const id = `aload_${randomUUID()}`;
    const contextJson = JSON.stringify(context);
    const recommendedJson = JSON.stringify(recommended);
    const actualJson = JSON.stringify(actual);
    const matchedActualJson = JSON.stringify(matchedActual);
    const notSelectedJson = JSON.stringify(notSelected);
    const blockedJson = JSON.stringify(blocked);
    if (this.rustRequired) {
      void this.enqueueRustWrite({
        kind: "loadoutRecordTurn",
        id,
        taskId: input.taskId,
        userMessageId: input.userMessageId,
        assistantMessageId: input.assistantMessageId,
        queryHash,
        contextJson,
        recommendedJson,
        actualJson,
        matchedActualJson,
        notSelectedJson,
        blockedJson,
        at,
        cutoff: at - AGENT_LOADOUT_MAX_AGE_MS,
        maxRecords: AGENT_LOADOUT_MAX_RECORDS_PER_TASK,
        ifAbsent,
      });
      return {
        id,
        taskId: input.taskId,
        userMessageId: input.userMessageId,
        assistantMessageId: input.assistantMessageId,
        queryHash,
        context,
        recommended,
        actual,
        matchedActual,
        notSelected,
        blocked,
        usedSkillIds: [],
        outcome: "pending",
        createdAt: at,
        updatedAt: at,
      };
    }
    this.conn.prepare(
      `INSERT INTO agent_loadout_observations (
        id,task_id,user_message_id,assistant_message_id,query_hash,context_json,
        recommended_json,actual_json,matched_actual_json,not_selected_json,blocked_json,used_skill_ids_json,
        outcome,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)
      ON CONFLICT(task_id,assistant_message_id) DO UPDATE SET
        user_message_id=excluded.user_message_id,
        query_hash=excluded.query_hash,
        context_json=excluded.context_json,
        recommended_json=excluded.recommended_json,
        actual_json=excluded.actual_json,
        matched_actual_json=excluded.matched_actual_json,
        not_selected_json=excluded.not_selected_json,
        blocked_json=excluded.blocked_json,
        used_skill_ids_json='[]',
        outcome='pending',
        completed_at=NULL,
        created_at=excluded.created_at,
        updated_at=excluded.updated_at`,
    ).run(
      id,
      input.taskId,
      input.userMessageId,
      input.assistantMessageId,
      queryHash,
      contextJson,
      recommendedJson,
      actualJson,
      matchedActualJson,
      notSelectedJson,
      blockedJson,
      JSON.stringify([]),
      at,
      at,
    );
    this.prune(input.taskId, at);
    const row = this.getByTurn(input.taskId, input.assistantMessageId);
    if (!row) throw new Error("Loadout observation write failed");
    return row;
  }

  markSkillUsed(taskId: string, assistantMessageId: string, skillId: string, at = Date.now()): void {
    if (this.rustRequired) {
      if (!skillId) return;
      void this.enqueueRustWrite({ kind: "loadoutMarkSkillUsed", taskId, assistantMessageId, skillId, at });
      return;
    }
    const current = this.getByTurn(taskId, assistantMessageId);
    if (!current) return;
    const next = [...new Set([...current.usedSkillIds, skillId].filter(Boolean))];
    this.conn.prepare(
      "UPDATE agent_loadout_observations SET used_skill_ids_json=?,updated_at=? WHERE task_id=? AND assistant_message_id=?",
    ).run(JSON.stringify(next), at, taskId, assistantMessageId);
  }

  markOutcome(
    taskId: string,
    assistantMessageId: string,
    outcome: Exclude<AgentLoadoutObservationOutcome, "pending">,
    at = Date.now(),
  ): void {
    if (this.rustRequired) {
      void this.enqueueRustWrite({ kind: "loadoutMarkOutcome", taskId, assistantMessageId, outcome, at });
      return;
    }
    this.conn.prepare(
      `UPDATE agent_loadout_observations SET outcome=?,completed_at=?,updated_at=?
       WHERE task_id=? AND assistant_message_id=? AND outcome='pending'`,
    ).run(outcome, at, at, taskId, assistantMessageId);
  }

  abortPendingForTask(taskId: string, at = Date.now()): void {
    if (this.rustRequired) {
      void this.enqueueRustWrite({ kind: "loadoutAbortPending", taskId, at });
      return;
    }
    this.conn.prepare(
      `UPDATE agent_loadout_observations SET outcome='aborted',completed_at=?,updated_at=?
       WHERE task_id=? AND outcome='pending'`,
    ).run(at, at, taskId);
  }

  getByTurn(taskId: string, assistantMessageId: string): AgentLoadoutObservationDto | undefined {
    const row = this.conn.prepare(
      "SELECT * FROM agent_loadout_observations WHERE task_id=? AND assistant_message_id=?",
    ).get(taskId, assistantMessageId) as RuntimeLoadoutObservationRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  list(taskId: string, limit = 50): AgentLoadoutObservationDto[] {
    const rows = this.conn.prepare(
      "SELECT * FROM agent_loadout_observations WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?",
    ).all(taskId, this.listLimit(limit)) as RuntimeLoadoutObservationRow[];
    return rows.map(mapRow);
  }

  async readList(taskId: string, limit = 50): Promise<AgentLoadoutObservationDto[]> {
    if (!this.rustRequired) return this.list(taskId, limit);
    await this.flush();
    const rows = await this.db.runtimeAuditReader?.readLoadoutObservations(taskId, this.listLimit(limit));
    if (!rows) throw new Error("装配观测读取未获 Rust 确认");
    return rows.map(mapRow);
  }

  private listLimit(limit: number): number {
    return Number.isFinite(limit) ? Math.max(1, Math.min(AGENT_LOADOUT_MAX_RECORDS_PER_TASK, Math.trunc(limit))) : 50;
  }

  clear(taskId?: string): number {
    if (this.conn.readonly) throw new Error("只读数据库模式下无法清理 agent_loadout_observations");
    const result = taskId
      ? this.conn.prepare("DELETE FROM agent_loadout_observations WHERE task_id=?").run(taskId)
      : this.conn.prepare("DELETE FROM agent_loadout_observations").run();
    return result.changes;
  }

  async clearSaved(taskId?: string): Promise<number> {
    if (!this.rustRequired) return this.clear(taskId);
    const { changes } = await this.enqueueRustWrite<{ changes: number }>({ kind: "loadoutClear", taskId: taskId ?? null });
    if (!Number.isSafeInteger(changes) || changes < 0) throw new Error("Core 未返回有效的装配观测清理数量");
    return changes;
  }

  private prune(taskId: string, now = Date.now()): void {
    const cutoff = now - AGENT_LOADOUT_MAX_AGE_MS;
    this.conn.prepare("DELETE FROM agent_loadout_observations WHERE task_id=? AND created_at<?").run(taskId, cutoff);
    this.conn.prepare(
      `DELETE FROM agent_loadout_observations
       WHERE task_id=? AND id NOT IN (
         SELECT id FROM agent_loadout_observations WHERE task_id=?
         ORDER BY created_at DESC,rowid DESC LIMIT ?
       )`,
    ).run(taskId, taskId, AGENT_LOADOUT_MAX_RECORDS_PER_TASK);
  }
}
