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

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fingerprintText = (text: string): string => createHash("sha256").update(text.replace(/\s+/gu, " ").trim()).digest("hex");

/**
 * 监控用户主动交给 Dots 追踪的普通任务（dots_tracked_tasks）：
 * 1. 在「所有任务」与任务看板里提供实时流式输出与完成总结；
 * 2. 按 Dots 设置的「小结间隔」在 Dots 对话里推送阶段「小结」，任务完成时推送「总结」。
 */
export class DotsTrackedMonitor {
  private readonly liveOutputs = new Map<string, DotsTaskOutput>();
  private readonly lastActivity = new Map<string, number>();
  private readonly knownBusy = new Map<string, boolean>();
  private readonly knownStatus = new Map<string, string | undefined>();
  private readonly seenBusy = new Set<string>();
  private readonly lastCommitted = new Map<string, CommittedAssistant>();
  private readonly pendingSamples = new Map<string, PendingSample>();
  private readonly pendingConclusions = new Map<string, PendingConclusion>();
  private readonly lastSampleDeliveredAt = new Map<string, number>();
  private readonly sampleSeq = new Map<string, number>();
  private readonly deliveredFingerprints = new Map<string, Set<string>>();
  private readonly flights = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private liveNotify?: ReturnType<typeof setTimeout>;
  private disposed = false;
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

  liveOutput(taskId: string): DotsTaskOutput | undefined {
    const cached = this.liveOutputs.get(taskId);
    if (cached) return { text: cached.text, active: cached.active };
    if (!this.eligible(taskId)) return undefined;
    const snapshot = this.options.liveSnapshot?.(taskId);
    if (!snapshot?.busy) return undefined;
    return this.seedFromSnapshot(taskId, snapshot, false);
  }

