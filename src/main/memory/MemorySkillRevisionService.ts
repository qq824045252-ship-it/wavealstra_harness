import { createHash } from "node:crypto";
import type { AppDatabase } from "../db/AppDatabase";
import type {
  MemorySkillRevisionCandidateDto,
  MemorySkillRevisionStatus,
} from "../../shared/memory-kernel";

export interface LearnedSkillRevisionSource {
  skillId: string;
  candidateId?: string;
  version: string;
  title: string;
  description: string;
  instructions: string;
  contentHash: string;
  sourceMemoryIds: string[];
  scopeType: "global" | "workspace" | "project" | "bot";
  scopeId?: string;
}

type RevisionRow = {
  id: string;
  skill_id: string;
  base_candidate_id: string | null;
  base_version: string;
  base_content_hash: string;
  title: string;
  status: MemorySkillRevisionStatus;
  issue_summary: string;
  base_description: string;
  base_instructions: string;
  proposed_description: string;
  proposed_instructions: string;
  negative_feedback_ids_json: string;
  source_memory_ids_json: string;
  feedback_signature: string;
  needs_revision_count: number;
  incorrect_count: number;
  failed_invocation_count: number;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  materialized_candidate_id: string | null;
  materialized_version: string | null;
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

function mapRow(row: RevisionRow): MemorySkillRevisionCandidateDto {
  return {
    id: row.id,
    skillId: row.skill_id,
    baseCandidateId: row.base_candidate_id ?? undefined,
    baseVersion: row.base_version,
    baseContentHash: row.base_content_hash,
    title: row.title,
    status: row.status,
    issueSummary: row.issue_summary,
    baseDescription: row.base_description,
    baseInstructions: row.base_instructions,
    proposedDescription: row.proposed_description,
    proposedInstructions: row.proposed_instructions,
    negativeFeedbackIds: parseStringArray(row.negative_feedback_ids_json),
    sourceMemoryIds: parseStringArray(row.source_memory_ids_json),
    feedbackSignature: row.feedback_signature,
    needsRevisionCount: row.needs_revision_count,
    incorrectCount: row.incorrect_count,
    failedInvocationCount: row.failed_invocation_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? undefined,
    materializedCandidateId: row.materialized_candidate_id ?? undefined,
    materializedVersion: row.materialized_version ?? undefined,
  };
}

function cleanNote(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 1000) : "";
}

function buildIssueSummary(input: {
  needsRevisionCount: number;
  incorrectCount: number;
  failedInvocationCount: number;
  notes: string[];
}): string {
  const counts = [
    `需修订 ${input.needsRevisionCount}`,
    `错误 ${input.incorrectCount}`,
    `失败调用佐证 ${input.failedInvocationCount}`,
  ].join(" · ");
  if (input.notes.length === 0) return `${counts}。尚无具体修订说明，因此只能保持 draft。`;
  return `${counts}。明确反馈：${input.notes.join("；")}`.slice(0, 2400);
}

function buildProposedInstructions(base: string, notes: string[]): string {
  const body = base.trim();
  if (notes.length === 0) return body;
  const correction = [
    "",
    "## Corrections learned from explicit user feedback",
    "以下约束来自该技能真实调用后的用户明确纠正；执行时必须遵守：",
    ...notes.map((note) => `- ${note}`),
  ].join("\n");
  return `${body}${correction}`.slice(0, 24000);
}

/**
 * Converts explicit negative learned-Skill feedback into reviewable revision candidates.
 * Failed outcomes never trigger a revision on their own; they are corroborating evidence only.
 * This service never writes Skill files or Memory records.
 */
export class MemorySkillRevisionService {
  private writeTail: Promise<void> = Promise.resolve();

  constructor(private readonly db: AppDatabase) {}

  private get conn() {
    const conn = this.db.fixtureConnection;
    if (!conn) throw new Error("Core 模式下技能修订候选需经 Rust 核心读写");
    return conn;
  }

  private get requiresRustWrites(): boolean {
    return Boolean(this.db.readonly || this.db.runtimeAuditReader?.supervised);
  }

