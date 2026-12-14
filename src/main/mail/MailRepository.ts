import type Database from "better-sqlite3";
import {
  classifyMailLocally,
  mailGroupViewId,
  parseMailView,
  type MailAccount,
  type MailAccountInput,
  type MailAccountStatus,
  type MailAddress,
  type MailAiCategory,
  type MailCounts,
  type MailFlagAction,
  type MailFolder,
  type MailFolderKind,
  type MailGroup,
  type MailGroupInput,
  type MailListQuery,
  type MailListResult,
  type MailMessageSummary,
} from "../../shared/mail-domain";

/** 主进程内部使用的账号记录；与对外 DTO 同形，`username` 不含密码。 */
export type MailAccountRecord = MailAccount;

export interface MailFolderWrite {
  path: string;
  name: string;
  kind: MailFolderKind;
  unread?: number;
  total?: number;
  uidValidity?: string | null;
}

/** 同步适配器交给仓储的一封邮件（正文另行按需缓存）。 */
export interface MailMessageWrite {
  uid: string;
  folderPath: string;
  folderKind: MailFolderKind;
  uidValidity?: string | null;
  messageId?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  subject: string;
  fromName: string;
  fromAddress: string;
  to?: MailAddress[];
  cc?: MailAddress[];
  snippet: string;
  receivedAt: number;
  sizeBytes?: number;
  hasAttachments?: boolean;
  attachmentCount?: number;
  isRead?: boolean;
  isStarred?: boolean;
  aiCategory?: MailAiCategory | null;
  aiSummary?: string | null;
}

export interface MailMessageRow {
  id: string;
  accountId: string;
  folderPath: string;
  folderKind: MailFolderKind;
  uid: string;
  subject: string;
  fromName: string;
  fromAddress: string;
  to: MailAddress[];
  cc: MailAddress[];
  snippet: string;
  bodyPath: string | null;
  bodyCached: boolean;
  bodyTruncated: boolean;
  hasAttachments: boolean;
  isRead: boolean;
  isStarred: boolean;
  isArchived: boolean;
  messageId: string | null;
  inReplyTo: string | null;
  receivedAt: number;
  sizeBytes: number;
  aiCategory: MailAiCategory | null;
  aiSummary: string | null;
  dotsTaskId: string | null;
}

/** 「未回音」扫描用的邮件头部：地址解析后只留判据要用的字段。 */
export interface MailWaitingRow {
  id: string;
  accountId: string;
  folderKind: MailFolderKind;
  subject: string;
  snippet: string;
  fromAddress: string;
  /** To 里的邮箱地址（不含显示名）。 */
  to: string[];
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  receivedAt: number;
  unread: boolean;
}

interface WaitingSqlRow {
  id: string;
  account_id: string;
  folder_kind: string;
  subject: string;
  snippet: string;
  from_address: string;
  to_json: string;
  message_id: string | null;
  in_reply_to: string | null;
  references_json: string;
  received_at: number;
  is_read: number;
}

function parseReferences(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

function toWaitingRow(row: WaitingSqlRow): MailWaitingRow {
  return {
    id: row.id,
    accountId: row.account_id,
    folderKind: row.folder_kind as MailFolderKind,
    subject: row.subject,
    snippet: row.snippet,
    fromAddress: row.from_address,
    to: parseAddresses(row.to_json).map(address => address.address).filter(Boolean),
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
    references: parseReferences(row.references_json),
    receivedAt: row.received_at,
    unread: row.is_read !== 1,
  };
}

const ALL_SCOPE = "m.folder_kind IN ('inbox','archive') AND m.is_archived = 0";

type SqlParam = string | number | null;

function parseAddresses(json: string): MailAddress[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): MailAddress[] => {
      if (!entry || typeof entry !== "object") return [];
      const address = typeof (entry as { address?: unknown }).address === "string" ? (entry as { address: string }).address : "";
      const name = typeof (entry as { name?: unknown }).name === "string" ? (entry as { name: string }).name : "";
      return address || name ? [{ name, address }] : [];
    });
  } catch {
    return [];
  }
}

function summarySelect(): string {
  return `SELECT m.id, m.account_id, m.folder_path, m.folder_kind, m.subject, m.from_name, m.from_address,
      m.snippet, m.received_at, m.is_read, m.is_starred, m.has_attachments,
      m.ai_category, m.ai_summary, m.dots_task_id,
      a.label AS account_label, a.group_id AS account_group_id, g.name AS group_name
    FROM mail_messages m
    JOIN mail_accounts a ON a.id = m.account_id
    LEFT JOIN mail_groups g ON g.id = a.group_id`;
}

