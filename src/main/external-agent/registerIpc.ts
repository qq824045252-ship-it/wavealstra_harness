/**
 * 外部 Agent（ACP Runtime）的 IPC 注册。
 *
 * 单独成文件不是为了好看：`registerIpc()` 是 `src/main/index.ts` 里的模块私有函数，
 * import 它就等于启动 Electron 主进程，于是这 9 个 channel 只能在真机上验。
 * 抽到这里以后，测试拿一个 fake `ipcMain` 就能断言「每个 channel 都真的挂了 handler」，
 * 而不是靠 grep 源码里有没有那个字符串 —— 这正是 `5178b71` 删掉它们却没人发现的缺口。
 *
 * Runtime 用 `getRuntime()` 延迟取：`registerIpc()` 在 3402 行调用，而 Runtime 在 2981 行才建，
 * 注册时刻拿不到实例是正常的，handler 被调用时才需要它。
 */
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import {
  ExternalAgentIpc,
  type ExternalAgentId,
  type ExternalAgentPromptRequest,
  type ExternalAgentResolvePermissionRequest,
  type ExternalAgentSetConfigOptionRequest,
} from "../../shared/external-agent";
import type { ExternalAgentRuntime } from "./ExternalAgentRuntime";

export interface ExternalAgentIpcDeps {
  /** 只要 `handle`；测试用 fake 即可，不需要真的 Electron。 */
  ipcMain: Pick<IpcMain, "handle">;
  getRuntime: () => ExternalAgentRuntime | undefined;
  settings: {
    getAppSettings(): {
      disabledExternalAgentIds?: string[];
      externalAgentConfigSelections?: Record<string, Record<string, string | boolean>>;
    };
    updateAppSettings(partial: {
      disabledExternalAgentIds?: string[];
      externalAgentConfigSelections?: Record<string, Record<string, string | boolean>>;
    }): Promise<unknown>;
  };
  /** P2：把「加入聊天」selectionRefs 解析并追加到本轮消息尾部（不污染 displayText）。 */
  appendSelectionContexts?: (
    text: string,
    selections: NonNullable<ExternalAgentPromptRequest["selections"]>,
  ) => Promise<string>;
}

const RUNTIME_MISSING = "External Agent Runtime 未初始化";

/** 注册全部 9 个外部 Agent channel（`ExternalAgentIpc.event` 是推送方向，不在这里）。 */
export function registerExternalAgentIpc(deps: ExternalAgentIpcDeps): void {
  const { ipcMain, getRuntime, settings } = deps;

  ipcMain.handle(ExternalAgentIpc.listAgents, (_e: IpcMainInvokeEvent, refresh?: boolean) =>
    getRuntime()?.listAgents(refresh === true) ?? [],
  );

  ipcMain.handle(ExternalAgentIpc.setEnabled, async (_e: IpcMainInvokeEvent, agentId: ExternalAgentId, enabled: boolean) => {
    const runtime = getRuntime();
    if (!runtime) return [];
    const current = settings.getAppSettings().disabledExternalAgentIds ?? [];
    const next = enabled === false
      ? [...new Set([...current, agentId])]
      : current.filter((id) => id !== agentId);
    await settings.updateAppSettings({ disabledExternalAgentIds: next });
    return runtime.listAgents();
  });

  ipcMain.handle(ExternalAgentIpc.setConfigOption, async (_e: IpcMainInvokeEvent, req: ExternalAgentSetConfigOptionRequest) => {
    const runtime = getRuntime();
    if (!runtime) return [];
    const agentId = req?.agentId;
    const configId = typeof req?.configId === "string" ? req.configId.trim() : "";
    if (!agentId || !configId) return runtime.listAgents();
    const all: Record<string, Record<string, string | boolean>> = { ...(settings.getAppSettings().externalAgentConfigSelections ?? {}) };
    const per: Record<string, string | boolean> = { ...(all[agentId] ?? {}) };
    const value = req?.value;
    if (value === undefined || value === null || value === "") delete per[configId];
    else if (typeof value === "string" || typeof value === "boolean") per[configId] = value;
    if (Object.keys(per).length) all[agentId] = per;
    else delete all[agentId];
    await settings.updateAppSettings({ externalAgentConfigSelections: all });
    return runtime.listAgents();
  });

  ipcMain.handle(ExternalAgentIpc.test, (_e: IpcMainInvokeEvent, agentId: ExternalAgentId) => {
    const runtime = getRuntime();
    if (!runtime) throw new Error(RUNTIME_MISSING);
    return runtime.testAgent(agentId);
  });

  ipcMain.handle(ExternalAgentIpc.active, (_e: IpcMainInvokeEvent, taskId?: string) => getRuntime()?.active(taskId) ?? []);

  ipcMain.handle(ExternalAgentIpc.history, (_e: IpcMainInvokeEvent, taskId: string) =>
    getRuntime()?.history(taskId) ?? { messages: [], runs: [] },
  );

  ipcMain.handle(ExternalAgentIpc.prompt, async (_e: IpcMainInvokeEvent, req: ExternalAgentPromptRequest) => {
    const runtime = getRuntime();
    if (!runtime) throw new Error(RUNTIME_MISSING);
    // 旧实现在这里还调 prepareExternalCliMemory()，那个模块已随终端重构删除；不要复原。
    let effective = req;
    if (req.selections?.length && deps.appendSelectionContexts) {
      const text = await deps.appendSelectionContexts(req.text, req.selections);
      effective = { ...req, text, selections: undefined };
    }
    return runtime.prompt(effective);
  });

  ipcMain.handle(ExternalAgentIpc.cancel, (_e: IpcMainInvokeEvent, runId?: string, taskId?: string) => {
    const runtime = getRuntime();
    if (!runtime) return { ok: false, message: RUNTIME_MISSING };
    return runtime.cancel(runId, taskId);
  });

  ipcMain.handle(ExternalAgentIpc.resolvePermission, (_e: IpcMainInvokeEvent, req: ExternalAgentResolvePermissionRequest) => {
    const runtime = getRuntime();
    if (!runtime) return { ok: false, message: RUNTIME_MISSING };
    return runtime.resolvePermission(req);
  });
}

/** 除推送 channel 外，注册面必须覆盖的值；测试与调用方共用这一份清单。 */
export const EXTERNAL_AGENT_HANDLED_CHANNELS = Object.values(ExternalAgentIpc).filter((channel) => channel !== ExternalAgentIpc.event);
