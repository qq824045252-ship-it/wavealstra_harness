import { createHash } from "node:crypto";
import type { AppDatabase } from "../db/AppDatabase";
import { LOCAL_USER_ID } from "../../shared/bot-work";
import type {
  MemoryRecordDto,
  MemorySkillCandidateDto,
  MemorySkillCandidateStatus,
} from "../../shared/memory-kernel";
import { MemoryRepository } from "./MemoryRepository";

type LearnableScope = Pick<MemorySkillCandidateDto, "scopeType" | "scopeId">;

type CandidateRow = {
  id: string;
  slug: string;
  title: string;
  description: string;
  instructions: string;
  status: MemorySkillCandidateStatus;
  scope_type: MemorySkillCandidateDto["scopeType"];
  scope_id: string | null;
  source_memory_ids_json: string;
  source_signature: string;
  support_count: number;
  distinct_task_count: number;
  completed_task_count: number;
  evidence_count: number;
  confidence: number;
  score: number;
  installed_skill_id: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function mapRow(row: CandidateRow): MemorySkillCandidateDto {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    instructions: row.instructions,
    status: row.status,
    scopeType: row.scope_type,
    scopeId: row.scope_id ?? undefined,
    sourceMemoryIds: parseStringArray(row.source_memory_ids_json),
    sourceSignature: row.source_signature,
    supportCount: row.support_count,
    distinctTaskCount: row.distinct_task_count,
    completedTaskCount: row.completed_task_count,
    evidenceCount: row.evidence_count,
    confidence: row.confidence,
    score: row.score,
    installedSkillId: row.installed_skill_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? undefined,
  };
}

function chooseScope(memory: MemoryRecordDto): LearnableScope | null {
  const bot = memory.scopes.find((scope) => scope.scopeType === "bot" && scope.scopeId);
  if (bot) return { scopeType: "bot", scopeId: bot.scopeId };
  const global = memory.scopes.find((scope) => scope.scopeType === "global");
  if (global) return { scopeType: "global" };
  const project = memory.scopes.find((scope) => scope.scopeType === "project" && scope.scopeId);
  if (project) return { scopeType: "project", scopeId: project.scopeId };
  const workspace = memory.scopes.find((scope) => scope.scopeType === "workspace" && scope.scopeId);
  if (workspace) return { scopeType: "workspace", scopeId: workspace.scopeId };
  // Task-only procedures are intentionally not promoted into reusable Skill candidates.
  return null;
}

function makeSlug(memory: MemoryRecordDto): string {
  const ascii = memory.title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  const suffix = hash(memory.id).slice(0, 7);
  return `${ascii ? `learned-${ascii}` : "learned-procedure"}-${suffix}`.slice(0, 63);
}

function singleLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function buildDescription(memory: MemoryRecordDto): string {
  const body = singleLine(memory.content, 210);
  return body || `从 Memory Kernel 学到的流程：${memory.title}`;
}

function buildInstructions(memory: MemoryRecordDto): string {
  return [
    `# ${memory.title}`,
    "",
    "## When to use",
    `当当前任务与“${memory.title}”这一稳定流程匹配时使用。`,
    "",
    "## Procedure",
    memory.content.trim(),
    "",
    "## Operating rules",
    "- 以用户当前消息和当前项目约束为最高优先级；若与本技能冲突，服从最新明确要求。",
    "- 执行前确认当前环境、路径、对象和权限仍满足前提，不把历史环境假设成当前事实。",
    "- 对不可逆、外部写入或高影响动作继续遵守现有权限与审批机制；本技能不会绕过 Gatekeeper。",
    "- 若流程依据已经变化或结果与预期不符，停止机械复用并回到 Memory / 当前证据重新判断。",
  ].join("\n");
}

export interface MemorySkillRefreshResult {
  evaluated: number;
  created: number;
  updated: number;
  staled: number;
  ready: number;
}

/**
 * Deterministic bridge from durable L1 procedure memory to reviewable Skill candidates.
 * This service never writes a real Skill. Human approval is required before SkillsService materializes SKILL.md.
 */
export class MemorySkillLearningService {
  private readonly memories: MemoryRepository;
  private writeTail: Promise<void> = Promise.resolve();
  private pendingWriteCount = 0;
  private readonly pendingCandidates = new Map<string, MemorySkillCandidateDto>();

  constructor(private readonly db: AppDatabase, memories?: MemoryRepository) {
    this.memories = memories ?? new MemoryRepository(db);
  }

  private get conn() {
    const conn = this.db.fixtureConnection;
    if (!conn) throw new Error("Core 模式下技能学习候选需经 Rust 核心读写");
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
    this.pendingWriteCount += 1;
    const next = this.writeTail.then(async () => {
      try {
        const result = await reader.batch3Write(request);
        if (result === undefined) throw new Error(`${context}：Rust 写入未收到确认`);
      } finally {
        this.pendingWriteCount -= 1;
        if (this.pendingWriteCount === 0) this.pendingCandidates.clear();
      }
    });
    this.writeTail = next.then(() => undefined, () => undefined);
  }

