import type { AppDatabase } from "../db/AppDatabase";
import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { findGitRepositoryRoot } from "../task/GitRepository";

export type DotsRouteMetric =
  | "dots.route.direct_vs_delegate"
  | "dots.route.partial_answer_then_handoff"
  | "dots.workspace.guard_reject"
  | "dots.workspace.out_of_scope_write";

/** Lightweight diagnostic counter; never throws and never blocks the action. */
export function recordDotsMetric(db: AppDatabase, metric: DotsRouteMetric, label = ""): void {
  try {
    db.connection.prepare(`INSERT INTO dots_route_metrics(metric,label,count) VALUES(?,?,1)
      ON CONFLICT(metric,label) DO UPDATE SET count=count+1`).run(metric, label);
  } catch { /* diagnostics must not break the turn */ }
}

/**
 * For Git-repo tasks with a targetSubdir, count changed files that fall outside the
 * declared write scope. The repo root remains cwd for git/build compatibility, so this
 * is the audit trail for out-of-scope writes.
 */
export function recordDotsOutOfScopeWrites(db: AppDatabase, taskId: string, taskRoot: string, changedPaths: readonly string[]): number {
  try {
    const task = db.getTask(taskId);
    if (!task?.targetSubdir) return 0;
    if (!findGitRepositoryRoot(taskRoot)) return 0;
    // targetSubdir is relative to the bound space root (taskRoot), not necessarily the repo root:
    // a space may be bound to a repository subdirectory such as /repo/packages/app.
    const root = realpathSync(taskRoot);
    const target = resolve(root, task.targetSubdir);
    let outside = 0;
    for (const filePath of changedPaths) {
      let canonical: string;
      try { canonical = realpathSync(filePath); } catch { canonical = resolve(filePath); }
      const relRoot = relative(root, canonical);
      if (relRoot === ".." || relRoot.startsWith(".." + sep)) continue;
      const relTarget = relative(target, canonical);
      if (relTarget === ".." || relTarget.startsWith(".." + sep)) outside += 1;
    }
    if (outside > 0) recordDotsMetric(db, "dots.workspace.out_of_scope_write", "git-subdir");
    return outside;
  } catch { return 0; }
}