  async flush(): Promise<void> {
    await this.writeTail;
  }

  private enqueueBatch3(context: string, request: Record<string, unknown>): void {
    const reader = this.db.runtimeAuditReader;
    if (!reader) throw new Error(`${context}：Rust 写入核心未就绪`);
    const next = this.writeTail.then(async () => {
      const result = await reader.batch3Write(request);
      if (result === undefined) throw new Error(`${context}：Rust 写入未收到确认`);
    });
    this.writeTail = next.then(() => undefined, () => undefined);
  }

  get(id: string): MemorySkillRevisionCandidateDto | undefined {
    const row = this.conn.prepare("SELECT * FROM memory_skill_revision_candidates WHERE id=?").get(id) as RevisionRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  async getAsync(id: string): Promise<MemorySkillRevisionCandidateDto | undefined> {
    if (!this.db.coreIdentity) return this.get(id);
    const res = await this.db.runtimeAuditReader?.memoryRecordsData({
      kind: "skillEffectivenessQuery", action: "revisionById", id,
    });
    if (res?.kind !== "skillRevisionCandidate") throw new Error("Core 未确认技能修订候选读取");
    return res.row ? mapRow(res.row as unknown as RevisionRow) : undefined;
  }

  list(status?: MemorySkillRevisionStatus, limit = 200): MemorySkillRevisionCandidateDto[] {
    const capped = Math.max(1, Math.min(1000, limit));
    const rows = (status
      ? this.conn.prepare("SELECT * FROM memory_skill_revision_candidates WHERE status=? ORDER BY updated_at DESC,id ASC LIMIT ?").all(status, capped)
      : this.conn.prepare("SELECT * FROM memory_skill_revision_candidates ORDER BY updated_at DESC,id ASC LIMIT ?").all(capped)) as RevisionRow[];
    return rows.map(mapRow);
  }

  async listAsync(status?: MemorySkillRevisionStatus, limit = 200): Promise<MemorySkillRevisionCandidateDto[]> {
    if (!this.db.coreIdentity) return this.list(status, limit);
    const capped = Math.max(1, Math.min(1000, limit));
    const res = await this.db.runtimeAuditReader?.memoryRecordsData({
      kind: "skillEffectivenessQuery", action: "revisionList", status, limit: capped,
    });
    if (res?.kind !== "skillRevisionCandidateList") throw new Error("Core 未确认技能修订候选列表");
    return res.rows.map(r => mapRow(r as unknown as RevisionRow));
  }

  async refreshAsync(source: LearnedSkillRevisionSource): Promise<{ candidate?: MemorySkillRevisionCandidateDto; created: boolean; staled: number }> {
    if (!this.db.coreIdentity) return this.refresh(source);
    if (!source.skillId.trim() || !source.instructions.trim()) return { created: false, staled: 0 };
    const facts = await this.db.runtimeAuditReader?.memoryRecordsData({
      kind: "skillEffectivenessQuery", action: "revisionRefreshFacts", skillId: source.skillId, candidateId: source.candidateId,
    });
    if (facts?.kind !== "skillRevisionRefreshFacts") throw new Error("Core 未确认技能反馈依据");
    const rows = facts.negativeRows as Array<{
      id: string; feedback_kind: "needs_revision" | "incorrect"; feedback_note: string | null; outcome: string; updated_at: number;
    }>;
    const now = Date.now();
    if (rows.length === 0) {
      return { created: false, staled: await this.staleOpenForBaseAsync(source.skillId, source.candidateId, now) };
    }
    const notes = [...new Set(rows.map((row) => cleanNote(row.feedback_note)).filter(Boolean))];
    const feedbackIds = rows.map((row) => row.id);
    const needsRevisionCount = rows.filter((row) => row.feedback_kind === "needs_revision").length;
    const incorrectCount = rows.filter((row) => row.feedback_kind === "incorrect").length;
    const failedInvocationCount = facts.failedCount;
    const feedbackSignature = hash(rows.map((row) => `${row.id}:${row.feedback_kind}:${cleanNote(row.feedback_note)}`).join("\n"));
    const id = `msrev_${hash(`${source.skillId}\n${source.candidateId ?? ""}\n${source.contentHash}\n${feedbackSignature}`).slice(0, 28)}`;
    const existing = await this.getAsync(id);
    const proposedStatus: MemorySkillRevisionStatus = notes.length > 0 ? "ready" : "draft";
    const preserveTerminal = existing?.status === "rejected" || existing?.status === "materialized";
    const status = preserveTerminal ? existing!.status : proposedStatus;
    const issueSummary = buildIssueSummary({ needsRevisionCount, incorrectCount, failedInvocationCount, notes });
    const proposedInstructions = buildProposedInstructions(source.instructions, notes);
    const negativeFeedbackIds = [...feedbackIds];
    const sourceMemoryIds = [...new Set(source.sourceMemoryIds)];
    const titleText = source.title.slice(0, 180);
    this.enqueueBatch3("保存技能修订候选", {
      kind: "memorySkillRevisionUpsert",
      id,
      skillId: source.skillId,
      baseCandidateId: source.candidateId ?? null,
      baseVersion: source.version,
      baseContentHash: source.contentHash,
      title: titleText,
      status,
      issueSummary,
      baseDescription: source.description,
      baseInstructions: source.instructions,
      proposedDescription: source.description,
      proposedInstructions,
      negativeFeedbackIdsJson: JSON.stringify(negativeFeedbackIds),
      sourceMemoryIdsJson: JSON.stringify(sourceMemoryIds),
      feedbackSignature,
      needsRevisionCount,
      incorrectCount,
      failedInvocationCount,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      resolvedAt: existing?.resolvedAt ?? null,
      materializedCandidateId: existing?.materializedCandidateId ?? null,
      materializedVersion: existing?.materializedVersion ?? null,
    });
    const staled = await this.staleOpenForBaseAsync(source.skillId, source.candidateId, now, id);
    const candidate: MemorySkillRevisionCandidateDto = {
      id,
      skillId: source.skillId,
      baseCandidateId: source.candidateId,
      baseVersion: source.version,
      baseContentHash: source.contentHash,
      title: titleText,
      status,
      issueSummary,
      baseDescription: source.description,
      baseInstructions: source.instructions,
      proposedDescription: source.description,
      proposedInstructions,
      negativeFeedbackIds,
      sourceMemoryIds,
      feedbackSignature,
      needsRevisionCount,
      incorrectCount,
      failedInvocationCount,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      resolvedAt: existing?.resolvedAt,
      materializedCandidateId: existing?.materializedCandidateId,
      materializedVersion: existing?.materializedVersion,
    };
    return { candidate, created: !existing, staled };
  }

  async rejectAsync(id: string): Promise<MemorySkillRevisionCandidateDto> {
    if (!this.db.coreIdentity) return this.reject(id);
    const candidate = await this.getAsync(id);
    if (!candidate) throw new Error(`Skill Revision Candidate 不存在：${id}`);
    if (!["draft", "ready"].includes(candidate.status)) throw new Error(`Skill Revision Candidate 当前状态不可拒绝：${candidate.status}`);
    const now = Date.now();
    this.enqueueBatch3("拒绝技能修订候选", {
      kind: "memorySkillRevisionStatus",
      revAction: "reject",
      id,
      ids: [],
      materializedCandidateId: null,
      materializedVersion: null,
      skillId: null,
      baseCandidateId: null,
      now,
    });
    return { ...candidate, status: "rejected", resolvedAt: now, updatedAt: now };
  }

  async markStaleAsync(id: string): Promise<MemorySkillRevisionCandidateDto> {
    if (!this.db.coreIdentity) return this.markStale(id);
    const candidate = await this.getAsync(id);
    if (!candidate) throw new Error(`Skill Revision Candidate 不存在：${id}`);
    if (candidate.status === "materialized" || candidate.status === "rejected") return candidate;
    const now = Date.now();
    this.enqueueBatch3("过期技能修订候选", {
      kind: "memorySkillRevisionStatus",
      revAction: "staleOne",
      id,
      ids: [],
      materializedCandidateId: null,
      materializedVersion: null,
      skillId: null,
      baseCandidateId: null,
      now,
    });
    return { ...candidate, status: "stale", updatedAt: now };
  }

  async markMaterializedAsync(id: string, materializedCandidateId: string, version: string): Promise<MemorySkillRevisionCandidateDto> {
    if (!this.db.coreIdentity) return this.markMaterialized(id, materializedCandidateId, version);
    const candidate = await this.getAsync(id);
    if (!candidate) throw new Error(`Skill Revision Candidate 不存在：${id}`);
    if (candidate.status !== "ready") throw new Error(`Skill Revision Candidate 当前状态不可物化：${candidate.status}`);
    const now = Date.now();
    this.enqueueBatch3("物化技能修订候选", {
      kind: "memorySkillRevisionStatus",
      revAction: "materialize",
      id,
      ids: [],
      materializedCandidateId,
      materializedVersion: version,
      skillId: null,
      baseCandidateId: null,
      now,
    });
    return {
      ...candidate,
      status: "materialized",
      materializedCandidateId,
      materializedVersion: version,
      resolvedAt: now,
      updatedAt: now,
    };
  }

  async staleMissingSkillsAsync(activeSkillIds: ReadonlySet<string>, now = Date.now()): Promise<number> {
    if (!this.db.coreIdentity) return this.staleMissingSkills(activeSkillIds, now);
    const open = [...await this.listAsync("draft", 1000), ...await this.listAsync("ready", 1000)];
    const missingIds = open.filter(row => !activeSkillIds.has(row.skillId)).map(row => row.id);
    if (missingIds.length === 0) return 0;
    this.enqueueBatch3("失效缺失技能的修订候选", {
      kind: "memorySkillRevisionStatus",
      revAction: "staleIds",
      id: null,
      ids: missingIds,
      materializedCandidateId: null,
      materializedVersion: null,
      skillId: null,
      baseCandidateId: null,
      now,
    });
    return missingIds.length;
  }

  private async staleOpenForBaseAsync(skillId: string, candidateId: string | undefined, now: number, keepId = ""): Promise<number> {
    const res = await this.db.runtimeAuditReader?.memoryRecordsData({
      kind: "skillEffectivenessQuery", action: "revisionStaleCount", skillId, candidateId, keepId,
    });
    const count = res?.kind === "skillRevisionStaleCount" ? res.count : 0;
    if (count > 0) {
      this.enqueueBatch3("清理旧修订候选", {
        kind: "memorySkillRevisionStatus",
        revAction: "staleForBase",
        id: keepId || null,
        ids: [],
        materializedCandidateId: null,
        materializedVersion: null,
        skillId,
        baseCandidateId: candidateId ?? null,
        now,
      });
    }
    return count;
  }

  refresh(source: LearnedSkillRevisionSource): { candidate?: MemorySkillRevisionCandidateDto; created: boolean; staled: number } {
    if (!source.skillId.trim() || !source.instructions.trim()) return { created: false, staled: 0 };
    const rows = this.conn.prepare(
      `SELECT id,feedback_kind,feedback_note,outcome,updated_at
       FROM memory_skill_effectiveness
       WHERE skill_id=?
         AND COALESCE(candidate_id,'')=COALESCE(?, '')
         AND invoked_at IS NOT NULL
         AND feedback_kind IN ('needs_revision','incorrect')
       ORDER BY COALESCE(feedback_at,updated_at),id`,
    ).all(source.skillId, source.candidateId ?? null) as Array<{
      id: string;
      feedback_kind: "needs_revision" | "incorrect";
      feedback_note: string | null;
      outcome: string;
      updated_at: number;
    }>;

    const now = Date.now();
    if (rows.length === 0) {
      return { created: false, staled: this.staleOpenForBase(source.skillId, source.candidateId, source.contentHash, now) };
    }

    const notes = [...new Set(rows.map((row) => cleanNote(row.feedback_note)).filter(Boolean))];
    const feedbackIds = rows.map((row) => row.id);
    const needsRevisionCount = rows.filter((row) => row.feedback_kind === "needs_revision").length;
    const incorrectCount = rows.filter((row) => row.feedback_kind === "incorrect").length;
    const failedInvocationCount = Number((this.conn.prepare(
      `SELECT COUNT(1) n FROM memory_skill_effectiveness
       WHERE skill_id=? AND COALESCE(candidate_id,'')=COALESCE(?, '') AND invoked_at IS NOT NULL AND outcome='failed'`,
    ).get(source.skillId, source.candidateId ?? null) as { n: number }).n);
    // Signature is evidence-content based, not timestamp based: re-saving the same feedback must be idempotent.
    const feedbackSignature = hash(rows.map((row) => `${row.id}:${row.feedback_kind}:${cleanNote(row.feedback_note)}`).join("\n"));
    const id = `msrev_${hash(`${source.skillId}\n${source.candidateId ?? ""}\n${source.contentHash}\n${feedbackSignature}`).slice(0, 28)}`;
    const existing = this.get(id);
    const proposedStatus: MemorySkillRevisionStatus = notes.length > 0 ? "ready" : "draft";
    const preserveTerminal = existing?.status === "rejected" || existing?.status === "materialized";
    const status = preserveTerminal ? existing!.status : proposedStatus;
    const issueSummary = buildIssueSummary({ needsRevisionCount, incorrectCount, failedInvocationCount, notes });
    const proposedInstructions = buildProposedInstructions(source.instructions, notes);
    const negativeFeedbackIds = [...feedbackIds];
    const sourceMemoryIds = [...new Set(source.sourceMemoryIds)];
    const titleText = source.title.slice(0, 180);

    if (this.requiresRustWrites) {
      this.enqueueBatch3("保存技能修订候选", {
        kind: "memorySkillRevisionUpsert",
        id,
        skillId: source.skillId,
        baseCandidateId: source.candidateId ?? null,
        baseVersion: source.version,
        baseContentHash: source.contentHash,
        title: titleText,
        status,
        issueSummary,
        baseDescription: source.description,
        baseInstructions: source.instructions,
        proposedDescription: source.description,
        proposedInstructions,
        negativeFeedbackIdsJson: JSON.stringify(negativeFeedbackIds),
        sourceMemoryIdsJson: JSON.stringify(sourceMemoryIds),
        feedbackSignature,
        needsRevisionCount,
        incorrectCount,
        failedInvocationCount,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        resolvedAt: existing?.resolvedAt ?? null,
        materializedCandidateId: existing?.materializedCandidateId ?? null,
        materializedVersion: existing?.materializedVersion ?? null,
      });
      const staled = Number((this.conn.prepare(
        `SELECT COUNT(1) n FROM memory_skill_revision_candidates
         WHERE skill_id=? AND COALESCE(base_candidate_id,'')=COALESCE(?, '') AND id<>? AND status IN ('draft','ready')`,
      ).get(source.skillId, source.candidateId ?? null, id) as { n: number }).n);
      const candidate: MemorySkillRevisionCandidateDto = {
        id,
        skillId: source.skillId,
        baseCandidateId: source.candidateId,
        baseVersion: source.version,
        baseContentHash: source.contentHash,
        title: titleText,
        status,
        issueSummary,
        baseDescription: source.description,
        baseInstructions: source.instructions,
        proposedDescription: source.description,
        proposedInstructions,
        negativeFeedbackIds,
        sourceMemoryIds,
        feedbackSignature,
        needsRevisionCount,
        incorrectCount,
        failedInvocationCount,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        resolvedAt: existing?.resolvedAt,
        materializedCandidateId: existing?.materializedCandidateId,
        materializedVersion: existing?.materializedVersion,
      };
      return { candidate, created: !existing, staled };
    }

    this.conn.prepare(
      `INSERT INTO memory_skill_revision_candidates (
        id,skill_id,base_candidate_id,base_version,base_content_hash,title,status,issue_summary,
        base_description,base_instructions,proposed_description,proposed_instructions,
        negative_feedback_ids_json,source_memory_ids_json,feedback_signature,
        needs_revision_count,incorrect_count,failed_invocation_count,
        created_at,updated_at,resolved_at,materialized_candidate_id,materialized_version
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,
        status=CASE WHEN memory_skill_revision_candidates.status IN ('rejected','materialized') THEN memory_skill_revision_candidates.status ELSE excluded.status END,
        issue_summary=excluded.issue_summary,
        proposed_description=excluded.proposed_description,
        proposed_instructions=excluded.proposed_instructions,
        negative_feedback_ids_json=excluded.negative_feedback_ids_json,
        source_memory_ids_json=excluded.source_memory_ids_json,
        feedback_signature=excluded.feedback_signature,
        needs_revision_count=excluded.needs_revision_count,
        incorrect_count=excluded.incorrect_count,
        failed_invocation_count=excluded.failed_invocation_count,
        updated_at=excluded.updated_at`,
    ).run(
      id,
      source.skillId,
      source.candidateId ?? null,
      source.version,
      source.contentHash,
      titleText,
      status,
      issueSummary,
      source.description,
      source.instructions,
      source.description,
      proposedInstructions,
      JSON.stringify(negativeFeedbackIds),
      JSON.stringify(sourceMemoryIds),
      feedbackSignature,
      needsRevisionCount,
      incorrectCount,
      failedInvocationCount,
      existing?.createdAt ?? now,
      now,
      existing?.resolvedAt ?? null,
      existing?.materializedCandidateId ?? null,
      existing?.materializedVersion ?? null,
    );

    const staled = this.staleOtherOpen(source.skillId, source.candidateId, id, now);
    return { candidate: this.get(id)!, created: !existing, staled };
  }

  reject(id: string): MemorySkillRevisionCandidateDto {
    const candidate = this.get(id);
    if (!candidate) throw new Error(`Skill Revision Candidate 不存在：${id}`);
    if (!["draft", "ready"].includes(candidate.status)) throw new Error(`Skill Revision Candidate 当前状态不可拒绝：${candidate.status}`);
    const now = Date.now();
    if (this.requiresRustWrites) {
      this.enqueueBatch3("拒绝技能修订候选", {
        kind: "memorySkillRevisionStatus",
        revAction: "reject",
        id,
        ids: [],
        materializedCandidateId: null,
        materializedVersion: null,
        skillId: null,
        baseCandidateId: null,
        now,
      });
      return { ...candidate, status: "rejected", resolvedAt: now, updatedAt: now };
    }
    this.conn.prepare("UPDATE memory_skill_revision_candidates SET status='rejected',resolved_at=?,updated_at=? WHERE id=?").run(now, now, id);
    return this.get(id)!;
  }

  markStale(id: string): MemorySkillRevisionCandidateDto {
    const candidate = this.get(id);
    if (!candidate) throw new Error(`Skill Revision Candidate 不存在：${id}`);
    if (candidate.status === "materialized" || candidate.status === "rejected") return candidate;
    const now = Date.now();
    if (this.requiresRustWrites) {
      this.enqueueBatch3("过期技能修订候选", {
        kind: "memorySkillRevisionStatus",
        revAction: "staleOne",
        id,
        ids: [],
        materializedCandidateId: null,
        materializedVersion: null,
        skillId: null,
        baseCandidateId: null,
        now,
      });
      return { ...candidate, status: "stale", updatedAt: now };
    }
    this.conn.prepare("UPDATE memory_skill_revision_candidates SET status='stale',updated_at=? WHERE id=?").run(now, id);
    return this.get(id)!;
  }

  markMaterialized(id: string, materializedCandidateId: string, version: string): MemorySkillRevisionCandidateDto {
    const candidate = this.get(id);
    if (!candidate) throw new Error(`Skill Revision Candidate 不存在：${id}`);
    if (candidate.status !== "ready") throw new Error(`Skill Revision Candidate 当前状态不可物化：${candidate.status}`);
    const now = Date.now();
    if (this.requiresRustWrites) {
      this.enqueueBatch3("物化技能修订候选", {
        kind: "memorySkillRevisionStatus",
        revAction: "materialize",
        id,
        ids: [],
        materializedCandidateId,
        materializedVersion: version,
        skillId: null,
        baseCandidateId: null,
        now,
      });
      return {
        ...candidate,
        status: "materialized",
        materializedCandidateId,
        materializedVersion: version,
        resolvedAt: now,
        updatedAt: now,
      };
    }
    this.conn.prepare(
      `UPDATE memory_skill_revision_candidates
       SET status='materialized',materialized_candidate_id=?,materialized_version=?,resolved_at=?,updated_at=? WHERE id=?`,
    ).run(materializedCandidateId, version, now, now, id);
    return this.get(id)!;
  }

  private staleOtherOpen(skillId: string, candidateId: string | undefined, keepId: string, now: number): number {
    if (this.requiresRustWrites) {
      const count = Number((this.conn.prepare(
        `SELECT COUNT(1) n FROM memory_skill_revision_candidates
         WHERE skill_id=? AND COALESCE(base_candidate_id,'')=COALESCE(?, '') AND id<>? AND status IN ('draft','ready')`,
      ).get(skillId, candidateId ?? null, keepId) as { n: number }).n);
      if (count > 0) {
        this.enqueueBatch3("清理旧修订候选", {
          kind: "memorySkillRevisionStatus",
          revAction: "staleForBase",
          id: keepId,
          ids: [],
          materializedCandidateId: null,
          materializedVersion: null,
          skillId,
          baseCandidateId: candidateId ?? null,
          now,
        });
      }
      return count;
    }
    return this.conn.prepare(
      `UPDATE memory_skill_revision_candidates SET status='stale',updated_at=?
       WHERE skill_id=? AND COALESCE(base_candidate_id,'')=COALESCE(?, '') AND id<>? AND status IN ('draft','ready')`,
    ).run(now, skillId, candidateId ?? null, keepId).changes;
  }

  staleMissingSkills(activeSkillIds: ReadonlySet<string>, now = Date.now()): number {
    const rows = this.conn.prepare(
      "SELECT id,skill_id FROM memory_skill_revision_candidates WHERE status IN ('draft','ready')",
    ).all() as Array<{ id: string; skill_id: string }>;
    const missingIds = rows.filter((row) => !activeSkillIds.has(row.skill_id)).map((row) => row.id);
    if (missingIds.length === 0) return 0;
    if (this.requiresRustWrites) {
      this.enqueueBatch3("失效缺失技能的修订候选", {
        kind: "memorySkillRevisionStatus",
        revAction: "staleIds",
        id: null,
        ids: missingIds,
        materializedCandidateId: null,
        materializedVersion: null,
        skillId: null,
        baseCandidateId: null,
        now,
      });
      return missingIds.length;
    }
    let changed = 0;
    this.conn.transaction(() => {
      for (const id of missingIds) {
        changed += this.conn.prepare(
          "UPDATE memory_skill_revision_candidates SET status='stale',updated_at=? WHERE id=? AND status IN ('draft','ready')",
        ).run(now, id).changes;
      }
    })();
    return changed;
  }

  private staleOpenForBase(skillId: string, candidateId: string | undefined, _contentHash: string, now: number): number {
    if (this.requiresRustWrites) {
      const count = Number((this.conn.prepare(
        `SELECT COUNT(1) n FROM memory_skill_revision_candidates
         WHERE skill_id=? AND COALESCE(base_candidate_id,'')=COALESCE(?, '') AND status IN ('draft','ready')`,
      ).get(skillId, candidateId ?? null) as { n: number }).n);
      if (count > 0) {
        this.enqueueBatch3("失效同基线开放修订候选", {
          kind: "memorySkillRevisionStatus",
          revAction: "staleForBase",
          id: null,
          ids: [],
          materializedCandidateId: null,
          materializedVersion: null,
          skillId,
          baseCandidateId: candidateId ?? null,
          now,
        });
      }
      return count;
    }
    return this.conn.prepare(
      `UPDATE memory_skill_revision_candidates SET status='stale',updated_at=?
       WHERE skill_id=? AND COALESCE(base_candidate_id,'')=COALESCE(?, '') AND status IN ('draft','ready')`,
    ).run(now, skillId, candidateId ?? null).changes;
  }
}
