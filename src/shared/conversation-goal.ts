export const CONVERSATION_GOAL_MAX_CRITERIA = 12;

export type ConversationGoalStatus = "active" | "paused" | "blocked" | "achieved" | "cancelled";
export type GoalCriterionStatus = "pending" | "met" | "not_met" | "waived";

export interface GoalCriterionDto {
  id: string;
  text: string;
  status: GoalCriterionStatus;
  evidence?: string;
}

/** Native observation accepted as Goal completion evidence. */
export interface GoalCompletionObservation {
  criterionId?: string;
  sourceRef: string;
  detail: string;
  kind: "tool_receipt" | "inspection" | "user_attestation";
  executionReceipt?: import("./native-execution-receipt").NativeExecutionReceipt;
  checkIdentity?: import("./conversation-goal-activity").PstackCheckIdentity;
  readVersion?: { target: string; outputHash: string };
}

export interface ConversationGoalSourceDto {
  taskId: string;
  conversationId: string;
  messageId: string;
  entryId?: string;
  inputRequestId?: string;
  role: "user" | "assistant";
  text: string;
}

export interface ConversationGoalDto {
  id: string;
  taskId: string;
  title: string;
  description?: string;
  status: ConversationGoalStatus;
  criteria: GoalCriterionDto[];
  progressSummary?: string;
  version: number;
  createdBy: "user" | "agent_explicit_request";
  createdAt: number;
  updatedAt: number;
  achievedAt?: number;
  closedAt?: number;
  sourceMessageId?: string;
  source?: ConversationGoalSourceDto;
  waitingReason?: string;
  closureConclusion?: import("./bot-work").WorkClosureConclusion;
}

export interface ConversationGoalEvidenceDto {
  ownerBotId: string;
  userId: string;
  intentRevision: number;
  inputSnapshotId?: string;
  executions: Array<Pick<import("./bot-work").WorkExecutionBindingDto, "bindingId" | "botId" | "taskId" | "conversationId" | "status" | "metrics">>;
  deliverables: Array<Pick<import("./bot-work").WorkDeliverableDto, "deliverableId" | "executionId" | "summary" | "status" | "artifactRefs">>;
  verification: Array<{ criterionId: string; evidence: import("./bot-work").WorkEvidenceDto[] }>;
  artifacts: Array<{ bindingId: string; path: string; sha256?: string }>;
  activity?: import("./conversation-goal-activity").GoalActivityDto;
  savedArtifacts?: GoalSavedArtifactDto[];
  schedules?: Array<Pick<import("./bot-work").WorkSubscriptionDto, "subscriptionId" | "source" | "nextWakeAt" | "lastCheckedAt" | "stoppedAt" | "stoppedReason">>;
}

export interface GoalSavedArtifactDto {
  id: string;
  path: string;
  digest: string;
  /** Per-path ordinal of the first registration of these immutable contents. */
  version: number;
  registeredAt: number;
  request: import("./saved-artifact").SavedArtifactRequest;
  verification?: { kind: "user"; verifiedAt: number };
}

export interface ConversationGoalCreateRequest {
  taskId: string;
  sourceMessage?: { messageId: string; entryId?: string; historyId?: string };
  title: string;
  description?: string;
  criteria?: Array<{ id?: string; text: string }>;
  createdBy?: ConversationGoalDto["createdBy"];
}

export interface ConversationGoalUpdateRequest {
  goalId: string;
  taskId?: string;
  title?: string;
  description?: string;
  progressSummary?: string;
  status?: ConversationGoalStatus;
  criteria?: Array<{ id?: string; text: string; status?: GoalCriterionStatus; evidence?: string }>;
  criterionUpdates?: Array<{ id: string; status?: GoalCriterionStatus; evidence?: string; text?: string }>;
}
