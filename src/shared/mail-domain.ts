/**
 * 邮箱域模型：分组 → 账号 → 文件夹 → 邮件 → 附件。
 *
 * 渲染层只读这里的结构化字段；授权码、OAuth Token 一律留在主进程
 * `MailCredentialStore`（safeStorage 加密），不进任何 IPC 回包。
 */

/** 左侧聚合视图：全部收件箱 / 全部未读 / 星标重要 / 已发送。分组视图用 `group:<id>` 表达。 */
export const MAIL_VIEW_KINDS = ["all", "unread", "starred", "sent"] as const;
export type MailViewKind = (typeof MAIL_VIEW_KINDS)[number];

export const MAIL_PROTOCOLS = ["imap", "google", "microsoft"] as const;
export type MailProtocol = (typeof MAIL_PROTOCOLS)[number];

export const MAIL_FOLDER_KINDS = ["inbox", "sent", "drafts", "trash", "junk", "archive", "folder"] as const;
export type MailFolderKind = (typeof MAIL_FOLDER_KINDS)[number];

export const MAIL_ACCOUNT_STATUSES = ["idle", "syncing", "error", "auth-required"] as const;
export type MailAccountStatus = (typeof MAIL_ACCOUNT_STATUSES)[number];

/**
 * 自动刷新档位（分钟）。关闭自动刷新用 `autoSyncEnabled: false` 表达，
 * 不靠 0 分钟——0 会变成忙轮询，把 IMAP 配额一次打光。
 */
export const MAIL_SYNC_INTERVALS = [1, 5, 10, 15, 30, 60] as const;
export const MAIL_SYNC_DEFAULT_INTERVAL_MINUTES = 10;

export interface MailSyncSettings {
  autoSyncEnabled: boolean;
  /** 两次自动刷新之间的分钟数，只允许 `MAIL_SYNC_INTERVALS` 里的一档。 */
  intervalMinutes: number;
}

/** 存储/表单进来的值一律归一：非法档位回到默认档，缺省视为开启。 */
export function normalizeMailSyncSettings(input: unknown): MailSyncSettings {
  const source = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const raw = Number(source.intervalMinutes);
  return {
    autoSyncEnabled: source.autoSyncEnabled !== false,
    intervalMinutes: (MAIL_SYNC_INTERVALS as readonly number[]).includes(raw)
      ? raw
      : MAIL_SYNC_DEFAULT_INTERVAL_MINUTES,
  };
}

/**
 * 单个账号的连接状态。`never` 表示添加后一次都没同步成功，
 * 与「同步过但现在断了」区分开——两者下一步动作完全不同。
 */
export const MAIL_CONNECTION_STATES = ["ok", "syncing", "error", "auth-required", "paused", "never"] as const;
export type MailConnectionState = (typeof MAIL_CONNECTION_STATES)[number];

export interface MailAccountHealth {
  accountId: string;
  state: MailConnectionState;
  /** 最近一次成功同步的毫秒时间戳；从未成功为 null。 */
  lastSyncAt: number | null;
  /** 断开原因（已翻译成中文的下一步）；连接正常为 null。 */
  error: string | null;
  /** 退避到期时间：到这个点才会再试；null 表示不等待。 */
  retryAt: number | null;
}

/** 刷新状态：自动刷新的当前配置、下一次时间，以及每个账号通没通。 */
export interface MailSyncStatus {
  autoSyncEnabled: boolean;
  intervalMinutes: number;
  /** 下一次自动刷新时间；关闭自动刷新或正在跑时为 null。 */
  nextSyncAt: number | null;
  /** 是否有一轮刷新正在跑（手动或自动）。 */
  running: boolean;
  accounts: MailAccountHealth[];
}

/**
 * 邮件 AI 归类：需回复 / 账单发票 / 通知活动 / 其他。
 * 结果缓存在 `mail_messages.ai_category`，切视图、重启都不再重复消耗 Token；
 * 未开启 AI 或离线时由 `classifyMailLocally()` 规则兜底。
 */
