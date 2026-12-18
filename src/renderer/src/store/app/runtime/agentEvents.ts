import { mapTaskRowToTask } from "../tasks/taskMapper";
import { historyMessageToChatMessage } from "../messages/historyMapper";
import type { ExternalAgentUiEvent } from "../../../../../shared/external-agent";
import type { RuntimeBinding } from "./binding";
import type { AgentDeltaBuffer } from "./deltaBuffer";
import { ingestSpeechAudio, stopSpeechPlayback } from "../../../lib/speechStreams";

export function bindAgentEvents(
  binding: RuntimeBinding,
  deltas: AgentDeltaBuffer,
  hydrateExternalHistory: (taskId: string) => void,
): void {
  const {
    context: { get, set },
    api,
    isActive,
    addCleanup,
  } = binding;

  addCleanup(api.speech?.onAudio(event => { if (isActive()) ingestSpeechAudio(event); }));
  addCleanup(stopSpeechPlayback);



  addCleanup(
    api.agent.onEvent((patch) => {
      if (!isActive()) return;
      if (patch.type === "text_delta" || patch.type === "thinking_delta") {
        deltas.push(patch);
        return;
      }
      // Tool and terminal events must follow every previously accepted text delta.
      deltas.flush();
      get().applyAgentPatch(patch);
    }),
  );

  // 主进程可能在后台新建专家（Dots 本轮 create_expert）。拿到信号就刷列表，
  // 「设置 → 专家」与 Composer 专家菜单无需重开窗口、无需手动刷新。
  addCleanup(api.agent.onExpertsChanged(() => {
    if (!isActive()) return;
    void get().refreshExperts();
  }));

  const discovering = new Map<string, ExternalAgentUiEvent[]>();
  const applyExternalEvent = (event: ExternalAgentUiEvent): void => {
      if (!isActive()) return;
      // A turn from another device may need its missing assistant message restored first.
      const currentTask = get().tasks.find((task) => task.id === event.taskId);
      if (!currentTask) {
        const queued = discovering.get(event.taskId);
        if (queued) { queued.push(event); return; }
        const events = [event]; discovering.set(event.taskId, events);
        void (async () => {
          try {
            const rows = await api.db.listTasks();
            if (!isActive()) return;
            const row = rows.find(item => item.id === event.taskId);
            if (!row) return;
            const history = await api.agent.loadTaskHistory(event.taskId);
            if (!isActive()) return;
            const state = get();
            const mapped = mapTaskRowToTask(row, { enabledModelIds: new Set((state.models ?? []).map(model => model.id)),
              defaultModelId: state.activeModelId, permissionModeDefault: state.permissionMode });
            mapped.messages = (history?.messages ?? []).map(historyMessageToChatMessage);
            set(current => current.tasks.some(task => task.id === event.taskId) ? {} : { tasks: [mapped, ...current.tasks] });
            // History already contains preceding text deltas. Pending approval/tool events
            // must still replay because ACP history intentionally omits pending approvals.
            for (const pending of events) {
              const cursor = history?.messages.find(message => message.id === pending.assistantMessageId)?.externalAgent?.outputCursor ?? -1;
              if ((pending.patch.type === "text_delta" || pending.patch.type === "thinking_delta") && pending.outputCursor <= cursor) continue;
              applyExternalEvent(pending);
            }
          } catch { /* Keep runtime events retryable; the next event may rediscover the row. */ }
          finally { discovering.delete(event.taskId); }
        })();
        return;
      }
      if (
        currentTask &&
        !currentTask.messages.some(
          (message) => message.id === event.assistantMessageId,
        )
      ) {
        hydrateExternalHistory(event.taskId);
      }
      // ACP has its own channel; preserve provenance before using the shared UI reducer.
      set((state) => ({
        tasks: state.tasks.map((task) =>
          task.id !== event.taskId
            ? task
            : {
                ...task,
                messages: task.messages.map((message) =>
                  message.id !== event.assistantMessageId
                    ? message
                    : {
                        ...message,
                        externalAgent: {
                          id: event.agentId,
                          name: event.agentName,
                          protocol: event.protocol,
                          runId: event.runId,
                          continuationMode: event.continuationMode,
                          sessionReady:
                            Boolean(event.sessionId) ||
                            message.externalAgent?.sessionReady,
                          resumeSupported: event.resumeSupported,
                          recoveryState: event.recoveryState,
                          verificationStatus: event.verificationStatus,
                          outputCursor: event.outputCursor,
                          usage: event.usage,
                          contextUsedTokens: event.contextUsedTokens,
                          contextWindowTokens: event.contextWindowTokens,
                          stopReason: event.stopReason,
                          autoContinueCount: event.autoContinueCount,
                          errorKind: event.errorKind,
                          errorDiagnostic: event.errorDiagnostic,
                        },
                        artifactIds: event.artifactRefs.length
                          ? [
                              ...new Set([
                                ...(message.artifactIds ?? []),
                                ...event.artifactRefs,
                              ]),
                            ]
                          : message.artifactIds,
                      },
                ),
              },
        ),
      }));
      const patch = event.patch;
      if (patch.type === "text_delta" || patch.type === "thinking_delta") {
        deltas.push(patch);
        return;
      }
      deltas.flush();
      get().applyAgentPatch(patch);
  };
  addCleanup(api.externalAgent?.onEvent?.(applyExternalEvent));
}
