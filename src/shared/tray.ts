/**
 * 系统托盘菜单 → 渲染进程的导航通道。
 *
 * 托盘菜单在主进程构建，点击条目只表达「打开哪个会话」；
 * 真正的 store 切换由渲染进程完成，主进程不复制任何界面状态。
 */
export const TrayIpc = {
  /** payload: 任务 id（会话 id） */
  openTask: "tray:open-task",
} as const;
