import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  DEFAULT_BOT_ID,
  WORK_MAX_CRITERIA,
  criterionNeedsEnvironment,
  isCriterionResolved,
  isRequiredCriterion,
  minimumAuthorization,
  type AmendWorkParams,
  type AttestCriteriaParams,
  type CancelWorkParams,
  type CloseWorkParams,
  type CreateWorkParams,
  type ExpectedVersionGuard,
  type PauseWorkParams,
  type ResumeWorkParams,
  type WorkActor,
  type WorkAuthorizationDto,
  type WorkBlockerDto,
  type WorkControlResult,
  type WorkCriterionDto,
  type WorkCriterionInput,
  type WorkDeliverableDto,
  type WorkDto,
  type WorkEvidenceDto,
  type WorkExecutionBindingDto,
  type WorkGoalSourceDto,
  type WorkSubscriptionDto,
  type WorkWatchRuleDto,
} from "../../shared/bot-work";
import type { ConversationGoalSourceDto, GoalCompletionObservation } from "../../shared/conversation-goal";
import type { DotsGoalAcceptance } from "../dots/DotsGoalConclusion";
import type { GoalAuthority, GoalRepositoryPort } from "./GoalAuthority";

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function jsonText(value: unknown): string { return JSON.stringify(value ?? null); }

function readAuthorization(raw: unknown): WorkAuthorizationDto {
  const value = json<WorkAuthorizationDto & { budgetLimitTokens?: unknown }>(raw, minimumAuthorization());
  const { budgetLimitTokens: _retired, ...authorization } = value;
  return authorization;
}

function normalizeCriteriaItem(criterion: Partial<WorkCriterionDto>, fallbackRevision: number): WorkCriterionDto {
  return {
    id: String(criterion.id ?? `criterion-${randomUUID()}`),
    text: String(criterion.text ?? ""),
    ...(criterion.origin ? { origin: criterion.origin } : {}),
    status: criterion.status ?? "pending",
    requiredIntentRevision: typeof criterion.requiredIntentRevision === "number"
      ? criterion.requiredIntentRevision : fallbackRevision,
    ...(typeof criterion.verifiedIntentRevision === "number"
      ? { verifiedIntentRevision: criterion.verifiedIntentRevision } : {}),
    requiresRealEnvironmentCheck: Boolean(criterion.requiresRealEnvironmentCheck),
    ...(criterion.requiredEnvironment ? { requiredEnvironment: criterion.requiredEnvironment } : {}),
    evidenceRefs: Array.isArray(criterion.evidenceRefs) ? criterion.evidenceRefs.map(String) : [],
    ...(criterion.waivedReason ? { waivedReason: criterion.waivedReason } : {}),
    ...(criterion.waivedByUserId ? { waivedByUserId: criterion.waivedByUserId } : {}),
  };
}

function hydrateWork(row: Record<string, any>): WorkDto {
  const intentRevision = Number(row.intent_revision ?? 1);
  return {
    workId: row.work_id,
    userId: row.user_id,
    projectId: row.project_id ?? undefined,
    workspacePath: row.workspace_path ?? undefined,
    sourceMessageId: row.source_message_id ?? undefined,
    legacyTaskId: row.legacy_task_id ?? undefined,
    ownerBotId: row.owner_bot_id,
    ownerEpoch: Number(row.owner_epoch ?? 1),
    participants: [],
    intentRevision,
    sourceVersion: Number(row.source_version ?? 1),
    title: row.title,
    goalDescription: row.goal_description ?? undefined,
    constraints: json<string[]>(row.constraints_json, []),
    criteria: json<Array<Partial<WorkCriterionDto>>>(row.criteria_json, [])
      .map(criterion => normalizeCriteriaItem(criterion, intentRevision)),
    authorization: readAuthorization(row.authorization_json),
    activeIntentSnapshotId: row.active_intent_snapshot_id,
    inputSnapshotId: row.input_snapshot_id,
    goalSources: json<WorkGoalSourceDto[]>(row.goal_sources_json, []),
    mode: row.mode,
    lifecycle: row.lifecycle,
    pendingConclusion: row.pending_conclusion ?? undefined,
    cancelRequestedAt: row.cancel_requested_at ?? undefined,
    closureConclusion: row.closure_conclusion ?? undefined,
    closureSummary: row.closure_summary ?? undefined,
    acceptedDeliverableIds: json<string[]>(row.accepted_deliverable_ids_json, []),
    activeExecutionIds: json<string[]>(row.active_execution_ids_json, []),
    progressSummary: row.progress_summary ?? undefined,
    ...(row.watch_rule_json ? { watchRule: json<WorkWatchRuleDto | undefined>(row.watch_rule_json, undefined) } : {}),
    ...(row.deadline_at != null ? { deadlineAt: row.deadline_at } : {}),
    deadlineRevision: Number(row.deadline_revision ?? 1),
    ...(row.deadline_set_at != null ? { deadlineSetAt: row.deadline_set_at } : {}),
    ...(row.causal_policy_json ? { causalPolicy: json<WorkDto["causalPolicy"] | undefined>(row.causal_policy_json, undefined) } : {}),
    stateVersion: Number(row.state_version ?? 1),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? undefined,
    closeOperationId: row.close_operation_id ?? undefined,
  };
}

function mapEvidence(row: Record<string, any>): WorkEvidenceDto {
  return {
    evidenceId: row.evidence_id,
    workId: row.work_id,
    deliverableId: row.deliverable_id ?? undefined,
    executionId: row.execution_id ?? undefined,
    criterionIds: json<string[]>(row.criterion_ids_json, []),
    kind: row.kind,
    provenance: row.provenance,
    sourceRef: row.source_ref,
    sourceSha: row.source_sha ?? undefined,
    inputSnapshotId: row.input_snapshot_id,
    environment: row.environment ?? undefined,
    intentRevision: row.intent_revision,
    detail: row.detail ?? undefined,
    recordedAt: row.recorded_at,
  };
}

