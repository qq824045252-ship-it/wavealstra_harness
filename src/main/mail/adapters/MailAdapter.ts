import type {
  MailAccount,
  MailAddress,
  MailFlagAction,
  MailFolderKind,
} from "../../../shared/mail-domain";
import type { MailFolderWrite, MailMessageWrite } from "../MailRepository";

/** 主进程内部解析出来的账号凭据；只在本层与 safeStorage 之间流转。 */
export interface MailAdapterCredentials {
  password?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
}

/** 同步游标：IMAP 是 UID，Gmail 是 historyId，Graph 是 deltaLink。 */
export interface MailSyncCursor {
  kind: "imap-uid" | "gmail-history" | "graph-delta";
  value: string | null;
  /** 文件夹级游标，IMAP 用 `INBOX`；云端协议留空。 */
  folderPath?: string;
  /** IMAP 的 UIDVALIDITY：变了说明旧 UID 全部失效，必须全量重扫。 */
  uidValidity?: string;
}

export interface MailAdapterSyncRequest {
  /** 首次同步 / 全量重扫时为 true，忽略游标。 */
  full?: boolean;
  /** 单次最多拉多少封，防止首同步把十万封邮箱整个拉进 SQLite。 */
  limit: number;
  cursors: MailSyncCursor[];
}

export interface MailAdapterSyncResult {
  folders: MailFolderWrite[];
  messages: MailMessageWrite[];
  cursors: MailSyncCursor[];
  /** 逐文件夹的未读数，回写到 mail_folders。 */
  warnings: string[];
}

export interface MailBodyPayload {
  snippet: string;
  text: string;
  html: string | null;
  truncated: boolean;
  attachments: Array<{
    filename: string;
    mimeType: string;
    sizeBytes: number;
    contentId: string | null;
    partId: string | null;
    /** 附件内容；超过上限时为 null，由 UI 提示「过大，未缓存」。 */
    content: Buffer | null;
  }>;
}

export interface MailOutgoingMessage {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  attachments?: Array<{ filename: string; content: Buffer; mimeType: string }>;
}

export interface MailFlagTarget {
  /** 远端 id：IMAP 是 UID，Gmail/Graph 是消息 id。 */
  remoteId: string;
  folderPath: string;
}

export interface MailAdapterCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export interface MailBodyRef {
  remoteId: string;
  folderPath: string;
  messageId: string | null;
}

/** 三种协议共同的收信/发信面。所有实现都必须能在「无网络」时明确报错而不是静默失败。 */
export interface MailAdapter {
  readonly protocol: "imap" | "google" | "microsoft";
  /**
   * 这个账号是否必须存凭据。返回 false 表示访问权限由外部维护
   * （例如本机 gws 通道），此时账号不需要任何 Token。
   */
  requiresCredentials?(account: MailAccount): boolean;
  listFolders(account: MailAccount, credentials: MailAdapterCredentials): Promise<MailFolderWrite[]>;
  sync(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    request: MailAdapterSyncRequest,
  ): Promise<MailAdapterSyncResult>;
  fetchBody(account: MailAccount, credentials: MailAdapterCredentials, ref: MailBodyRef): Promise<MailBodyPayload>;
  /** 按需下载单个附件（IMAP part 级）；不支持按需的实现可以省略。 */
  fetchAttachment?(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    ref: { folderPath: string; remoteId: string; partId: string },
  ): Promise<Buffer>;
  send(account: MailAccount, credentials: MailAdapterCredentials, message: MailOutgoingMessage): Promise<{ messageId: string | null }>;
  setFlags(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    targets: MailFlagTarget[],
    action: MailFlagAction,
  ): Promise<void>;
  test(account: MailAccount, credentials: MailAdapterCredentials): Promise<MailAdapterCheck[]>;
}

export function isTextFolderKind(kind: MailFolderKind): boolean {
  return kind === "inbox" || kind === "archive" || kind === "folder";
}

/** 统一把邮件头里的 `Name <addr>` 拆成 { name, address }。 */
export function splitAddress(raw: string): MailAddress {
  const trimmed = raw.trim();
  const match = /^(.*?)\s*<([^>]+)>$/.exec(trimmed);
  if (match) return { name: match[1].replace(/^"|"$/g, "").trim(), address: match[2].trim() };
  return { name: "", address: trimmed };
}

/**
 * 正文不再按字数截断：邮件阅读区必须能看到完整内容。
 * 只保留一个防病态数据的上限（20 万字），正常邮件远远到不了。
 */
export const MAIL_BODY_CHAR_LIMIT = 200_000;
export const MAIL_BODY_BYTE_LIMIT = 32_768;

export function truncateBody(text: string, html: string | null): { text: string; html: string | null; truncated: boolean } {
  const truncated = text.length > MAIL_BODY_CHAR_LIMIT;
  return {
    text: truncated ? `${text.slice(0, MAIL_BODY_CHAR_LIMIT)}…` : text,
    html: truncated ? null : html,
    truncated,
  };
}

export function snippetOf(text: string): string {
  const first = text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return "";
  const squeezed = first.replace(/\s+/g, " ");
  return squeezed.length > 120 ? `${squeezed.slice(0, 119)}…` : squeezed;
}

/** 指数退避（30s → 1h 封顶），429/5xx/网络错误共用同一套节奏。 */
export function nextBackoffMs(attempt: number): number {
  const capped = Math.min(Math.max(attempt, 0), 10);
  return Math.min(30_000 * 2 ** capped, 60 * 60_000);
}
