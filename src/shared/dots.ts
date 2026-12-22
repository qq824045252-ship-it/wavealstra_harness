import type { SpaceDto, TaskDto } from "./agent-ipc";
import type { AssemblySegmentDto } from "./mode-profile";

export function dotsLocalSpacePath(space: SpaceDto, parent: (id: string) => SpaceDto | undefined): string[] | undefined {
  const names: string[] = [];
  const seen = new Set<string>();
  let current: SpaceDto | undefined = space;
  while (current) {
    if (seen.has(current.id) || current.id.startsWith("sp-gw-") || /^bot-(space-|team-space-|workspace-group-)/.test(current.id)) return;
    seen.add(current.id);
    names.unshift(current.name);
    if (!current.parentId) return names;
    current = parent(current.parentId);
  }
}

export { DOTS_TASK_ID, DOTS_NO_CHANGE, isDotsAutomaticInput } from "../../shared/src/dots-conversation";
export const DotsIpc = { open: "dots:open", list: "dots:list", activity: "dots:activity",
  newConversation: "dots:newConversation",
  taskDelivery: "dots:taskDelivery", getPromptSegments: "dots:getPromptSegments", changed: "dots:changed",
  trackedTasks: "dots:trackedTasks", setTaskTracked: "dots:setTaskTracked",
  clearCompleted: "dots:clearCompleted",
  dismissActivity: "dots:dismissActivity",
  report: "dots:report", reportChanged: "dots:reportChanged" } as const;

export interface DotsDependencyWait {
  operationId: string;
  title: string;
  deadlineAt: number;
}

export const dotsCapabilityKinds = ["tool", "skill", "connector", "expert", "mode", "preset", "mcp"] as const;
export type DotsCapabilityRequirement = {
  kind: typeof dotsCapabilityKinds[number];
  id: string;
  /** Exact visible MCP tool, when the assignment needs more than the server. */
  tool?: string;
};

export interface DotsSpaceSummary {
  id: string;
  name: string;
  parentId: string | null;
  breadcrumb: string;
  effectivePath: string | null;
  bindingKind: "own" | "inherited" | "unbound";
  inheritedFromSpaceId?: string;
}

export interface DotsDelegation {
  id: string;
  taskId: string;
  title: string;
  sourceMessageId: string;
  /** Resolved execution directory snapshotted when this delegation was linked. */
  resolvedCwd?: string;
  /** The desktop journal handles the result as a conversation follow-up. */
  proactiveReply?: boolean;
  activity?: {
    lastActivityAt: number;
    lastProgressAt?: number;
    lastReportAt?: number;
    tool: string;
    phase: "start" | "finish";
  };
  status: "pending" | "running" | "blocked" | "completed" | "failed" | "superseded";
  interactionId?: string;
  dependencyWait?: DotsDependencyWait;
  text: string;
  artifacts: { id: string; name: string; saved?: import("./saved-artifact").SavedArtifactRequest; version?: number }[];
  createdAt: number;
  updatedAt: number;
}

export interface DotsReplyOrigin {
  conversationId: number;
  entryId: number;
}

/** A worker result belongs to the Dots input that commissioned it. */
export interface DotsAssistantReply {
  deliveryKey: string;
  operationId: string;
  taskId: string;
  sourceMessageId: string;
  /** 用户主动交给 Dots 追踪的普通任务（无 Dots 对话发起源消息）。 */
  tracked?: true;
  origin?: DotsReplyOrigin;
  retryApproval?: true;
  title: string;
  kind: "conclusion" | "question" | "progress";
  presentation?: "report";
  text: string;
  citations?: import("./chat-reply-content").ReplyCitation[];
  artifacts: DotsDelegation["artifacts"];
}

export type DotsTaskDelivery = Pick<DotsAssistantReply, "deliveryKey" | "operationId" | "artifacts">;
export type DotsLiveReport = Pick<DotsAssistantReply, "deliveryKey" | "operationId" | "taskId" | "sourceMessageId"
  | "title" | "text" | "origin" | "kind">;