function mapBinding(row: Record<string, any>): WorkExecutionBindingDto {
  return {
    bindingId: row.binding_id,
    workId: row.work_id,
    operationId: row.operation_id,
    botId: row.bot_id,
    taskId: row.task_id,
    durableStoreKey: row.durable_store_key,
    conversationId: row.conversation_id,
    intentRevision: row.intent_revision,
    ownerEpoch: row.owner_epoch,
    inputSnapshotId: row.input_snapshot_id,
    expertSnapshot: json(row.expert_snapshot_json, {
      expertId: "", revision: "", version: 0, systemPromptHash: "", allowedMcpIds: [],
      allowedSkillIds: [], allowedConnectorIds: [], capturedAt: 0,
    }),
    delegatedScope: json<string[]>(row.delegated_scope_json, []),
    workspaceBinding: row.workspace_binding,
    status: row.status,
    attemptId: row.attempt_id ?? undefined,
    submissionReceipt: row.submission_receipt ?? undefined,
    settlementNote: row.settlement_note ?? undefined,
    admittedAt: row.admitted_at,
    submittedAt: row.submitted_at ?? undefined,
    invalidatedAt: row.invalidated_at ?? undefined,
    settledAt: row.settled_at ?? undefined,
    inboxEventId: row.inbox_event_id ?? undefined,
  };
}

function mapDeliverable(row: Record<string, any>): WorkDeliverableDto {
  return {
    deliverableId: row.deliverable_id,
    workId: row.work_id,
    producerBotId: row.producer_bot_id,
    executionId: row.execution_id,
    intentRevision: row.intent_revision,
    ownerEpoch: row.owner_epoch,
    inputSnapshotId: row.input_snapshot_id,
    status: row.status,
    summary: row.summary,
    artifactRefs: json<string[]>(row.artifact_refs_json, []),
    evidenceRefs: json<string[]>(row.evidence_refs_json, []),
    uncoveredScope: json<string[]>(row.uncovered_scope_json, []),
    uncoveredCriterionIds: json<string[]>(row.uncovered_criterion_ids_json, []),
    isSpeculation: row.is_speculation === 1,
    hasWriteConflicts: row.has_write_conflicts === 1,
    rejectedReason: row.rejected_reason ?? undefined,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at ?? undefined,
    reviewedByBotId: row.reviewed_by_bot_id ?? undefined,
  };
}

function mapSubscription(row: Record<string, any>): WorkSubscriptionDto {
  return {
    subscriptionId: row.subscription_id,
    workId: row.work_id,
    source: row.source,
    filter: json<Record<string, unknown>>(row.filter_json, {}),
    catchUpPolicy: row.catch_up_policy,
    maxMergeWaitMs: row.max_merge_wait_ms,
    maxQueueDepth: row.max_queue_depth,
    stopConditionText: row.stop_condition_text ?? undefined,
    timezone: row.timezone ?? undefined,
    cronExpression: row.cron_expression ?? undefined,
    nextWakeAt: row.next_wake_at ?? undefined,
    lastProcessedSourceVersion: row.last_processed_source_version ?? undefined,
    scheduleRevision: row.schedule_revision,
    configRevision: row.config_revision,
    sourceTarget: row.source_target ?? undefined,
    versionMode: (row.version_mode ?? "readback") as WorkSubscriptionDto["versionMode"],
    dstPolicy: (row.dst_policy ?? "first-valid") as WorkSubscriptionDto["dstPolicy"],
    maxBacklogEvents: row.max_backlog_events,
    maxBacklogBytes: row.max_backlog_bytes,
    lastCheckedAt: row.last_checked_at ?? undefined,
    stoppedReason: row.stopped_reason ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    stoppedAt: row.stopped_at ?? undefined,
  };
}

function mapBlocker(row: Record<string, any>): WorkBlockerDto {
  return {
    blockerId: row.blocker_id,
    workId: row.work_id,
    reportedByBotId: row.reported_by_bot_id ?? undefined,
    reason: row.reason,
    kind: row.kind,
    reasonCode: (row.reason_code ?? undefined) as WorkBlockerDto["reasonCode"],
    details: json<Record<string, unknown>>(row.details_json, {}),
    sourceRef: row.source_ref ?? undefined,
    subscriptionId: row.subscription_id ?? undefined,
    causalChainId: row.causal_chain_id ?? undefined,
    unknownExternalEffectRef: row.unknown_external_effect_ref ?? undefined,
    waitingForUserInput: row.waiting_for_user_input === 1,
    status: row.status,
    createdAt: row.created_at,
    clearedAt: row.cleared_at ?? undefined,
  };
}

/** Read/write adapter for Goal rows. Only `works` and its additive fact tables are used. */
export class GoalRepository implements GoalRepositoryPort {
  private readonly tableCache = new Map<string, boolean>();

  constructor(private readonly db: Database.Database) {}

  private tableExists(name: string): boolean {
    const cached = this.tableCache.get(name);
    if (cached !== undefined) return cached;
    const exists = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    this.tableCache.set(name, exists);
    return exists;
  }

  getWork(workId: string): WorkDto | undefined {
    const row = this.db.prepare("SELECT * FROM works WHERE work_id=?").get(workId) as Record<string, any> | undefined;
    return row ? hydrateWork(row) : undefined;
  }

  listWorksByConversation(conversationId: string): WorkDto[] {
    const rows = this.db.prepare(`SELECT DISTINCT w.* FROM works w
      INNER JOIN work_conversations c ON c.work_id = w.work_id
      WHERE c.conversation_id=? AND w.lifecycle != 'closed'
      ORDER BY w.updated_at DESC`).all(conversationId) as Array<Record<string, any>>;
    return rows.map(hydrateWork);
  }

  findLiveWorkForConversation(conversationId: string): WorkDto | undefined {
    const works = this.listWorksByConversation(conversationId);
    if (works.length > 1) throw new Error("当前对话涉及多个 Work，请明确事项引用");
    return works[0];
  }

