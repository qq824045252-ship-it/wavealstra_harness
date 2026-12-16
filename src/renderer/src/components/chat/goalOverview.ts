import type { ConversationGoalDto } from "@shared/conversation-goal";

export function goalWaitingSummary(goal: ConversationGoalDto): string | undefined {
  if (goal.closedAt != null || goal.status === "achieved" || goal.status === "cancelled") return undefined;
  return goal.waitingReason?.trim() || undefined;
}
