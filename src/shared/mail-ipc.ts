/**
 * `mail:*` IPC 契约。渲染层只经过 `window.api.mail`，所有凭据操作都在主进程完成，
 * 回包里只有状态（有没有密码 / Token 何时过期），没有任何明文。
 */
import type {
  MailAccount,
  MailAccountInput,
  MailCredentialState,
  MailDraftReplyRequest,
  MailDraftReplyResult,
  MailFlagAction,
  MailGroupInput,
  MailListQuery,
  MailListResult,
  MailMessageDetail,
  MailDiscoveredServer,
  MailOAuthConfigDto,
  MailOAuthConfigPatch,
  MailSendInput,
  MailSendResult,
  MailSnapshot,
  MailSyncSettings,
} from "./mail-domain";

export const MailIpc = {
  snapshot: "mail:snapshot",
  list: "mail:list",
  detail: "mail:detail",
  setFlags: "mail:flags",
  createGroup: "mail:group:create",
  updateGroup: "mail:group:update",
  deleteGroup: "mail:group:delete",
  addAccount: "mail:account:add",
  discover: "mail:account:discover",
  updateAccount: "mail:account:update",
  removeAccount: "mail:account:remove",
  testAccount: "mail:account:test",
  startOAuth: "mail:account:oauth",
  cancelOAuth: "mail:account:oauth:cancel",
  connectGws: "mail:account:gws",
  openSetupPage: "mail:setup:open",
  oauthConfig: "mail:oauth:config",
  saveOAuthConfig: "mail:oauth:save",
  oauthProgress: "mail:oauth:progress",
  sync: "mail:sync",
  syncSettings: "mail:sync:settings",
  updateSyncSettings: "mail:sync:settings:update",
  send: "mail:send",
  saveAttachment: "mail:attachment:save",
  draftReply: "mail:ai:draft-reply",
  translate: "mail:ai:translate",
  trackMessage: "mail:dots:track",
  createTask: "mail:dots:create-task",
  /** 主进程 → 渲染层：同步完成 / 账号状态变化 / 未读数变化。 */
  changed: "mail:changed",
} as const;

export interface MailChangedEvent {
  revision: number;
  /**
   * `status` 是「只变了刷新/连接状态」：渲染层只重读快照，不重查列表，
   * 否则每轮后台刷新都会把列表整表重画一次。
   */
  reason: "sync" | "status" | "account" | "group" | "flags" | "ai" | "dots";
  /** 变化涉及的账号；null 表示全局。 */
  accountId: string | null;
}

export interface MailFlagRequest {
  messageIds: string[];
  action: MailFlagAction;
}

export interface MailTestAccountRequest {
  accountId?: string;
  /** 表单尚未落库时直接测：与 addAccount 同结构。 */
  draft?: MailAccountInput;
}

export interface MailTestAccountResult {
  ok: boolean;
  /** 逐项检查结果，供弹窗逐条显示。 */
  checks: Array<{ label: string; ok: boolean; detail: string }>;
}

export interface MailOAuthRequest {
  protocol: "google" | "microsoft";
  /** 高级设置里的覆盖项；留空使用构建期内置 Client ID。 */
  clientId?: string;
  /** Google 桌面/网页客户端换令牌必需；微软公共客户端留空。 */
  clientSecret?: string;
  tenantId?: string;
  proxyUrl?: string;
  groupId?: string | null;
}

export interface MailOAuthResult {
  ok: boolean;
  account: MailAccount | null;
  error: string | null;
}

/** OAuth 进行中的可观测信息：让用户看到「在等哪个地址」，必要时自己打开链接。 */
export interface MailOAuthProgress {
  protocol: "google" | "microsoft";
  authUrl: string;
  redirectUri: string;
}

export interface MailSyncRequest {
  /** 只同步指定账号；省略表示全部启用的账号。 */
  accountIds?: string[];
  /** 全量重扫（切换账号、修复索引时用）。 */
  full?: boolean;
}

