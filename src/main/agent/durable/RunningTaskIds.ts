/**
 * 托盘「正在运行」的会话投影。
 *
 * 会话执行走 DurableBotService，不再经过 PromptExecutionCoordinator；
 * 这里只认运行时真在跑/排队的事实，不读 tasks.status（崩溃重启后会残留 in_progress）。
 */
export interface DurableRunningTaskInput {
  /** 已打开的运行时：running = 快照 busy/queued。 */
  live: Iterable<{ taskId: string; running: boolean }>;
  /** 运行时正在打开的任务 id。 */
  opening: Iterable<string>;
  /** 准入队列：running = 仍有未中止的准入请求。 */
  admissions: Iterable<{ taskId: string; running: boolean }>;
}

export function collectRunningTaskIds(input: DurableRunningTaskInput): string[] {
  const ids = new Set<string>();
  for (const entry of input.live) if (entry.running && entry.taskId) ids.add(entry.taskId);
  for (const taskId of input.opening) if (taskId) ids.add(taskId);
  for (const entry of input.admissions) if (entry.running && entry.taskId) ids.add(entry.taskId);
  return [...ids];
}
