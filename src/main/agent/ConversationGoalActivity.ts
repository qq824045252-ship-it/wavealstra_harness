import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { LOCAL_USER_ID } from "../../shared/bot-work";
import { TaskWriteQueue } from "../db/TaskWriteQueue";
import type { GoalActivityAdmission, GoalActivityCost, GoalActivityDto, GoalActivityIdentity, GoalActivityOwner, GoalActivityRun, GoalActivitySkill } from "../../shared/conversation-goal-activity";
import type { ModelRequestDiagnostic, ReportedTokenUsage } from "../../shared/task-diagnostics";

type Identity = GoalActivityIdentity & { taskId: string };
export type OwnedGoalRun = Omit<GoalActivityRun, "requestCount" | "retryCount"> & GoalActivityOwner & { assistantMessageIds: string[] };

function useId(value: GoalActivityIdentity & { taskId: string }): string {
  return JSON.stringify([value.taskId, value.conversationId, value.generationTaskId]);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const fields = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** Goal ownership is frozen at native admission. Reads never infer it from clocks,
 * mutable task state, or matching text. Repeated native requests share one generation. */
export class ConversationGoalActivity {
  private readonly writes = new TaskWriteQueue();

  constructor(
    private readonly fixture: Database.Database | undefined,
    private readonly reader?: import("../platform/runtime-audit").RuntimeAuditReader,
  ) {
    const db = fixture;
    if (!db || db.readonly) return;
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_goal_generations (
      task_id TEXT NOT NULL, conversation_id TEXT NOT NULL, generation_id INTEGER NOT NULL,
      work_id TEXT NOT NULL REFERENCES works(work_id) ON DELETE CASCADE,
      metadata TEXT NOT NULL CHECK(json_valid(metadata)),
      outcome TEXT,
      PRIMARY KEY(task_id, conversation_id, generation_id)
    );
    CREATE INDEX IF NOT EXISTS idx_goal_generations_work ON conversation_goal_generations(work_id);
    CREATE TABLE IF NOT EXISTS conversation_goal_auxiliary_scopes (
      execution_scope TEXT PRIMARY KEY, task_id TEXT NOT NULL, conversation_id TEXT NOT NULL, generation_id INTEGER NOT NULL,
      FOREIGN KEY(task_id, conversation_id, generation_id) REFERENCES conversation_goal_generations(task_id, conversation_id, generation_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS conversation_goal_learned_skills (
      task_id TEXT NOT NULL, conversation_id TEXT NOT NULL, generation_id INTEGER NOT NULL,
      evidence_key TEXT NOT NULL, evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
      PRIMARY KEY(task_id, conversation_id, generation_id, evidence_key),
      FOREIGN KEY(task_id, conversation_id, generation_id) REFERENCES conversation_goal_generations(task_id, conversation_id, generation_id) ON DELETE CASCADE
    );`);
  }

  private get db(): Database.Database {
    if (!this.fixture) throw new Error("目标执行记录需要通过 Rust Core 读取或写入");
    return this.fixture;
  }

  flush(taskId?: string): Promise<void> {
    return this.writes.flush(taskId);
  }

  private get rustRequired(): boolean {
    return !this.fixture || Boolean(this.fixture.readonly || this.reader?.supervised);
  }

  private enqueueRustWrite(request: Record<string, unknown> | (() => Promise<Record<string, unknown> | undefined>),
    taskId = typeof request !== "function" && typeof request.taskId === "string" ? request.taskId : undefined): void {
    const reader = this.reader;
    if (!reader) throw new Error("ConversationGoalActivity 缺少 Rust 写入通道");
    const send = async () => {
      const write = typeof request === "function" ? await request() : request;
      if (!write) return;
      const reply = await reader.batch1Write(write);
      if (reply === undefined) throw new Error(`Goal 活动写入未获 Rust 确认: ${String(write.kind)}`);
      return reply;
    };
    const pending = taskId ? this.writes.run([taskId], send) : this.writes.runExclusive(send);
    void pending.catch(error => {
      console.warn(`[ConversationGoalActivity] Rust write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  admit(taskId: string, admission: GoalActivityAdmission): void {
    if (!this.fixture && admission.parent) {
      this.enqueueRustWrite({ kind: "goalActivityAdmit", userId: LOCAL_USER_ID, taskId,
        conversationId: admission.conversationId, generationId: admission.generationTaskId, parent: admission.parent,
        metadataJson: JSON.stringify({ child: admission.child }) });
      return;
    }
    const parent = admission.parent && this.generation({ taskId, ...admission.parent });
    const owner = admission.inputs?.[0]?.owner;
    const direct = Boolean(owner && admission.inputs?.every(input =>
      input.owner.goalId === owner.goalId && input.owner.intentRevision === owner.intentRevision && input.owner.ownerEpoch === owner.ownerEpoch));
    const goalId = parent?.goalId ?? (direct ? owner?.goalId : undefined);
    const intentRevision = parent?.intentRevision ?? (direct ? owner?.intentRevision : undefined);
    if (!goalId || intentRevision === undefined) return;
    const metadata = {
      intentRevision,
      ownerEpoch: parent?.ownerEpoch ?? (direct ? owner?.ownerEpoch : undefined),
      parent: parent ? admission.parent : undefined,
      child: parent ? admission.child : undefined,
      assistantMessageIds: direct ? [...new Set(admission.inputs!.map(input => input.assistantMessageId))] : [],
    };
    const metadataJson = JSON.stringify(metadata);
    if (this.reader && this.rustRequired) {
      this.enqueueRustWrite({
        kind: "goalActivityAdmit",
        userId: LOCAL_USER_ID,
        taskId,
        conversationId: admission.conversationId,
        generationId: admission.generationTaskId,
        workId: goalId,
        metadataJson,
      });
      return;
    }
    if (this.db.readonly) throw new Error("只读数据库模式下无法写入 conversation_goal_generations");
    if (!this.db.prepare("SELECT 1 FROM work_conversations WHERE work_id=? AND conversation_id=?").get(goalId, taskId)) return;
    this.db.prepare(`INSERT OR IGNORE INTO conversation_goal_generations
      (task_id, conversation_id, generation_id, work_id, metadata) VALUES(?,?,?,?,?)`)
      .run(taskId, admission.conversationId, admission.generationTaskId, goalId, metadataJson);
  }

  generation(identity: Identity): OwnedGoalRun | undefined {
    if (!this.fixture) return undefined; // Core mode reads goal activity through the Core view.
    const row = this.db.prepare(`SELECT work_id,metadata,outcome FROM conversation_goal_generations
      WHERE task_id=? AND conversation_id=? AND generation_id=?`).get(identity.taskId, identity.conversationId, identity.generationTaskId) as
      { work_id: string; metadata: string; outcome: GoalActivityRun["status"] | null } | undefined;
    if (!row) return undefined;
    return { ...identity, goalId: row.work_id, ...JSON.parse(row.metadata), status: row.outcome ?? undefined };
  }

  async readGeneration(identity: Identity): Promise<OwnedGoalRun | undefined> {
    if (this.fixture) return this.generation(identity);
    await this.flush(identity.taskId);
    const row = await this.reader?.readConversationGoalGeneration(identity.taskId, LOCAL_USER_ID, identity.conversationId, identity.generationTaskId);
    if (row === undefined) throw new Error("Core 未确认 Goal 执行记录读取");
    return row ?? undefined;
  }

  generationsForRevision(taskId: string, goalId: string, intentRevision: number): GoalActivityIdentity[] {
    if (!this.fixture) return [];
    return this.db.prepare(`SELECT conversation_id AS conversationId, generation_id AS generationTaskId
      FROM conversation_goal_generations WHERE work_id=? AND task_id=? AND json_extract(metadata,'$.intentRevision')=?
      ORDER BY rowid`).all(goalId, taskId, intentRevision) as GoalActivityIdentity[];
  }

  recordAuxiliaryScope(scope: string, parent: Identity): void {
    if (this.reader && this.rustRequired) {
      this.enqueueRustWrite({
        kind: "goalActivityRecordAuxiliaryScope",
        scope,
        taskId: parent.taskId,
        conversationId: parent.conversationId,
        generationId: parent.generationTaskId,
      });
      return;
    }
    if (this.db.readonly) throw new Error("只读数据库模式下无法写入 conversation_goal_auxiliary_scopes");
    this.db.prepare(`INSERT OR IGNORE INTO conversation_goal_auxiliary_scopes(execution_scope,task_id,conversation_id,generation_id)
      SELECT ?,task_id,conversation_id,generation_id FROM conversation_goal_generations
      WHERE task_id=? AND conversation_id=? AND generation_id=?`).run(scope, parent.taskId, parent.conversationId, parent.generationTaskId);
  }

  settle(identity: Identity, outcome: Exclude<GoalActivityRun["status"], undefined>, messageId?: string): GoalActivityOwner | undefined {
    const run = this.fixture ? this.generation(identity) : undefined;
    if (this.fixture && !run) return undefined;
    if (this.rustRequired) {
      this.enqueueRustWrite({
        kind: "goalActivitySettle",
        userId: LOCAL_USER_ID,
        taskId: identity.taskId,
        conversationId: identity.conversationId,
        generationId: identity.generationTaskId,
        outcome,
        messageId: messageId ?? null,
      });
      return run ? { goalId: run.goalId, intentRevision: run.intentRevision } : undefined;
    }
    if (!run) return undefined;
    if (messageId && !run.assistantMessageIds.includes(messageId)) run.assistantMessageIds.push(messageId);
    const { intentRevision, ownerEpoch, parent, child, assistantMessageIds, goalId, returned } = run;
    this.db.prepare(`UPDATE conversation_goal_generations SET outcome=COALESCE(outcome,?), metadata=?
      WHERE task_id=? AND conversation_id=? AND generation_id=?`).run(outcome,
      JSON.stringify({ intentRevision, ownerEpoch, parent, child, assistantMessageIds, returned }),
      identity.taskId, identity.conversationId, identity.generationTaskId);
    return { goalId, intentRevision };
  }

  ownerForMessage(taskId: string, conversationId: string, messageId: string): GoalActivityOwner | undefined {
    if (!this.fixture) return undefined;
    const result = this.db.prepare(`SELECT work_id AS goalId, json_extract(metadata,'$.intentRevision') AS intentRevision
      FROM conversation_goal_generations WHERE task_id=? AND conversation_id=?
      AND EXISTS(SELECT 1 FROM json_each(metadata,'$.assistantMessageIds') WHERE value=?) ORDER BY generation_id DESC LIMIT 1`)
      .get(taskId, conversationId, messageId) as GoalActivityOwner | undefined;
    return result;
  }

  recordTool(identity: Identity, tool: { name: string; callId: string; details: unknown }): void {
    const details = asObject(tool.details);
    if (!details) return;
    if (tool.name !== "subagent" && tool.name !== "pstack_delegate") return;
    const rawResults = tool.name === "subagent" ? details.results : details.participants;
    if (!Array.isArray(rawResults)) return;
    const validResults = rawResults.flatMap(value => {
      const result = asObject(value);
      if (!result || !Number.isSafeInteger(result.nativeConversationId) || typeof result.subagentId !== "string"
        || typeof result.status !== "string") return [];
      return [{
        nativeConversationId: result.nativeConversationId as number,
        subagentId: result.subagentId,
        status: result.status,
        outcome: typeof result.outcome === "string" ? result.outcome : null,
      }];
    });
    if (!validResults.length) return;
    if (this.reader && this.rustRequired) {
      this.enqueueRustWrite({
        kind: "goalActivityRecordTool",
        taskId: identity.taskId,
        parentConversationId: identity.conversationId,
        parentGenerationId: identity.generationTaskId,
        toolCallId: tool.callId,
        results: validResults,
      });
      return;
    }
    const run = this.generation(identity);
    if (!run) return;
    if (this.db.readonly) throw new Error("只读数据库模式下无法更新 conversation_goal_generations");
    for (const item of validResults) {
      const returned = { status: item.status, outcome: item.outcome ?? undefined, toolCallId: tool.callId };
      this.db.prepare(`UPDATE conversation_goal_generations SET metadata=json_set(metadata,'$.returned',json(?))
        WHERE task_id=? AND conversation_id=? AND work_id=?
        AND json_extract(metadata,'$.child.id')=?
        AND json_extract(metadata,'$.parent.conversationId')=?
        AND json_extract(metadata,'$.parent.generationTaskId')=?`)
        .run(JSON.stringify(returned), identity.taskId, String(item.nativeConversationId), run.goalId,
          item.subagentId, identity.conversationId, identity.generationTaskId);
    }
  }

  recordSkill(identity: Identity, key: string, evidence: GoalActivitySkill, pathKey?: string): void {
    const evidenceJson = JSON.stringify({ ...evidence, pathKey });
    if (this.reader && this.rustRequired) {
      this.enqueueRustWrite({
        kind: "goalActivityRecordSkill",
        taskId: identity.taskId,
        conversationId: identity.conversationId,
        generationId: identity.generationTaskId,
        key,
        evidenceJson,
      });
      return;
    }
    if (!this.generation(identity)) return;
    if (this.db.readonly) throw new Error("只读数据库模式下无法写入 conversation_goal_learned_skills");
    this.db.prepare("INSERT OR IGNORE INTO conversation_goal_learned_skills VALUES (?,?,?,?,?)")
      .run(identity.taskId, identity.conversationId, identity.generationTaskId, key, evidenceJson);
  }

  authoredSkillAtPath(pathKey: string): boolean {
    if (!this.fixture) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM conversation_goal_learned_skills
      WHERE json_extract(evidence_json,'$.pathKey')=? LIMIT 1`).get(pathKey));
  }

  recordAuthoredSkillReadFromPath(taskId: string, path: string, pathKey: string, at: number): void {
    if (this.fixture) {
      if (this.authoredSkillAtPath(pathKey)) {
        this.recordAuthoredSkillRead(pathKey, createHash("sha256").update(readFileSync(path)).digest("hex"), at);
      }
      return;
    }
    this.enqueueRustWrite(async () => {
      const authored = await this.reader?.hasAuthoredGoalSkillAtPath(pathKey);
      if (authored === undefined) throw new Error("Core 未确认 Goal Skill 来源读取");
      if (!authored) return;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      return { kind: "goalActivityRecordAuthoredSkillRead", pathKey, fingerprint: hash.digest("hex"), at };
    }, taskId);
  }

  recordAuthoredSkillRead(pathKey: string, fingerprint: string, at: number): void {
    if (this.reader && this.rustRequired) {
      this.enqueueRustWrite({
        kind: "goalActivityRecordAuthoredSkillRead",
        pathKey,
        fingerprint,
        at,
      });
      return;
    }
    if (this.db.readonly) throw new Error("只读数据库模式下无法更新 conversation_goal_learned_skills");
    this.db.prepare(`UPDATE conversation_goal_learned_skills SET evidence_json=json_set(evidence_json,'$.laterInvokedAt',?)
      WHERE json_extract(evidence_json,'$.pathKey')=? AND json_extract(evidence_json,'$.installedFingerprint')=?
      AND json_extract(evidence_json,'$.createdAt')<=? AND json_extract(evidence_json,'$.laterInvokedAt') IS NULL`)
      .run(at, pathKey, fingerprint, at);
  }


  read(goalId: string, diagnostics: (taskId: string, generations: GoalActivityIdentity[]) => ModelRequestDiagnostic[],
    learned: (taskId: string, assistantMessageId: string) => GoalActivitySkill[],
    auxiliary: (taskId: string) => ModelRequestDiagnostic[] = () => [],
  ): GoalActivityDto {
    const rows = this.db.prepare(`SELECT task_id, conversation_id, generation_id, metadata, outcome
      FROM conversation_goal_generations WHERE work_id=? ORDER BY rowid`).all(goalId) as
      Array<{ task_id: string; conversation_id: string; generation_id: number; metadata: string; outcome: GoalActivityRun["status"] | null }>;
    const owned: OwnedGoalRun[] = rows.map(row => ({ taskId: row.task_id, conversationId: row.conversation_id,
      generationTaskId: row.generation_id, ...JSON.parse(row.metadata), goalId, status: row.outcome ?? undefined }));
    const authored = this.db.prepare(`SELECT s.evidence_json FROM conversation_goal_learned_skills s
      JOIN conversation_goal_generations g USING(task_id, conversation_id, generation_id) WHERE g.work_id=?`).all(goalId) as
      Array<{ evidence_json: string }>;
    const saved = authored.map(row => {
      const { pathKey: _pathKey, ...item } = JSON.parse(row.evidence_json) as GoalActivitySkill & { pathKey?: string };
      return item;
    });
    const linked = [...new Set(owned.map(run => run.taskId))].flatMap(taskId => {
      const rows = this.db.prepare(`SELECT a.execution_scope, g.work_id FROM conversation_goal_auxiliary_scopes a
        JOIN conversation_goal_generations g USING(task_id, conversation_id, generation_id) WHERE a.task_id=?`).all(taskId) as
        Array<{ execution_scope: string; work_id: string }>;
      return rows.map(row => ({ taskId, executionScope: row.execution_scope, workId: row.work_id }));
    });
    return projectGoalActivity(goalId, owned, saved, linked, diagnostics, learned, auxiliary);
  }
}

export interface GoalActivityAuxiliaryScope { taskId: string; executionScope: string; workId: string }

export function projectGoalActivity(goalId: string, owned: readonly OwnedGoalRun[], authored: readonly GoalActivitySkill[],
  auxiliaryScopes: readonly GoalActivityAuxiliaryScope[],
  diagnostics: (taskId: string, generations: GoalActivityIdentity[]) => ModelRequestDiagnostic[],
  learned: (taskId: string, assistantMessageId: string) => GoalActivitySkill[],
  auxiliary: (taskId: string) => ModelRequestDiagnostic[],
): GoalActivityDto {
  const identified = new Set(owned.map(useId));
  const requests = new Map<string, ModelRequestDiagnostic[]>();
  for (const taskId of new Set(owned.map(run => run.taskId))) {
    for (const req of diagnostics(taskId, owned.filter(run => run.taskId === taskId))) {
      if (req.taskId !== taskId || req.executionScope !== taskId || req.sourceKind === "auxiliary") continue;
      const id = useId({ ...req, taskId });
      if (!identified.has(id)) continue;
      const group = requests.get(id) ?? [];
      group.push(req);
      requests.set(id, group);
    }
  }
  const knownTokens: ReportedTokenUsage = { input: null, output: null, cacheRead: null, cacheWrite: null };
  let knownCostUsd: number | null = null;
  const tokenFieldCoverage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let requestsWithUsage = 0, requestsWithCompleteUsage = 0, requestsWithCost = 0;
  let observedRequests = 0, retryCount = 0, missingGenerationObservations = 0;
  const emptyCost = (): GoalActivityCost => ({ knownCostUsd: null, observedRequests: 0, requestsWithCost: 0,
    providerReportedRequests: 0, estimatedRequests: 0, missingGenerationObservations: 0 });
  const costBySource = { main: emptyCost(), child: emptyCost(), auxiliary: emptyCost() };
  const addRequest = (source: GoalActivityCost, req: ModelRequestDiagnostic): number => {
    observedRequests++;
    source.observedRequests++;
    if (fields.some(field => req.usage[field] !== null)) requestsWithUsage++;
    if (fields.every(field => req.usage[field] !== null)) requestsWithCompleteUsage++;
    for (const field of fields) {
      const measured = req.usage[field];
      if (measured === null) continue;
      knownTokens[field] = (knownTokens[field] ?? 0) + measured;
      tokenFieldCoverage[field]++;
    }
    if (req.knownCostUsd !== null) {
      knownCostUsd = (knownCostUsd ?? 0) + req.knownCostUsd;
      source.knownCostUsd = (source.knownCostUsd ?? 0) + req.knownCostUsd;
      if (req.costComplete) {
        requestsWithCost++;
        source.requestsWithCost++;
        if (req.costSource === "provider-reported") source.providerReportedRequests++;
      }
      if (req.costSource === "pi-native") source.estimatedRequests++;
    }
    return Math.max(0, req.attempts.length - 1);
  };
  const skills = new Map<string, GoalActivitySkill>();
  for (const item of authored) skills.set(JSON.stringify([item.skillId, item.creationToolCallId]), item);
  const runs = owned.map(({ goalId: _goalId, assistantMessageIds, ...run }) => {
    const observed = requests.get(useId(run)) ?? [];
    const sourceCost = run.child ? costBySource.child : costBySource.main;
    if (!observed.length) {
      missingGenerationObservations++;
      sourceCost.missingGenerationObservations++;
    }
    const retries = observed.reduce((sum, req) => sum + addRequest(sourceCost, req), 0);
    retryCount += retries;
    for (const assistantMessageId of assistantMessageIds) {
      for (const item of learned(run.taskId, assistantMessageId)) {
        skills.set(JSON.stringify([item.skillId, assistantMessageId]), { ...item, assistantMessageId });
      }
    }
    return { ...run, requestCount: observed.length, retryCount: retries };
  });
  let unattributedAuxiliaryRequests = 0;
  for (const taskId of new Set(owned.map(run => run.taskId))) {
    const linked = auxiliaryScopes.filter(scope => scope.taskId === taskId);
    const byScope = new Map(linked.map(scope => [scope.executionScope, scope.workId]));
    const observedScopes = new Set<string>();
    for (const req of auxiliary(taskId)) {
      if (req.taskId !== taskId || req.sourceKind !== "auxiliary") continue;
      const owner = byScope.get(req.executionScope);
      if (owner === goalId) {
        observedScopes.add(req.executionScope);
        retryCount += addRequest(costBySource.auxiliary, req);
      } else if (owner === undefined) unattributedAuxiliaryRequests++;
    }
    const missing = linked.filter(row => row.workId === goalId && !observedScopes.has(row.executionScope)).length;
    costBySource.auxiliary.missingGenerationObservations += missing;
    missingGenerationObservations += missing;
  }
  return { runs, skills: [...skills.values()], knownTokens, knownCostUsd, observedRequests, requestsWithUsage,
    requestsWithCost, costBySource, unattributedAuxiliaryRequests, missingGenerationObservations, retryCount, tokenFieldCoverage, requestsWithCompleteUsage };
}