  findWorkByGoalSource(userId: string, source: ConversationGoalSourceDto): WorkDto | undefined {
    if (!this.tableExists("conversation_goal_sources")) return undefined;
    const row = this.db.prepare(`SELECT w.* FROM works w
      INNER JOIN conversation_goal_sources s ON s.work_id = w.work_id
      WHERE w.user_id = ? AND json_extract(s.source_json, '$.taskId') = ?
        AND json_extract(s.source_json, '$.conversationId') = ?
        AND coalesce(json_extract(s.source_json, '$.entryId'), json_extract(s.source_json, '$.messageId')) = ?`)
      .get(userId, source.taskId, source.conversationId, source.entryId ?? source.messageId) as Record<string, any> | undefined;
    return row ? hydrateWork(row) : undefined;
  }

  listWorksByTaskForUser(taskId: string, userId: string): WorkDto[] {
    const rows = this.db.prepare(`SELECT w.* FROM works w
      INNER JOIN work_conversations c ON c.work_id = w.work_id
      WHERE c.conversation_id=? AND w.user_id=?
      ORDER BY w.created_at DESC, w.work_id`).all(taskId, userId) as Array<Record<string, any>>;
    return rows.map(hydrateWork);
  }

  getWorkByTaskForUser(workId: string, taskId: string, userId: string): WorkDto | undefined {
    const row = this.db.prepare(`SELECT w.* FROM works w
      INNER JOIN work_conversations c ON c.work_id=w.work_id
      WHERE w.work_id=? AND c.conversation_id=? AND w.user_id=?`).get(workId, taskId, userId) as Record<string, any> | undefined;
    return row ? hydrateWork(row) : undefined;
  }

  listConversationIds(workId: string): string[] {
    return (this.db.prepare("SELECT conversation_id FROM work_conversations WHERE work_id=? ORDER BY last_referenced_at DESC")
      .all(workId) as Array<{ conversation_id: string }>).map(row => row.conversation_id);
  }

  linkConversation(workId: string, conversationId: string, channelType = "desktop", now = Date.now()): void {
    this.db.prepare(`INSERT INTO work_conversations (work_id,conversation_id,channel_type,last_referenced_at)
      VALUES (?,?,?,?) ON CONFLICT(work_id,conversation_id) DO UPDATE SET last_referenced_at=excluded.last_referenced_at`)
      .run(workId, conversationId, channelType, now);
  }

  saveGoalSource(workId: string, source: ConversationGoalSourceDto): void {
    this.db.prepare("INSERT OR REPLACE INTO conversation_goal_sources(work_id,source_json) VALUES(?,?)")
      .run(workId, JSON.stringify(source));
  }

  getGoalSource(workId: string): ConversationGoalSourceDto | undefined {
    if (!this.tableExists("conversation_goal_sources")) return undefined;
    const row = this.db.prepare("SELECT source_json FROM conversation_goal_sources WHERE work_id=?").get(workId) as { source_json: string } | undefined;
    return row ? json<ConversationGoalSourceDto | undefined>(row.source_json, undefined) : undefined;
  }

  bindingForTask(taskId: string): WorkExecutionBindingDto | undefined {
    if (!this.tableExists("work_execution_bindings")) return undefined;
    const row = this.db.prepare("SELECT * FROM work_execution_bindings WHERE task_id=? ORDER BY admitted_at DESC, rowid DESC LIMIT 1")
      .get(taskId) as Record<string, any> | undefined;
    return row ? mapBinding(row) : undefined;
  }

  listBindings(workId: string): WorkExecutionBindingDto[] {
    if (!this.tableExists("work_execution_bindings")) return [];
    return (this.db.prepare("SELECT * FROM work_execution_bindings WHERE work_id=? ORDER BY admitted_at ASC,rowid ASC")
      .all(workId) as Array<Record<string, any>>).map(mapBinding);
  }

  listDeliverables(workId: string): WorkDeliverableDto[] {
    if (!this.tableExists("work_deliverables")) return [];
    return (this.db.prepare("SELECT * FROM work_deliverables WHERE work_id=? ORDER BY created_at ASC")
      .all(workId) as Array<Record<string, any>>).map(mapDeliverable);
  }

  listEvidence(workId: string): WorkEvidenceDto[] {
    if (!this.tableExists("work_evidence")) return [];
    return (this.db.prepare("SELECT * FROM work_evidence WHERE work_id=? ORDER BY recorded_at ASC")
      .all(workId) as Array<Record<string, any>>).map(mapEvidence);
  }

  listOpenBlockers(workId: string): WorkBlockerDto[] {
    if (!this.tableExists("work_blockers")) return [];
    return (this.db.prepare("SELECT * FROM work_blockers WHERE work_id=? AND status='open' ORDER BY created_at ASC")
      .all(workId) as Array<Record<string, any>>).map(mapBlocker);
  }

  listSubscriptions(workId: string, options: { includeStopped?: boolean } = {}): WorkSubscriptionDto[] {
    if (!this.tableExists("work_subscriptions")) return [];
    const rows = options.includeStopped
      ? this.db.prepare("SELECT * FROM work_subscriptions WHERE work_id=? ORDER BY created_at ASC").all(workId)
      : this.db.prepare("SELECT * FROM work_subscriptions WHERE work_id=? AND stopped_at IS NULL ORDER BY created_at ASC").all(workId);
    return (rows as Array<Record<string, any>>).map(mapSubscription);
  }

