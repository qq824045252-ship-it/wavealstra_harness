import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { AgentUiPatch, ChatMessageDto } from "../../shared/agent-ipc";
import type { DurableBotSnapshot } from "../../shared/durable-bot";
import { DOTS_TASK_ID, type DotsAssistantReply, type DotsTaskOutput } from "../../shared/dots";
import type { DotsAppendOutcome } from "../agent/durable/DurableDotsReply";
import { activitySummary } from "./DotsActivity";
import { extractLivePreview, extractStepObservation } from "./DotsLivePreview";

export interface DotsTrackedMonitorOptions {
  db: Database.Database;
  isTracked(taskId: string): boolean;
  allowsResult(taskId: string): boolean;
  allowsReply(kind: DotsAssistantReply["kind"]): boolean;
  isBusy(taskId: string): boolean;
  taskTitle(taskId: string): string | undefined;
  liveSnapshot?(taskId: string): DurableBotSnapshot | undefined;
  sampleIntervalMs(): number;
  report(reply: DotsAssistantReply, current: () => boolean): Promise<DotsAppendOutcome>;
  notify(): void;
  now?: () => number;
}

type PendingSample = {
  id: string;
  text: string;
  fingerprint: string;
  sampledAt: number;
};

type PendingConclusion = {
  deliveryKey: string;
  text: string;
};

type CommittedAssistant = {
  entryId: string;
  conversationId: string;
  text: string;
  finalAssistantReply: boolean;
};

/**
 * 单个追踪任务的全部内存状态。
 * 旧实现把这些字段拆成 14 个按 taskId 索引的 Map/Set，清理时必须逐个删除，漏掉一个就会在
 * 取消追踪后泄漏状态，甚至留下迟到的定时器回调。现在唯一容器是 `tasks`，清理只需一次 delete。
 */
interface TrackedTaskState {
  liveOutput?: DotsTaskOutput;
  lastActivity?: number;
  knownBusy?: boolean;
  knownStatus?: string;
  seenBusy: boolean;
  lastCommitted?: CommittedAssistant;
  pendingSample?: PendingSample;
  pendingConclusion?: PendingConclusion;
  lastSampleDeliveredAt?: number;
  sampleSeq: number;
  readonly deliveredFingerprints: Set<string>;
  /** 该任务当前是否有一个刷新循环在跑（替代旧的 flights Set 成员判断）。 */
  flushing: boolean;
  /** 刷新期间又有新的待发送内容（替代旧的 dirty Set 成员判断）。 */
  dirty: boolean;
  /** 该任务挂起的重试定时器（替代旧的 retries Map）。 */
  retryTimer?: ReturnType<typeof setTimeout>;
}

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fingerprintText = (text: string): string => createHash("sha256").update(text.replace(/\s+/gu, " ").trim()).digest("hex");

/**
 * 监控用户主动交给 Dots 追踪的普通任务（dots_tracked_tasks）：
 * 1. 在「所有任务」与任务看板里提供实时流式输出与完成总结；
 * 2. 按 Dots 设置的「小结间隔」在 Dots 对话里推送阶段「小结」，任务完成时推送「总结」。
 */
export class DotsTrackedMonitor {
  /** 唯一的按 taskId 索引状态容器：所有中间态、去重指纹与定时器句柄都在这里。 */
  private readonly tasks = new Map<string, TrackedTaskState>();
  private liveNotify?: ReturnType<typeof setTimeout>;
  private disposed = false;
  /** 正在进行的刷新循环数量（跨任务计数，不按 taskId 建容器），供 drain() 等待。 */
  private activeFlushes = 0;
  private readonly now: () => number;

  constructor(private readonly options: DotsTrackedMonitorOptions) {
    this.now = options.now ?? (() => Date.now());
    options.db.exec(`CREATE TABLE IF NOT EXISTS dots_tracked_summaries(
      task_id TEXT PRIMARY KEY NOT NULL,
      summary TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
    )`);
  }

