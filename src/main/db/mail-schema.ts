import type Database from "better-sqlite3";

/**
 * 邮箱本地索引（分组 / 账号 / 文件夹 / 邮件 / 附件 + FTS5）。
 *
 * 只增表、不 bump `user_version`：DDL 全部幂等（`IF NOT EXISTS`），旧库原地补齐即可，
 * 与 `bot-work-phase*.ts` / `gateway-delivery-schema.ts` 的做法一致。
 * 正文不进 SQLite：大字段写 `~/.mybuddy/mail/bodies/`，这里只存路径与截断标记。
 */
export function ensureMailTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0,1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_groups_name ON mail_groups(name);
    CREATE INDEX IF NOT EXISTS idx_mail_groups_order ON mail_groups(position, created_at);

    CREATE TABLE IF NOT EXISTS mail_accounts (
      id TEXT PRIMARY KEY,
      group_id TEXT REFERENCES mail_groups(id) ON DELETE SET NULL,
      email TEXT NOT NULL,
      label TEXT NOT NULL,
      provider_key TEXT NOT NULL,
      provider_label TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK (protocol IN ('imap','google','microsoft')),
      imap_host TEXT,
      imap_port INTEGER,
      imap_secure INTEGER NOT NULL DEFAULT 1 CHECK (imap_secure IN (0,1)),
      smtp_host TEXT,
      smtp_port INTEGER,
      smtp_secure INTEGER NOT NULL DEFAULT 1 CHECK (smtp_secure IN (0,1)),
      smtp_require_tls INTEGER NOT NULL DEFAULT 0 CHECK (smtp_require_tls IN (0,1)),
      username TEXT,
      color TEXT,
      oauth_client_id TEXT,
      oauth_client_secret TEXT,
      oauth_tenant_id TEXT,
      oauth_proxy_url TEXT,
      allow_dots_read INTEGER NOT NULL DEFAULT 0 CHECK (allow_dots_read IN (0,1)),
      sync_enabled INTEGER NOT NULL DEFAULT 1 CHECK (sync_enabled IN (0,1)),
      status TEXT NOT NULL DEFAULT 'idle'
        CHECK (status IN ('idle','syncing','error','auth-required')),
      last_sync_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_accounts_email ON mail_accounts(email);
    CREATE INDEX IF NOT EXISTS idx_mail_accounts_group ON mail_accounts(group_id, created_at);

    CREATE TABLE IF NOT EXISTS mail_folders (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'folder'
        CHECK (kind IN ('inbox','sent','drafts','trash','junk','archive','folder')),
      unread INTEGER NOT NULL DEFAULT 0 CHECK (unread >= 0),
      total INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0),
      uid_validity TEXT,
      last_synced_at INTEGER,
      UNIQUE (account_id, path)
    );
    CREATE INDEX IF NOT EXISTS idx_mail_folders_account ON mail_folders(account_id, kind);

    CREATE TABLE IF NOT EXISTS mail_messages (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
      folder_path TEXT NOT NULL,
      folder_kind TEXT NOT NULL DEFAULT 'folder'
        CHECK (folder_kind IN ('inbox','sent','drafts','trash','junk','archive','folder')),
      -- IMAP 用 UID，Gmail / Graph 用各自的消息 id；配合下面的唯一索引做增量去重。
      uid TEXT NOT NULL,
      uid_validity TEXT,
      message_id TEXT,
      in_reply_to TEXT,
      references_json TEXT NOT NULL DEFAULT '[]',
      subject TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT '',
      from_address TEXT NOT NULL DEFAULT '',
      to_json TEXT NOT NULL DEFAULT '[]',
      cc_json TEXT NOT NULL DEFAULT '[]',
      snippet TEXT NOT NULL DEFAULT '',
      body_path TEXT,
      body_cached INTEGER NOT NULL DEFAULT 0 CHECK (body_cached IN (0,1)),
      body_truncated INTEGER NOT NULL DEFAULT 0 CHECK (body_truncated IN (0,1)),
      has_attachments INTEGER NOT NULL DEFAULT 0 CHECK (has_attachments IN (0,1)),
      attachment_count INTEGER NOT NULL DEFAULT 0 CHECK (attachment_count >= 0),
      is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0,1)),
      is_starred INTEGER NOT NULL DEFAULT 0 CHECK (is_starred IN (0,1)),
      is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0,1)),
      received_at INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
      -- AI归类缓存：reply 需回复 / billing 账单发票 / notice 通知活动 / other 其他。
      ai_category TEXT CHECK (ai_category IS NULL OR ai_category IN ('reply','billing','notice','other')),
      ai_summary TEXT,
      ai_classified_at INTEGER,
      dots_task_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (account_id, folder_path, uid)
    );
    CREATE INDEX IF NOT EXISTS idx_mail_messages_recent ON mail_messages(received_at DESC, id);
    CREATE INDEX IF NOT EXISTS idx_mail_messages_account ON mail_messages(account_id, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mail_messages_unread ON mail_messages(is_read, is_archived, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mail_messages_starred ON mail_messages(is_starred, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mail_messages_category ON mail_messages(ai_category, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mail_messages_folder ON mail_messages(account_id, folder_kind, received_at DESC);

    CREATE TABLE IF NOT EXISTS mail_attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES mail_messages(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
      content_id TEXT,
      part_id TEXT,
      cached_path TEXT,
      UNIQUE (message_id, part_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mail_attachments_message ON mail_attachments(message_id);

    -- 云端协议的增量游标（Gmail historyId / Graph deltaLink）。
    CREATE TABLE IF NOT EXISTS mail_sync_state (
      account_id TEXT PRIMARY KEY REFERENCES mail_accounts(id) ON DELETE CASCADE,
      cursor_kind TEXT NOT NULL CHECK (cursor_kind IN ('imap-uid','gmail-history','graph-delta')),
      cursor_value TEXT,
      updated_at INTEGER NOT NULL
    );

    -- 标记（已读/星标/归档）推回服务器失败的补偿队列：本地先改，远端最终一致。
    CREATE TABLE IF NOT EXISTS mail_flag_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL REFERENCES mail_messages(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK (action IN ('read','unread','star','unstar','archive','unarchive')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (message_id, action)
    );
    CREATE INDEX IF NOT EXISTS idx_mail_flag_queue_due ON mail_flag_queue(next_attempt_at, id);
  `);

  // 老库补列：Google 客户端换令牌要带 Client Secret，账号级覆盖存这里。
  const accountColumns = new Set(
    (db.prepare("PRAGMA table_info(mail_accounts)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!accountColumns.has("oauth_client_secret")) {
    db.exec("ALTER TABLE mail_accounts ADD COLUMN oauth_client_secret TEXT");
  }

  ensureMailSearch(db);
  seedMailGroups(db);
}

/**
 * 中英文都能用的三元组索引（与 `memory_fts` / `library_fts` 同一套 trigram 方案）。
 * FTS5 不可用时只降级搜索（仓储层退回 LIKE），不影响收发与浏览。
 */
function ensureMailSearch(db: Database.Database): void {
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS mail_messages_fts USING fts5(
        message_id UNINDEXED,
        account_id UNINDEXED,
        subject,
        snippet,
        from_identity,
        tokenize = 'trigram'
      );
      CREATE TRIGGER IF NOT EXISTS mail_messages_fts_ai AFTER INSERT ON mail_messages BEGIN
        INSERT INTO mail_messages_fts(message_id, account_id, subject, snippet, from_identity)
        VALUES (new.id, new.account_id, new.subject, new.snippet, new.from_name || ' ' || new.from_address);
      END;
      CREATE TRIGGER IF NOT EXISTS mail_messages_fts_au AFTER UPDATE OF subject, snippet, from_name, from_address ON mail_messages BEGIN
        DELETE FROM mail_messages_fts WHERE message_id = old.id;
        INSERT INTO mail_messages_fts(message_id, account_id, subject, snippet, from_identity)
        VALUES (new.id, new.account_id, new.subject, new.snippet, new.from_name || ' ' || new.from_address);
      END;
      CREATE TRIGGER IF NOT EXISTS mail_messages_fts_ad AFTER DELETE ON mail_messages BEGIN
        DELETE FROM mail_messages_fts WHERE message_id = old.id;
      END;
    `);
    const messages = Number((db.prepare("SELECT COUNT(1) n FROM mail_messages").get() as { n: number }).n);
    const indexed = Number((db.prepare("SELECT COUNT(DISTINCT message_id) n FROM mail_messages_fts").get() as { n: number }).n);
    if (messages !== indexed) {
      db.exec("DELETE FROM mail_messages_fts");
      db.exec(`INSERT INTO mail_messages_fts(message_id, account_id, subject, snippet, from_identity)
        SELECT id, account_id, subject, snippet, from_name || ' ' || from_address FROM mail_messages`);
    }
  } catch (error) {
    console.warn("[mail-schema] FTS5 不可用，邮箱搜索降级为 LIKE：", error);
  }
}

/** 默认分组「公司」「个人」；只在空库时播种，用户改名或删除后不会被再次塞回来。 */
function seedMailGroups(db: Database.Database): void {
  const existing = Number((db.prepare("SELECT COUNT(1) n FROM mail_groups").get() as { n: number }).n);
  if (existing > 0) return;
  const now = Date.now();
  const insert = db.prepare(`INSERT OR IGNORE INTO mail_groups (id, name, color, position, muted, created_at, updated_at)
    VALUES (?, ?, NULL, ?, 0, ?, ?)`);
  insert.run("mailgrp-work", "公司", 0, now, now);
  insert.run("mailgrp-personal", "个人", 1, now, now);
}