  insertEvidence(evidence: WorkEvidenceDto): void {
    if (!this.tableExists("work_evidence")) return;
    this.db.prepare(`INSERT INTO work_evidence (
      evidence_id,work_id,deliverable_id,execution_id,criterion_ids_json,kind,provenance,
      source_ref,source_sha,input_snapshot_id,environment,intent_revision,detail,recorded_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      evidence.evidenceId, evidence.workId, evidence.deliverableId ?? null, evidence.executionId ?? null,
      jsonText(evidence.criterionIds), evidence.kind, evidence.provenance, evidence.sourceRef,
      evidence.sourceSha ?? null, evidence.inputSnapshotId, evidence.environment ?? null,
      evidence.intentRevision, evidence.detail ?? null, evidence.recordedAt,
    );
  }

  updateWork(work: WorkDto): void {
    this.db.prepare(`UPDATE works SET
      project_id=@projectId, workspace_path=@workspacePath, source_message_id=@sourceMessageId,
      legacy_task_id=@legacyTaskId, owner_bot_id=@ownerBotId, owner_epoch=@ownerEpoch,
      intent_revision=@intentRevision, source_version=@sourceVersion, title=@title,
      goal_description=@goalDescription, constraints_json=@constraintsJson, criteria_json=@criteriaJson,
      authorization_json=@authorizationJson, active_intent_snapshot_id=@activeIntentSnapshotId,
      input_snapshot_id=@inputSnapshotId, goal_sources_json=@goalSourcesJson, mode=@mode,
      lifecycle=@lifecycle, pending_conclusion=@pendingConclusion, cancel_requested_at=@cancelRequestedAt,
      closure_conclusion=@closureConclusion, closure_summary=@closureSummary,
      accepted_deliverable_ids_json=@acceptedDeliverableIdsJson, active_execution_ids_json=@activeExecutionIdsJson,
      progress_summary=@progressSummary, watch_rule_json=@watchRuleJson, deadline_at=@deadlineAt,
      deadline_revision=@deadlineRevision, deadline_set_at=@deadlineSetAt,
      causal_policy_json=@causalPolicyJson, state_version=@stateVersion, updated_at=@updatedAt,
      closed_at=@closedAt, close_operation_id=@closeOperationId
      WHERE work_id=@workId`).run(workParams(work));
  }
}

function workParams(work: WorkDto): Record<string, unknown> {
  return {
    workId: work.workId,
    userId: work.userId,
    projectId: work.projectId ?? null,
    workspacePath: work.workspacePath ?? null,
    sourceMessageId: work.sourceMessageId ?? null,
    legacyTaskId: work.legacyTaskId ?? null,
    ownerBotId: work.ownerBotId,
    ownerEpoch: work.ownerEpoch,
    intentRevision: work.intentRevision,
    sourceVersion: work.sourceVersion,
    title: work.title,
    goalDescription: work.goalDescription ?? null,
    constraintsJson: jsonText(work.constraints),
    criteriaJson: jsonText(work.criteria),
    authorizationJson: jsonText(work.authorization),
    activeIntentSnapshotId: work.activeIntentSnapshotId,
    inputSnapshotId: work.inputSnapshotId,
    goalSourcesJson: jsonText(work.goalSources),
    mode: work.mode,
    lifecycle: work.lifecycle,
    pendingConclusion: work.pendingConclusion ?? null,
    cancelRequestedAt: work.cancelRequestedAt ?? null,
    closureConclusion: work.closureConclusion ?? null,
    closureSummary: work.closureSummary ?? null,
    acceptedDeliverableIdsJson: jsonText(work.acceptedDeliverableIds),
    activeExecutionIdsJson: jsonText(work.activeExecutionIds),
    progressSummary: work.progressSummary ?? null,
    watchRuleJson: work.watchRule ? jsonText(work.watchRule) : null,
    deadlineAt: work.deadlineAt ?? null,
    deadlineRevision: work.deadlineRevision ?? 1,
    deadlineSetAt: work.deadlineSetAt ?? null,
    causalPolicyJson: jsonText(work.causalPolicy ?? {}),
    stateVersion: work.stateVersion,
    createdBy: work.createdBy,
    createdAt: work.createdAt,
    updatedAt: work.updatedAt,
    closedAt: work.closedAt ?? null,
    closeOperationId: work.closeOperationId ?? null,
  };
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Minimal Goal authority: preserves the existing `works` data model and Dots links. */
export class GoalStore implements GoalAuthority {
  readonly repo: GoalRepository;
  readonly artifacts = {
    goalArtifacts: (_workId: string, _executionIds: ReadonlySet<string>): Array<{ bindingId: string; path: string; sha256?: string }> => [],
  };

  constructor(private readonly db: Database.Database, private readonly now: () => number = () => Date.now()) {
    this.repo = new GoalRepository(db);
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_goal_sources (
      work_id TEXT PRIMARY KEY REFERENCES works(work_id) ON DELETE CASCADE,
      source_json TEXT NOT NULL CHECK(json_valid(source_json))
    )`);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  getWork(workId: string): WorkDto | undefined { return this.repo.getWork(workId); }

  listWorksByConversation(conversationId: string): WorkDto[] {
    return this.repo.listWorksByConversation(conversationId);
  }

  findLiveWorkForConversation(conversationId: string): WorkDto | undefined {
    return this.repo.findLiveWorkForConversation(conversationId);
  }

  // ------------------------------------------------------------------ controls

  private actorUserId(actor: WorkActor): string | undefined {
    return actor.kind === "user" || actor.kind === "bot" ? actor.userId : undefined;
  }

  private guardConflict(work: WorkDto, guard?: ExpectedVersionGuard): WorkControlResult | undefined {
    if (!guard) return undefined;
    if (guard.expectedStateVersion !== undefined && guard.expectedStateVersion !== work.stateVersion
      || guard.expectedIntentRevision !== undefined && guard.expectedIntentRevision !== work.intentRevision
      || guard.expectedOwnerEpoch !== undefined && guard.expectedOwnerEpoch !== work.ownerEpoch) {
      return { ok: false, code: "version_conflict", message: "Goal 已被更新，请读取最新状态后重试" };
    }
    return undefined;
  }

  private locate(actor: WorkActor, workId: string, guard?: ExpectedVersionGuard,
    lifecycles: WorkDto["lifecycle"][] = ["active", "paused"]): { work: WorkDto } | { failed: WorkControlResult } {
    const userId = this.actorUserId(actor);
    if (!userId) return { failed: { ok: false, code: "unauthorized_actor", message: "当前身份不能修改 Goal" } };
    const work = this.repo.getWork(workId);
    if (!work) return { failed: { ok: false, code: "not_found", message: "找不到该 Goal" } };
    if (work.userId !== userId) return { failed: { ok: false, code: "unauthorized_actor", message: "Goal 不属于当前用户" } };
    const conflict = this.guardConflict(work, guard);
    if (conflict) return { failed: conflict };
    if (!lifecycles.includes(work.lifecycle)) {
      return { failed: { ok: false, code: "invalid_lifecycle_transition", message: `Goal 处于 ${work.lifecycle}，不能执行此操作` } };
    }
    return { work };
  }

  private ok(work: WorkDto, operationId: string, replayed = false): WorkControlResult {
    return { ok: true, replayed, operationId, work };
  }

  private ensureOwnerBot(botId: string, userId: string, now: number): void {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bots'").get()) return;
    if (this.db.prepare("SELECT 1 FROM bots WHERE bot_id=?").get(botId)) return;
    const profile = {
      expertId: "expert-default-coordinator", revision: "default-v1", systemPromptHash: "",
      version: 1, allowedMcpIds: [], allowedSkillIds: [], allowedConnectorIds: [],
      capturedAt: now, desiredVersion: 1, activeVersion: 1,
      configuration: { revision: "default-v1", name: "MyBuddy", instructions: "", skillIds: [], mcpIds: [], connectorIds: [] },
      skillPackages: [],
    };
    this.db.prepare(`INSERT OR IGNORE INTO bots (
      bot_id,user_id,display_name,responsibility_summary,expert_profile_json,memory_scope_json,
      authorization_json,foreground_allowed_tools_json,notification_policy_json,status,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      botId, userId, "MyBuddy", "", JSON.stringify(profile),
      JSON.stringify({ personalMemoryNamespace: `mem-${botId}`, sharePersonalMemoryWithTeam: false,
        allowUnconfirmedSpeculationInMemory: false }),
      JSON.stringify(minimumAuthorization()), "[]", JSON.stringify({ inAppCard: true }),
      "active", now, now,
    );
  }

  private normalizeCreateCriteria(inputs: readonly WorkCriterionInput[] | undefined, intentRevision: number): WorkCriterionDto[] | string {
    if (!inputs) return [];
    if (inputs.length > WORK_MAX_CRITERIA) return `验收条件最多 ${WORK_MAX_CRITERIA} 项`;
    const out: WorkCriterionDto[] = [];
    for (const input of inputs) {
      const text = input.text?.trim().slice(0, 500);
      if (!text) continue;
      const id = input.id?.trim() || `criterion-${randomUUID()}`;
      const waived = input.status === "waived";
      out.push({
        id, text,
        ...(input.origin ? { origin: input.origin } : {}),
        status: waived ? "waived" : "pending",
        requiredIntentRevision: intentRevision,
        requiresRealEnvironmentCheck: Boolean(input.requiresRealEnvironmentCheck),
        ...(input.requiredEnvironment?.trim() ? { requiredEnvironment: input.requiredEnvironment.trim() } : {}),
        evidenceRefs: [],
        ...(waived && input.waiveReason?.trim() ? { waivedReason: input.waiveReason.trim().slice(0, 1000) } : {}),
      });
    }
    return out;
  }

  createWork(actor: WorkActor, params: CreateWorkParams): WorkControlResult {
    const userId = this.actorUserId(actor);
    if (!userId) return { ok: false, code: "unauthorized_actor", message: "当前身份不能创建 Goal" };
    const title = params.title?.trim();
    if (!title) return { ok: false, code: "invalid_request", message: "Goal 标题不能为空" };
    const criteria = this.normalizeCreateCriteria(params.criteria, 1);
    if (typeof criteria === "string") return { ok: false, code: "invalid_request", message: criteria };
    const now = this.now();
    const workId = `work-${randomUUID()}`;
    const work: WorkDto = {
      workId,
      userId,
      projectId: params.projectId,
      workspacePath: params.workspacePath,
      sourceMessageId: params.sourceMessageId,
      legacyTaskId: params.legacyTaskId,
      ownerBotId: params.ownerBotId ?? (actor.kind === "bot" ? actor.botId : DEFAULT_BOT_ID),
      ownerEpoch: 1,
      participants: [],
      intentRevision: 1,
      sourceVersion: 1,
      title: title.slice(0, 240),
      goalDescription: params.goalDescription?.trim().slice(0, 2000) || undefined,
      constraints: params.constraints ?? [],
      criteria,
      authorization: { ...minimumAuthorization() },
      activeIntentSnapshotId: `snap-${workId}-r1-s1`,
      inputSnapshotId: params.inputSnapshotId?.trim() || "snapshot:unbound",
      goalSources: params.goalSources ?? [],
      mode: params.mode ?? "once",
      lifecycle: "active",
      acceptedDeliverableIds: [],
      activeExecutionIds: [],
      deadlineRevision: 1,
      stateVersion: 1,
      createdBy: actor.kind === "user" ? "user" : "bot",
      createdAt: now,
      updatedAt: now,
    };
    const legacyBudget = (this.db.prepare("PRAGMA table_info(works)").all() as Array<{ name: string }>)
      .some(column => column.name === "budget_json");
    this.transaction(() => {
      this.ensureOwnerBot(work.ownerBotId, work.userId, now);
      this.db.prepare(`INSERT INTO works (
        work_id,user_id,project_id,workspace_path,source_message_id,legacy_task_id,
        owner_bot_id,owner_epoch,intent_revision,source_version,title,goal_description,
        constraints_json,criteria_json,authorization_json,active_intent_snapshot_id,
        input_snapshot_id,goal_sources_json,mode,lifecycle,pending_conclusion,cancel_requested_at,
        closure_conclusion,closure_summary,accepted_deliverable_ids_json,active_execution_ids_json,
        progress_summary,watch_rule_json,deadline_at,deadline_revision,deadline_set_at,
        causal_policy_json,state_version,created_by,created_at,updated_at,
        closed_at,close_operation_id${legacyBudget ? ",budget_json" : ""}
      ) VALUES (
        @workId,@userId,@projectId,@workspacePath,@sourceMessageId,@legacyTaskId,
        @ownerBotId,@ownerEpoch,@intentRevision,@sourceVersion,@title,@goalDescription,
        @constraintsJson,@criteriaJson,@authorizationJson,@activeIntentSnapshotId,
        @inputSnapshotId,@goalSourcesJson,@mode,@lifecycle,@pendingConclusion,@cancelRequestedAt,
        @closureConclusion,@closureSummary,@acceptedDeliverableIdsJson,@activeExecutionIdsJson,
        @progressSummary,@watchRuleJson,@deadlineAt,@deadlineRevision,@deadlineSetAt,
        @causalPolicyJson,@stateVersion,@createdBy,@createdAt,@updatedAt,
        @closedAt,@closeOperationId${legacyBudget ? ",'{}'" : ""}
      )`).run(workParams(work));
      if (params.conversationId) this.repo.linkConversation(workId, params.conversationId, "desktop", now);
    });
    return this.ok(work, params.operationId);
  }

  amendWork(actor: WorkActor, params: AmendWorkParams): WorkControlResult {
    const located = this.locate(actor, params.workId, params.versionGuard, ["active", "paused"]);
    if ("failed" in located) return located.failed;
    const work = located.work;
    if (actor.kind !== "user" && (params.title !== undefined || params.goalDescription !== undefined
      || params.criteria !== undefined)) {
      return { ok: false, code: "invalid_request", message: "模型不能直接改写目标或验收条件" };
    }
    const now = this.now();
    const nextTitle = params.title === undefined ? work.title : params.title.trim().slice(0, 240) || work.title;
    const nextDescription = params.goalDescription === undefined ? work.goalDescription
      : params.goalDescription.trim().slice(0, 2000) || undefined;
    const nextProgress = params.progressSummary === undefined ? work.progressSummary
      : params.progressSummary.trim().slice(0, 2000) || work.progressSummary;
    let candidateCriteria = work.criteria;
    let criteriaDefinitionsChanged = false;
    if (params.criteria) {
      if (params.criteria.length > WORK_MAX_CRITERIA) {
        return { ok: false, code: "invalid_request", message: `验收条件最多 ${WORK_MAX_CRITERIA} 项` };
      }
      const previous = new Map(work.criteria.map(criterion => [criterion.id, criterion]));
      const tentativeRevision = work.intentRevision + 1;
      const next: WorkCriterionDto[] = [];
      for (const input of params.criteria) {
        const text = input.text?.trim().slice(0, 500);
        if (!text) continue;
        const id = input.id?.trim() || `criterion-${randomUUID()}`;
        const before = previous.get(id);
        const sameDefinition = Boolean(before && before.text === text
          && before.origin === input.origin
          && Boolean(before.requiresRealEnvironmentCheck) === Boolean(input.requiresRealEnvironmentCheck)
          && (before.requiredEnvironment ?? "") === (input.requiredEnvironment ?? ""));
        if (input.status && input.status !== "pending" && input.status !== "waived") {
          return { ok: false, code: "invalid_request", message: "修改要求不能直接写入已满足/已失败；请提交证据或由用户豁免" };
        }
        if (sameDefinition && before) {
          next.push({ ...before, text });
        } else {
          next.push({
            id, text,
            ...(input.origin === "assistant_proposal" ? { origin: input.origin } : {}),
            status: input.status === "waived" ? "waived" : "pending",
            requiredIntentRevision: tentativeRevision,
            requiresRealEnvironmentCheck: Boolean(input.requiresRealEnvironmentCheck),
            ...(input.requiredEnvironment?.trim() ? { requiredEnvironment: input.requiredEnvironment.trim() } : {}),
            evidenceRefs: [],
            ...(input.status === "waived" && input.waiveReason?.trim()
              ? { waivedReason: input.waiveReason.trim().slice(0, 1000) } : {}),
          });
        }
      }
      criteriaDefinitionsChanged = JSON.stringify(next.map(criterion => [criterion.id, criterion.text,
        criterion.origin ?? null, criterion.requiresRealEnvironmentCheck, criterion.requiredEnvironment ?? ""]))
        !== JSON.stringify(work.criteria.map(criterion => [criterion.id, criterion.text,
          criterion.origin ?? null, criterion.requiresRealEnvironmentCheck, criterion.requiredEnvironment ?? ""]));
      candidateCriteria = next;
    }
    const requirementChanged = nextTitle !== work.title || nextDescription !== work.goalDescription
      || criteriaDefinitionsChanged;
    const nextIntentRevision = requirementChanged ? work.intentRevision + 1 : work.intentRevision;
    const nextCriteria = requirementChanged
      ? candidateCriteria.map(criterion => ({
          ...criterion,
          status: "pending" as const,
          requiredIntentRevision: nextIntentRevision,
          verifiedIntentRevision: undefined,
          evidenceRefs: [],
          waivedReason: undefined,
          waivedByUserId: undefined,
        }))
      : candidateCriteria;
    const next: WorkDto = {
      ...work,
      title: nextTitle,
      goalDescription: nextDescription,
      criteria: nextCriteria,
      progressSummary: nextProgress,
      intentRevision: nextIntentRevision,
      activeIntentSnapshotId: requirementChanged
        ? `snap-${work.workId}-r${nextIntentRevision}-s${work.sourceVersion}`
        : work.activeIntentSnapshotId,
      stateVersion: work.stateVersion + 1,
      updatedAt: now,
    };
    this.repo.updateWork(next);
    return this.ok(next, params.operationId);
  }

  attestCriteria(actor: WorkActor, params: AttestCriteriaParams): WorkControlResult {
    if (actor.kind !== "user") {
      return { ok: false, code: "unauthorized_actor", message: "只有用户可以确认验收条件" };
    }
    const located = this.locate(actor, params.workId, params.versionGuard, ["active", "paused", "closing"]);
    if ("failed" in located) return located.failed;
    const work = located.work;
    if (params.inputSnapshotId !== undefined && params.inputSnapshotId !== work.inputSnapshotId
      && params.inputSnapshotId !== "snapshot:unbound") {
      return { ok: false, code: "version_conflict", message: "验收依据的输入已变化，请核对当前版本" };
    }
    const criteria = work.criteria.map(criterion => ({ ...criterion, evidenceRefs: [...criterion.evidenceRefs] }));
    const evidenceId = `evidence-${randomUUID()}`;
    const evidenceCriteria: string[] = [];
    for (const update of params.criterionUpdates) {
      const criterion = criteria.find(item => item.id === update.criterionId);
      if (!criterion) return { ok: false, code: "not_found", message: `找不到验收条件 ${update.criterionId}` };
      delete criterion.origin;
      if (update.status === "pending") {
        criterion.status = "pending";
        criterion.verifiedIntentRevision = undefined;
        criterion.evidenceRefs = [];
        criterion.waivedReason = undefined;
        criterion.waivedByUserId = undefined;
        continue;
      }
      if (update.status === "waived") {
        if (!update.evidence?.trim()) {
          return { ok: false, code: "invalid_request", message: "豁免验收条件必须记录原因" };
        }
        criterion.status = "waived";
        criterion.waivedReason = update.evidence.trim().slice(0, 1000);
        criterion.waivedByUserId = actor.userId;
        continue;
      }
      if (update.status === "met" && criterionNeedsEnvironment(criterion)) {
        return {
          ok: false,
          code: "unmet_acceptance_criteria",
          message: `验收条件「${criterion.text}」要求注明环境与版本的实测反馈`,
        };
      }
      criterion.status = update.status === "met" ? "satisfied" : "failed";
      criterion.verifiedIntentRevision = criterion.requiredIntentRevision;
      criterion.evidenceRefs = [...new Set([...criterion.evidenceRefs, evidenceId])];
      evidenceCriteria.push(criterion.id);
    }
    const now = this.now();
    if (evidenceCriteria.length > 0) {
      this.repo.insertEvidence({
        evidenceId,
        workId: work.workId,
        criterionIds: evidenceCriteria,
        kind: "user_attestation",
        provenance: "user",
        sourceRef: `user-attestation:${params.operationId}`,
        inputSnapshotId: work.inputSnapshotId,
        intentRevision: work.intentRevision,
        detail: params.progressSummary ?? params.criterionUpdates.map(update => update.evidence).filter(Boolean).join("; ").slice(0, 2000),
        recordedAt: now,
      });
    }
    const next: WorkDto = {
      ...work,
      criteria,
      progressSummary: params.progressSummary?.trim().slice(0, 2000) || work.progressSummary,
      stateVersion: work.stateVersion + 1,
      updatedAt: now,
    };
    this.repo.updateWork(next);
    return this.ok(next, params.operationId);
  }

  cancelWork(actor: WorkActor, params: CancelWorkParams): WorkControlResult {
    const located = this.locate(actor, params.workId, params.versionGuard, ["active", "paused", "closing"]);
    if ("failed" in located) return located.failed;
    const work = located.work;
    const now = this.now();
    const next: WorkDto = {
      ...work,
      lifecycle: "closed",
      pendingConclusion: undefined,
      closureConclusion: "cancelled",
      closureSummary: params.reason ?? work.closureSummary,
      closedAt: now,
      closeOperationId: params.operationId,
      activeExecutionIds: [],
      stateVersion: work.stateVersion + 1,
      updatedAt: now,
    };
    this.repo.updateWork(next);
    this.saveReceipt(next, params.operationId, "cancelWork", params, now);
    return this.ok(next, params.operationId);
  }

  pauseWork(actor: WorkActor, params: PauseWorkParams): WorkControlResult {
    const located = this.locate(actor, params.workId, params.versionGuard, ["active"]);
    if ("failed" in located) return located.failed;
    const work = located.work;
    const now = this.now();
    const next: WorkDto = { ...work, lifecycle: "paused", stateVersion: work.stateVersion + 1, updatedAt: now };
    this.repo.updateWork(next);
    return this.ok(next, params.operationId);
  }

  resumeWork(actor: WorkActor, params: ResumeWorkParams): WorkControlResult {
    const located = this.locate(actor, params.workId, params.versionGuard, ["paused"]);
    if ("failed" in located) return located.failed;
    const work = located.work;
    const now = this.now();
    const next: WorkDto = { ...work, lifecycle: "active", stateVersion: work.stateVersion + 1, updatedAt: now };
    this.repo.updateWork(next);
    return this.ok(next, params.operationId);
  }

  private saveReceipt(work: WorkDto, operationId: string, operationType: string, payload: unknown, now: number,
    dotsAcceptance?: DotsGoalAcceptance, observations?: readonly GoalCompletionObservation[],
    evidenceRefs: readonly string[] = []): void {
    const packet = dotsAcceptance ? {
      ...dotsAcceptance,
      id: operationId,
      workId: work.workId,
      intentRevision: work.intentRevision,
      stateVersion: work.stateVersion,
      ownerEpoch: work.ownerEpoch,
      inputSnapshotId: work.inputSnapshotId,
      evidenceRefs: [...evidenceRefs],
      observations: observations ?? [],
    } : undefined;
    const snapshot = packet ? { ...work, _controlResult: { dotsGoalCompletion: packet } } : work;
    this.db.prepare(`INSERT OR REPLACE INTO work_operation_receipts
      (user_id,operation_id,work_id,operation_type,payload_hash,result_snapshot_json,outbox_event_id,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(work.userId, operationId, work.workId, operationType, hash(payload),
      jsonText(snapshot), null, now);
  }

  private existingReceipt(work: WorkDto, operationId: string, operationType: string): WorkControlResult | undefined {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_operation_receipts'").get()) return undefined;
    const receipt = this.db.prepare("SELECT operation_type,work_id,result_snapshot_json FROM work_operation_receipts WHERE user_id=? AND operation_id=?")
      .get(work.userId, operationId) as { operation_type: string; work_id: string | null; result_snapshot_json: string } | undefined;
    if (!receipt) return undefined;
    if (receipt.operation_type !== operationType || receipt.work_id !== work.workId) {
      return { ok: false, code: "idempotency_conflict", message: "操作身份已用于不同的 Goal 变更" };
    }
    const snapshot = json<WorkDto | undefined>(receipt.result_snapshot_json, undefined);
    if (!snapshot) return { ok: false, code: "not_found", message: "历史回执不可用" };
    const { _controlResult: _metadata, ...rest } = snapshot as WorkDto & { _controlResult?: unknown };
    return this.ok(rest as WorkDto, operationId, true);
  }

  closeWork(actor: WorkActor, params: CloseWorkParams, observations?: readonly GoalCompletionObservation[],
    dotsAcceptance?: DotsGoalAcceptance): WorkControlResult {
    const workBefore = this.repo.getWork(params.workId);
    if (!workBefore) return { ok: false, code: "not_found", message: "找不到该 Goal" };
    const replay = this.existingReceipt(workBefore, params.operationId, "closeWork");
    if (replay) return replay;

    const located = this.locate(actor, params.workId, params.versionGuard, ["active", "paused", "closing"]);
    if ("failed" in located) return located.failed;
    let work = located.work;
    const now = this.now();

    if (params.conclusion === "cancelled") {
      return this.closeDirect(work, "cancelled", params, now);
    }
    if (params.conclusion === "ended_unsuccessfully") {
      if (!params.closureSummary?.trim()) {
        return { ok: false, code: "invalid_request", message: "以未达成结束时必须记录停止依据与缺口" };
      }
      return this.closeDirect(work, "ended_unsuccessfully", params, now);
    }

    if (work.lifecycle !== "active") {
      return { ok: false, code: "invalid_lifecycle_transition", message: "只有进行中的 Goal 可以按完成关闭" };
    }
    if (observations?.some(observation => observation.kind === "user_attestation") && actor.kind !== "user") {
      return { ok: false, code: "unauthorized_actor", message: "只有用户可以确认验收条件" };
    }
    const coverage = new Set(observations?.map(observation => observation.criterionId));
    const unmet = work.criteria.find(criterion => isRequiredCriterion(criterion) && !isCriterionResolved(criterion)
      && (criterionNeedsEnvironment(criterion) || !coverage.has(criterion.id)));
    if (unmet) {
      return { ok: false, code: "unmet_acceptance_criteria", message: `验收条件尚未在当前要求下满足：${unmet.text}` };
    }
    const openBlockers = this.repo.listOpenBlockers(work.workId);
    if (openBlockers.length > 0) {
      return { ok: false, code: "unmet_acceptance_criteria", message: `仍存在未解除阻碍：${openBlockers[0]!.reason}` };
    }
    const evidenceRefs = new Set(work.criteria.flatMap(criterion => isCriterionResolved(criterion) ? criterion.evidenceRefs : []));
    if (observations?.length) {
      const evidence = observations.map(observation => {
        const evidenceId = `evidence-${randomUUID()}`;
        this.repo.insertEvidence({
          evidenceId,
          workId: work.workId,
          criterionIds: observation.criterionId ? [observation.criterionId] : [],
          kind: observation.kind,
          provenance: observation.kind === "user_attestation" ? "user" : "system",
          sourceRef: observation.sourceRef,
          inputSnapshotId: work.inputSnapshotId,
          intentRevision: work.intentRevision,
          detail: observation.detail,
          recordedAt: now,
        });
        evidenceRefs.add(evidenceId);
        return { evidenceId, criterionId: observation.criterionId };
      });
      work = {
        ...work,
        criteria: work.criteria.map(criterion => {
          const refs = evidence.filter(item => item.criterionId === criterion.id).map(item => item.evidenceId);
          return isCriterionResolved(criterion) || !refs.length || criterionNeedsEnvironment(criterion) ? criterion
            : { ...criterion, status: "satisfied", verifiedIntentRevision: criterion.requiredIntentRevision, evidenceRefs: refs };
        }),
      };
    }
    const next: WorkDto = {
      ...work,
      lifecycle: "closed",
      pendingConclusion: undefined,
      closureConclusion: "succeeded",
      closureSummary: params.closureSummary ?? work.closureSummary,
      closedAt: now,
      closeOperationId: params.operationId,
      activeExecutionIds: [],
      stateVersion: work.stateVersion + 1,
      updatedAt: now,
    };
    this.repo.updateWork(next);
    this.saveReceipt(next, params.operationId, "closeWork", params, now, dotsAcceptance, observations, [...evidenceRefs]);
    return this.ok(next, params.operationId);
  }

  private closeDirect(work: WorkDto, conclusion: WorkDto["closureConclusion"], params: CloseWorkParams, now: number): WorkControlResult {
    if (work.lifecycle === "closed") {
      return { ok: false, code: "invalid_lifecycle_transition", message: "Goal 已关闭" };
    }
    const next: WorkDto = {
      ...work,
      lifecycle: "closed",
      pendingConclusion: undefined,
      closureConclusion: conclusion,
      closureSummary: params.closureSummary ?? work.closureSummary,
      closedAt: now,
      closeOperationId: params.operationId,
      activeExecutionIds: [],
      stateVersion: work.stateVersion + 1,
      updatedAt: now,
    };
    this.repo.updateWork(next);
    this.saveReceipt(next, params.operationId, "closeWork", params, now);
    return this.ok(next, params.operationId);
  }
}