  private getOrCreateTaskState(taskId: string): TrackedTaskState {
    let state = this.tasks.get(taskId);
    if (!state) {
      state = {
        seenBusy: false,
        sampleSeq: 0,
        deliveredFingerprints: new Set(),
        flushing: false,
        dirty: false,
      };
      this.tasks.set(taskId, state);
    }
    return state;
  }

  /**
   * 释放单个任务的全部状态：先取消挂起的重试定时器并清空引用，再一次性删除状态表条目。
   * 正在进行的报告回调由 `tasks.get(taskId) === state` 判定为过期并丢弃，不再写回任何字段。
   */
  private cleanupTask(taskId: string): void {
    const state = this.tasks.get(taskId);
    if (!state) return;
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = undefined;
    }
    state.liveOutput = undefined;
    state.lastActivity = undefined;
    state.knownBusy = undefined;
    state.knownStatus = undefined;
    state.seenBusy = false;
    state.lastCommitted = undefined;
    state.pendingSample = undefined;
    state.pendingConclusion = undefined;
    state.lastSampleDeliveredAt = undefined;
    state.sampleSeq = 0;
    state.deliveredFingerprints.clear();
    state.dirty = false;
    this.tasks.delete(taskId);
  }

  liveOutput(taskId: string): DotsTaskOutput | undefined {
    const cached = this.tasks.get(taskId)?.liveOutput;
    if (cached) return { text: cached.text, active: cached.active };
    if (!this.eligible(taskId)) return undefined;
    const snapshot = this.options.liveSnapshot?.(taskId);
    if (!snapshot?.busy) return undefined;
    return this.seedFromSnapshot(taskId, snapshot, false);
  }

  lastActivityAt(taskId: string): number | undefined {
    return this.tasks.get(taskId)?.lastActivity;
  }

  latestSummary(taskId: string): string | undefined {
    if (!this.options.db.open) return undefined;
    const row = this.options.db.prepare("SELECT summary FROM dots_tracked_summaries WHERE task_id=?")
      .get(taskId) as { summary: string } | undefined;
    return row?.summary || undefined;
  }

  /** 用户把任务交给 Dots 追踪时调用：若任务此刻已在跑，立刻同步流式预览并开始采样小结。 */
  onTracked(taskId: string): void {
    if (this.disposed || !this.eligible(taskId)) return;
    const snapshot = this.options.liveSnapshot?.(taskId);
    if (!snapshot?.busy) return;
    this.seedFromSnapshot(taskId, snapshot, true);
    this.scheduleNotify();
  }

  /** 用户取消追踪时立刻停止推送与流式缓存。 */
  onUntracked(taskId: string): void {
    this.cleanupTask(taskId);
  }

  /** Dots 偏好变化（如小结间隔调整、从暂停恢复）时重新触发待发送小结。 */
  onPreferencesChanged(): void {
    if (this.disposed) return;
    for (const [taskId, state] of this.tasks) {
      if (state.pendingSample || state.pendingConclusion) this.triggerFlush(taskId);
    }
  }

  onPatch(patch: AgentUiPatch): void {
    if (this.disposed || !("taskId" in patch) || patch.taskId === DOTS_TASK_ID) return;
    const taskId = patch.taskId;
    if (!this.eligible(taskId)) return;
    if (patch.type === "conversation_interaction_snapshot" || patch.type === "conversation_goal_snapshot") {
      this.scheduleNotify();
      return;
    }
    if (patch.type !== "durable_snapshot" && patch.type !== "durable_delta") return;
    const snapshotState = patch.type === "durable_snapshot" ? patch.snapshot : patch.delta.state;
    const rows = patch.type === "durable_snapshot" ? patch.snapshot.messages : patch.delta.upserts;

    const state = this.getOrCreateTaskState(taskId);
    const prevBusy = state.knownBusy;
    const prevStatus = state.knownStatus;
    state.knownBusy = snapshotState.busy;
    state.knownStatus = snapshotState.status;
    if ((prevBusy !== undefined && prevBusy !== snapshotState.busy) || (prevStatus !== undefined && prevStatus !== snapshotState.status)) {
      this.scheduleNotify();
    }

    const currentTurnRows = patch.type === "durable_snapshot" ? currentTurnMessages(rows) : rows;
    for (const row of currentTurnRows) {
      if (row.role === "assistant" && row.entryId && !row.streaming) {
        state.lastCommitted = {
          entryId: row.entryId,
          conversationId: snapshotState.conversationId ?? "",
          text: row.text.trim(),
          finalAssistantReply: Boolean(row.finalAssistantReply),
        };
      }
    }

    if (snapshotState.busy) {
      state.seenBusy = true;
      state.lastActivity = snapshotState.activityAt ?? this.now();
      this.updateLiveFromRows(taskId, currentTurnRows);
      const committed = [...currentTurnRows].reverse().find(row => row.role === "assistant" && row.entryId && !row.streaming);
      if (committed?.entryId) {
        const observation = extractStepObservation(committed);
        if (observation) this.enqueueSample(taskId, `${snapshotState.conversationId ?? ""}:${committed.entryId}`, observation.text);
      } else {
        const streaming = [...currentTurnRows].reverse().find(row => row.role === "assistant" && row.streaming);
        const liveText = streaming ? extractLivePreview(streaming) : "";
        if (streaming && liveText.length >= 60) {
          const liveId = `live:${snapshotState.conversationId ?? ""}:${streaming.presentationKey ?? streaming.id}:${state.sampleSeq}`;
          this.enqueueSample(taskId, liveId, liveText.slice(0, 600), true);
        }
      }
      return;
    }

    if (!snapshotState.queued) {
      const wasRunning = state.seenBusy;
      state.seenBusy = false;
      this.clearLiveOutput(taskId);
      state.pendingSample = undefined;
      if (!wasRunning) return;
      this.scheduleNotify();
      if (snapshotState.outcome === "aborted" || snapshotState.outcome === "failed" || snapshotState.status === "waiting_input") {
        state.pendingConclusion = undefined;
        return;
      }
      const committed = state.lastCommitted;
      const fallbackRow = [...currentTurnRows].reverse().find(row => row.role === "assistant" && row.text.trim());
      const finalText = committed?.text || fallbackRow?.text.trim() || "";
      if (!finalText) return;
      this.saveSummary(taskId, activitySummary(finalText));
      this.scheduleNotify();
      const conclusionId = committed
        ? `${committed.conversationId}:${committed.entryId}`
        : `${snapshotState.conversationId ?? ""}:${fallbackRow?.entryId ?? fallbackRow?.id ?? this.now()}`;
      const deliveryKey = sha256(["tracked", taskId, "conclusion", conclusionId]);
      state.pendingConclusion = { deliveryKey, text: finalText };
      this.triggerFlush(taskId);
    }
  }

  async drain(): Promise<void> {
    // 等待当前进行中的刷新循环结束（主要供测试用）。
    while (this.activeFlushes > 0) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  close(): void {
    this.disposed = true;
    if (this.liveNotify) clearTimeout(this.liveNotify);
    this.liveNotify = undefined;
    for (const state of this.tasks.values()) {
      if (state.retryTimer) {
        clearTimeout(state.retryTimer);
        state.retryTimer = undefined;
      }
    }
    this.tasks.clear();
  }

  private eligible(taskId: string): boolean {
    if (!this.options.isTracked(taskId)) return false;
    return !this.hasDelegation(taskId);
  }

  private hasDelegation(taskId: string): boolean {
    if (!this.options.db.open) return false;
    const hasTable = this.options.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dots_delegations'").get();
    if (!hasTable) return false;
    return Boolean(this.options.db.prepare("SELECT 1 FROM dots_delegations WHERE task_id=? LIMIT 1").get(taskId));
  }

  private canDeliver(taskId: string, kind: DotsAssistantReply["kind"]): boolean {
    return this.eligible(taskId) && this.options.allowsResult(taskId) && this.options.allowsReply(kind);
  }

  private seedFromSnapshot(taskId: string, snapshot: DurableBotSnapshot, allowSample: boolean): DotsTaskOutput | undefined {
    const state = this.getOrCreateTaskState(taskId);
    state.seenBusy = true;
    state.knownBusy = snapshot.busy;
    state.knownStatus = snapshot.status;
    state.lastActivity = snapshot.activityAt ?? this.now();
    const turnRows = currentTurnMessages(snapshot.messages);
    this.updateLiveFromRows(taskId, turnRows, false);
    if (allowSample) {
      const committed = [...turnRows].reverse().find(row => row.role === "assistant" && row.entryId && !row.streaming);
      if (committed?.entryId) {
        const observation = extractStepObservation(committed);
        if (observation) this.enqueueSample(taskId, `${snapshot.conversationId ?? ""}:${committed.entryId}`, observation.text);
      }
    }
    const seeded = state.liveOutput;
    return seeded ? { text: seeded.text, active: seeded.active } : undefined;
  }

  private updateLiveFromRows(taskId: string, rows: readonly ChatMessageDto[], notify = true): void {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row.role !== "assistant") continue;
      const preview = extractLivePreview(row);
      if (!preview) continue;
      this.setLiveOutput(taskId, preview, Boolean(row.streaming), notify);
      return;
    }
  }

  private setLiveOutput(taskId: string, text: string, active: boolean, notify = true): void {
    const preview = text.trim().slice(0, 1200);
    if (!preview) return;
    const state = this.getOrCreateTaskState(taskId);
    const previous = state.liveOutput;
    if (previous && previous.text === preview && previous.active === active) return;
    state.liveOutput = { text: preview, active };
    if (notify) this.scheduleNotify();
  }

  private clearLiveOutput(taskId: string): void {
    const state = this.tasks.get(taskId);
    if (!state?.liveOutput) return;
    state.liveOutput = undefined;
    this.scheduleNotify();
  }

  private scheduleNotify(): void {
    if (this.disposed || this.liveNotify) return;
    this.liveNotify = setTimeout(() => {
      this.liveNotify = undefined;
      if (!this.disposed) this.options.notify();
    }, 80);
    this.liveNotify.unref?.();
  }

  private enqueueSample(taskId: string, observationId: string, text: string, streamingFallback = false): void {
    const clean = text.trim();
    if (!clean) return;
    const state = this.getOrCreateTaskState(taskId);
    const fingerprint = fingerprintText(clean);
    if (state.deliveredFingerprints.has(fingerprint)) return;
    const existing = state.pendingSample;
    if (existing?.fingerprint === fingerprint) return;
    // 若正在推送本次流式小结，避免后续增量把正在生成的采样作废。
    if (streamingFallback && state.flushing && existing?.id === observationId) return;
    // 沿用尚未发出的采样起点，避免连续步骤把小结间隔无限往后推迟。
    const sampledAt = existing?.sampledAt ?? this.now();
    state.pendingSample = { id: observationId, text: clean, fingerprint, sampledAt };
    this.triggerFlush(taskId);
  }

  private saveSummary(taskId: string, summary: string): void {
    if (!this.options.db.open || !summary.trim()) return;
    try {
      this.options.db.prepare(`INSERT INTO dots_tracked_summaries(task_id,summary,updated_at) VALUES(?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET summary=excluded.summary,updated_at=excluded.updated_at`)
        .run(taskId, summary, this.now());
    } catch {
      // 任务若已被删除（外键约束），静默忽略。
    }
  }

  private triggerFlush(taskId: string): void {
    if (this.disposed) return;
    const state = this.tasks.get(taskId);
    if (!state) return;
    if (state.flushing) {
      state.dirty = true;
      return;
    }
    state.flushing = true;
    this.activeFlushes += 1;
    void this.flushTask(taskId, state).catch(error => {
      console.warn("[Dots] 追踪任务汇报失败", taskId, error);
      this.scheduleRetry(taskId, state, 2_000);
    }).finally(() => {
      state.flushing = false;
      this.activeFlushes -= 1;
      const rerun = state.dirty && !this.disposed && this.tasks.get(taskId) === state;
      state.dirty = false;
      if (rerun) this.triggerFlush(taskId);
    });
  }

  private scheduleRetry(taskId: string, state: TrackedTaskState, delayMs: number): void {
    if (this.disposed || state.retryTimer || this.tasks.get(taskId) !== state) return;
    const timer = setTimeout(() => {
      state.retryTimer = undefined;
      if (!this.disposed && this.tasks.get(taskId) === state) this.triggerFlush(taskId);
    }, Math.max(10, Math.min(2_000, delayMs)));
    timer.unref?.();
    state.retryTimer = timer;
  }

  private async flushTask(taskId: string, state: TrackedTaskState): Promise<void> {
    const conclusion = state.pendingConclusion;
    if (conclusion) {
      if (!this.canDeliver(taskId, "conclusion")) {
        state.pendingConclusion = undefined;
        return;
      }
      const title = this.options.taskTitle(taskId);
      if (!title) {
        state.pendingConclusion = undefined;
        return;
      }
      const reply: DotsAssistantReply = {
        deliveryKey: conclusion.deliveryKey,
        operationId: `tracked:${taskId}`,
        taskId,
        sourceMessageId: `dots-tracked:${taskId}`,
        tracked: true,
        title,
        kind: "conclusion",
        presentation: "report",
        text: conclusion.text,
        artifacts: [],
      };
      const outcome = await this.options.report(reply, () =>
        !this.disposed && this.tasks.get(taskId) === state && this.canDeliver(taskId, "conclusion")
        && state.pendingConclusion?.deliveryKey === conclusion.deliveryKey);
      if (this.disposed || this.tasks.get(taskId) !== state) return;
      if (outcome.status === "pending") {
        this.scheduleRetry(taskId, state, 2_000);
        return;
      }
      if ("reply" in outcome && outcome.reply.text.trim()) {
        this.saveSummary(taskId, activitySummary(outcome.reply.text));
        this.scheduleNotify();
      }
      if (state.pendingConclusion?.deliveryKey === conclusion.deliveryKey) {
        state.pendingConclusion = undefined;
      }
      return;
    }

    const sample = state.pendingSample;
    if (!sample) return;
    if (!this.canDeliver(taskId, "progress") || !this.options.isBusy(taskId)) {
      if (!this.eligible(taskId) || !this.options.isBusy(taskId)) state.pendingSample = undefined;
      return;
    }
    const interval = Math.max(1_000, this.options.sampleIntervalMs());
    const lastDelivered = state.lastSampleDeliveredAt ?? 0;
    const readyAt = Math.max(sample.sampledAt + interval, lastDelivered + interval);
    const remaining = readyAt - this.now();
    if (remaining > 0) {
      this.scheduleRetry(taskId, state, remaining);
      return;
    }
    const title = this.options.taskTitle(taskId);
    if (!title) {
      state.pendingSample = undefined;
      return;
    }
    const reply: DotsAssistantReply = {
      deliveryKey: sha256(["tracked", taskId, "sample", sample.id]),
      operationId: `tracked:${taskId}`,
      taskId,
      sourceMessageId: `dots-tracked:${taskId}`,
      tracked: true,
      title,
      kind: "progress",
      presentation: "report",
      text: sample.text,
      artifacts: [],
    };
    const outcome = await this.options.report(reply, () =>
      !this.disposed && this.tasks.get(taskId) === state && this.canDeliver(taskId, "progress") && this.options.isBusy(taskId)
      && state.pendingSample?.id === sample.id);
    if (this.disposed || this.tasks.get(taskId) !== state) return;
    if (outcome.status === "pending") {
      this.scheduleRetry(taskId, state, 2_000);
      return;
    }
    if ("reply" in outcome) {
      state.lastSampleDeliveredAt = outcome.deliveredAt;
      state.sampleSeq += 1;
      state.deliveredFingerprints.add(sample.fingerprint);
    }
    if (state.pendingSample?.id === sample.id) {
      state.pendingSample = undefined;
    }
  }
}

function currentTurnMessages(messages: readonly ChatMessageDto[]): readonly ChatMessageDto[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return messages.slice(index + 1);
  }
  return messages;
}
