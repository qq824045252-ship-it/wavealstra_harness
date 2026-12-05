import { DOTS_TASK_ID } from "../../../../../shared/dots";
import type { AppContext } from "../context";
import type { AppState } from "../types";
import type { Task } from "../../../types";
import type { AppRuntimeState } from "./state";

/**
 * 历史正文常驻上限（LRU）：跨空间连续切任务时，`task.messages` / `task.durable`
 * 只增不减会把每个访问过的会话都钉在 V8 堆里，触发 Full GC 停顿。
 * 这里只保留最近使用的 N 个任务正文，其余任务正文与 durable 快照一并释放；
 * 被淘汰的任务再次切入时，`setActiveTask` 的既有路径（messages 为空）会走
 * `readTaskHistory` 从本地 SQLite / session 重新读回，因此淘汰不会丢数据。
 */
export const TASK_TRANSCRIPT_RESIDENT_LIMIT = 5;

/** 最近使用顺序（最旧在前，最新在后）；与 zustand state 分离，避免无谓重渲染。 */
export function recordTaskTranscriptUse(runtime: AppRuntimeState, taskId: string): void {
  const order = runtime.taskTranscriptOrder;
  const index = order.indexOf(taskId);
  if (index >= 0) order.splice(index, 1);
  order.push(taskId);
}

/** 正文是否还占着堆内存（messages / durable 快照 / 历史窗口任一存在）。 */
function holdsTranscript(task: Task): boolean {
  return task.messages.length > 0 || task.durable !== undefined || task.historyWindow !== undefined;
}

/**
 * 活跃任务 / Dots / 运行中 / 等待用户确认 / 正在重新生成 / 正在补历史的任务，
 * 正文一律不淘汰：这些任务下一秒就要渲染，淘汰只会立刻被读回来并丢掉滚动锚点。
 */
function isPinned(state: AppState, task: Task, runtime: AppRuntimeState): boolean {
  if (task.id === DOTS_TASK_ID) return true;
  if (task.status === "in_progress" || task.status === "planning") return true;
  if (task.messages.some((message) => message.streaming)) return true;
  if (
    task.messages.some((message) =>
      (message.interactions ?? []).some((interaction) => interaction.status === "pending"),
    )
  )
    return true;
  if (Object.values(state.pendingRegenerations).some((pending) => pending.taskId === task.id)) return true;
  if ((task.botPendingSubmissions?.length ?? 0) > 0) return true;
  if (runtime.taskHistoryReads.has(task.id)) return true;
  if (runtime.durableResyncs.has(task.id)) return true;
  return false;
}

/**
 * 释放超出常驻上限任务的正文，返回被淘汰的任务 id（调用方负责观测/测试）。
 * 只在切换任务时调用：一次 O(n) 遍历，不做定时轮询。
 */
export function evictIdleTaskTranscripts(storeContext: AppContext, activeTaskId: string): string[] {
  const { get, set, runtime } = storeContext;
  const state = get();
  const keep = new Set<string>([activeTaskId, DOTS_TASK_ID]);
  for (const task of state.tasks) if (isPinned(state, task, runtime)) keep.add(task.id);

  const recent = runtime.taskTranscriptOrder.filter((id) =>
    state.tasks.some((task) => task.id === id && holdsTranscript(task)),
  );
  // 活跃任务本身占一个常驻名额：上限语义是「同时最多 N 个任务带正文」，不是「N + 活跃」。
  let resident = 1;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const id = recent[index]!;
    if (keep.has(id)) continue;
    if (resident >= TASK_TRANSCRIPT_RESIDENT_LIMIT) break;
    keep.add(id);
    resident += 1;
  }

  const evicted = state.tasks.filter((task) => holdsTranscript(task) && !keep.has(task.id)).map((task) => task.id);
  if (evicted.length === 0) return [];
  const dropped = new Set(evicted);
  set({
    tasks: state.tasks.map((task) =>
      dropped.has(task.id)
        ? { ...task, messages: [], durable: undefined, historyWindow: undefined, botPendingSubmissions: undefined }
        : task,
    ),
  });
  for (const id of evicted) {
    const index = runtime.taskTranscriptOrder.indexOf(id);
    if (index >= 0) runtime.taskTranscriptOrder.splice(index, 1);
  }
  return evicted;
}
