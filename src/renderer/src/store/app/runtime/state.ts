import type { RenderHydration } from "../../../lib/renderHydration";

/** Mutable resources belong to one store instance, never a React effect. */
export interface AppRuntimeState {
  activeRuntimeDispose?: () => void;
  pendingPinTaskIds: Set<string>;
  pendingMoveSpaceIds: Set<string>;
  pendingMoveTaskIds: Set<string>;
  deletedTaskRuntimeTombstones: Set<string>;
  pendingTaskMetadataHydrations: Set<string>;
  externalHistoryHydrations: Map<string, number>;
  externalHistoryHydrationRequests: Map<string, { isActive(): boolean }>;
  retiredDurableEpochs: Map<string, Set<string>>;
  taskHistoryReads: Map<string, symbol>;
  /** LRU order of tasks whose transcript is resident (oldest first, newest last). */
  taskTranscriptOrder: string[];
  durableResyncs: Map<string, {
    buffered: import("../../../../../shared/durable-bot").DurableBotDelta[];
    overflow: boolean;
  }>;
  moveChain: Promise<void>;
  idCounter: number;
  renderHydration: RenderHydration | null;
}

export function createAppRuntimeState(): AppRuntimeState {
  return {
    pendingPinTaskIds: new Set(),
    pendingMoveSpaceIds: new Set(),
    pendingMoveTaskIds: new Set(),
    deletedTaskRuntimeTombstones: new Set(),
    pendingTaskMetadataHydrations: new Set(),
    externalHistoryHydrations: new Map(),
    externalHistoryHydrationRequests: new Map(),
    retiredDurableEpochs: new Map(),
    taskHistoryReads: new Map(),
    taskTranscriptOrder: [],
    durableResyncs: new Map(),
    moveChain: Promise.resolve(),
    idCounter: 0,
    renderHydration: null,
  };
}
