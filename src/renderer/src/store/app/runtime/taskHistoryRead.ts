import { DOTS_TASK_ID } from "../../../../../shared/dots";
import { isGatewayConversation } from "../../../../../shared/gateway-task";
import type { ChatMessageDto, TaskHistoryDto } from "../../../../../shared/agent-ipc";
import type { AppContext } from "../context";
import { durableTaskStatus, type DurableBotHistory } from "../../../../../shared/durable-bot";
import type { ChatMessage, Task } from "../../../types";
import {
  durableMessageToChatMessage,
  historyMessageToChatMessage,
  insertChronologically,
  insertIntoJournalChronologically,
} from "../messages/historyMapper";
import { taskTitleFromFirstMessage } from "../messages/promptDisplay";
import { latestActivityTime } from "../../../../../../shared/src/activity-time";
import { hydrateTaskMetadataFromDb } from "./taskHydration";

/**
 * 正文读回是异步 IPC：期间要让 ChatView 知道「这个会话有历史、正在恢复」，
 * 否则空正文会被当成首页草稿，整页回落 Hero 再跳回对话。
 * 仅 UI 态（不落库），读回收尾时清除。
 */
export function publishTaskHistoryLoading(context: AppContext, taskId: string, loading: boolean): void {
  const current = context.get().tasks.find(task => task.id === taskId);
  if (!current || Boolean(current.historyLoading) === loading) return;
  context.set(state => ({
    tasks: state.tasks.map(task => task.id === taskId ? { ...task, historyLoading: loading } : task),
  }));
}

/** A later read of this task, or a newer writer, owns its projection. */
export async function readTaskHistory(
  context: AppContext, taskId: string, accept?: (history: TaskHistoryDto) => void,
): Promise<"durable" | "other" | "superseded"> {
  const { taskHistoryReads, deletedTaskRuntimeTombstones } = context.runtime;
  const current = () => context.get().tasks.find(task => task.id === taskId)?.durable;
  const initial = current();
  const emptyTranscript = (context.get().tasks.find(task => task.id === taskId)?.messages.length ?? 0) === 0;
  const request = Symbol();
  taskHistoryReads.set(taskId, request);
  if (emptyTranscript) publishTaskHistoryLoading(context, taskId, true);
  const ownsRead = () => taskHistoryReads.get(taskId) === request && !deletedTaskRuntimeTombstones.has(taskId);
  try {
    const history = await context.getApi()?.agent?.loadTaskHistory?.(taskId);
    if (!ownsRead()) return "superseded";
    const latest = current();
    const read = history?.durable;
    if (latest !== initial && (read?.epoch === undefined || latest?.epoch !== read.epoch))
      return "superseded";
    if (read?.epoch !== undefined && latest?.epoch === read.epoch && latest.revision > read.revision)
      return "superseded";
    if (read) projectDurableHistory(context, taskId, read);
    // Durable 投影只含 journal 里的回合；ACP 轮次单独存在 external_agent_runs，
    // 必须把合并历史里的 ACP 消息补回来，否则切任务后 ACP 对话整段消失。
    if (history) mergeExternalAgentHistoryMessages(context, taskId, history.messages);
    if (history) accept?.(history);
    return read ? "durable" : "other";
  } catch (error) {
    if (!ownsRead() || current() !== initial) return "superseded";
    throw error;
  } finally {
    if (taskHistoryReads.get(taskId) === request) {
      taskHistoryReads.delete(taskId);
      if (emptyTranscript) publishTaskHistoryLoading(context, taskId, false);
    }
  }
}

/** ACP 会话消息：assistant 带 externalAgent，user 带 externalAgentUser。 */
export function isExternalAgentMessage(
  message: Pick<ChatMessage, "externalAgent" | "externalAgentUser">,
): boolean {
  return Boolean(message.externalAgent || message.externalAgentUser);
}

/**
 * 把 ACP 历史里缺失的消息补进任务。ACP 轮次不写 Durable journal，
 * 合并历史（native + external_agent_runs）是切任务/冷启后找回它们的唯一来源。
 * 只补带 ACP 归属的消息，Durable 投影出来的回合不动。
 */
