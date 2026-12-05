import type Database from "better-sqlite3";
import { STARRED_EXCERPT_MAX, starredExcerpt, type StarredMessageDto } from "../../shared/starred-message";

/**
 * starred_messages 的唯一写入口。
 *
 * 表用 IF NOT EXISTS 自建（不动 AppDatabase 的 user_version），复合主键天然去重；
 * 收藏时间单独索引，Ctrl+K 与列表都按它倒序取最近几条。
 */
export class StarredMessageStore {
  constructor(private readonly connection: Database.Database) {
    connection.exec(`CREATE TABLE IF NOT EXISTS starred_messages(
      task_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      excerpt TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      PRIMARY KEY(task_id, message_id));
      CREATE INDEX IF NOT EXISTS idx_starred_messages_created ON starred_messages(created_at DESC)`);
  }

  list(limit = 200): StarredMessageDto[] {
    return (this.connection.prepare(
      "SELECT task_id,message_id,excerpt,created_at FROM starred_messages ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>)
      .map(row => ({ taskId: String(row.task_id), messageId: String(row.message_id),
        excerpt: String(row.excerpt ?? ""), createdAt: Number(row.created_at) }));
  }

  /** 已收藏就取消，未收藏就加一条；返回切换后的状态。 */
  toggle(input: { taskId: string; messageId: string; excerpt: string }): { starred: boolean } {
    if (this.remove(input)) return { starred: false };
    this.connection.prepare("INSERT INTO starred_messages(task_id,message_id,excerpt,created_at) VALUES(?,?,?,?)")
      .run(input.taskId, input.messageId, starredExcerpt(input.excerpt).slice(0, STARRED_EXCERPT_MAX), Date.now());
    return { starred: true };
  }

  remove(input: { taskId: string; messageId: string }): boolean {
    const result = this.connection.prepare("DELETE FROM starred_messages WHERE task_id=? AND message_id=?")
      .run(input.taskId, input.messageId);
    return result.changes > 0;
  }
}
