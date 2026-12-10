/**
 * 系统托盘菜单 → 渲染进程的导航通道。
 *
 * 托盘菜单在主进程构建，点击条目只表达「打开哪个会话 / 开新会话 / 去任务列表」；
 * 真正的 store 切换由渲染进程完成，主进程不复制任何界面状态。
 */
export const TrayIpc = {
  /** payload: 任务 id（会话 id） */
  openTask: "tray:open-task",
  /** 无 payload：登记一个新的空白会话草稿 */
  newTask: "tray:new-task",
  /** 无 payload：打开任务列表页（菜单里的「更多 → 全部任务」） */
  openTaskBoard: "tray:open-task-board",
} as const;

export type TrayIpcChannel = (typeof TrayIpc)[keyof typeof TrayIpc];