interface SummaryRow {
  id: string;
  account_id: string;
  folder_path: string;
  folder_kind: string;
  subject: string;
  from_name: string;
  from_address: string;
  snippet: string;
  received_at: number;
  is_read: number;
  is_starred: number;
  has_attachments: number;
  ai_category: string | null;
  ai_summary: string | null;
  dots_task_id: string | null;
  account_label: string;
  account_group_id: string | null;
  group_name: string | null;
}

function toSummary(row: SummaryRow): MailMessageSummary {
  return {
    id: row.id,
    accountId: row.account_id,
    accountLabel: row.account_label,
    groupId: row.account_group_id,
    groupName: row.group_name,
    folderPath: row.folder_path,
    folderKind: row.folder_kind as MailFolderKind,
    subject: row.subject,
    fromName: row.from_name,
    fromAddress: row.from_address,
    snippet: row.snippet,
    receivedAt: row.received_at,
    unread: row.is_read !== 1,
    starred: row.is_starred === 1,
    hasAttachments: row.has_attachments === 1,
    aiCategory: (row.ai_category as MailAiCategory | null) ?? null,
    aiSummary: row.ai_summary,
    dotsTaskId: row.dots_task_id,
  };
}

/** 邮箱本地索引仓储：全量 / 分组聚合、未读统计、FTS5 检索全部走本地 SQLite。 */
export class MailRepository {
  private ftsReady: boolean | null = null;

  constructor(private readonly db: Database.Database) {}

  // ---------------------------------------------------------------- 分组