  get(id: string): MemorySkillCandidateDto | undefined {
    const cached = this.pendingCandidates.get(id);
    if (cached) return cached;
    const row = this.conn.prepare("SELECT * FROM memory_skill_candidates WHERE id=?").get(id) as CandidateRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  list(status?: MemorySkillCandidateStatus, limit = 200): MemorySkillCandidateDto[] {
    const capped = Math.max(1, Math.min(1000, limit));
    const rows = (status
      ? this.conn.prepare("SELECT * FROM memory_skill_candidates WHERE status=? ORDER BY updated_at DESC,id ASC LIMIT ?").all(status, capped)
      : this.conn.prepare("SELECT * FROM memory_skill_candidates ORDER BY updated_at DESC,id ASC LIMIT ?").all(capped)) as CandidateRow[];
    return rows.map(mapRow);
  }

  async getAsync(id: string): Promise<MemorySkillCandidateDto | undefined> {
    if (!this.db.coreIdentity) return this.get(id);
    const cached = this.pendingCandidates.get(id);
    if (cached) return cached;
    const res = await this.db.runtimeAuditReader?.memoryRecordsData({ kind: "candidateById", id });
    return res?.kind === "candidateById" && res.candidate ? mapRow(res.candidate as unknown as CandidateRow) : undefined;
  }

  async listAsync(status?: MemorySkillCandidateStatus, limit = 200): Promise<MemorySkillCandidateDto[]> {
    if (!this.db.coreIdentity) return this.list(status, limit);
    // skillCandidateList Core IPC is pending in remaining Step 6 work; return cached pending candidates without touching SQLite.
    const cap = Math.max(1, Math.min(1000, limit));
    return [...this.pendingCandidates.values()]
      .filter(candidate => !status || candidate.status === status)
      .slice(0, cap);
  }

  async refreshAsync(): Promise<MemorySkillRefreshResult> {
    if (!this.db.coreIdentity) return this.refresh();
    const procedures = await this.memories.readFiltered({ kind: "procedure", status: "active", limit: 1000 });
    const now = Date.now();
    let created = 0;
    let updated = 0;
    let ready = 0;
    for (const memory of procedures) {
      const scope = await this.chooseScopeAsync(memory);
      if (!scope || memory.content.trim().length < 12) {
        await this.invalidateByMemoryIdsAsync([memory.id], now);
        continue;
      }
      const support = await this.supportStatsAsync(memory);
      const score = this.score(memory, scope, support.completedTaskCount, support.evidenceCount);
      const proposedStatus: MemorySkillCandidateStatus = this.isReady(memory, scope, support.completedTaskCount, support.evidenceCount) ? "ready" : "draft";
      const sourceSignature = hash([memory.id, memory.contentHash, scope.scopeType, scope.scopeId ?? ""].join("\n"));
      const id = `mskill_${hash(`${memory.id}\n${memory.contentHash}\n${scope.scopeType}:${scope.scopeId ?? ""}`).slice(0, 28)}`;
      const existing = await this.getAsync(id);
      const preserveTerminal = existing?.status === "rejected" || existing?.status === "materialized";
      const status = preserveTerminal ? existing!.status : proposedStatus;
      const candidateDto: MemorySkillCandidateDto = {
        id,
        slug: makeSlug(memory),
        title: memory.title.slice(0, 180),
        description: buildDescription(memory),
        instructions: buildInstructions(memory),
        status,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        sourceMemoryIds: [memory.id],
        sourceSignature,
        supportCount: support.completedTaskCount,
        distinctTaskCount: support.distinctTaskCount,
        completedTaskCount: support.completedTaskCount,
        evidenceCount: support.evidenceCount,
        confidence: memory.confidence,
        score,
        installedSkillId: existing?.installedSkillId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        resolvedAt: existing?.resolvedAt,
      };
      this.enqueueBatch3("保存技能候选", {
        kind: "memorySkillCandidateUpsert",
        id: candidateDto.id,
        slug: candidateDto.slug,
        title: candidateDto.title,
        description: candidateDto.description,
        instructions: candidateDto.instructions,
        status: candidateDto.status,
        scopeType: candidateDto.scopeType,
        scopeId: candidateDto.scopeId ?? null,
        sourceMemoryIdsJson: JSON.stringify(candidateDto.sourceMemoryIds),
        sourceSignature: candidateDto.sourceSignature,
        supportCount: candidateDto.supportCount,
        distinctTaskCount: candidateDto.distinctTaskCount,
        completedTaskCount: candidateDto.completedTaskCount,
        evidenceCount: candidateDto.evidenceCount,
        confidence: candidateDto.confidence,
        score: candidateDto.score,
        installedSkillId: candidateDto.installedSkillId ?? null,
        createdAt: candidateDto.createdAt,
        updatedAt: candidateDto.updatedAt,
        resolvedAt: candidateDto.resolvedAt ?? null,
      });
      this.pendingCandidates.set(id, candidateDto);
      if (!existing) created += 1;
      else updated += 1;
      if (candidateDto.status === "ready") ready += 1;
    }
    const active = [
      ...await this.listAsync("draft", 1000),
      ...await this.listAsync("ready", 1000),
      ...await this.listAsync("materialized", 1000),
    ];
    const ungroundedIds: string[] = [];
    for (const row of active) {
      if (!await this.isCandidateGroundedAsync(row)) ungroundedIds.push(row.id);
    }
    if (ungroundedIds.length > 0) {
      this.enqueueBatch3("清理失效技能候选", {
        kind: "memorySkillCandidateStatus",
        candAction: "staleUngroundedIds",
        id: null,
        ids: ungroundedIds,
        installedSkillId: null,
        now,
      });
      for (const rowId of ungroundedIds) {
        const prev = this.pendingCandidates.get(rowId) ?? active.find(r => r.id === rowId);
        if (prev) this.pendingCandidates.set(rowId, { ...prev, status: "stale", updatedAt: now });
      }
    }
    return { evaluated: procedures.length, created, updated, staled: ungroundedIds.length, ready };
  }

  async invalidateByMemoryIdsAsync(memoryIds: readonly string[], now = Date.now()): Promise<number> {
    if (!this.db.coreIdentity) return this.invalidateByMemoryIds(memoryIds, now);
    const ids = [...new Set(memoryIds.filter(Boolean))];
    if (ids.length === 0) return 0;
    const active = [
      ...await this.listAsync("draft", 1000),
      ...await this.listAsync("ready", 1000),
      ...await this.listAsync("materialized", 1000),
    ];
    const matched = active.filter(c => c.sourceMemoryIds.some(sid => ids.includes(sid)));
    if (matched.length > 0) {
      this.enqueueBatch3("按记忆失效技能候选", {
        kind: "memorySkillCandidateStatus",
        candAction: "invalidateByMemoryIds",
        id: null,
        ids,
        installedSkillId: null,
        now,
      });
      for (const item of matched) this.pendingCandidates.set(item.id, { ...item, status: "stale", updatedAt: now });
    }
    return matched.length;
  }

  async rejectAsync(id: string): Promise<MemorySkillCandidateDto> {
    if (!this.db.coreIdentity) return this.reject(id);
    const candidate = await this.getAsync(id);
    if (!candidate) throw new Error(`Skill Candidate 不存在：${id}`);
    if (!["draft", "ready"].includes(candidate.status)) {
      throw new Error(`Skill Candidate 当前状态不可拒绝：${candidate.status}`);
    }
    const now = Date.now();
    this.enqueueBatch3("拒绝技能候选", {
      kind: "memorySkillCandidateStatus",
      candAction: "reject",
      id,
      ids: [],
      installedSkillId: null,
      now,
    });
    const updated = { ...candidate, status: "rejected" as const, resolvedAt: now, updatedAt: now };
    this.pendingCandidates.set(id, updated);
    return updated;
  }

  async markMaterializedAsync(id: string, installedSkillId: string): Promise<MemorySkillCandidateDto> {
    if (!this.db.coreIdentity) return this.markMaterialized(id, installedSkillId);
    const candidate = await this.getAsync(id);
    if (!candidate) throw new Error(`Skill Candidate 不存在：${id}`);
    if (!["draft", "ready"].includes(candidate.status)) {
      throw new Error(`Skill Candidate 当前状态不可物化：${candidate.status}`);
    }
    const now = Date.now();
    if (!await this.isCandidateGroundedAsync(candidate)) {
      this.enqueueBatch3("过期技能候选", {
        kind: "memorySkillCandidateStatus",
        candAction: "staleOne",
        id,
        ids: [],
        installedSkillId: null,
        now,
      });
      this.pendingCandidates.set(id, { ...candidate, status: "stale", updatedAt: now });
      throw new Error("Skill Candidate 来源 Procedure 已变化，请刷新候选后重新审批");
    }
    this.enqueueBatch3("物化技能候选", {
      kind: "memorySkillCandidateStatus",
      candAction: "materialize",
      id,
      ids: [],
      installedSkillId,
      now,
    });
    const updated = {
      ...candidate,
      status: "materialized" as const,
      installedSkillId,
      resolvedAt: now,
      updatedAt: now,
    };
    this.pendingCandidates.set(id, updated);
    return updated;
  }

  async findByInstalledSkillIdAsync(installedSkillId: string): Promise<MemorySkillCandidateDto | undefined> {
    if (!this.db.coreIdentity) return this.findByInstalledSkillId(installedSkillId);
    const normalized = installedSkillId.trim().toLowerCase();
    if (!normalized) return undefined;
    for (const cached of this.pendingCandidates.values()) {
      if (cached.installedSkillId?.toLowerCase() === normalized) return cached;
    }
    const list = await this.listAsync(undefined, 1000);
    return list.find(c => c.installedSkillId?.toLowerCase() === normalized);
  }

  refreshMemory(memoryId: string): MemorySkillRefreshResult {
    const memory = this.memories.get(memoryId);
    const now = Date.now();
    if (!memory || memory.kind !== "procedure" || memory.status !== "active") {
      return { evaluated: 0, created: 0, updated: 0, staled: this.invalidateByMemoryIds([memoryId], now), ready: 0 };
    }
    const scope = this.chooseScope(memory);
    if (!scope || memory.content.trim().length < 12) {
      return { evaluated: 1, created: 0, updated: 0, staled: this.invalidateByMemoryIds([memoryId], now), ready: 0 };
    }
    const result = this.upsertCandidate(memory, scope, now);
    const staled = this.staleUngroundedForMemory(memory.id, now, result.candidate.id);
    return {
      evaluated: 1,
      created: result.created ? 1 : 0,
      updated: result.created ? 0 : 1,
      staled,
      ready: result.candidate.status === "ready" ? 1 : 0,
    };
  }

  refresh(): MemorySkillRefreshResult {
    const procedureIds = this.conn.prepare(
      "SELECT id FROM memory_records WHERE kind='procedure' AND status='active' ORDER BY updated_at DESC,id ASC",
    ).all() as Array<{ id: string }>;
    const now = Date.now();
    let created = 0;
    let updated = 0;
    let ready = 0;
    for (const row of procedureIds) {
      const memory = this.memories.get(row.id);
      if (!memory) continue;
      const scope = this.chooseScope(memory);
      if (!scope || memory.content.trim().length < 12) {
        this.invalidateByMemoryIds([memory.id], now);
        continue;
      }
      const result = this.upsertCandidate(memory, scope, now);
      if (result.created) created += 1;
      else updated += 1;
      if (result.candidate.status === "ready") ready += 1;
    }

    const active = this.conn.prepare(
      "SELECT * FROM memory_skill_candidates WHERE status IN ('draft','ready','materialized')",
    ).all() as CandidateRow[];
    const ungroundedIds = active
      .filter((row) => !this.isCandidateGrounded(mapRow(row)))
      .map((row) => row.id);
    if (this.requiresRustWrites) {
      if (ungroundedIds.length > 0 && !this.db.coreIdentity) {
        this.enqueueBatch3("清理失效技能候选", {
          kind: "memorySkillCandidateStatus",
          candAction: "staleUngroundedIds",
          id: null,
          ids: ungroundedIds,
          installedSkillId: null,
          now,
        });
      }
      return { evaluated: procedureIds.length, created, updated, staled: ungroundedIds.length, ready };
    }
    let staled = 0;
    this.conn.transaction(() => {
      for (const rowId of ungroundedIds) {
        const result = this.conn.prepare(
          "UPDATE memory_skill_candidates SET status='stale',updated_at=? WHERE id=? AND status IN ('draft','ready','materialized')",
        ).run(now, rowId);
        staled += result.changes;
      }
    })();
    return { evaluated: procedureIds.length, created, updated, staled, ready };
  }

  private upsertCandidate(memory: MemoryRecordDto, scope: LearnableScope, now: number): { candidate: MemorySkillCandidateDto; created: boolean } {
    const support = this.supportStats(memory);
    const score = this.score(memory, scope, support.completedTaskCount, support.evidenceCount);
    const proposedStatus: MemorySkillCandidateStatus = this.isReady(memory, scope, support.completedTaskCount, support.evidenceCount)
      ? "ready"
      : "draft";
    const sourceSignature = hash([
      memory.id,
      memory.contentHash,
      scope.scopeType,
      scope.scopeId ?? "",
    ].join("\n"));
    const id = `mskill_${hash(`${memory.id}\n${memory.contentHash}\n${scope.scopeType}:${scope.scopeId ?? ""}`).slice(0, 28)}`;
    const existing = this.get(id);
    const preserveTerminal = existing?.status === "rejected" || existing?.status === "materialized";
    const status = preserveTerminal ? existing!.status : proposedStatus;
    const candidateDto: MemorySkillCandidateDto = {
      id,
      slug: makeSlug(memory),
      title: memory.title.slice(0, 180),
      description: buildDescription(memory),
      instructions: buildInstructions(memory),
      status,
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
      sourceMemoryIds: [memory.id],
      sourceSignature,
      supportCount: support.completedTaskCount,
      distinctTaskCount: support.distinctTaskCount,
      completedTaskCount: support.completedTaskCount,
      evidenceCount: support.evidenceCount,
      confidence: memory.confidence,
      score,
      installedSkillId: existing?.installedSkillId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      resolvedAt: existing?.resolvedAt,
    };
    if (this.requiresRustWrites) {
      this.enqueueBatch3("保存技能候选", {
        kind: "memorySkillCandidateUpsert",
        id: candidateDto.id,
        slug: candidateDto.slug,
        title: candidateDto.title,
        description: candidateDto.description,
        instructions: candidateDto.instructions,
        status: candidateDto.status,
        scopeType: candidateDto.scopeType,
        scopeId: candidateDto.scopeId ?? null,
        sourceMemoryIdsJson: JSON.stringify(candidateDto.sourceMemoryIds),
        sourceSignature: candidateDto.sourceSignature,
        supportCount: candidateDto.supportCount,
        distinctTaskCount: candidateDto.distinctTaskCount,
        completedTaskCount: candidateDto.completedTaskCount,
        evidenceCount: candidateDto.evidenceCount,
        confidence: candidateDto.confidence,
        score: candidateDto.score,
        installedSkillId: candidateDto.installedSkillId ?? null,
        createdAt: candidateDto.createdAt,
        updatedAt: candidateDto.updatedAt,
        resolvedAt: candidateDto.resolvedAt ?? null,
      });
      this.pendingCandidates.set(id, candidateDto);
      return { candidate: candidateDto, created: !existing };
    }
    this.conn.prepare(
      `INSERT INTO memory_skill_candidates (
        id,slug,title,description,instructions,status,scope_type,scope_id,
        source_memory_ids_json,source_signature,support_count,distinct_task_count,completed_task_count,evidence_count,
        confidence,score,installed_skill_id,created_at,updated_at,resolved_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        slug=excluded.slug,
        title=excluded.title,
        description=excluded.description,
        instructions=excluded.instructions,
        status=CASE
          WHEN memory_skill_candidates.status IN ('rejected','materialized') THEN memory_skill_candidates.status
          ELSE excluded.status
        END,
        scope_type=excluded.scope_type,
        scope_id=excluded.scope_id,
        source_memory_ids_json=excluded.source_memory_ids_json,
        source_signature=excluded.source_signature,
        support_count=excluded.support_count,
        distinct_task_count=excluded.distinct_task_count,
        completed_task_count=excluded.completed_task_count,
        evidence_count=excluded.evidence_count,
        confidence=excluded.confidence,
        score=excluded.score,
        updated_at=excluded.updated_at`,
    ).run(
      candidateDto.id,
      candidateDto.slug,
      candidateDto.title,
      candidateDto.description,
      candidateDto.instructions,
      candidateDto.status,
      candidateDto.scopeType,
      candidateDto.scopeId ?? null,
      JSON.stringify(candidateDto.sourceMemoryIds),
      candidateDto.sourceSignature,
      candidateDto.supportCount,
      candidateDto.distinctTaskCount,
      candidateDto.completedTaskCount,
      candidateDto.evidenceCount,
      candidateDto.confidence,
      candidateDto.score,
      candidateDto.installedSkillId ?? null,
      candidateDto.createdAt,
      candidateDto.updatedAt,
      candidateDto.resolvedAt ?? null,
    );
    return { candidate: this.get(id)!, created: !existing };
  }

  private staleUngroundedForMemory(memoryId: string, now: number, keepId?: string): number {
    const rows = this.conn.prepare(
      `SELECT * FROM memory_skill_candidates
       WHERE status IN ('draft','ready','materialized')
         AND EXISTS (SELECT 1 FROM json_each(source_memory_ids_json) j WHERE j.value=?)`,
    ).all(memoryId) as CandidateRow[];
    const ungroundedIds: string[] = [];
    for (const row of rows) {
      if (row.id === keepId) continue;
      const candidate = mapRow(row);
      if (this.isCandidateGrounded(candidate)) continue;
      ungroundedIds.push(row.id);
    }
    if (this.requiresRustWrites) {
      if (ungroundedIds.length > 0 && !this.db.coreIdentity) {
        this.enqueueBatch3("失效陈旧技能候选", {
          kind: "memorySkillCandidateStatus",
          candAction: "staleUngroundedIds",
          id: null,
          ids: ungroundedIds,
          installedSkillId: null,
          now,
        });
        for (const rowId of ungroundedIds) {
          const prev = this.get(rowId);
          if (prev) this.pendingCandidates.set(rowId, { ...prev, status: "stale", updatedAt: now });
        }
      }
      return ungroundedIds.length;
    }
    let changed = 0;
    this.conn.transaction(() => {
      for (const rowId of ungroundedIds) {
        changed += this.conn.prepare(
          "UPDATE memory_skill_candidates SET status='stale',updated_at=? WHERE id=? AND status IN ('draft','ready','materialized')",
        ).run(now, rowId).changes;
      }
    })();
    return changed;
  }

  invalidateByMemoryIds(memoryIds: readonly string[], now = Date.now()): number {
    const ids = [...new Set(memoryIds.filter(Boolean))];
    if (ids.length === 0) return 0;
    if (this.requiresRustWrites) {
      let count = 0;
      for (const memoryId of ids) {
        count += Number((this.conn.prepare(
          `SELECT COUNT(1) n FROM memory_skill_candidates
           WHERE status IN ('draft','ready','materialized')
             AND EXISTS (SELECT 1 FROM json_each(source_memory_ids_json) j WHERE j.value=?)`,
        ).get(memoryId) as { n: number }).n);
      }
      this.enqueueBatch3("按记忆失效技能候选", {
        kind: "memorySkillCandidateStatus",
        candAction: "invalidateByMemoryIds",
        id: null,
        ids,
        installedSkillId: null,
        now,
      });
      return count;
    }
    let changed = 0;
    for (const memoryId of ids) {
      const result = this.conn.prepare(
        `UPDATE memory_skill_candidates
         SET status='stale',updated_at=?
         WHERE status IN ('draft','ready','materialized')
           AND EXISTS (SELECT 1 FROM json_each(source_memory_ids_json) j WHERE j.value=?)`,
      ).run(now, memoryId);
      changed += result.changes;
    }
    return changed;
  }

  /** Resolve the governance record behind an installed learned Skill. */
  findByInstalledSkillId(installedSkillId: string): MemorySkillCandidateDto | undefined {
    const normalized = installedSkillId.trim().toLowerCase();
    if (!normalized) return undefined;
    for (const cached of this.pendingCandidates.values()) {
      if (cached.installedSkillId?.toLowerCase() === normalized) return cached;
    }
    const row = this.conn.prepare(
      `SELECT * FROM memory_skill_candidates
       WHERE lower(installed_skill_id)=?
       ORDER BY updated_at DESC,id ASC
       LIMIT 1`,
    ).get(normalized) as CandidateRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  isInstalledSkillRunnable(installedSkillId: string, sourceMemoryIds: readonly string[]): boolean {
    const candidate = this.findByInstalledSkillId(installedSkillId);
    return this.isInstalledCandidateRunnable(candidate, [...new Set(sourceMemoryIds)].sort());
  }

  /** Check the installed package's provenance against the current Core snapshot. */
  async readInstalledSkillRunnable(
    installedSkillId: string,
    sourceMemoryIds: readonly string[],
    expected: LearnableScope & { candidateId: string },
  ): Promise<boolean> {
    const normalizedId = installedSkillId.trim().toLowerCase();
    const packageSources = [...new Set(sourceMemoryIds)].sort();
    if (!normalizedId || !expected.candidateId || !packageSources.length) return false;
    if (this.db.fixtureConnection) {
      const candidate = this.findByInstalledSkillId(normalizedId);
      return candidate !== undefined && candidate.scopeType === expected.scopeType
        && (candidate.scopeId ?? null) === (expected.scopeId ?? null)
        && this.isInstalledCandidateRunnable(candidate, packageSources)
        && this.approvedFixtureRevision(normalizedId, candidate.id, packageSources) === expected.candidateId;
    }
    const result = await this.db.runtimeAuditReader?.memoryRecordsData({
      kind: "installedSkillGrounding", installedSkillId: normalizedId,
      candidateId: expected.candidateId, sourceMemoryIds: packageSources,
    });
    if (result?.kind !== "installedSkillGrounding") throw new Error("Core 未确认已安装技能的来源记忆");
    const grounded = result.grounded;
    return grounded?.candidateId === expected.candidateId && grounded.scopeType === expected.scopeType
      && grounded.scopeId === (expected.scopeId ?? null);
  }

  private isInstalledCandidateRunnable(candidate: MemorySkillCandidateDto | undefined, sortedPackageSources: string[]): boolean {
    if (!candidate || candidate.status !== "materialized" || !this.isCandidateGrounded(candidate)) return false;
    const candidateSources = [...candidate.sourceMemoryIds].sort();
    return candidateSources.length === sortedPackageSources.length
      && candidateSources.every((id, index) => id === sortedPackageSources[index]);
  }

  private approvedFixtureRevision(skillId: string, baseId: string, packageSources: readonly string[]): string | undefined {
    const next = this.conn.prepare(`SELECT id,source_memory_ids_json FROM memory_skill_revision_candidates
      WHERE lower(skill_id)=? AND base_candidate_id=? AND status='materialized'
        AND materialized_candidate_id=id AND materialized_version IS NOT NULL AND resolved_at IS NOT NULL
      ORDER BY resolved_at DESC,id ASC LIMIT 1`);
    const seen = new Set<string>();
    let current = baseId;
    while (!seen.has(current)) {
      seen.add(current);
      const child = next.get(skillId, current) as { id: string; source_memory_ids_json: string } | undefined;
      if (!child) return current;
      const sources = parseStringArray(child.source_memory_ids_json).sort();
      if (sources.length !== packageSources.length || sources.some((id, index) => id !== packageSources[index])) return;
      current = child.id;
    }
  }

  reject(id: string): MemorySkillCandidateDto {
    const candidate = this.get(id);
    if (!candidate) throw new Error(`Skill Candidate 不存在：${id}`);
    if (!["draft", "ready"].includes(candidate.status)) {
      throw new Error(`Skill Candidate 当前状态不可拒绝：${candidate.status}`);
    }
    const now = Date.now();
    if (this.requiresRustWrites) {
      this.enqueueBatch3("拒绝技能候选", {
        kind: "memorySkillCandidateStatus",
        candAction: "reject",
        id,
        ids: [],
        installedSkillId: null,
        now,
      });
      const updated = { ...candidate, status: "rejected" as const, resolvedAt: now, updatedAt: now };
      this.pendingCandidates.set(id, updated);
      return updated;
    }
    this.conn.prepare(
      "UPDATE memory_skill_candidates SET status='rejected',resolved_at=?,updated_at=? WHERE id=?",
    ).run(now, now, id);
    return this.get(id)!;
  }

  markMaterialized(id: string, installedSkillId: string): MemorySkillCandidateDto {
    const candidate = this.get(id);
    if (!candidate) throw new Error(`Skill Candidate 不存在：${id}`);
    if (!["draft", "ready"].includes(candidate.status)) {
      throw new Error(`Skill Candidate 当前状态不可物化：${candidate.status}`);
    }
    const now = Date.now();
    if (!this.isCandidateGrounded(candidate)) {
      if (this.requiresRustWrites) {
        this.enqueueBatch3("过期技能候选", {
          kind: "memorySkillCandidateStatus",
          candAction: "staleOne",
          id,
          ids: [],
          installedSkillId: null,
          now,
        });
        this.pendingCandidates.set(id, { ...candidate, status: "stale", updatedAt: now });
      } else {
        this.conn.prepare("UPDATE memory_skill_candidates SET status='stale',updated_at=? WHERE id=?").run(now, id);
      }
      throw new Error("Skill Candidate 来源 Procedure 已变化，请刷新候选后重新审批");
    }
    if (this.requiresRustWrites) {
      this.enqueueBatch3("物化技能候选", {
        kind: "memorySkillCandidateStatus",
        candAction: "materialize",
        id,
        ids: [],
        installedSkillId,
        now,
      });
      const updated = {
        ...candidate,
        status: "materialized" as const,
        installedSkillId,
        resolvedAt: now,
        updatedAt: now,
      };
      this.pendingCandidates.set(id, updated);
      return updated;
    }
    this.conn.prepare(
      `UPDATE memory_skill_candidates
       SET status='materialized',installed_skill_id=?,resolved_at=?,updated_at=? WHERE id=?`,
    ).run(installedSkillId, now, now, id);
    return this.get(id)!;
  }

  isCandidateGrounded(candidate: MemorySkillCandidateDto): boolean {
    if (candidate.sourceMemoryIds.length === 0) return false;
    const memories = candidate.sourceMemoryIds.map((id) => this.memories.get(id));
    if (memories.some((memory) => !memory || memory.status !== "active" || memory.kind !== "procedure")) return false;
    const memory = memories[0]!;
    const scope = this.chooseScope(memory);
    if (!scope || scope.scopeType !== candidate.scopeType || (scope.scopeId ?? "") !== (candidate.scopeId ?? "")) return false;
    const signature = hash([
      memory.id,
      memory.contentHash,
      scope.scopeType,
      scope.scopeId ?? "",
    ].join("\n"));
    return signature === candidate.sourceSignature;
  }

  private chooseScope(memory: MemoryRecordDto): LearnableScope | null {
    const now = Date.now();
    if (memory.validUntil !== undefined && memory.validUntil <= now
      || memory.validFrom !== undefined && memory.validFrom > now) return null;
    const workScopes = memory.scopes.filter(scope => scope.scopeType === "work" && scope.scopeId);
    if (!workScopes.length) return chooseScope(memory);
    const project = memory.scopes.find(scope => scope.scopeType === "project" && scope.scopeId);
    if (project) return { scopeType: "project", scopeId: project.scopeId };
    // A Work procedure is reusable only when its source Task proves the executor.
    // The initiating conversation and today's Work owner are not execution evidence.
    if (workScopes.length !== 1 || !memory.sourceTaskId) return null;
    if (this.conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_teams'").get()
      && this.conn.prepare("SELECT 1 FROM work_teams WHERE work_id=?").get(workScopes[0].scopeId)) return null;
    const rows = this.conn.prepare(`SELECT DISTINCT b.bot_id,w.project_id FROM work_execution_bindings b
      JOIN works w ON w.work_id=b.work_id
      JOIN bots bot ON bot.bot_id=b.bot_id AND bot.user_id=w.user_id
      WHERE b.work_id=? AND b.task_id=? AND b.status NOT IN ('invalidated','unknown')`)
      .all(workScopes[0].scopeId, memory.sourceTaskId) as Array<{ bot_id: string; project_id: string | null }>;
    if (rows.length !== 1) return null;
    if (rows[0].project_id) {
      return memory.scopes.some(scope => scope.scopeType === "project" && scope.scopeId === rows[0].project_id)
        ? { scopeType: "project", scopeId: rows[0].project_id } : null;
    }
    return { scopeType: "bot", scopeId: rows[0].bot_id };
  }

  async isCandidateGroundedAsync(candidate: MemorySkillCandidateDto): Promise<boolean> {
    if (candidate.sourceMemoryIds.length !== 1) return false;
    const memories = await Promise.all(candidate.sourceMemoryIds.map(id => this.memories.readDetail(id)));
    if (memories.some(memory => !memory || memory.status !== "active" || memory.kind !== "procedure")) return false;
    const memory = memories[0]!;
    const scope = await this.chooseScopeAsync(memory);
    if (!scope || scope.scopeType !== candidate.scopeType || (scope.scopeId ?? "") !== (candidate.scopeId ?? "")) return false;
    const signature = hash([memory.id, memory.contentHash, scope.scopeType, scope.scopeId ?? ""].join("\n"));
    return signature === candidate.sourceSignature;
  }

  private async chooseScopeAsync(memory: MemoryRecordDto): Promise<LearnableScope | null> {
    const now = Date.now();
    if (memory.validUntil !== undefined && memory.validUntil <= now
      || memory.validFrom !== undefined && memory.validFrom > now) return null;
    const workScopes = memory.scopes.filter(scope => scope.scopeType === "work" && scope.scopeId);
    if (!workScopes.length) return chooseScope(memory);
    const project = memory.scopes.find(scope => scope.scopeType === "project" && scope.scopeId);
    if (project) return { scopeType: "project", scopeId: project.scopeId };
    if (workScopes.length !== 1 || !memory.sourceTaskId) return null;
    const ctx = await this.db.runtimeAuditReader?.memoryRecordsData({
      kind: "assistantScopeContext", taskId: memory.sourceTaskId, workId: workScopes[0].scopeId, userId: LOCAL_USER_ID,
    });
    if (ctx?.kind !== "assistantScopeContext") return null;
    const work = ctx.workScope as { work_id?: string; bot_id?: string; project_id?: string | null; is_team?: boolean } | null;
    if (!work || work.work_id !== workScopes[0].scopeId || work.is_team) return null;
    if (work.project_id) {
      return memory.scopes.some(scope => scope.scopeType === "project" && scope.scopeId === work.project_id)
        ? { scopeType: "project", scopeId: work.project_id } : null;
    }
    return work.bot_id ? { scopeType: "bot", scopeId: work.bot_id } : null;
  }

  private async supportStatsAsync(memory: MemoryRecordDto): Promise<{ distinctTaskCount: number; completedTaskCount: number; evidenceCount: number }> {
    const taskIds = new Set<string>();
    if (memory.sourceTaskId) taskIds.add(memory.sourceTaskId);
    for (const evidence of memory.evidence) {
      if (evidence.evidenceKind === "task") taskIds.add(evidence.refId);
      else if (evidence.evidenceKind === "conversation") {
        const turn = await this.db.runtimeAuditReader?.memoryTurnData({ kind: "detail", id: evidence.refId }, LOCAL_USER_ID);
        if (turn?.kind === "detail" && turn.turn?.taskId) taskIds.add(turn.turn.taskId);
      }
    }
    let completedTaskCount = 0;
    await Promise.all([...taskIds].map(async taskId => {
      const task = await this.db.readTask(taskId, { includeExpertBinding: false });
      if (task?.status === "completed") completedTaskCount += 1;
    }));
    return { distinctTaskCount: taskIds.size, completedTaskCount, evidenceCount: memory.evidence.length };
  }

  private supportStats(memory: MemoryRecordDto): { distinctTaskCount: number; completedTaskCount: number; evidenceCount: number } {
    const taskIds = new Set<string>();
    if (memory.sourceTaskId) taskIds.add(memory.sourceTaskId);
    const conversationIds: string[] = [];
    for (const evidence of memory.evidence) {
      if (evidence.evidenceKind === "task") taskIds.add(evidence.refId);
      else if (evidence.evidenceKind === "conversation") conversationIds.push(evidence.refId);
    }
    const uniqueConversationIds = [...new Set(conversationIds)];
    const batchSize = 200;
    for (let offset = 0; offset < uniqueConversationIds.length; offset += batchSize) {
      const batch = uniqueConversationIds.slice(offset, offset + batchSize);
      if (batch.length === 0) continue;
      const rows = this.conn.prepare(
        `SELECT DISTINCT task_id FROM memory_turns WHERE id IN (${batch.map(() => "?").join(",")})`,
      ).all(...batch) as Array<{ task_id: string }>;
      for (const row of rows) if (row.task_id) taskIds.add(row.task_id);
    }
    let completedTaskCount = 0;
    for (const taskId of taskIds) {
      if (this.db.getTask(taskId)?.status === "completed") completedTaskCount += 1;
    }
    return {
      distinctTaskCount: taskIds.size,
      completedTaskCount,
      evidenceCount: memory.evidence.length,
    };
  }

  private score(memory: MemoryRecordDto, scope: LearnableScope, completedTaskCount: number, evidenceCount: number): number {
    const confidence = clamp01(memory.confidence) * 0.35;
    const importance = clamp01(memory.importance / 3) * 0.15;
    const repetition = clamp01(completedTaskCount / 3) * 0.3;
    const explicit = memory.explicit ? 0.1 : 0;
    const global = scope.scopeType === "global" ? 0.1 : 0;
    const evidence = Math.min(0.05, Math.max(0, evidenceCount - 1) * 0.01);
    return Number(Math.min(1, confidence + importance + repetition + explicit + global + evidence).toFixed(4));
  }

  private isReady(memory: MemoryRecordDto, scope: LearnableScope, completedTaskCount: number, evidenceCount: number): boolean {
    if (scope.scopeType === "global" && memory.explicit && memory.confidence >= 0.85 && memory.importance >= 1) return true;
    if (completedTaskCount >= 2 && memory.confidence >= 0.72 && memory.importance >= 1) return true;
    if (scope.scopeType === "global" && memory.confidence >= 0.92 && evidenceCount >= 3) return true;
    return false;
  }
}
