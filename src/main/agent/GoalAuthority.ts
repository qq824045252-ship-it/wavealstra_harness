import type {
  AmendWorkParams,
  AttestCriteriaParams,
  CancelWorkParams,
  CloseWorkParams,
  CreateWorkParams,
  PauseWorkParams,
  ResumeWorkParams,
  WorkActor,
  WorkAuthorizationDto,
  WorkBlockerDto,
  WorkControlResult,
  WorkDeliverableDto,
  WorkDto,
  WorkEvidenceDto,
  WorkExecutionBindingDto,
  WorkSubscriptionDto,
} from "../../shared/bot-work";
import type { DotsGoalAcceptance } from "../dots/DotsGoalConclusion";
import type { ConversationGoalSourceDto, GoalCompletionObservation } from "../../shared/conversation-goal";

/** Local desktop entry envelope. It never creates branch/worktree implicitly. */
export const DESKTOP_USER_GRANTS: WorkAuthorizationDto = {
  allowedScopes: ["workspace:read", "workspace:write"],
  targetWhitelist: [],
  allowGitBranchOrWorktree: false,
  allowRedelegation: false,
};

/**
 * Narrow persistence surface needed by conversation Goals.
 *
 * The full Work orchestration lives in the retired `work/` module; this boundary
 * keeps Goal evidence/completion and the existing Dots delegation links alive
 * over the already-persisted `works` rows without restoring Work services.
 */
export interface GoalRepositoryPort {
  bindingForTask(taskId: string): WorkExecutionBindingDto | undefined;
  listConversationIds(workId: string): string[];
  findWorkByGoalSource(userId: string, source: ConversationGoalSourceDto): WorkDto | undefined;
  listEvidence(workId: string): WorkEvidenceDto[];
  listBindings(workId: string): WorkExecutionBindingDto[];
  listDeliverables(workId: string): WorkDeliverableDto[];
  listSubscriptions(workId: string, options?: { includeStopped?: boolean }): WorkSubscriptionDto[];
  getGoalSource(workId: string): ConversationGoalSourceDto | undefined;
  saveGoalSource(workId: string, source: ConversationGoalSourceDto): void;
  listOpenBlockers(workId: string): WorkBlockerDto[];
  getWorkByTaskForUser(workId: string, taskId: string, userId: string): WorkDto | undefined;
  listWorksByTaskForUser(taskId: string, userId: string): WorkDto[];
  linkConversation(workId: string, conversationId: string, channelType?: string, now?: number): void;
}

export interface GoalAuthority {
  readonly repo: GoalRepositoryPort;
  readonly artifacts: {
    goalArtifacts(workId: string, executionIds: ReadonlySet<string>): Array<{ bindingId: string; path: string; sha256?: string }>;
  };
  transaction<T>(fn: () => T): T;
  getWork(workId: string): WorkDto | undefined;
  listWorksByConversation(conversationId: string): WorkDto[];
  findLiveWorkForConversation(conversationId: string): WorkDto | undefined;
  createWork(actor: WorkActor, params: CreateWorkParams): WorkControlResult;
  amendWork(actor: WorkActor, params: AmendWorkParams): WorkControlResult;
  attestCriteria(actor: WorkActor, params: AttestCriteriaParams): WorkControlResult;
  closeWork(actor: WorkActor, params: CloseWorkParams, observations?: readonly GoalCompletionObservation[],
    dotsAcceptance?: DotsGoalAcceptance): WorkControlResult;
  cancelWork(actor: WorkActor, params: CancelWorkParams): WorkControlResult;
  pauseWork(actor: WorkActor, params: PauseWorkParams): WorkControlResult;
  resumeWork(actor: WorkActor, params: ResumeWorkParams): WorkControlResult;
}
