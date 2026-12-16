import type {
  ConversationInteractionDto,
  ConversationInteractionMutationResult,
  ConversationInteractionRespondRequest,
} from "./conversation-interaction";

export const ConversationRuntimeIpc = {
  snapshot: "conversation-runtime:snapshot",
  respondInteraction: "conversation-runtime:respond-interaction",
  cancelInteraction: "conversation-runtime:cancel-interaction",
} as const;

export interface ConversationRuntimeSnapshotDto {
  taskId: string;
  interactions: ConversationInteractionDto[];
}

export interface ConversationInteractionCancelRequest {
  interactionId: string;
}

export interface ConversationRuntimeApi {
  snapshot(taskId: string): Promise<ConversationRuntimeSnapshotDto>;
  respondInteraction(request: ConversationInteractionRespondRequest): Promise<ConversationInteractionMutationResult>;
  cancelInteraction(request: ConversationInteractionCancelRequest): Promise<ConversationInteractionMutationResult>;
}