  lastActivityAt(taskId: string): number | undefined {
    return this.lastActivity.get(taskId);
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
    this.liveOutputs.delete(taskId);
    this.lastActivity.delete(taskId);
    this.knownBusy.delete(taskId);
    this.knownStatus.delete(taskId);
    this.seenBusy.delete(taskId);
    this.lastCommitted.delete(taskId);
    this.pendingSamples.delete(taskId);
    this.pendingConclusions.delete(taskId);
    this.sampleSeq.delete(taskId);
    this.dirty.delete(taskId);
    const timer = this.retries.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.retries.delete(taskId);
    }
  }

  /** Dots 偏好变化（如小结间隔调整、从暂停恢复）时重新触发待发送小结。 */
  onPreferencesChanged(): void {
    if (this.disposed) return;
    const targets = new Set([...this.pendingSamples.keys(), ...this.pendingConclusions.keys()]);
    for (const taskId of targets) this.triggerFlush(taskId);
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
    const state = patch.type === "durable_snapshot" ? patch.snapshot : patch.delta.state;
    const rows = patch.type === "durable_snapshot" ? patch.snapshot.messages : patch.delta.upserts;

    const prevBusy = this.knownBusy.get(taskId);
    const prevStatus = this.knownStatus.get(taskId);
    this.knownBusy.set(taskId, state.busy);
    this.knownStatus.set(taskId, state.status);
    if ((prevBusy !== undefined && prevBusy !== state.busy) || (prevStatus !== undefined && prevStatus !== state.status)) {
      this.scheduleNotify();
    }

    const currentTurnRows = patch.type === "durable_snapshot" ? currentTurnMessages(rows) : rows;
    for (const row of currentTurnRows) {
      if (row.role === "assistant" && row.entryId && !row.streaming) {
        this.lastCommitted.set(taskId, {
          entryId: row.entryId,
          conversationId: state.conversationId ?? "",
          text: row.text.trim(),
          finalAssistantReply: Boolean(row.finalAssistantReply),
        });
      }
    }

    if (state.busy) {
      this.seenBusy.add(taskId);
      this.lastActivity.set(taskId, state.activityAt ?? this.now());
      this.updateLiveFromRows(taskId, currentTurnRows);
      const committed = [...currentTurnRows].reverse().find(row => row.role === "assistant" && row.entryId && !row.streaming);
      if (committed?.entryId) {
        const observation = extractStepObservation(committed);
        if (observation) this.enqueueSample(taskId, `${state.conversationId ?? ""}:${committed.entryId}`, observation.text);
      } else {
        const streaming = [...currentTurnRows].reverse().find(row => row.role === "assistant" && row.streaming);
        const liveText = streaming ? extractLivePreview(streaming) : "";
        if (streaming && liveText.length >= 60) {
          const seq = this.sampleSeq.get(taskId) ?? 0;
          const liveId = `live:${state.conversationId ?? ""}:${streaming.presentationKey ?? streaming.id}:${seq}`;
          this.enqueueSample(taskId, liveId, liveText.slice(0, 600), true);
        }
      }
      return;
    }

    if (!state.queued) {
      const wasRunning = this.seenBusy.delete(taskId);
      this.clearLiveOutput(taskId);
      this.pendingSamples.delete(taskId);
      if (!wasRunning) return;
      this.scheduleNotify();
      if (state.outcome === "aborted" || state.outcome === "failed" || state.status === "waiting_input") {
        this.pendingConclusions.delete(taskId);
        return;
      }
      const committed = this.lastCommitted.get(taskId);
      const fallbackRow = [...currentTurnRows].reverse().find(row => row.role === "assistant" && row.text.trim());
      const finalText = committed?.text || fallbackRow?.text.trim() || "";
      if (!finalText) return;
      this.saveSummary(taskId, activitySummary(finalText));
      this.scheduleNotify();
      const conclusionId = committed
        ? `${committed.conversationId}:${committed.entryId}`
        : `${state.conversationId ?? ""}:${fallbackRow?.entryId ?? fallbackRow?.id ?? this.now()}`;
      const deliveryKey = sha256(["tracked", taskId, "conclusion", conclusionId]);
      this.pendingConclusions.set(taskId, { deliveryKey, text: finalText });
      this.triggerFlush(taskId);
    }
  }

  async drain(): Promise<void> {
    // 等待当前进行中的刷新循环结束（主要供测试用）。
    while (this.flights.size) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  close(): void {
    this.disposed = true;
    if (this.liveNotify) clearTimeout(this.liveNotify);
    this.liveNotify = undefined;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.liveOutputs.clear();
    this.pendingSamples.clear();
    this.pendingConclusions.clear();
    this.dirty.clear();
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
    this.seenBusy.add(taskId);
    this.knownBusy.set(taskId, snapshot.busy);
    this.knownStatus.set(taskId, snapshot.status);
    this.lastActivity.set(taskId, snapshot.activityAt ?? this.now());
    const turnRows = currentTurnMessages(snapshot.messages);
    this.updateLiveFromRows(taskId, turnRows, false);
    if (allowSample) {
      const committed = [...turnRows].reverse().find(row => row.role === "assistant" && row.entryId && !row.streaming);
      if (committed?.entryId) {
        const observation = extractStepObservation(committed);
        if (observation) this.enqueueSample(taskId, `${snapshot.conversationId ?? ""}:${committed.entryId}`, observation.text);
      }
    }
    const seeded = this.liveOutputs.get(taskId);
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
    const previous = this.liveOutputs.get(taskId);
    if (previous && previous.text === preview && previous.active === active) return;
    this.liveOutputs.set(taskId, { text: preview, active });
    if (notify) this.scheduleNotify();
  }

  private clearLiveOutput(taskId: string): void {
    if (this.liveOutputs.delete(taskId)) this.scheduleNotify();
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
    const fingerprint = fingerprintText(clean);
    if (this.deliveredFingerprints.get(taskId)?.has(fingerprint)) return;
    const existing = this.pendingSamples.get(taskId);
    if (existing?.fingerprint === fingerprint) return;
    // 若正在推送本次流式小结，避免后续增量把正在生成的采样作废。
    if (streamingFallback && this.flights.has(taskId) && existing?.id === observationId) return;
    // 沿用尚未发出的采样起点，避免连续步骤把小结间隔无限往后推迟。
    const sampledAt = existing?.sampledAt ?? this.now();
    this.pendingSamples.set(taskId, { id: observationId, text: clean, fingerprint, sampledAt });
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
    if (this.flights.has(taskId)) {
      this.dirty.add(taskId);
      return;
    }
    this.flights.add(taskId);
    void this.flushTask(taskId).catch(error => {
      console.warn("[Dots] 追踪任务汇报失败", taskId, error);
      this.scheduleRetry(taskId, 2_000);
    }).finally(() => {
      this.flights.delete(taskId);
      if (this.dirty.delete(taskId) && !this.disposed) this.triggerFlush(taskId);
    });
  }

  private scheduleRetry(taskId: string, delayMs: number): void {
    if (this.disposed || this.retries.has(taskId)) return;
    const timer = setTimeout(() => {
      this.retries.delete(taskId);
      if (!this.disposed) this.triggerFlush(taskId);
    }, Math.max(10, Math.min(2_000, delayMs)));
    timer.unref?.();
    this.retries.set(taskId, timer);
  }

  private async flushTask(taskId: string): Promise<void> {
    const conclusion = this.pendingConclusions.get(taskId);
    if (conclusion) {
      if (!this.canDeliver(taskId, "conclusion")) {
        this.pendingConclusions.delete(taskId);
        return;
      }
      const title = this.options.taskTitle(taskId);
      if (!title) {
        this.pendingConclusions.delete(taskId);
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
        !this.disposed && this.canDeliver(taskId, "conclusion") && this.pendingConclusions.get(taskId)?.deliveryKey === conclusion.deliveryKey);
      if (this.disposed) return;
      if (outcome.status === "pending") {
        this.scheduleRetry(taskId, 2_000);
        return;
      }
      if ("reply" in outcome && outcome.reply.text.trim()) {
        this.saveSummary(taskId, activitySummary(outcome.reply.text));
        this.scheduleNotify();
      }
      if (this.pendingConclusions.get(taskId)?.deliveryKey === conclusion.deliveryKey) {
        this.pendingConclusions.delete(taskId);
      }
      return;
    }

    const sample = this.pendingSamples.get(taskId);
    if (!sample) return;
    if (!this.canDeliver(taskId, "progress") || !this.options.isBusy(taskId)) {
      if (!this.eligible(taskId) || !this.options.isBusy(taskId)) this.pendingSamples.delete(taskId);
      return;
    }
    const interval = Math.max(1_000, this.options.sampleIntervalMs());
    const lastDelivered = this.lastSampleDeliveredAt.get(taskId) ?? 0;
    const readyAt = Math.max(sample.sampledAt + interval, lastDelivered + interval);
    const remaining = readyAt - this.now();
    if (remaining > 0) {
      this.scheduleRetry(taskId, remaining);
      return;
    }
    const title = this.options.taskTitle(taskId);
    if (!title) {
      this.pendingSamples.delete(taskId);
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
      !this.disposed && this.canDeliver(taskId, "progress") && this.options.isBusy(taskId)
      && this.pendingSamples.get(taskId)?.id === sample.id);
    if (this.disposed) return;
    if (outcome.status === "pending") {
      this.scheduleRetry(taskId, 2_000);
      return;
    }
    if ("reply" in outcome) {
      this.lastSampleDeliveredAt.set(taskId, outcome.deliveredAt);
      this.sampleSeq.set(taskId, (this.sampleSeq.get(taskId) ?? 0) + 1);
      const seen = this.deliveredFingerprints.get(taskId) ?? new Set<string>();
      seen.add(sample.fingerprint);
      this.deliveredFingerprints.set(taskId, seen);
    }
    if (this.pendingSamples.get(taskId)?.id === sample.id) {
      this.pendingSamples.delete(taskId);
    }
  }
}

function currentTurnMessages(messages: readonly ChatMessageDto[]): readonly ChatMessageDto[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return messages.slice(index + 1);
  }
  return messages;
}
