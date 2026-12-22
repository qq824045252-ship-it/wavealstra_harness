import type { AppDatabase } from "../db/AppDatabase";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isPlainDirectory, prepareQQWorkspaceParent, qqTaskWorkspace, sameWorkspacePath, validatePlainTaskManifest } from "./QQTaskWorkspace";
import { randomUUID } from "node:crypto";
import { TaskExecutionWorkspace, assertPathInsideTask, isPathInsideOrEqual } from "./TaskExecutionWorkspace";
import { isGitRepositoryRoot } from "./GitRepository";
import { TaskWorkspaceBrancher } from "./TaskWorkspaceBrancher";
import { isTaskWorktreeId } from "../../shared/task-worktree";
import { resolveTaskWorktreeCwd } from "./TaskGitWorktree";
import { gatewayChannelSpaceId, isGatewayConversation } from "../../shared/gateway-task";
import { gatewayChannelDirectory } from "../gateway/gateway-task-space";

/** Workspace files and Durable's database are separate children of the same channel directory. */
export function gatewayTaskWorkspace(db: AppDatabase, taskId: string): TaskExecutionWorkspace {
  const task = db.getTask(taskId);
  const channel = task?.gatewaySidebarChannelId;
  if (!channel || task.spaceId !== gatewayChannelSpaceId(channel)) throw new Error("渠道任务缺少可信的空间归属");
  const root = gatewayChannelDirectory(db, channel, false);
  const workspace = new TaskExecutionWorkspace(root);
  const dir = workspace.resolveTaskExecutionWorkspaceDir(taskId);
  isPlainDirectory(dir); // Reject links, including dangling junctions.
  return workspace;
}

/** Resolve only directories issued by the host, including the former flat and nested QQ layouts. */
function ownedWorkspace(db: AppDatabase, ordinary: TaskExecutionWorkspace, id: string, cwd?: string): TaskExecutionWorkspace {
  if (cwd && sameWorkspacePath(cwd, ordinary.resolveTaskExecutionWorkspaceDir(id))) return ordinary;
  if (cwd && db.getTask(id)?.gatewaySidebarChannelId === "qq-default" && sameWorkspacePath(cwd, qqTaskWorkspace(ordinary, id))) {
    prepareQQWorkspaceParent(ordinary, false);
    return new TaskExecutionWorkspace(dirname(cwd));
  }
  const current = gatewayTaskWorkspace(db, id);
  if (cwd && !sameWorkspacePath(cwd, current.resolveTaskExecutionWorkspaceDir(id))) throw new Error("渠道任务的工作目录不属于该会话");
  return current;
}

export function currentTaskWorkspace(db: AppDatabase, ordinary: TaskExecutionWorkspace, id: string): TaskExecutionWorkspace {
  if (!isGatewayConversation(id) || !db.getTask(id)?.gatewaySidebarChannelId) return ordinary;
  return ownedWorkspace(db, ordinary, id, db.getTask(id)?.cwd);
}

export function validateGatewayTaskCwd(db: AppDatabase, ordinary: TaskExecutionWorkspace, id: string, cwd: string, from?: string): void {
  const workspace = ownedWorkspace(db, ordinary, id, cwd);
  if (from) ownedWorkspace(db, ordinary, id, from);
  if (!isPlainDirectory(workspace.getTaskExecutionWorkspacesRoot()) || !isPlainDirectory(cwd)) throw new Error("渠道任务工作目录缺失");
  validatePlainTaskManifest(cwd);
  workspace.readManifest(id);
}

