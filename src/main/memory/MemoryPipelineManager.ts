import type { AppDatabase } from "../db/AppDatabase";
import type { MemoryPipelineStateDto, MemoryTurnDto } from "../../shared/memory-kernel";
import { DOTS_TASK_ID } from "../../shared/dots";
import { MemoryInstructionDocument } from "./MemoryIntent";
import { MemoryTurnRepository, type CaptureMemoryTurnInput } from "./MemoryTurnRepository";

export type MemoryDreamingMode = "instant" | "dynamic";

export interface MemoryDreamingPolicy {
  /**
   * - `instant`: every completed turn schedules immediate L1 extraction (legacy/unit-test default).
   * - `dynamic`: dual-lane dreaming — explicit/procedural/Dots turns take the instant fast lane,
   *   while ordinary turns micro-batch until `batchSize` or `maxWaitMs` (or explicit flush).
   */
  mode?: MemoryDreamingMode;
  batchSize?: number;
  maxWaitMs?: number;
  instantOnExplicit?: boolean;
  instantOnProcedure?: boolean;
  instantTaskIds?: readonly string[];
}

export interface MemoryCaptureDecision {
  turn: MemoryTurnDto;
  created: boolean;
  shouldExtractL1: boolean;
  lane: MemoryDreamingMode;
  reason:
    | "duplicate"
    | "turn_completed"
    | "instant_explicit"
    | "instant_procedure"
    | "instant_scope"
    | "batch_threshold"
    | "batch_age"
    | "deferred_batch";
  flushAfterMs?: number;
  pendingTurns: MemoryTurnDto[];
  state: MemoryPipelineStateDto;
}

const DEFAULT_BATCH_SIZE = 3;
const DEFAULT_MAX_WAIT_MS = 90_000;
const EXPLICIT_MEMORY_CUE = /(?:请?记住|帮我记一下|以后都(?:要|用|按)?|不要再|千万别|必须(?:要|用|按)?|永久(?:记住|生效)|忘(?:记|掉)|删除这条记忆|\b(?:remember\s+that|always\s+use|never\s+use|don't\s+forget|forget\s+(?:that|this))\b)/i;

export function hasExplicitMemoryCue(userText: string): boolean {
  const trimmed = userText.trim();
  if (!trimmed) return false;
  if (EXPLICIT_MEMORY_CUE.test(trimmed)) return true;
  const doc = MemoryInstructionDocument.parse(trimmed);
  return doc.removalIntents().some((intent) => intent.kind === "forget");
}

/**
 * Schedules memory cognition without becoming a second memory truth.
 * L0 = raw turn/evidence. L1 = MemoryRecord (MemoryService remains the only durable cognition truth).
 * Supports dual-lane dreaming: `instant` fast lane for explicit/procedural turns and `dynamic`
 * micro-batching for ordinary multi-turn flows to improve reconciliation quality and reduce token cost.
 */
export class MemoryPipelineManager {
  readonly turns: MemoryTurnRepository;
  private readonly policy: Required<Omit<MemoryDreamingPolicy, "instantTaskIds">> & { instantTaskIds: ReadonlySet<string> };

  constructor(db: AppDatabase, policy: MemoryDreamingPolicy = {}) {
    this.turns = new MemoryTurnRepository(db);
    this.policy = {
      mode: policy.mode ?? "instant",
      batchSize: Math.max(1, policy.batchSize ?? DEFAULT_BATCH_SIZE),
      maxWaitMs: Math.max(1_000, policy.maxWaitMs ?? DEFAULT_MAX_WAIT_MS),
      instantOnExplicit: policy.instantOnExplicit ?? true,
      instantOnProcedure: policy.instantOnProcedure ?? true,
      instantTaskIds: new Set(policy.instantTaskIds ?? [DOTS_TASK_ID]),
    };
  }

  get mode(): MemoryDreamingMode {
    return this.policy.mode;
  }

  capture(input: CaptureMemoryTurnInput): MemoryCaptureDecision {
    const captured = this.turns.capture(input);
    if (!captured.created) {
      const state = this.turns.getPipelineState(input.taskId);
      return {
        ...captured,
        shouldExtractL1: false,
        lane: this.policy.mode,
        reason: "duplicate",
        pendingTurns: this.turns.listPending(input.taskId),
        state,
      };
    }

    const state = this.turns.noteCaptured(input.taskId, captured.turn.capturedAt);
    const pendingTurns = this.turns.listPending(input.taskId);

    if (this.policy.mode === "instant") {
      return {
        ...captured,
        shouldExtractL1: true,
        lane: "instant",
        reason: "turn_completed",
        pendingTurns,
        state,
      };
    }

    // Dual-lane dynamic dreaming: fast-track explicit cues, verified procedures, and instant scopes.
    if (this.policy.instantTaskIds.has(input.taskId)) {
      return {
        ...captured,
        shouldExtractL1: true,
        lane: "instant",
        reason: "instant_scope",
        pendingTurns,
        state,
      };
    }
    if (this.policy.instantOnExplicit && hasExplicitMemoryCue(input.userText)) {
      return {
        ...captured,
        shouldExtractL1: true,
        lane: "instant",
        reason: "instant_explicit",
        pendingTurns,
        state,
      };
    }
    if (this.policy.instantOnProcedure && Boolean(input.metadata?.procedureExecution)) {
      return {
        ...captured,
        shouldExtractL1: true,
        lane: "instant",
        reason: "instant_procedure",
        pendingTurns,
        state,
      };
    }

    // Dynamic micro-batch lane: trigger when batch reaches threshold or oldest pending turn ages out.
    if (pendingTurns.length >= this.policy.batchSize) {
      return {
        ...captured,
        shouldExtractL1: true,
        lane: "dynamic",
        reason: "batch_threshold",
        pendingTurns,
        state,
      };
    }

    const oldestCapturedAt = pendingTurns[0]?.capturedAt ?? captured.turn.capturedAt;
    const elapsed = Math.max(0, captured.turn.capturedAt - oldestCapturedAt);
    if (elapsed >= this.policy.maxWaitMs) {
      return {
        ...captured,
        shouldExtractL1: true,
        lane: "dynamic",
        reason: "batch_age",
        pendingTurns,
        state,
      };
    }

    return {
      ...captured,
      shouldExtractL1: false,
      lane: "dynamic",
      reason: "deferred_batch",
      flushAfterMs: Math.max(1_000, this.policy.maxWaitMs - elapsed),
      pendingTurns,
      state,
    };
  }

  /** Returns pending turns for explicit flush (e.g. idle timer elapsed, session close, or app shutdown). */
  flushPending(taskId: string): MemoryTurnDto[] {
    return this.turns.listPending(taskId);
  }

  beginL1(turns: readonly MemoryTurnDto[]): void {
    this.turns.markProcessing(turns.map((turn) => turn.id));
  }

  completeL1(taskId: string, turns: readonly MemoryTurnDto[]): MemoryPipelineStateDto {
    this.turns.markCompleted(turns.map((turn) => turn.id));
    const remainingPending = this.turns.listPending(taskId, 50).length;
    return this.turns.noteL1Completed(taskId, remainingPending);
  }

  failL1(turns: readonly MemoryTurnDto[], error: unknown): void {
    this.turns.markFailed(turns.map((turn) => turn.id), error);
  }
}