export type DotsWorkerObservation = { id: string; generationId: number; text: string; preview: string };
export type DotsTaskOutput = { text: string; active: boolean };

type DotsActivityTask = {
  id: string;
  taskId: string;
  title: string;
  space: string;
  summary: string;
  presentation?: { phase: "details" | "summary"; text: string } | ({ phase: "streaming" } & DotsTaskOutput);
  updatedAt: number;
};

export type DotsActivityItem = DotsActivityTask & (
  | { state: "waiting"; target: { taskId: string; messageId: string; interactionId?: string } }
  | { state: "dependency"; dependencyWait: DotsDependencyWait }
  | { state: "delivered"; deliveryKey: string; fileCount: number }
  | { state: "running"; phase: "queued" | "working" | "following"; lastActivityAt?: number }
  | { state: "paused" | "stopped" | "failed" | "blocked" | "undelivered" | "superseded" }
  /** 我自己发布、并交给 Dots 追踪的任务：它们没有委派回执，只反映任务本身的进度。 */
  | { state: "completed" | "planned" }
);

export type DotsActivityCounts = { active: number; completed: number; other: number };

/** 已交付与已完成都是用户眼里的「做完」；已暂停、等回复、等依赖仍算在办。 */
const dotsActivityCompletedStates: ReadonlySet<DotsActivityItem["state"]> = new Set(["delivered", "completed"]);
const dotsActivityActiveStates: ReadonlySet<DotsActivityItem["state"]> =
  new Set(["running", "waiting", "dependency", "planned", "paused", "blocked", "undelivered"]);
const dotsActivityDismissibleStates: ReadonlySet<DotsActivityItem["state"]> =
  new Set(["delivered", "completed", "failed", "stopped", "superseded", "running", "waiting", "dependency", "planned", "paused", "blocked", "undelivered"]);

/**
 * 「所有任务」表头的进度角标。
 *
 * 失败、已停止、已改向既不是进行中也不是已完成，单独计数，
 * 免得把「进行中」写成「还没结束的一切」，让失败的任务看起来还在跑。
 */
export function dotsActivityCounts(items: readonly Pick<DotsActivityItem, "state">[]): DotsActivityCounts {
  const counts: DotsActivityCounts = { active: 0, completed: 0, other: 0 };
  for (const item of items) {
    if (dotsActivityCompletedStates.has(item.state)) counts.completed += 1;
    else if (dotsActivityActiveStates.has(item.state)) counts.active += 1;
    else counts.other += 1;
  }
  return counts;
}

/** 能清理/收起的条目：任意状态都可以（只写「看过」标记，不删任务；有新活动会重新出现）。 */
export function dotsActivityDismissible(state: DotsActivityItem["state"]): boolean {
  return dotsActivityDismissibleStates.has(state);
}

export interface DotsApi {
  open(): Promise<TaskDto>;
  newConversation(): Promise<void>;
  list(sourceIds?: string[]): Promise<DotsDelegation[]>;
  activity(): Promise<DotsActivityItem[]>;
  /** 收起「所有任务」里已交付/已完成的条目；任务与交付本体不删除，返回清空条数。 */
  clearCompleted(): Promise<number>;
  /** 单独收起一个已有最终结果的条目（已交付/已完成/失败/已停止/已改向），返回是否收起。 */
  dismissActivity(id: string): Promise<boolean>;
  /** 用户明确交给 Dots 追踪的普通任务。 */
  trackedTasks(): Promise<string[]>;
  setTaskTracked(taskId: string, tracked: boolean): Promise<boolean>;
  taskDelivery(taskId: string): Promise<DotsTaskDelivery | undefined>;
  getPromptSegments(): Promise<AssemblySegmentDto[]>;
  onChanged(listener: () => void): () => void;
  report(): Promise<DotsLiveReport | null>;
  onReport(listener: (report: DotsLiveReport | null) => void): () => void;
}