export interface MailSyncResult {
  ok: boolean;
  syncedAccounts: number;
  newMessages: number;
  /** 已经有一轮刷新在跑，本轮跳过的账号：界面据此提示「正在刷新中」而不是假装成功。 */
  skippedAccounts: string[];
  errors: Array<{ accountId: string; message: string }>;
}

export interface MailAttachmentSaveResult {
  ok: boolean;
  /** 另存后的绝对路径；用户取消或失败时为 null。 */
  path: string | null;
  error: string | null;
}

export interface MailTranslateResult {
  ok: boolean;
  text: string;
  error: string | null;
}

export interface MailApi {
  snapshot(): Promise<MailSnapshot>;
  list(query: MailListQuery): Promise<MailListResult>;
  detail(request: { messageId: string; markRead?: boolean }): Promise<MailMessageDetail | null>;
  setFlags(request: MailFlagRequest): Promise<MailSnapshot>;
  createGroup(input: MailGroupInput): Promise<MailSnapshot>;
  updateGroup(request: { id: string; input: MailGroupInput }): Promise<MailSnapshot>;
  deleteGroup(id: string): Promise<MailSnapshot>;
  addAccount(input: MailAccountInput): Promise<MailSnapshot>;
  /** 按邮箱地址识别服务器（内置预设，其次域名 MX 记录）。 */
  discover(emailOrDomain: string): Promise<MailDiscoveredServer | null>;
  updateAccount(request: { id: string; input: MailAccountInput }): Promise<MailSnapshot>;
  removeAccount(id: string): Promise<MailSnapshot>;
  testAccount(request: MailTestAccountRequest): Promise<MailTestAccountResult>;
  startOAuth(request: MailOAuthRequest): Promise<MailOAuthResult>;
  cancelOAuth(): Promise<void>;
  /** 用本机 gws 已有的 Google 授权接入 Gmail（免 Client ID）。 */
  connectGws(request: { groupId: string | null }): Promise<MailOAuthResult>;
  /** 打开 OAuth 应用注册页（仅允许 Google / Azure 两个已知地址）。 */
  openSetupPage(url: string): Promise<void>;
  /** 读取全局 OAuth 默认值（Client ID / Tenant / 代理），弹窗用来提示是否已配置。 */
  oauthConfig(): Promise<MailOAuthConfigDto>;
  /** 保存 Client ID 等默认值（分步引导最后一步用）。 */
  saveOAuthConfig(patch: MailOAuthConfigPatch): Promise<MailOAuthConfigDto>;
  sync(request?: MailSyncRequest): Promise<MailSyncResult>;
  /** 自动刷新设置（开关 + 间隔分钟）。 */
  syncSettings(): Promise<MailSyncSettings>;
  /** 保存自动刷新设置；保存后下一轮刷新按新间隔重新排。 */
  updateSyncSettings(patch: Partial<MailSyncSettings>): Promise<MailSyncSettings>;
  send(input: MailSendInput): Promise<MailSendResult>;
  /** 把已缓存的附件另存到用户选择的路径；未缓存时返回可读错误。 */
  saveAttachment(request: { messageId: string; attachmentId: string }): Promise<MailAttachmentSaveResult>;
  draftReply(request: MailDraftReplyRequest): Promise<MailDraftReplyResult>;
  /** 一键翻译正文（结果只用于展示，不修改邮件）。 */
  translate(request: { messageId: string; target?: string }): Promise<MailTranslateResult>;
  trackMessage(request: { messageId: string }): Promise<MailSnapshot>;
  createTask(request: { messageId: string }): Promise<{ ok: boolean; taskId: string | null; error: string | null }>;
  /** 订阅变化；返回取消订阅函数。 */
  onChanged(listener: (event: MailChangedEvent) => void): () => void;
  /** 订阅 OAuth 进行中的授权链接与回调地址。 */
  onOAuthProgress(listener: (event: MailOAuthProgress) => void): () => void;
}
