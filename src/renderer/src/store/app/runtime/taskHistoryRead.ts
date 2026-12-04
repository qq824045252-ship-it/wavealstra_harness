import { isGatewayConversation } from "../../../../../shared/gateway-task";
import type { ChatMessageDto, TaskHistoryDto } from "../../../../../shared/agent-ipc";
import type { AppContext } from "../context";
import { durableTaskStatus, type DurableBotHistory } from "../../../../../shared/durable-bot";
import type { ChatMessage, Task } from "../../../types";
import { durableMessageToChatMessage } from "../messages/historyMapper";
import { taskTitleFromFirstMessage } from "../messages/promptDisplay";
import { advanceActivity } from "../../../../../../shared/src/activity-time";
import { hydrateTaskMetadataFromDb } from "./taskHydration";

function jsonValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonValueEqual(a[i], b[i])) return false;
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let count = 0;
  for (const key of Object.keys(left)) {
    if (left[key] === undefined) continue;
    count++;
    if (!jsonValueEqual(left[key], right[key])) return false;
  }
  for (const key of Object.keys(right)) {
    if (right[key] !== undefined) count--;
  }
  return count === 0;
}

/** Structural comparison of two Durable message projections (ignoring epoch-local projectionVersion). */
function durableRowEqual(a: ChatMessageDto, b: ChatMessageDto): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.role !== b.role ||
    a.text !== b.text ||
    a.thinking !== b.thinking ||
    a.streaming !== b.streaming ||
    a.createdAt !== b.createdAt ||
    a.entryId !== b.entryId ||
    a.durationMs !== b.durationMs ||
    a.modelName !== b.modelName ||
    a.finalAssistantReply !== b.finalAssistantReply ||
    a.presentationKey !== b.presentationKey ||
    a.inputRequestId !== b.inputRequestId
  ) {
    return false;
  }
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  let count = 0;
  for (const key of Object.keys(left)) {
    if (key === "projectionVersion" || left[key] === undefined) continue;
    count++;
    if (!jsonValueEqual(left[key], right[key])) return false;
  }
  for (const key of Object.keys(right)) {
    if (key === "projectionVersion" || right[key] === undefined) continue;
    count--;
  }
  return count === 0;
}

function durableStateEqual(a: DurableBotHistory, b: DurableBotHistory): boolean {
  return (
    a.historyId === b.historyId &&
    a.epoch === b.epoch &&
    a.revision === b.revision &&
    a.conversationId === b.conversationId &&
    a.toolMode === b.toolMode &&
    a.busy === b.busy &&
    a.status === b.status &&
    a.historyBefore === b.historyBefore &&
    a.queued === b.queued &&
    a.compacting === b.compacting &&
    a.error === b.error &&
    a.outcome === b.outcome &&
    jsonValueEqual(a.pendingInputs, b.pendingInputs) &&
    jsonValueEqual(a.retry, b.retry)
  );
}

/** A later read of this task, or a newer writer, owns its projection. */
export async function readTaskHistory(
  context: AppContext, taskId: string, accept?: (history: TaskHistoryDto) => void,
): Promise<"durable" | "other" | "superseded"> {
  const { taskHistoryReads, deletedTaskRuntimeTombstones } = context.runtime;
  const current = () => context.get().tasks.find(task => task.id === taskId)?.durable;
  const initial = current();
  const request = Symbol();
  taskHistoryReads.set(taskId, request);
  const ownsRead = () => taskHistoryReads.get(taskId) === request && !deletedTaskRuntimeTombstones.has(taskId);
  try {
    const history = await context.getApi()?.agent?.loadTaskHistory?.(
      taskId,
      undefined,
      initial?.epoch !== undefined ? { liveBaseline: true } : undefined,
    );
    if (!ownsRead()) return "superseded";
    const latest = current();
    const read = history?.durable;
    if (latest !== initial && (read?.epoch === undefined || latest?.epoch !== read.epoch))
      return "superseded";
    if (read?.epoch !== undefined && latest?.epoch === read.epoch && latest.revision > read.revision)
      return "superseded";
    if (read) projectDurableHistory(context, taskId, read);
    if (history) accept?.(history);
    return read ? "durable" : "other";
  } catch (error) {
    if (!ownsRead() || current() !== initial) return "superseded";
    throw error;
  } finally {
    if (taskHistoryReads.get(taskId) === request) taskHistoryReads.delete(taskId);
  }
}

/** Drops optimistic user bubbles the writer has already accepted (or is still holding). */
function trimAcknowledgedInputs(
  snapshot: DurableBotHistory,
  inputs: Task["botPendingSubmissions"],
): Task["botPendingSubmissions"] {
  if (!inputs?.length) return inputs;
  const acknowledged = new Set([
    ...snapshot.messages.map(message => message.inputRequestId),
    ...snapshot.pendingInputs.map(input => input.inputRequestId),
  ]);
  const remaining = inputs.filter(input => !acknowledged.has(input.id));
  return remaining.length === inputs.length ? inputs : remaining;
}

