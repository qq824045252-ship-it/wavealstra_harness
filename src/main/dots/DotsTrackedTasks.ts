import type Database from "better-sqlite3";

/**
 * 用户明确交给 Dots 追踪的普通任务。
 *
 * 「所有任务」只收 Dots 自己的委派和这里登记过的任务：用户没交给 Dots 的会话
 * （自己随手建、随手聊的那种）不进来，避免把一个普通任务列表冒充成 Dots 的追踪清单。
 */
export class DotsTrackedTasks {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS dots_tracked_tasks(
      task_id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL,
      FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE)`);
  }

  ids(): string[] {
    if (!this.db.open) return [];
    return this.db.prepare("SELECT task_id FROM dots_tracked_tasks ORDER BY created_at DESC").pluck().all() as string[];
  }

  has(taskId: string): boolean {
    if (!this.db.open) return false;
    return Boolean(this.db.prepare("SELECT 1 FROM dots_tracked_tasks WHERE task_id=?").get(taskId));
  }

  track(taskId: string, at = Date.now()): void {
    if (!this.db.open) return;
    this.db.prepare("INSERT OR IGNORE INTO dots_tracked_tasks(task_id,created_at) VALUES(?,?)").run(taskId, at);
  }

  untrack(taskId: string): void {
    if (!this.db.open) return;
    this.db.prepare("DELETE FROM dots_tracked_tasks WHERE task_id=?").run(taskId);
  }
}
