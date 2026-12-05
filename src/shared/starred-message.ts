/**
 * #17 消息星标收藏。
 *
 * 轻量表放在 SQLite（task_id + message_id 复合主键），列表按收藏时间倒序；
 * 渲染层只拿摘录与定位信息，正文仍从会话里读，避免同一段话存两份。
 */
export interface StarredMessageDto {
  taskId: string;
  messageId: string;
  /** 收藏时的正文摘录（最多 160 字），用于 Ctrl+K 搜索与列表展示。 */
  excerpt: string;
  createdAt: number;
}

export const StarredMessageIpc = {
  list: "starred-messages:list",
  toggle: "starred-messages:toggle",
  remove: "starred-messages:remove",
} as const;

export interface StarredMessageApi {
  list(): Promise<StarredMessageDto[]>;
  toggle(input: { taskId: string; messageId: string; excerpt: string }): Promise<{ starred: boolean }>;
  remove(input: { taskId: string; messageId: string }): Promise<{ starred: false }>;
}

export const STARRED_EXCERPT_MAX = 160;

/** 摘录规范化：折叠空白、截断、去掉首尾。 */
export function starredExcerpt(text: string): string {
  return text.replace(/\s+/gu, " ").trim().slice(0, STARRED_EXCERPT_MAX);
}
