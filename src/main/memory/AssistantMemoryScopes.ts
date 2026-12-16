import type { AppDatabase } from "../db/AppDatabase";
import { hasGatewayDotsMemory } from "../gateway/GatewayDotsBindings";
import { DOTS_TASK_ID } from "../../shared/dots";
import { isGatewayConversation } from "../../shared/gateway-task";
import type { MemoryScopeType, MemorySearchRequest } from "../../shared/memory-kernel";

/**
 * Durable assistant ownership graph for surviving scopes only:
 * DOTS_TASK_ID / gateway task / task / project / workspace / global.
 *
 * Historical Bot/Work/team/conversation scopes remain readable from old rows but
 * are never synthesized again.
 */
export function resolveAssistantScopeChain(db: AppDatabase, request: MemorySearchRequest): Array<{ scopeType: MemoryScopeType; scopeId?: string; distance: number }> {
  if (request.taskId && isGatewayConversation(request.taskId)) {
    return !request.scopeTypes?.length || request.scopeTypes.includes("task")
      ? [{ scopeType: "task", scopeId: request.taskId, distance: 0 },
        ...(hasGatewayDotsMemory(db.connection, request.taskId) ? [{ scopeType: "task" as const, scopeId: DOTS_TASK_ID, distance: 1 }] : [])] : [];
  }
  const task = request.taskId ? db.getTask(request.taskId) : undefined;
  const projectId = task ? task.projectId ?? undefined : request.taskId ? undefined : request.projectId;
  const workspaceId = task ? task.spaceId ?? undefined : request.taskId ? undefined : request.workspaceId;
  const out: Array<{ scopeType: MemoryScopeType; scopeId?: string; distance: number }> = [];
  if (task) out.push({ scopeType: "task", scopeId: task.id, distance: 0 });
  if (projectId) out.push({ scopeType: "project", scopeId: projectId, distance: 1 });
  if (workspaceId) {
    out.push({ scopeType: "workspace", scopeId: workspaceId, distance: 2 });
    if (request.includeInherited !== false) db.getSpaceAncestors(workspaceId).forEach((space, index) => {
      if (!space.effectiveArchived) out.push({ scopeType: "workspace", scopeId: space.id, distance: 3 + index });
    });
  }
  out.push({ scopeType: "global", distance: 10 });
  const allowed = request.scopeTypes?.length ? new Set(request.scopeTypes) : null;
  const seen = new Set<string>();
  return out.filter(scope => {
    if (allowed && !allowed.has(scope.scopeType)) return false;
    const key = `${scope.scopeType}:${scope.scopeId ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}