export function ensureGatewayTaskCwd(db: AppDatabase, ordinary: TaskExecutionWorkspace, taskId: string): string {
  if (db.getTaskExecutionWorkspaceState(taskId)?.state === "trashed") throw new Error("请先恢复渠道任务");
  const workspace = gatewayTaskWorkspace(db, taskId);
  const previous = currentTaskWorkspace(db, ordinary, taskId);
  const old = previous.resolveTaskExecutionWorkspaceDir(taskId);
  const target = workspace.resolveTaskExecutionWorkspaceDir(taskId);
  if (isPlainDirectory(target)) {
    validatePlainTaskManifest(target);
    workspace.readManifest(taskId);
    return target;
  }
  if (!sameWorkspacePath(old, target) && existsSync(old)) {
    // Keep historical absolute file references valid when Durable switches to the channel directory.
    assertPathInsideTask(previous.getTaskExecutionWorkspacesRoot(), old);
    validateGatewayTaskCwd(db, ordinary, taskId, old);
    const brancher = new TaskWorkspaceBrancher(workspace);
    const request = randomUUID();
    try {
      const { pendingDir } = brancher.copySnapshotToPending(old, taskId, request);
      return brancher.commitPending(taskId, request, pendingDir);
    } finally { brancher.cleanupPending(taskId, request); }
  }
  return workspace.ensureTaskExecutionWorkspace(taskId);
}

/** Normalize a task's optional target subdirectory to a relative POSIX path. */
export function normalizeTaskTargetSubdir(value: string | null | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (isAbsolute(raw) || /^[a-zA-Z]:[\\/]/u.test(raw) || raw.startsWith("/") || raw.startsWith("\\"))
    throw new Error("targetSubdir 必须是空间内的相对路径");
  const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) return undefined;
  if (parts.some(part => part === "." || part === ".."))
    throw new Error("targetSubdir 不能包含 . 或 .. 路径段");
  return parts.join("/");
}

function containedDirectory(root: string, target: string): void {
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
    throw new Error(`目标子目录超出空间绑定目录：${target}`);
  if (!existsSync(target) || !statSync(target).isDirectory())
    throw new Error(`任务目标子目录不存在：${target}`);
  const canonicalRoot = realpathSync(root);
  const canonicalTarget = realpathSync(target);
  if (!isPathInsideOrEqual(canonicalRoot, canonicalTarget))
    throw new Error(`目标子目录通过链接逃逸出空间绑定目录：${target}`);
}

/** Existing user folders must be recovered explicitly; only unbound tasks create isolated folders. */
export function resolveTaskWorkspaceCwd(db: AppDatabase, workspace: TaskExecutionWorkspace, taskId: string): string {
  const task = db.getTask(taskId);
  if (isTaskWorktreeId(taskId)) {
    const worktree = resolveTaskWorktreeCwd(taskId);
    if (task?.cwd !== worktree) db.bindTaskExecutionWorkspaceCwd(taskId, worktree);
    return worktree;
  }
  if (isGatewayConversation(taskId)) {
    const cwd = ensureGatewayTaskCwd(db, workspace, taskId);
    if (task?.cwd !== cwd) db.bindTaskExecutionWorkspaceCwd(taskId, cwd);
    return cwd;
  }
  const spaceRoot = db.resolveWorkspaceExecutionPath(task?.spaceId ?? null, { requireExisting: true });
  let cwd: string;
  if (spaceRoot && task?.targetSubdir) {
    const subdir = normalizeTaskTargetSubdir(task.targetSubdir);
    if (!subdir) cwd = spaceRoot;
    else {
      const target = resolve(spaceRoot, subdir);
      containedDirectory(spaceRoot, target);
      // Git repositories keep the repository root as cwd so git/build commands work;
      // the persisted targetSubdir remains the write/audit boundary. Non-Git roots
      // physically lock both Pi and ACP to the requested subdirectory.
      cwd = isGitRepositoryRoot(spaceRoot) ? spaceRoot : target;
    }
  } else {
    cwd = spaceRoot ?? workspace.ensureTaskExecutionWorkspace(taskId);
  }
  if (task?.cwd !== cwd) db.bindTaskExecutionWorkspaceCwd(taskId, cwd);
  return cwd;
}