export const MAIL_AI_CATEGORIES = ["reply", "billing", "notice", "other"] as const;
export type MailAiCategory = (typeof MAIL_AI_CATEGORIES)[number];

export interface MailAddress {
  name: string;
  address: string;
}

/** IMAP / SMTP 服务器参数。`secure` 为 true 表示直连 TLS（993 / 465 / 浙大 994）。 */
export interface MailServerSettings {
  host: string;
  port: number;
  secure: boolean;
}

export interface MailSmtpSettings extends MailServerSettings {
  /** SMTP 587 走 STARTTLS 时必须为 true；纯明文端口保持 false。 */
  requireTls?: boolean;
}

/** 高级设置里的 OAuth 覆盖项：默认用构建期内置 Client ID，留空即用默认。 */
export interface MailOAuthOverride {
  clientId?: string;
  /**
   * Google 的「桌面应用」客户端在换令牌时也要求带 Client Secret；
   * 只填 Client ID 会在授权成功后报 `client_secret is missing`。微软公共客户端留空。
   */
  clientSecret?: string;
  /** 仅微软：受限于单租户策略时填自己的 Tenant ID，默认 `common`。 */
  tenantId?: string;
  /** 国内直连 Gmail / Graph 必备的 HTTP(S) 代理。 */
  proxyUrl?: string;
}

/** 全局 OAuth 默认值。Google 桌面客户端需要 Client Secret；微软公共客户端留空。 */
export interface MailOAuthClientConfig {
  clientId: string;
  clientSecret: string;
  tenantId: string;
  proxyUrl: string;
}

export interface MailOAuthConfigDto {
  google: MailOAuthClientConfig;
  microsoft: MailOAuthClientConfig;
}

/** 保存时的局部补丁：只带要改的字段。 */
export interface MailOAuthConfigPatch {
  google?: Partial<MailOAuthClientConfig>;
  microsoft?: Partial<MailOAuthClientConfig>;
}