export function mergeExternalAgentHistoryMessages(
  context: AppContext,
  taskId: string,
  incoming: readonly ChatMessageDto[],
): void {
  if (taskId === DOTS_TASK_ID) return;
  const task = context.get().tasks.find((item) => item.id === taskId);
  if (!task) return;
  const known = new Set(task.messages.map((message) => message.id));
  const missing = incoming
    .filter((message) => !known.has(message.id))
    .filter((message) => Boolean(message.externalAgent || message.externalAgentUser))
    .map((message) => historyMessageToChatMessage(message));
  if (!missing.length) return;
  context.set((state) => ({
    tasks: state.tasks.map((item) => {
      if (item.id !== taskId) return item;
      const nextMessages = [...item.messages];
      for (const message of missing) insertChronologically(nextMessages, message);
      return { ...item, messages: nextMessages };
    }),
  }));
}

export function projectDurableHistory(storeContext: AppContext, taskId: string, snapshot: DurableBotHistory): void {
  const { get, set } = storeContext;
  if (storeContext.runtime.deletedTaskRuntimeTombstones.has(taskId)) return;
  const known = get().tasks.find((task) => task.id === taskId);
  if (snapshot.epoch !== undefined && storeContext.runtime.retiredDurableEpochs.get(taskId)?.has(snapshot.epoch)) return;
  if (known?.durable?.epoch !== undefined && known.durable.epoch !== snapshot.epoch) {
    const retired = storeContext.runtime.retiredDurableEpochs.get(taskId) ?? new Set<string>();
    retired.add(known.durable.epoch);
    storeContext.runtime.retiredDurableEpochs.set(taskId, retired);
  }
  if (
    snapshot.epoch !== undefined && known?.durable?.epoch === snapshot.epoch &&
    known.durable.revision >= snapshot.revision
  )
    return;
  const priorRows = new Map(snapshot.epoch !== undefined && known?.durable?.epoch === snapshot.epoch ? known.durable.messages.map(message => [message.id, message]) : []);
  const priorMessages = new Map(known?.durable && known.durable.historyId !== snapshot.historyId ? [] : known?.messages.map(message => [message.id, message]));
  const messages: ChatMessage[] = snapshot.messages.map((message) => {
    const previous = priorMessages.get(message.id);
    if (previous && (priorRows.get(message.id) === message || (message.projectionVersion !== undefined && priorRows.get(message.id)?.projectionVersion === message.projectionVersion))) return previous;
    return {
      ...durableMessageToChatMessage(message), executionId: previous?.executionId,
      interactions: previous?.interactions, artifactIds: previous?.artifactIds, changesCount: previous?.changesCount,
    };
  });
  if (!known?.durable || (known.durable.historyId === snapshot.historyId && known.durable.epoch === snapshot.epoch)) {
    const projectedIds = new Set(messages.map(message => message.id));
    for (const previous of known?.messages ?? []) {
      if (!previous.interactions?.length || projectedIds.has(previous.id)) continue;
      insertChronologically(messages, { ...previous, streaming: false });
    }
  }
  // ACP 消息不属于 Durable journal：快照投影会整体替换 messages，
  // 这里把上一版里仍有效的 ACP 用户/助手消息按时间戳插回（含 streaming 状态），
  // 保持 Durable snapshot.messages 的 journal 顺序不被重排。
  if (taskId !== DOTS_TASK_ID) {
    for (const previous of known?.messages ?? []) {
      if (!isExternalAgentMessage(previous)) continue;
      if (messages.some((message) => message.id === previous.id)) continue;
      insertIntoJournalChronologically(messages, previous);
    }
  }
  set((state) => {
    const prior = state.tasks.find((task) => task.id === taskId);
    const localInputs = prior?.botPendingSubmissions;
    const acknowledged = localInputs?.length ? new Set([
      ...snapshot.messages.map(message => message.inputRequestId),
      ...snapshot.pendingInputs.map(input => input.inputRequestId),
    ]) : undefined;
    const remaining = acknowledged ? localInputs?.filter(input => !acknowledged.has(input.id)) : localInputs;
    const task: Task = {
      ...prior,
      id: taskId,
      welcomeMode: prior?.welcomeMode,
      durable: snapshot,
      historyWindow: prior?.historyWindow?.historyId === snapshot.historyId ? prior.historyWindow : undefined,
      historyError: undefined,
      messages,
      botPendingSubmissions: remaining?.length ? remaining : undefined,
      title:
        prior?.title ??
        taskTitleFromFirstMessage(
          snapshot.messages.find((m) => m.role === "user")?.text ?? "新任务",
        ),
      // 任务时间只取主进程回填的权威活动时间（DB 单调投影），不再从消息时间自己推；
      // 两者都缺失/非法时保持未知（0），不在这里造 now。
      updatedAt: latestActivityTime(prior?.updatedAt, snapshot.activityAt) ?? 0,
      status: durableTaskStatus(snapshot),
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
