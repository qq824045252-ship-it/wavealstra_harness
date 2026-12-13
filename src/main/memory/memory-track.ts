import { DOTS_TASK_ID } from "../../shared/dots";
import { isGatewayConversation } from "../../shared/gateway-task";
import type { MemoryService } from "./MemoryService";

const ASSISTANT_TRACK_SCOPES = new Set(["work", "bot", "team", "conversation"]);

/**
 * Which conversations own the writable assistant memory track.
 *
 * SAG2 把普通项目任务切到"文件优先"（AGENTS.md / CONTEXT.md + 只读全局偏好），
 * 但 Bot 对话、Work 执行和渠道会话仍是助理自己的记忆轨道：它们的项目事实没有
 * 一个可信的工作区文件可写，关掉写入等于直接丢记忆。Dots 单独由 dotsMemoryMode 管。
 */
export function isAssistantMemoryTrack(memory: MemoryService, taskId: string | undefined | null): boolean {
  if (!taskId) return false;
  // Dots and bound channel conversations read the assistant's own memory through
  // GatewayDotsBindings, not through a project workspace.
  if (taskId === DOTS_TASK_ID || isGatewayConversation(taskId)) return true;
  try {
    return memory.resolveScopeChain({ taskId }).some(scope => ASSISTANT_TRACK_SCOPES.has(scope.scopeType));
  } catch {
    return false;
  }
}