export function projectDurableHistory(storeContext: AppContext, taskId: string, snapshot: DurableBotHistory): void {
  const { get, set } = storeContext;
  if (storeContext.runtime.deletedTaskRuntimeTombstones.has(taskId)) return;
  const known = get().tasks.find((task) => task.id === taskId);
  if (snapshot.epoch !== undefined && storeContext.runtime.retiredDurableEpochs.get(taskId)?.has(snapshot.epoch)) return;
  // Only a newer live writer epoch retires the previous one. Storage-backed reads
  // strip `epoch` intentionally and must never blacklist an active writer.
  if (snapshot.epoch !== undefined && known?.durable?.epoch !== undefined && known.durable.epoch !== snapshot.epoch) {
    const retired = storeContext.runtime.retiredDurableEpochs.get(taskId) ?? new Set<string>();
    retired.add(known.durable.epoch);
    storeContext.runtime.retiredDurableEpochs.set(taskId, retired);
  }
  if (
    snapshot.epoch !== undefined && known?.durable?.epoch === snapshot.epoch &&
    known.durable.revision >= snapshot.revision
  ) {
    // The snapshot projects nothing new, but it still proves which inputs the writer accepted.
    // Skipping the trim together with the projection is how one stale revision kept a finished
    // send on "发送中…": every later snapshot compared equal and returned before reaching it.
    const remaining = trimAcknowledgedInputs(snapshot, known.botPendingSubmissions);
    if (remaining !== known.botPendingSubmissions) {
      set((state) => ({
        tasks: state.tasks.map((item) =>
          item.id === taskId
            ? { ...item, botPendingSubmissions: remaining?.length ? remaining : undefined }
            : item),
      }));
    }
    return;
  }
  const sameHistory = Boolean(known?.durable && known.durable.historyId === snapshot.historyId);
  const sameEpoch = Boolean(snapshot.epoch !== undefined && known?.durable?.epoch === snapshot.epoch);
  const priorRows = new Map(sameHistory && known?.durable ? known.durable.messages.map(message => [message.id, message]) : []);
  const priorMessages = new Map(known?.durable && !sameHistory ? [] : known?.messages.map(message => [message.id, message]));
  const messages: ChatMessage[] = snapshot.messages.map((message) => {
    const previous = priorMessages.get(message.id);
    const priorRow = priorRows.get(message.id);
    if (
      previous &&
      priorRow !== undefined &&
      (priorRow === message ||
        (sameEpoch && message.projectionVersion !== undefined && priorRow.projectionVersion === message.projectionVersion) ||
        durableRowEqual(priorRow, message))
    ) {
      return previous;
    }
    return {
      ...durableMessageToChatMessage(message), executionId: previous?.executionId,
      interactions: previous?.interactions, artifactIds: previous?.artifactIds, changesCount: previous?.changesCount,
    };
  });
  if (!known?.durable || (sameHistory && known.durable.epoch === snapshot.epoch)) {
    const projectedIds = new Set(messages.map(message => message.id));
    for (const previous of known?.messages ?? []) {
      if (!previous.interactions?.length || projectedIds.has(previous.id)) continue;
      const next = messages.findIndex(message => message.createdAt > previous.createdAt);
      messages.splice(next < 0 ? messages.length : next, 0, { ...previous, streaming: false });
    }
  }
  // A stored read cannot prove a live writer: `readDurableReadOnlyHistory` drops
  // epoch/revision on purpose, so its `busy` flag only echoes the last persisted
  // state and can outlive the turn that wrote it. Trusting it re-marks a finished
  // reply as streaming, which is the ghost "正在准备回复…" under an answered turn.
  // A running host pushes an epoch-bearing snapshot during the same turn
  // (PiNodeHost.flushDurableSnapshot) and takes the flag back over.
  const durable = snapshot.epoch === undefined && snapshot.busy ? { ...snapshot, busy: false } : snapshot;
  const sameMessages = Boolean(
    known &&
    messages.length === known.messages.length &&
    messages.every((message, index) => message === known.messages[index]),
  );
  if (
    known?.durable &&
    sameMessages &&
    durableStateEqual(known.durable, durable) &&
    known.historyError === undefined &&
    known.status === durableTaskStatus(durable) &&
    advanceActivity(known.updatedAt, durable.activityAt) === known.updatedAt &&
    trimAcknowledgedInputs(snapshot, known.botPendingSubmissions) === known.botPendingSubmissions
  ) {
    return;
  }
  const finalMessages = sameMessages && known ? known.messages : messages;
  set((state) => {
    const prior = state.tasks.find((task) => task.id === taskId);
    const localInputs = prior?.botPendingSubmissions;
    const remaining = trimAcknowledgedInputs(snapshot, localInputs);
    const task: Task = {
      ...prior,
      id: taskId,
      welcomeMode: prior?.welcomeMode,
      durable,
      historyWindow: prior?.historyWindow?.historyId === snapshot.historyId ? prior.historyWindow : undefined,
      historyError: undefined,
      messages: finalMessages,
      botPendingSubmissions: remaining?.length ? remaining : undefined,
      title:
        prior?.title ??
        taskTitleFromFirstMessage(
          snapshot.messages.find((m) => m.role === "user")?.text ?? "新任务",
        ),
      // 任务时间只取主进程回填的权威活动时间（DB 单调投影），不再从消息时间自己推：
      // 占位行的 createdAt 不是事实，旧写法会让侧栏出现 epoch 0（“20774 天”）。
      updatedAt: advanceActivity(prior?.updatedAt, snapshot.activityAt),
      status: durableTaskStatus(durable),
    };
    return {
      tasks: prior
        ? state.tasks.map((item) => (item.id === task.id ? task : item))
        : [task, ...state.tasks],
    };
  });
  if (!known || (isGatewayConversation(taskId) && (!known.gatewaySidebarChannelId || !known.spaceId))) {
    hydrateTaskMetadataFromDb(storeContext, taskId);
  }
  get().reconcileTaskMessageArtifacts(taskId);
}
