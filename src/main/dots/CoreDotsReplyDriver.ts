import { createHash } from "node:crypto";
import type { AgentPromptRequest } from "../../shared/agent-ipc";
import type { ReplyCitation } from "../../shared/chat-reply-content";
import { collectReplyCitations } from "../../shared/chat-reply-sources";
import type { DotsAssistantReply, DotsDelegation } from "../../shared/dots";
import type { resolveDotsPreferences } from "../../shared/dots-settings";
import { normalizeDotsAssistantReply, type DotsAppendOutcome } from "../agent/durable/DurableDotsReply";
import type { RuntimeAuditReader } from "../platform/runtime-audit";
import type { DotsFollowupDecision } from "./DotsFollowup";

type SnapshotPayload = DotsDelegation & {
  citations?: ReplyCitation[];
  acceptedGoalReceiptId?: string;
  sampledAt?: number;
  reportAt?: number;
};

export interface CoreDotsReplyDeps {
  core: Pick<
    RuntimeAuditReader,
    "readDotsPendingReplies" | "inspectDotsReply" | "prepareDotsReply" | "settleDotsReply"
  >;
  readTask: (taskId: string) => Promise<{ spaceId?: string | null } | undefined>;
  preferences: () => ReturnType<typeof resolveDotsPreferences>;
  followup: (job: DotsDelegation, request?: AgentPromptRequest) => Promise<DotsFollowupDecision>;
  allowsReply: (kind: DotsAssistantReply["kind"]) => boolean;
  append: (reply: DotsAssistantReply, current: () => boolean, eventKey: string) => Promise<DotsAppendOutcome>;
  alive: () => boolean;
  onChanged?: () => void;
  cursor?: string;
  now?: () => number;
}

function goalDeliveryKey(taskId: string, completion: { id: string; stateVersion: number }): string {
  return createHash("sha256").update(JSON.stringify([taskId, completion.id, completion.stateVersion])).digest("hex");
}

/**
 * Processes one page of unsettled Core `dots_reply_events`:
 * 1. For unprepared events (`reply IS NULL`): checks sample interval timing, runs `followup`,
 *    validates & prepares `DotsAssistantReply` in Rust Core (or settles quiet/continued/disallowed).
 * 2. For prepared events (either pre-existing or freshly prepared): delivers to the Dots conversation
 *    via `DotsReporting.append` and notifies UI on state changes.
 */