  listGroups(): MailGroup[] {
    const rows = this.db.prepare(`SELECT * FROM mail_groups ORDER BY position, created_at`).all() as Array<{
      id: string; name: string; color: string | null; position: number; muted: number; created_at: number; updated_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      color: row.color,
      position: row.position,
      muted: row.muted === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  createGroup(input: MailGroupInput): MailGroup {
    const now = Date.now();
    const id = `mailgrp-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const position = input.position ?? this.nextGroupPosition();
    this.db.prepare(`INSERT INTO mail_groups (id, name, color, position, muted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, input.name.trim(), input.color ?? null, position, input.muted ? 1 : 0, now, now);
    return this.groupOrThrow(id);
  }

  updateGroup(id: string, input: MailGroupInput): MailGroup {
    const current = this.groupOrThrow(id);
    const now = Date.now();
    this.db.prepare(`UPDATE mail_groups SET name = ?, color = ?, position = ?, muted = ?, updated_at = ? WHERE id = ?`)
      .run(input.name.trim() || current.name, input.color ?? current.color, input.position ?? current.position, (input.muted ?? current.muted) ? 1 : 0, now, id);
    return this.groupOrThrow(id);
  }

  /** 删分组：组内账号回退为「未分组」，邮件一条不删。 */
  deleteGroup(id: string): void {
    const run = this.db.transaction((groupId: string) => {
      this.db.prepare("UPDATE mail_accounts SET group_id = NULL, updated_at = ? WHERE group_id = ?").run(Date.now(), groupId);
      this.db.prepare("DELETE FROM mail_groups WHERE id = ?").run(groupId);
    });
    run(id);
  }

  private nextGroupPosition(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM mail_groups").get() as { next: number };
    return row.next;
  }

  private groupOrThrow(id: string): MailGroup {
    const group = this.listGroups().find((item) => item.id === id);
    if (!group) throw new Error("分组不存在。");
    return group;
  }

  // ---------------------------------------------------------------- 账号

  listAccounts(): MailAccountRecord[] {
    const rows = this.db.prepare(`SELECT a.*, g.name AS group_name,
        (SELECT COUNT(1) FROM mail_messages m WHERE m.account_id = a.id AND m.is_read = 0
          AND m.folder_kind IN ('inbox','archive') AND m.is_archived = 0) AS unread
      FROM mail_accounts a LEFT JOIN mail_groups g ON g.id = a.group_id
      ORDER BY a.created_at`).all() as Array<AccountRow>;
    return rows.map(toAccount);
  }

  getAccount(id: string): MailAccountRecord | undefined {
    return this.listAccounts().find((account) => account.id === id);
  }

  createAccount(input: MailAccountInput): MailAccountRecord {
    const now = Date.now();
    const id = `mailacct-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const protocol = input.protocol;
    this.db.prepare(`INSERT INTO mail_accounts (
        id, group_id, email, label, provider_key, provider_label, protocol,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure, smtp_require_tls,
        username, color, oauth_client_id, oauth_client_secret, oauth_tenant_id, oauth_proxy_url,
        allow_dots_read, sync_enabled, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?)`).run(
      id,
      input.groupId,
      input.email.trim().toLowerCase(),
      (input.label || input.email).trim(),
      input.providerKey ?? "custom",
      input.providerLabel ?? "自定义邮箱",
      protocol,
      input.imap?.host ?? null,
      input.imap?.port ?? null,
      input.imap ? (input.imap.secure ? 1 : 0) : 1,
      input.smtp?.host ?? null,
      input.smtp?.port ?? null,
      input.smtp ? (input.smtp.secure ? 1 : 0) : 1,
      input.smtp?.requireTls ? 1 : 0,
      input.username ?? input.email.trim().toLowerCase(),
      input.color ?? null,
      input.oauth?.clientId ?? null,
      input.oauth?.clientSecret ?? null,
      input.oauth?.tenantId ?? null,
      input.oauth?.proxyUrl ?? null,
      input.allowDotsRead ? 1 : 0,
      input.syncEnabled === false ? 0 : 1,
      now,
      now,
    );
    return this.accountOrThrow(id);
  }

  updateAccount(id: string, input: MailAccountInput): MailAccountRecord {
    const current = this.accountOrThrow(id);
    this.db.prepare(`UPDATE mail_accounts SET
        group_id = ?, email = ?, label = ?, provider_key = ?, provider_label = ?, protocol = ?,
        imap_host = ?, imap_port = ?, imap_secure = ?, smtp_host = ?, smtp_port = ?, smtp_secure = ?, smtp_require_tls = ?,
        username = ?, color = ?, oauth_client_id = ?, oauth_client_secret = ?, oauth_tenant_id = ?, oauth_proxy_url = ?,
        allow_dots_read = ?, sync_enabled = ?, updated_at = ?
      WHERE id = ?`).run(
      input.groupId,
      input.email.trim().toLowerCase(),
      (input.label || input.email).trim(),
      input.providerKey ?? current.providerKey,
      input.providerLabel ?? current.providerLabel,
      input.protocol,
      input.imap?.host ?? current.imap?.host ?? null,
      input.imap?.port ?? current.imap?.port ?? null,
      (input.imap?.secure ?? current.imap?.secure ?? true) ? 1 : 0,
      input.smtp?.host ?? current.smtp?.host ?? null,
      input.smtp?.port ?? current.smtp?.port ?? null,
      (input.smtp?.secure ?? current.smtp?.secure ?? true) ? 1 : 0,
      (input.smtp?.requireTls ?? current.smtp?.requireTls) ? 1 : 0,
      input.username ?? current.username ?? input.email.trim().toLowerCase(),
      input.color ?? current.color,
      input.oauth?.clientId ?? current.oauth?.clientId ?? null,
      input.oauth?.clientSecret ?? current.oauth?.clientSecret ?? null,
      input.oauth?.tenantId ?? current.oauth?.tenantId ?? null,
      input.oauth?.proxyUrl ?? current.oauth?.proxyUrl ?? null,
      (input.allowDotsRead ?? current.allowDotsRead) ? 1 : 0,
      (input.syncEnabled ?? current.syncEnabled) ? 1 : 0,
      Date.now(),
      id,
    );
    return this.accountOrThrow(id);
  }

  setAccountDotsRead(id: string, allow: boolean): void {
    this.db.prepare("UPDATE mail_accounts SET allow_dots_read = ?, updated_at = ? WHERE id = ?").run(allow ? 1 : 0, Date.now(), id);
  }

  setAccountStatus(id: string, status: MailAccountStatus, lastError: string | null, lastSyncAt?: number): void {
    this.db.prepare(`UPDATE mail_accounts SET status = ?, last_error = ?, last_sync_at = COALESCE(?, last_sync_at), updated_at = ? WHERE id = ?`)
      .run(status, lastError, lastSyncAt ?? null, Date.now(), id);
  }

  /**
   * 启动时把上次进程残留的 `syncing` 归位成 `idle`。
   * 进程在同步中被杀掉时状态会卡在 syncing，界面会永远显示「同步中」，
   * 看起来像「刷新没反应」，实际上没有任何连接在跑。
   */
  resetStaleSyncing(): void {
    this.db.prepare("UPDATE mail_accounts SET status = 'idle', updated_at = ? WHERE status = 'syncing'").run(Date.now());
  }

  deleteAccount(id: string): void {
    this.db.prepare("DELETE FROM mail_accounts WHERE id = ?").run(id);
  }

  /** Dots 常驻只用开了 `allowDotsRead` 且同步启用的账号，隐私邮箱不外泄。 */
  listDotsAccounts(): MailAccountRecord[] {
    // 静音分组同样不参与常驻：否则「静音」只是个样式开关。
    const mutedGroups = new Set(this.listGroups().filter((group) => group.muted).map((group) => group.id));
    return this.listAccounts().filter((account) =>
      account.allowDotsRead
      && account.syncEnabled
      && !(account.groupId && mutedGroups.has(account.groupId)));
  }

  private accountOrThrow(id: string): MailAccountRecord {
    const account = this.getAccount(id);
    if (!account) throw new Error("邮箱账号不存在。");
    return account;
  }

  // ---------------------------------------------------------------- 文件夹

  listFolders(accountId: string): MailFolder[] {
    const rows = this.db.prepare("SELECT * FROM mail_folders WHERE account_id = ? ORDER BY kind, path").all(accountId) as Array<{
      id: string; account_id: string; path: string; name: string; kind: string;
      unread: number; total: number; uid_validity: string | null; last_synced_at: number | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      path: row.path,
      name: row.name,
      kind: row.kind as MailFolderKind,
      unread: row.unread,
      total: row.total,
      uidValidity: row.uid_validity,
      lastSyncedAt: row.last_synced_at,
    }));
  }

  upsertFolders(accountId: string, folders: MailFolderWrite[]): void {
    const now = Date.now();
    const statement = this.db.prepare(`INSERT INTO mail_folders (id, account_id, path, name, kind, unread, total, uid_validity, last_synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, path) DO UPDATE SET
        name = excluded.name, kind = excluded.kind, unread = excluded.unread, total = excluded.total,
        uid_validity = COALESCE(excluded.uid_validity, mail_folders.uid_validity), last_synced_at = excluded.last_synced_at`);
    const run = this.db.transaction(() => {
      for (const folder of folders) {
        statement.run(
          `${accountId}:${folder.path}`,
          accountId,
          folder.path,
          folder.name,
          folder.kind,
          folder.unread ?? 0,
          folder.total ?? 0,
          folder.uidValidity ?? null,
          now,
        );
      }
    });
    run();
  }

  // ---------------------------------------------------------------- 邮件

  /** 增量入库；返回真正新增的封数（更新既有行不计入）。 */
  upsertMessages(accountId: string, messages: MailMessageWrite[]): number {
    if (!messages.length) return 0;
    const now = Date.now();
    const exists = this.db.prepare("SELECT 1 FROM mail_messages WHERE account_id = ? AND folder_path = ? AND uid = ?");
    const statement = this.db.prepare(`INSERT INTO mail_messages (
        id, account_id, folder_path, folder_kind, uid, uid_validity, message_id, in_reply_to, references_json,
        subject, from_name, from_address, to_json, cc_json, snippet,
        has_attachments, attachment_count, is_read, is_starred, received_at, size_bytes,
        ai_category, ai_summary, ai_classified_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, folder_path, uid) DO UPDATE SET
        folder_kind = excluded.folder_kind,
        message_id = COALESCE(excluded.message_id, mail_messages.message_id),
        in_reply_to = COALESCE(excluded.in_reply_to, mail_messages.in_reply_to),
        references_json = CASE WHEN excluded.references_json = '[]' THEN mail_messages.references_json ELSE excluded.references_json END,
        -- 只带标记的增量同步（如 IMAP 只拉 FLAGS）不会清空已缓存的信头。
        subject = CASE WHEN excluded.subject = '' THEN mail_messages.subject ELSE excluded.subject END,
        from_name = CASE WHEN excluded.from_name = '' THEN mail_messages.from_name ELSE excluded.from_name END,
        from_address = CASE WHEN excluded.from_address = '' THEN mail_messages.from_address ELSE excluded.from_address END,
        to_json = excluded.to_json,
        cc_json = excluded.cc_json,
        snippet = CASE WHEN excluded.snippet = '' THEN mail_messages.snippet ELSE excluded.snippet END,
        has_attachments = excluded.has_attachments,
        attachment_count = excluded.attachment_count,
        is_read = excluded.is_read,
        is_starred = excluded.is_starred,
        received_at = excluded.received_at,
        size_bytes = excluded.size_bytes,
        updated_at = excluded.updated_at`);
    let created = 0;
    const run = this.db.transaction(() => {
      for (const message of messages) {
        const known = exists.get(accountId, message.folderPath, message.uid) !== undefined;
        if (!known) created += 1;
        // 本地规则兜底归类：只在入库时算一次，之后命中缓存不再消耗任何模型额度。
        const hint = message.aiCategory
          ? { category: message.aiCategory, summary: message.aiSummary ?? "" }
          : classifyMailLocally({ subject: message.subject, snippet: message.snippet, hasAttachments: message.hasAttachments });
        statement.run(
          `msg-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
          accountId,
          message.folderPath,
          message.folderKind,
          message.uid,
          message.uidValidity ?? null,
          message.messageId ?? null,
          message.inReplyTo ?? null,
          JSON.stringify(message.references ?? []),
          message.subject,
          message.fromName,
          message.fromAddress,
          JSON.stringify(message.to ?? []),
          JSON.stringify(message.cc ?? []),
          message.snippet,
          message.hasAttachments ? 1 : 0,
          message.attachmentCount ?? 0,
          message.isRead ? 1 : 0,
          message.isStarred ? 1 : 0,
          message.receivedAt,
          message.sizeBytes ?? 0,
          hint.category,
          hint.summary,
          now,
          now,
          now,
        );
      }
    });
    run();
    return created;
  }

  getMessageRow(id: string): MailMessageRow | undefined {
    const row = this.db.prepare("SELECT * FROM mail_messages WHERE id = ?").get(id) as MessageRow | undefined;
    return row ? toMessageRow(row) : undefined;
  }

  /**
   * 两种 id 都认：本地行 id（`msg-…`）或邮件头里的 RFC Message-ID（`<…@gmail.com>`）。
   * 渲染层偶尔会把后者传进来，这里兜住，避免直接报「邮件不存在」。
   */
  resolveMessageId(value: string): string | undefined {
    const raw = value?.trim();
    if (!raw) return undefined;
    if (this.getMessageRow(raw)) return raw;
    const row = this.db.prepare("SELECT id FROM mail_messages WHERE message_id = ? ORDER BY received_at DESC LIMIT 1")
      .get(raw) as { id: string } | undefined;
    return row?.id;
  }

  /** 缓存正文落点：只记路径与截断标记，正文本身在磁盘上；顺手用正文首行补全摘要。 */
  setBodyCache(id: string, cache: { bodyPath: string; truncated: boolean; snippet?: string }): void {
    const snippet = cache.snippet?.trim() ?? "";
    this.db.prepare(`UPDATE mail_messages SET body_path = ?, body_cached = 1, body_truncated = ?,
        snippet = CASE WHEN ? = '' THEN snippet ELSE ? END, updated_at = ? WHERE id = ?`)
      .run(cache.bodyPath, cache.truncated ? 1 : 0, snippet, snippet, Date.now(), id);
  }

  // ---------------------------------------------------------------- 同步游标

  getSyncCursor(accountId: string): { kind: "imap-uid" | "gmail-history" | "graph-delta"; value: string | null } | undefined {
    const row = this.db.prepare("SELECT cursor_kind, cursor_value FROM mail_sync_state WHERE account_id = ?").get(accountId) as
      { cursor_kind: "imap-uid" | "gmail-history" | "graph-delta"; cursor_value: string | null } | undefined;
    return row ? { kind: row.cursor_kind, value: row.cursor_value } : undefined;
  }

  setSyncCursor(accountId: string, kind: "imap-uid" | "gmail-history" | "graph-delta", value: string | null): void {
    this.db.prepare(`INSERT INTO mail_sync_state (account_id, cursor_kind, cursor_value, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET cursor_kind = excluded.cursor_kind, cursor_value = excluded.cursor_value, updated_at = excluded.updated_at`)
      .run(accountId, kind, value, Date.now());
  }

  // ---------------------------------------------------------------- 标记补偿队列

  /** 同一条邮件的同一个动作只留一行：重复失败只刷新重试时间与错误。 */
  enqueueFlagRetry(messageId: string, action: MailFlagAction, error: string, nextAttemptAt: number): void {
    const now = Date.now();
    this.db.prepare(`INSERT INTO mail_flag_queue (message_id, action, attempts, next_attempt_at, last_error, created_at)
      VALUES (?, ?, 0, ?, ?, ?)
      ON CONFLICT(message_id, action) DO UPDATE SET
        next_attempt_at = excluded.next_attempt_at, last_error = excluded.last_error`)
      .run(messageId, action, nextAttemptAt, error, now);
  }

  dueFlagRetries(now: number, limit = 50): Array<{ id: number; message_id: string; action: MailFlagAction; attempts: number }> {
    const rows = this.db.prepare(`SELECT id, message_id, action, attempts FROM mail_flag_queue
      WHERE next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?`).all(now, limit) as Array<{
      id: number; message_id: string; action: MailFlagAction; attempts: number;
    }>;
    return rows;
  }

  dropFlagRetry(id: number): void {
    this.db.prepare("DELETE FROM mail_flag_queue WHERE id = ?").run(id);
  }

  bumpFlagRetry(id: number, attempts: number, error: string, nextAttemptAt: number): void {
    this.db.prepare("UPDATE mail_flag_queue SET attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?")
      .run(attempts, error, nextAttemptAt, id);
  }

  pendingFlagRetryCount(): number {
    return Number((this.db.prepare("SELECT COUNT(1) n FROM mail_flag_queue").get() as { n: number }).n);
  }

  setAiHint(id: string, category: MailAiCategory, summary: string): void {
    this.db.prepare("UPDATE mail_messages SET ai_category = ?, ai_summary = ?, ai_classified_at = ?, updated_at = ? WHERE id = ?")
      .run(category, summary, Date.now(), Date.now(), id);
  }

  setDotsTask(id: string, taskId: string | null): void {
    this.db.prepare("UPDATE mail_messages SET dots_task_id = ?, updated_at = ? WHERE id = ?").run(taskId, Date.now(), id);
  }

  setFlags(ids: string[], action: MailFlagAction): number {
    if (!ids.length) return 0;
    const assignments: Record<MailFlagAction, string> = {
      read: "is_read = 1",
      unread: "is_read = 0",
      star: "is_starred = 1",
      unstar: "is_starred = 0",
      archive: "is_archived = 1",
      unarchive: "is_archived = 0",
    };
    const statement = this.db.prepare(`UPDATE mail_messages SET ${assignments[action]}, updated_at = ? WHERE id = ?`);
    const now = Date.now();
    let changed = 0;
    const run = this.db.transaction(() => {
      for (const id of ids) changed += statement.run(now, id).changes;
    });
    run();
    return changed;
  }

  listMessages(query: MailListQuery): MailListResult {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);
    const where = this.buildWhere(query);
    const [rows, total] = [this.selectSummaries(where, limit, offset), this.countMessages(where)];
    return {
      messages: rows,
      total,
      hasMore: offset + rows.length < total,
      // 列表不再顺带重算三个维度的计数：快照接口已经给过，界面用 snapshot。
      ...(query.includeCounts === false ? {} : { counts: this.counts() }),
    };
  }

  /** 左栏聚合计数：全部 / 未读 / 星标 / 已发送，外加按分组、按账号的未读。 */
  counts(): MailCounts {
    // 一条 SQL 同时拿到全局桶、按账号和按分组的未读，不再为三个维度各扫一遍表。
    const rows = this.db.prepare(`SELECT m.account_id AS account_id,
        COALESCE(a.group_id, 'unassigned') AS group_key,
        SUM(CASE WHEN ${ALL_SCOPE} THEN 1 ELSE 0 END) AS all_count,
        SUM(CASE WHEN ${ALL_SCOPE} AND m.is_read = 0 THEN 1 ELSE 0 END) AS unread_count,
        SUM(CASE WHEN m.is_starred = 1 AND m.folder_kind NOT IN ('trash','junk') THEN 1 ELSE 0 END) AS starred_count,
        SUM(CASE WHEN m.folder_kind = 'sent' THEN 1 ELSE 0 END) AS sent_count
      FROM mail_messages m LEFT JOIN mail_accounts a ON a.id = m.account_id
      GROUP BY m.account_id, a.group_id`).all() as Array<{
      account_id: string; group_key: string;
      all_count: number | null; unread_count: number | null; starred_count: number | null; sent_count: number | null;
    }>;
    let all = 0;
    let unread = 0;
    let starred = 0;
    let sent = 0;
    const byAccount: Record<string, number> = {};
    const byGroup: Record<string, number> = {};
    for (const row of rows) {
      const rowUnread = row.unread_count ?? 0;
      all += row.all_count ?? 0;
      unread += rowUnread;
      starred += row.starred_count ?? 0;
      sent += row.sent_count ?? 0;
      if (rowUnread > 0) {
        byAccount[row.account_id] = rowUnread;
        byGroup[row.group_key] = (byGroup[row.group_key] ?? 0) + rowUnread;
      }
    }
    return {
      all,
      unread,
      starred,
      sent,
      byGroup,
      byAccount,
    };
  }

  /** 分组视角的未读数（侧栏展开分组时用）。 */
  unreadForGroup(groupId: string): number {
    return this.counts().byGroup[groupId] ?? 0;
  }

  /** 最近一批新邮件：启用的账号按收件时间倒序，供 Dots 常驻与首屏预热。 */
  recentMessages(accountIds: string[], limit = 20): MailMessageSummary[] {
    if (!accountIds.length) return [];
    const placeholders = accountIds.map(() => "?").join(",");
    const rows = this.db.prepare(`${summarySelect()}
      WHERE m.folder_kind = 'inbox' AND m.account_id IN (${placeholders})
      ORDER BY m.received_at DESC LIMIT ?`).all(...accountIds, limit) as SummaryRow[];
    return rows.map(toSummary);
  }

  /**
   * Dots「未回音」扫描的发件箱候选：比列表行多带 `To` 与线程头。
   *
   * 判据要回答「发给了谁、对方回没回」，列表行里这两样都没有；正文不进这里，只取头部。
   */
  sentForWaiting(accountIds: string[], since: number, limit = 300): MailWaitingRow[] {
    if (!accountIds.length) return [];
    const placeholders = accountIds.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT id, account_id, folder_kind, subject, snippet, from_address, to_json,
        message_id, in_reply_to, references_json, received_at, is_read
      FROM mail_messages
      WHERE account_id IN (${placeholders}) AND folder_kind = 'sent' AND received_at >= ?
      ORDER BY received_at DESC LIMIT ?`).all(...accountIds, since, limit) as WaitingSqlRow[];
    return rows.map(toWaitingRow);
  }

  /** 同账号收件箱（含归档/分类文件夹）里的候选回信；草稿、已发送、垃圾箱不算。 */
  inboxForWaiting(accountIds: string[], since: number, limit = 800): MailWaitingRow[] {
    if (!accountIds.length) return [];
    const placeholders = accountIds.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT id, account_id, folder_kind, subject, snippet, from_address, to_json,
        message_id, in_reply_to, references_json, received_at, is_read
      FROM mail_messages
      WHERE account_id IN (${placeholders}) AND folder_kind NOT IN ('sent','drafts','trash') AND received_at >= ?
      ORDER BY received_at DESC LIMIT ?`).all(...accountIds, since, limit) as WaitingSqlRow[];
    return rows.map(toWaitingRow);
  }

  /** IMAP 增量锚点：某账号某文件夹里已入库的最大 UID。 */
  highestUid(accountId: string, folderPath: string): number {
    const row = this.db.prepare(`SELECT MAX(CAST(uid AS INTEGER)) AS uid FROM mail_messages
      WHERE account_id = ? AND folder_path = ?`).get(accountId, folderPath) as { uid: number | null };
    return Number(row.uid ?? 0);
  }

  private buildWhere(query: MailListQuery): { clause: string; params: SqlParam[] } {
    const view = parseMailView(query.view);
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    switch (view.kind) {
      case "unread":
        clauses.push(ALL_SCOPE, "m.is_read = 0");
        break;
      case "starred":
        clauses.push("m.is_starred = 1", "m.folder_kind NOT IN ('trash','junk')");
        break;
      case "sent":
        clauses.push("m.folder_kind = 'sent'");
        break;
      case "group":
        clauses.push(ALL_SCOPE, "a.group_id = ?");
        params.push(view.groupId);
        break;
    default:
      clauses.push(ALL_SCOPE);
      break;
    }
    // 轻量双栏的 4 个页签叠加在「全部/分组/单账号」之上，不改 view 语义。
    if (query.filter === "unread") clauses.push("m.is_read = 0");
    else if (query.filter === "starred") clauses.push("m.is_starred = 1", "m.folder_kind NOT IN ('trash','junk')");
    else if (query.filter === "sent") clauses.push("m.folder_kind = 'sent'");
    if (query.accountIds?.length) {
      clauses.push(`m.account_id IN (${query.accountIds.map(() => "?").join(",")})`);
      params.push(...query.accountIds);
    }
    const search = query.search?.trim() ?? "";
    if (search) {
      if (this.hasFts() && search.length >= 3) {
        clauses.push("EXISTS (SELECT 1 FROM mail_messages_fts WHERE message_id = m.id AND mail_messages_fts MATCH ?)");
        params.push(`"${search.replace(/"/g, '""')}"`);
      } else {
        const like = `%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
        clauses.push(`(m.subject LIKE ? ESCAPE '\\' OR m.snippet LIKE ? ESCAPE '\\' OR m.from_name LIKE ? ESCAPE '\\' OR m.from_address LIKE ? ESCAPE '\\')`);
        params.push(like, like, like, like);
      }
    }
    return { clause: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
  }

  private selectSummaries(where: { clause: string; params: SqlParam[] }, limit: number, offset: number): MailMessageSummary[] {
    const rows = this.db.prepare(`${summarySelect()} ${where.clause} ORDER BY m.received_at DESC, m.id DESC LIMIT ? OFFSET ?`)
      .all(...where.params, limit, offset) as SummaryRow[];
    return rows.map(toSummary);
  }

  private countMessages(where: { clause: string; params: SqlParam[] }): number {
    const row = this.db.prepare(`SELECT COUNT(1) AS n FROM mail_messages m
      JOIN mail_accounts a ON a.id = m.account_id ${where.clause}`).get(...where.params) as { n: number };
    return row.n;
  }

  private hasFts(): boolean {
    if (this.ftsReady !== null) return this.ftsReady;
    const row = this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'mail_messages_fts'").get();
    this.ftsReady = row !== undefined;
    return this.ftsReady;
  }

  // ---------------------------------------------------------------- 附件

  replaceAttachments(messageId: string, attachments: Array<{
    filename: string;
    mimeType: string;
    sizeBytes: number;
    contentId?: string | null;
    partId?: string | null;
    cachedPath?: string | null;
  }>): void {
    const now = Date.now();
    const insert = this.db.prepare(`INSERT INTO mail_attachments (id, message_id, filename, mime_type, size_bytes, content_id, part_id, cached_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM mail_attachments WHERE message_id = ?").run(messageId);
      for (const attachment of attachments) {
        insert.run(
          `att-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
          messageId,
          attachment.filename,
          attachment.mimeType,
          attachment.sizeBytes,
          attachment.contentId ?? null,
          attachment.partId ?? null,
          attachment.cachedPath ?? null,
        );
      }
    });
    run();
  }

  listAttachments(messageId: string): Array<{
    id: string; filename: string; mimeType: string; sizeBytes: number; contentId: string | null;
    partId: string | null; cachedPath: string | null;
  }> {
    const rows = this.db.prepare("SELECT * FROM mail_attachments WHERE message_id = ? ORDER BY filename").all(messageId) as Array<{
      id: string; filename: string; mime_type: string; size_bytes: number; content_id: string | null;
      part_id: string | null; cached_path: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      filename: row.filename,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      contentId: row.content_id,
      partId: row.part_id,
      cachedPath: row.cached_path,
    }));
  }

  /** 附件按需下载后回写本地路径；只更新这一条，不动其它附件。 */
  setAttachmentCached(attachmentId: string, cachedPath: string): void {
    this.db.prepare("UPDATE mail_attachments SET cached_path = ? WHERE id = ?").run(cachedPath, attachmentId);
  }
}

interface AccountRow {
  id: string;
  group_id: string | null;
  email: string;
  label: string;
  provider_key: string;
  provider_label: string;
  protocol: string;
  imap_host: string | null;
  imap_port: number | null;
  imap_secure: number;
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_secure: number;
  smtp_require_tls: number;
  username: string | null;
  color: string | null;
  oauth_client_id: string | null;
  oauth_client_secret: string | null;
  oauth_tenant_id: string | null;
  oauth_proxy_url: string | null;
  allow_dots_read: number;
  sync_enabled: number;
  status: string;
  last_sync_at: number | null;
  last_error: string | null;
  created_at: number;
  group_name: string | null;
  unread: number;
}

function toAccount(row: AccountRow): MailAccountRecord {
  const imap = row.imap_host && row.imap_port
    ? { host: row.imap_host, port: row.imap_port, secure: row.imap_secure === 1 }
    : null;
  const smtp = row.smtp_host && row.smtp_port
    ? { host: row.smtp_host, port: row.smtp_port, secure: row.smtp_secure === 1, requireTls: row.smtp_require_tls === 1 }
    : null;
  const oauth = row.oauth_client_id || row.oauth_client_secret || row.oauth_tenant_id || row.oauth_proxy_url
    ? {
      ...(row.oauth_client_id ? { clientId: row.oauth_client_id } : {}),
      ...(row.oauth_client_secret ? { clientSecret: row.oauth_client_secret } : {}),
      ...(row.oauth_tenant_id ? { tenantId: row.oauth_tenant_id } : {}),
      ...(row.oauth_proxy_url ? { proxyUrl: row.oauth_proxy_url } : {}),
    }
    : null;
  return {
    id: row.id,
    groupId: row.group_id,
    groupName: row.group_name,
    label: row.label,
    email: row.email,
    providerKey: row.provider_key,
    providerLabel: row.provider_label,
    protocol: row.protocol as MailAccount["protocol"],
    imap,
    smtp,
    oauth,
    color: row.color,
    allowDotsRead: row.allow_dots_read === 1,
    syncEnabled: row.sync_enabled === 1,
    status: row.status as MailAccountStatus,
    lastSyncAt: row.last_sync_at,
    lastError: row.last_error,
    unread: row.unread ?? 0,
    username: row.username,
    createdAt: row.created_at,
  };
}

interface MessageRow {
  id: string;
  account_id: string;
  folder_path: string;
  folder_kind: string;
  uid: string;
  subject: string;
  from_name: string;
  from_address: string;
  to_json: string;
  cc_json: string;
  snippet: string;
  body_path: string | null;
  body_cached: number;
  body_truncated: number;
  has_attachments: number;
  is_read: number;
  is_starred: number;
  is_archived: number;
  message_id: string | null;
  in_reply_to: string | null;
  received_at: number;
  size_bytes: number;
  ai_category: string | null;
  ai_summary: string | null;
  dots_task_id: string | null;
}

function toMessageRow(row: MessageRow): MailMessageRow {
  return {
    id: row.id,
    accountId: row.account_id,
    folderPath: row.folder_path,
    folderKind: row.folder_kind as MailFolderKind,
    uid: row.uid,
    subject: row.subject,
    fromName: row.from_name,
    fromAddress: row.from_address,
    to: parseAddresses(row.to_json),
    cc: parseAddresses(row.cc_json),
    snippet: row.snippet,
    bodyPath: row.body_path,
    bodyCached: row.body_cached === 1,
    bodyTruncated: row.body_truncated === 1,
    hasAttachments: row.has_attachments === 1,
    isRead: row.is_read === 1,
    isStarred: row.is_starred === 1,
    isArchived: row.is_archived === 1,
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
    receivedAt: row.received_at,
    sizeBytes: row.size_bytes,
    aiCategory: (row.ai_category as MailAiCategory | null) ?? null,
    aiSummary: row.ai_summary,
    dotsTaskId: row.dots_task_id,
  };
}

/** 分组视图 id 的便捷出口，供 IPC 层与 UI 共享同一套命名。 */
export { mailGroupViewId };
export type { MailGroupInput };
