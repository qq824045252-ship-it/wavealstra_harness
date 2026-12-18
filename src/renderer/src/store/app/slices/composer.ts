import type { ExternalAgentId } from "../../../../../shared/external-agent";
import { EMPTY_SELECTION } from "../../../../../shared/selection";
import type { SelectionState } from "../../../../../shared/selection";
import type { RefFileItem } from "../../../lib/refTaskArtifacts";
import type { RefTaskItem } from "../../../lib/taskReference";
import type { ChatSelection } from "../../../types";
import type { AppActions } from "../actions";
import type { AppContext } from "../context";

export interface ComposerState {
  selection: SelectionState;
  chatSelections: ChatSelection[];
  pendingRefFile: RefFileItem | null;
  pendingRefTask: RefTaskItem | null;
  pendingExternalAgentContinuation: {
    taskId: string;
    runId: string;
    agentId: ExternalAgentId;
    agentName: string;
  } | null;
  chatFocusTick: number;
  composerDraft: string | null;
  composerInsertion: string | null;
  composerInsertionsByTask: Record<string, string>;
}

export function createComposerState(): ComposerState {
  return {
    selection: { ...EMPTY_SELECTION },
    chatSelections: [],
    pendingRefFile: null,
    pendingRefTask: null,
    pendingExternalAgentContinuation: null,
    chatFocusTick: 0,
    composerDraft: null,
    composerInsertion: null,
    composerInsertionsByTask: {},
  };
}

export function createComposerActions(
  storeContext: AppContext,
): Pick<
  AppActions,
  | "clearChatSelection"
  | "clearPendingRefFile"
  | "clearPendingRefTask"
  | "clearPendingExternalAgentContinuation"
  | "clearComposerDraft"
  | "clearComposerInsertion"
> {
  const { get, set } = storeContext;
  return {
    clearChatSelection: (selection) => {
      if (!selection) {
        if (get().chatSelections.length) set({ chatSelections: [] });
        return;
      }
      set((s) => ({
        chatSelections: s.chatSelections.filter(
          (item) =>
            !(
              item.artifactId === selection.artifactId &&
              item.artifactVersion === selection.artifactVersion &&
              item.surfaceGeneration === selection.surfaceGeneration &&
              item.backendNodeId === selection.backendNodeId
            ),
        ),
      }));
    },

    clearPendingRefFile: () => {
      if (get().pendingRefFile) set({ pendingRefFile: null });
    },

    clearPendingRefTask: () => {
      if (get().pendingRefTask) set({ pendingRefTask: null });
    },

    clearPendingExternalAgentContinuation: () => {
      if (get().pendingExternalAgentContinuation)
        set({ pendingExternalAgentContinuation: null });
    },

    clearComposerDraft: () => {
      if (get().composerDraft != null) set({ composerDraft: null });
    },

    clearComposerInsertion: (taskId) => {
      if (!taskId) {
        if (get().composerInsertion != null) set({ composerInsertion: null });
        return;
      }
      set((state) => {
        const remaining = { ...state.composerInsertionsByTask };
        delete remaining[taskId];
        return { composerInsertionsByTask: remaining };
      });
    },
  };
}