export async function deliverCoreDotsReplies(
  deps: CoreDotsReplyDeps,
): Promise<{ nextCursor: string | undefined; changed: boolean }> {
  const now = deps.now ?? Date.now;
  const page = await deps.core.readDotsPendingReplies(deps.cursor);
  if (!page) throw new Error("Core 未确认 Dots 待回传结果");
  let changed = false;

  for (const { eventKey, taskId } of page.rows) {
    if (!deps.alive()) return { nextCursor: deps.cursor, changed };

    const state = await deps.core.inspectDotsReply(eventKey);
    if (!state || state.status === "missing" || state.status === "held" || state.status === "invalid") {
      continue;
    }
    if (state.status === "settled" || state.status === "stale") {
      changed = true;
      continue;
    }

    let reply: DotsAssistantReply | undefined;
    let cachedTask: { spaceId?: string | null } | undefined;

    if (state.status === "prepared") {
      reply = state.reply;
    } else if (state.status === "unprepared") {
      let parsed: SnapshotPayload;
      try {
        parsed = JSON.parse(state.snapshot) as SnapshotPayload;
      } catch {
        await deps.core.settleDotsReply(eventKey, state.snapshot);
        changed = true;
        continue;
      }

      if (state.eventStatus === "sample") {
        const intervalMs = deps.preferences().summaryIntervalSeconds * 1_000;
        if (intervalMs <= 0) continue;
        const due = parsed.reportAt ?? (parsed.sampledAt ?? 0) + intervalMs;
        const readyAt = Math.max(due, (state.lastSampleDeliveredAt ?? 0) + intervalMs);
        if (readyAt > now()) continue;
      }

      cachedTask = await deps.readTask(taskId);
      if (!cachedTask) continue;
      const prefs = deps.preferences();
      const spaceAllowed = prefs.spaceIds === null || Boolean(cachedTask.spaceId && prefs.spaceIds.includes(cachedTask.spaceId));
      if (!spaceAllowed) continue;

      const { citations, acceptedGoalReceiptId, sampledAt: _sampledAt, reportAt: _reportAt, ...job } = parsed;
      let step: DotsFollowupDecision;
      if (state.eventStatus === "sample" || state.eventStatus === "activity") {
        if (!deps.allowsReply("progress")) {
          await deps.core.settleDotsReply(eventKey, state.snapshot);
          changed = true;
          continue;
        }
        step = { kind: "progress", text: job.text, artifacts: [] };
      } else {
        try {
          step = await deps.followup(job, state.request ?? undefined);
        } catch (error) {
          console.warn("[Dots] Core 跟进判定暂时失败，等待重试", eventKey, error);
          continue;
        }
      }

      if (!deps.alive()) return { nextCursor: deps.cursor, changed };
      if (step.kind === "deferred") continue;
      if (step.kind === "continued" || step.kind === "quiet") {
        await deps.core.settleDotsReply(eventKey, state.snapshot);
        changed = true;
        continue;
      }

      const accepted = step.completion;
      if (accepted && accepted.id !== acceptedGoalReceiptId) {
        await deps.core.settleDotsReply(eventKey, state.snapshot);
        changed = true;
        continue;
      }

      const destination = accepted?.destination ?? {
        sourceMessageId: state.destination.sourceMessageId,
        ...(state.destination.origin ? { origin: state.destination.origin } : {}),
      };
      const replyCitations = accepted ? accepted.citations : citations;
      const deliveryKey = accepted ? goalDeliveryKey(accepted.taskId, accepted) : eventKey;
      const kind: DotsAssistantReply["kind"] =
        step.kind === "deliver" ? "conclusion" : step.kind === "progress" ? "progress" : "question";

      if (!deps.allowsReply(kind)) {
        await deps.core.settleDotsReply(eventKey, state.snapshot);
        changed = true;
        continue;
      }

      const text = step.text ?? job.text;
      const artifacts = step.artifacts ?? job.artifacts;
      if (!text.trim() && !(kind === "conclusion" && artifacts.length > 0)) {
        await deps.core.settleDotsReply(eventKey, state.snapshot);
        changed = true;
        continue;
      }

      const draftReply: DotsAssistantReply = {
        deliveryKey,
        operationId: job.id,
        taskId: job.taskId,
        ...destination,
        ...(accepted && {
          completion: {
            id: accepted.id,
            workId: accepted.workId,
            intentRevision: accepted.intentRevision,
            stateVersion: accepted.stateVersion,
          },
        }),
        title: job.title,
        kind,
        text,
        ...(step.retryApproval && { retryApproval: true }),
        ...(state.eventStatus === "sample" && { presentation: "report" as const }),
        artifacts,
        ...(step.kind === "deliver" && text.trim() && replyCitations?.length ? { citations: replyCitations } : {}),
      };

      if (job.goalId && !draftReply.completion && draftReply.kind === "conclusion" && draftReply.citations?.length) {
        const matched = collectReplyCitations(
          draftReply.text,
          draftReply.citations.map(citation => ({ ...citation, text: citation.excerpt })),
        );
        draftReply.citations = matched.length ? matched : undefined;
      }

      const prepared = await deps.core.prepareDotsReply(
        eventKey,
        state.snapshot,
        normalizeDotsAssistantReply(draftReply),
      );
      if (!prepared || prepared.status === "invalid") {
        console.warn("[Dots] Core 拒绝待回传结果", eventKey, prepared?.status);
        continue;
      }
      if (prepared.status !== "prepared") {
        if (prepared.status === "settled" || prepared.status === "stale") changed = true;
        continue;
      }
      reply = prepared.reply;
      if (reply.kind === "conclusion") {
        changed = true;
        deps.onChanged?.();
      }
    }

    if (!reply) continue;
    const task = cachedTask ?? await deps.readTask(taskId);
    if (!task) continue;
    const current = () => {
      const prefs = deps.preferences();
      return deps.alive()
        && (prefs.spaceIds === null || Boolean(task.spaceId && prefs.spaceIds.includes(task.spaceId)))
        && (reply.kind !== "progress" || prefs.followupMode !== "paused");
    };
    if (!current()) continue;

    try {
      const outcome = await deps.append(reply, current, eventKey);
      if ("reply" in outcome) {
        if (outcome.status === "existing") {
          await deps.core.inspectDotsReply(eventKey);
        }
        changed = true;
        deps.onChanged?.();
      } else if (outcome.status === "discarded") {
        const rechecked = await deps.core.inspectDotsReply(eventKey);
        if (rechecked?.status === "settled" || rechecked?.status === "stale") {
          changed = true;
          deps.onChanged?.();
        }
      }
    } catch (error) {
      console.warn("[Dots] 已保存回传等待重试", eventKey, error);
    }
  }

  if (changed) deps.onChanged?.();
  return { nextCursor: page.nextKey ?? undefined, changed };
}