/** 分组：公司 / 个人，可自由增删改与静音。 */
export interface MailGroup {
  id: string;
  name: string;
  color: string | null;
  position: number;
  muted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MailGroupInput {
  name: string;
  color?: string | null;
  muted?: boolean;
  position?: number;
}

/** 账号的只读视图（不含密文）。 */
export interface MailAccount {
  id: string;
  groupId: string | null;
  groupName: string | null;
  label: string;
  email: string;
  /** IMAP 登录名；多数邮箱等于 email，企业邮偶有别名。 */
  username: string | null;
  /** 预设域名键（`qq.com`、`zju.edu.cn`…）或 `custom`。 */
  providerKey: string;
  providerLabel: string;
  protocol: MailProtocol;
  imap: MailServerSettings | null;
  smtp: MailSmtpSettings | null;
  oauth: MailOAuthOverride | null;
  color: string | null;
  allowDotsRead: boolean;
  syncEnabled: boolean;
  status: MailAccountStatus;
  lastSyncAt: number | null;
  lastError: string | null;
  unread: number;
  createdAt: number;
}

/** 新建 / 编辑账号时允许写入的字段。`password` 只出现在主进程入参，绝不回读。 */
export interface MailAccountInput {
  id?: string;
  groupId: string | null;
  email: string;
  label?: string;
  protocol: MailProtocol;
  providerKey?: string;
  providerLabel?: string;
  imap?: MailServerSettings | null;
  smtp?: MailSmtpSettings | null;
  oauth?: MailOAuthOverride | null;
  username?: string;
  /** 授权码 / 应用专用密码；OAuth 账号留空。 */
  password?: string;
  allowDotsRead?: boolean;
  syncEnabled?: boolean;
  color?: string | null;
}

export interface MailAccountCredentialState {
  id: string;
  hasPassword: boolean;
  hasOAuthToken: boolean;
  tokenExpiresAt: number | null;
}

/** 按邮箱域名识别出来的服务器配置（预设命中，或按 MX 记录反推）。 */
export interface MailDiscoveredServer {
  provider: string;
  host: string;
  port: number;
  secure: boolean;
  smtp: MailSmtpSettings | null;
  authGuide: string;
  /** preset：命中内置预设；mx：按域名 MX 记录反推（阿里企业邮等自建域名走这条）。 */
  source: "preset" | "mx";
}

export interface MailCredentialState {
  encryptionAvailable: boolean;
  accounts: MailAccountCredentialState[];
}

export interface MailFolder {
  id: string;
  accountId: string;
  path: string;
  name: string;
  kind: MailFolderKind;
  unread: number;
  total: number;
  uidValidity: string | null;
  lastSyncedAt: number | null;
}

/** 中栏列表行：单行横向排布够用的全部字段。 */
export interface MailMessageSummary {
  id: string;
  accountId: string;
  accountLabel: string;
  groupId: string | null;
  groupName: string | null;
  folderPath: string;
  folderKind: MailFolderKind;
  subject: string;
  fromName: string;
  fromAddress: string;
  snippet: string;
  receivedAt: number;
  unread: boolean;
  starred: boolean;
  hasAttachments: boolean;
  aiCategory: MailAiCategory | null;
  aiSummary: string | null;
  dotsTaskId: string | null;
}

export interface MailAttachment {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** 图片正文里用 `cid:` 引用的内容 ID。 */
  contentId: string | null;
  /** 已缓存到磁盘时的绝对路径；未缓存为 null，点击时才按需拉取。 */
  cachedPath: string | null;
}

/** 右栏常驻阅读区的完整正文。 */
export interface MailMessageDetail extends MailMessageSummary {
  messageId: string | null;
  inReplyTo: string | null;
  to: MailAddress[];
  cc: MailAddress[];
  sizeBytes: number;
  bodyHtml: string | null;
  bodyText: string | null;
  bodyTruncated: boolean;
  attachments: MailAttachment[];
}

/** 列表查询：视图 + 账号二次筛选 + 全文搜索。 */
export interface MailListQuery {
  /** `all` / `unread` / `starred` / `sent` 或 `group:<groupId>`。 */
  view: string;
  accountIds?: string[];
  search?: string;
  /** 在视图之上再叠一层过滤：轻量双栏的 4 个页签用它，避免为每种组合造新 view。 */
	limit?: number;
	offset?: number;
  filter?: "unread" | "starred" | "sent";
  /** 列表接口默认不再重算 counts（快照里已有）；显式 false 时省略。 */
  includeCounts?: boolean;
}

export interface MailListResult {
  messages: MailMessageSummary[];
  /** 当前视图 + 筛选条件下的总条数，用于「共 N 封」。 */
  total: number;
  hasMore: boolean;
  /** 左栏聚合计数；列表查询可以省略，界面以 snapshot 为准。 */
  counts?: MailCounts;
}

export interface MailCounts {
  all: number;
  unread: number;
  starred: number;
  sent: number;
  /** 分组视图的未读数，key 为 groupId；`null` 分组（未归类账号）用 `"unassigned"`。 */
  byGroup: Record<string, number>;
  byAccount: Record<string, number>;
}

/** 主进程推给渲染层的快照：侧栏 + 顶栏一次渲染完。 */
export interface MailSnapshot {
  groups: MailGroup[];
  accounts: MailAccount[];
  counts: MailCounts;
  credentials: MailCredentialState;
  /** AI 归类 / 起草是否可用（模型已在设置里配好）。 */
  aiAvailable: boolean;
  /** 自动刷新配置 + 每个账号的连接状态：界面靠它回答「为什么没新邮件」。 */
  sync: MailSyncStatus;
  revision: number;
}

export type MailFlagAction = "read" | "unread" | "star" | "unstar" | "archive" | "unarchive";

export interface MailSendInput {
  accountId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  /** 回复某封邮件时带上，用于 In-Reply-To / References 串线程。 */
  replyToMessageId?: string;
}

export interface MailSendResult {
  ok: boolean;
  messageId: string | null;
  error: string | null;
}

export interface MailDraftReplyRequest {
  messageId: string;
  tone?: "concise" | "friendly" | "formal";
  /** 用户补充的意图，例如「确认周五交付并说明延期原因」。 */
  intent?: string;
}

export interface MailDraftReplyResult {
  ok: boolean;
  text: string;
  /** true 表示模型不可用，返回的是本地模板草稿。 */
  fallback: boolean;
  error: string | null;
}

/** `all` / `unread` / `starred` / `sent` 或 `group:<id>`。 */
export function mailGroupViewId(groupId: string): string {
  return `group:${groupId}`;
}

export function parseMailView(view: string): { kind: MailViewKind | "group"; groupId: string | null } {
  const trimmed = view.trim();
  if ((MAIL_VIEW_KINDS as readonly string[]).includes(trimmed)) return { kind: trimmed as MailViewKind, groupId: null };
  if (trimmed.startsWith("group:")) {
    const groupId = trimmed.slice("group:".length);
    return { kind: groupId ? "group" : "all", groupId: groupId || null };
  }
  return { kind: "all", groupId: null };
}

export function isMailAiCategory(value: unknown): value is MailAiCategory {
  return typeof value === "string" && (MAIL_AI_CATEGORIES as readonly string[]).includes(value);
}

export const MAIL_AI_CATEGORY_LABELS: Record<MailAiCategory, string> = {
  reply: "需回复",
  billing: "账单发票",
  notice: "通知活动",
  other: "其他",
};

/** 从任意文本里抽一句话要点：去掉引用前缀与多余空白，超长截断。 */
export function oneLineSummary(text: string, maxLength = 80): string {
  const flattened = text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:>|On .*wrote:|-{2,}原始邮件-{2,}).*$/u, "").trim())
    .find((line) => line.length > 0);
  if (!flattened) return "";
  const squeezed = flattened.replace(/\s+/g, " ").trim();
  return squeezed.length > maxLength ? `${squeezed.slice(0, maxLength - 1)}…` : squeezed;
}

