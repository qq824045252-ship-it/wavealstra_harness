import type { RuntimeBinding } from "./binding";
import { mapTaskRowToTask } from "../tasks/taskMapper";

/**
 * 托盘菜单导航：主进程只知道任务 id，界面状态仍由 store 单点维护。
 *
 * 点击「最近任务」里的某条会话时，任务行可能尚未 hydrate（刚重启，或主进程刚
 * 建的后台任务还没广播到 store）。此时先按 id 从 DB 补一行再切，避免打开空对话。
 */
export function bindTrayEvents(binding: RuntimeBinding): void {
  const {
    context: { get, set },
    api,
    isActive,
    addCleanup,
  } = binding;

  const activate = (taskId: string): void => {
    get().setActiveTask(taskId, undefined, { revealInSidebar: true });
  };
  const openTask = (taskId: string): void => {
    if (!isActive() || !taskId) return;
    if (get().tasks.some((task) => task.id === taskId)) {
      activate(taskId);
      return;
    }
    void (async () => {
      const rows = await Promise.resolve(api.db?.listTasks?.()).catch(() => undefined);
      const row = rows?.find((candidate) => candidate.id === taskId);
      if (!row || !isActive()) return;
      const current = get();
      if (!current.tasks.some((task) => task.id === taskId)) {
        set({
          tasks: [
            ...current.tasks,
            mapTaskRowToTask(row, {
              enabledModelIds: new Set(
                current.models
                  .filter((model) => model.enabled !== false)
                  .map((model) => model.id),
              ),
              defaultModelId: current.defaultModelId,
              permissionModeDefault: current.permissionMode,
            }),
          ],
        });
      }
      if (isActive()) activate(taskId);
    })().catch((error) => {
      console.warn("[Tray] 打开会话失败", error);
    });
  };

  addCleanup(api.tray?.onOpenTask(openTask));
  addCleanup(
    api.tray?.onNewTask(() => {
      if (!isActive()) return;
      get().newTask();
    }),
  );
  addCleanup(
    api.tray?.onOpenTaskBoard(() => {
      if (!isActive()) return;
      get().setPage("task-board");
    }),
  );
}
