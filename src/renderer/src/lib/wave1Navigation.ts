/**
 * Wave 1-A 的纯逻辑：收件箱跳转目标 + 侧边栏「需要你看一眼」与 7 天切分。
 *
 * 放在 lib 里是为了能对着真实入参做单测：组件只负责渲染与调用。
 */
import { DOTS_TASK_ID } from "../../../shared/dots";
import type { DotsTodoDto } from "../../../shared/todo-domain";
import type { Task } from "@/types";

export type TodoTarget =
  | { kind: "message"; messageId: string }
  | { kind: "task"; taskId: string }
  | { kind: "missing" };

/**
 * 收件箱条目点击后的去向。
 *
 * - 来自 Dots 主动推送（有 messageId）→ 切回 Dots 并用通知锚点定位那条消息；
 * - 来自普通任务 → 直接切到该任务；
 * - 原任务就是 Dots 本身、或两个 id 都没有 → 视为「已归档或无关联消息」。
 */
export function resolveTodoTarget(todo: Pick<DotsTodoDto, "messageId" | "taskId">): TodoTarget {
  if (todo.messageId) return { kind: "message", messageId: todo.messageId };
  if (todo.taskId && todo.taskId !== DOTS_TASK_ID) return { kind: "task", taskId: todo.taskId };
  return { kind: "missing" };
}

export const OLD_TASK_DAYS = 7;
export const ATTENTION_LIMIT = 4;

/** 侧边栏动态置顶：正在跑、等你确认的任务；空集合时调用方不渲染整块。 */
export function attentionTasks(
  tasks: readonly Task[],
  activeTaskId: string | null,
  isRunning: (task: Task) => boolean,
  pendingAction: (task: Task) => unknown,
): Task[] {
  return tasks.filter((task) => task.id !== activeTaskId && !task.archived
    && (isRunning(task) || pendingAction(task) !== null)).slice(0, ATTENTION_LIMIT);
}

/** 超过 N 天没更新的任务；活跃任务始终留在主列表里。 */
export function oldTasks(tasks: readonly Task[], activeTaskId: string | null, now: number, days = OLD_TASK_DAYS): Task[] {
  const cutoff = now - days * 86_400_000;
  return tasks.filter((task) => !task.archived && task.id !== activeTaskId && task.updatedAt < cutoff);
}
