/**
 * P3 Worktree 并发规则：默认直连原 cwd；仅当 cwd 是 git 仓库且同目录已有另一个
 * 活跃写入任务（或 Dots 并发派多个改代码任务）时，才显式触发或提示创建 worktree。
 */
import { findGitRepositoryRoot, isGitRepositoryDirectory as isGitRepositoryDirectoryImpl } from "../task/GitRepository";

export { findGitRepositoryRoot };

export interface DotsWorktreeCandidate {
  taskId: string;
  cwd: string;
  active: boolean;
}

export interface DotsWorktreeDecision {
  useWorktree: boolean;
  reason: string;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function isGitRepositoryDirectory(cwd: string): boolean {
  return isGitRepositoryDirectoryImpl(cwd);
}

export function decideDotsWorktree(input: {
  taskId: string;
  cwd: string;
  isGitRepo: boolean;
  activeTasks: readonly DotsWorktreeCandidate[];
}): DotsWorktreeDecision {
  const target = normalizePath(input.cwd);
  const conflicts = input.activeTasks.filter(
    (task) => task.active && task.taskId !== input.taskId && normalizePath(task.cwd) === target,
  );
  if (!input.isGitRepo) return { useWorktree: false, reason: "非 git 目录：直连原 cwd" };
  if (!conflicts.length) return { useWorktree: false, reason: "同目录无其它活跃写入任务：直连原 cwd" };
  return {
    useWorktree: true,
    reason: `同一 git 仓库已有 ${conflicts.length} 个活跃写入任务：需要 worktree 隔离`,
  };
}