const REPLY_KEYWORDS = ["请确认", "请回复", "回复", "请问", "是否", "能否", "需要您", "尽快", "截止", "答复", "待您确认", "等你回复", "行动项", "sign off", "please confirm", "action required", "rsvp"];
const BILLING_KEYWORDS = ["发票", "账单", "报销", "付款", "对账", "订单", "收据", "续费", "扣款", "invoice", "receipt", "billing", "payment", "refund"];
const NOTICE_KEYWORDS = ["通知", "公告", "活动", "邀请", "会议", "日程", "周刊", "订阅", "退订", "发布会", "newsletter", "webinar", "announcement", "unsubscribe", "seminar"];

function hits(haystack: string, keywords: readonly string[]): number {
  let count = 0;
  for (const keyword of keywords) if (haystack.includes(keyword)) count += 1;
  return count;
}

export interface MailClassifyInput {
  subject: string;
  snippet: string;
  fromAddress?: string;
  hasAttachments?: boolean;
}

/**
 * 本地规则兜底归类（不联网、不烧 Token）。
 * 优先级：需回复 > 账单发票 > 通知活动 > 其他，与「先看要处理的」直觉一致。
 */
export function classifyMailLocally(input: MailClassifyInput): { category: MailAiCategory; summary: string } {
  const subject = input.subject ?? "";
  const snippet = input.snippet ?? "";
  const haystack = `${subject}\n${snippet}`.toLowerCase();
  const replyScore = hits(haystack, REPLY_KEYWORDS);
  const billingScore = hits(haystack, BILLING_KEYWORDS);
  const noticeScore = hits(haystack, NOTICE_KEYWORDS);
  // 附件里带 pdf/发票类文件名时，账单权重加一档（报销场景的常见信号）。
  const attachmentBoost = input.hasAttachments && hits(haystack, BILLING_KEYWORDS) > 0 ? 1 : 0;
  let category: MailAiCategory = "other";
  if (replyScore > 0) category = "reply";
  else if (billingScore + attachmentBoost > 0) category = "billing";
  else if (noticeScore > 0) category = "notice";
  const summary = oneLineSummary(snippet || subject, 60);
  return { category, summary };
}
