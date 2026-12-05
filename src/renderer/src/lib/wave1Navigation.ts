/**
 * Dots 收件箱 → 原对话的跳转目标（零打扰能力之一，Wave 1-A 保留部分）。
 */
import { DOTS_TASK_ID } from "../../../shared/dots";
import type { DotsTodoDto } from "../../../shared/todo-domain";

export type TodoJumpTarget =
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
export function resolveTodoJumpTarget(todo: Pick<DotsTodoDto, "messageId" | "taskId">): TodoJumpTarget {
  if (todo.messageId) return { kind: "message", messageId: todo.messageId };
  if (todo.taskId && todo.taskId !== DOTS_TASK_ID) return { kind: "task", taskId: todo.taskId };
  return { kind: "missing" };
}
