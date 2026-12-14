import { copyFile } from "node:fs/promises";
import type {
  MailAccount,
  MailAccountInput,
  MailCredentialState,
  MailDraftReplyRequest,
  MailDraftReplyResult,
  MailFlagAction,
  MailGroup,
  MailGroupInput,
  MailListQuery,
  MailListResult,
  MailFolderKind,
  MailMessageSummary,
  MailMessageDetail,
  MailDiscoveredServer,
  MailAccountHealth,
  MailConnectionState,
  MailOAuthConfigPatch,
  MailSendInput,
  MailSendResult,
  MailSnapshot,
  MailSyncSettings,
} from "../../shared/mail-domain";
import { MAIL_SYNC_DEFAULT_INTERVAL_MINUTES, normalizeMailSyncSettings } from "../../shared/mail-domain";
import type {
  MailOAuthRequest,
  MailOAuthResult,
  MailSyncRequest,
  MailSyncResult,
  MailTestAccountRequest,
  MailTestAccountResult,
} from "../../shared/mail-ipc";
import { inferImapPreset } from "../../shared/dots-residents";
import type { MailAdapter, MailAdapterCredentials } from "./adapters/MailAdapter";
import type { MailOAuthConfig } from "./MailOAuthConfig";
import { discoverMailServer } from "./MailServerDiscovery";
import type { MailRepository } from "./MailRepository";
import type { MailSyncService } from "./MailSyncService";
import type { MailAutoSyncControl } from "./MailAutoSync";
import type { MailSecrets } from "./MailCredentialStore";

/** Dots 待办的服务端入口；由 index.ts 注入，避免邮箱模块反向依赖 Dots 实现。 */
export type MailTaskCreator = (input: { title: string; note: string; due?: number }) => Promise<string>;

export interface MailOAuthOutcome {
  email: string;
  label?: string;
  credentials: MailAdapterCredentials;
}

export interface MailOAuthRunner {
  authorize(
    protocol: "google" | "microsoft",
    options: { clientId?: string; clientSecret?: string; tenantId?: string; proxyUrl?: string },
  ): Promise<MailOAuthOutcome>;
  cancel(): void;
}

export interface MailCredentialAccess {
  read(accountId: string): Promise<MailSecrets | undefined>;
  save(accountId: string, secrets: MailSecrets): Promise<void>;
  clear(accountId: string): Promise<void>;
  state(accounts: Array<{ id: string }>): Promise<MailCredentialState>;
}

export interface MailServiceDeps {
  repository: MailRepository;
  sync: MailSyncService;
  credentials: MailCredentialAccess;
  adapters: Partial<Record<MailAccount["protocol"], MailAdapter>>;
  /** 自动刷新调度器：快照要读「下次刷新时间」，改设置后要重排。 */
  autoSync?: MailAutoSyncControl;
  /** 自动刷新设置的读写口（文件在 `~/.mybuddy/mail/sync-settings.json`）。 */
  syncPreferences?: {
    read(): MailSyncSettings;
    save(patch: Partial<MailSyncSettings>): Promise<MailSyncSettings>;
  };
  createTask?: MailTaskCreator;
  oauth?: MailOAuthRunner;
  /** 全局 OAuth 默认值（Client ID / Tenant / 代理）。 */
  oauthConfig?: {
    read(): Promise<MailOAuthConfig>;
    save(patch: MailOAuthConfigPatch): Promise<MailOAuthConfig>;
  };
  /** 本机 gws CLI 的 Google 授权（已有会话时免 Client ID 接 Gmail）。 */
  gwsGoogle?: { profile(): Promise<{ email: string }> };
  /** 域名识别（预设 + MX）；测试可注入。 */
  discover?: (emailOrDomain: string) => Promise<MailDiscoveredServer | null>;
  /** 模型是否已配置；决定「AI 起草回复」是按模型还是按模板走。 */
  aiAvailable?: () => boolean;
  /** 首屏正文后台预热；测试环境默认关闭，避免和断言抢请求。 */
  prefetch?: boolean;
}

export type MailChangeReason = "sync" | "status" | "account" | "group" | "flags" | "ai" | "dots";

/** Dots 常驻看到的只读邮件行：只有开了「允许 AI 读取」的账号会出现在这里。 */
export interface MailDotsMail {
  id: string;
  accountId: string;
  accountLabel: string;
  folderKind: MailFolderKind;
  subject: string;
  from: string;
  fromName: string;
  fromAddress: string;
  receivedAt: number;
  snippet: string;
  unread: boolean;
}

export interface MailDotsListQuery {
  limit?: number;
  folderKind?: "inbox" | "sent";
  /** 关键词：主题 / 摘要 / 发件人（走本地 FTS，不联网）。 */
  query?: string;
}

/** 「未回音」判定要的发件箱行：只留判据字段，不带正文。 */
export interface MailDotsOutgoing {
  id: string;
  accountId: string;
  subject: string;
  sentAt: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  recipients: string[];
}

/** 「未回音」判定要的收件箱行。 */
export interface MailDotsReply {
  id: string;
  accountId: string;
  subject: string;
  fromAddress: string;
  receivedAt: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
}

/** 一轮「未回音」扫描的只读输入。 */
export interface MailDotsWaitingMailbox {
  sent: MailDotsOutgoing[];
  inbox: MailDotsReply[];
  /** 本人的全部邮箱地址（含未开「允许 AI 读取」的账号），用于把「发给自己」排除掉。 */
  selfAddresses: string[];
}

/** 「这封邮件要不要我回」的候选行：带 To、线程头、未读与摘要。 */
export interface MailDotsActionCandidate {
  id: string;
  accountId: string;
  folderKind: string;
  subject: string;
  snippet: string;
  fromAddress: string;
  to: string[];
  receivedAt: number;
  unread: boolean;
  messageId: string | null;
}

export interface MailDotsActionMailbox {
  mails: MailDotsActionCandidate[];
  sent: MailDotsOutgoing[];
  selfAddresses: string[];
}

/** Dots 追读正文的结果：只读、不置已读，正文超长时截断。 */
export interface MailDotsBody extends MailDotsMail {
  text: string;
  truncated: boolean;
  attachments: string[];
}

/** 正文进模型上下文的硬上限：再长只给前 8k 字符，并标记截断。 */
const DOTS_BODY_LIMIT = 8_000;

/** 正文兜底：没有纯文本时把 HTML 压成可读文本（去脚本/样式/标签，解常见实体）。 */
function htmlToPlainText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/giu, " ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, "\"")
    .replace(/&#39;/giu, "'")
    .replace(/&amp;/giu, "&")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/**
 * 邮箱领域服务：IPC 层只负责转发，业务判断（去重、预设补全、凭据落盘顺序）都在这里。
 * 凭据读写通过 `MailCredentialAccess` 注入，测试时可以直接用内存替身。
 */
export class MailService {
  private revision = 0;
  private listener: ((accountId: string | null, reason: MailChangeReason) => void) | null = null;

  constructor(private readonly deps: MailServiceDeps) {}

  setChangeListener(listener: (accountId: string | null, reason: MailChangeReason) => void): void {
    this.listener = listener;
  }

  private touch(accountId: string | null, reason: MailChangeReason): void {
    this.revision += 1;
    this.listener?.(accountId, reason);
  }

  async snapshot(): Promise<MailSnapshot> {
    const accounts = this.deps.repository.listAccounts();
    const credentials = await this.deps.credentials.state(accounts);
    const autoSync = this.deps.autoSync?.status();
    return {
      groups: this.deps.repository.listGroups(),
      accounts,
      counts: this.deps.repository.counts(),
      credentials,
      aiAvailable: this.deps.aiAvailable?.() ?? false,
      sync: {
        autoSyncEnabled: autoSync?.autoSyncEnabled ?? false,
        intervalMinutes: autoSync?.intervalMinutes ?? MAIL_SYNC_DEFAULT_INTERVAL_MINUTES,
        nextSyncAt: autoSync?.nextSyncAt ?? null,
        running: autoSync?.running ?? false,
        accounts: accounts.map((account) => this.accountHealth(account)),
      },
      revision: this.revision,
    };
  }

  /**
   * 单个账号「通没通」：界面靠它区分「还没到刷新时间」与「通讯断了」。
   * 失败原因取自主进程记住的退避状态，只有真出错才带 error，正常时恒为 null。
   */
  private accountHealth(account: MailAccount): MailAccountHealth {
    const retryAfter = this.deps.sync.retryAfterMs(account.id);
    const failure = this.deps.sync.failureOf(account.id);
    const syncing = this.deps.sync.isSyncing(account.id);
    let state: MailConnectionState;
    if (!account.syncEnabled) state = "paused";
    else if (syncing) state = "syncing";
    else if (account.status === "auth-required") state = "auth-required";
    else if (account.status === "error") state = "error";
    else if (account.lastSyncAt) state = "ok";
    else state = "never";
    const broken = state === "error" || state === "auth-required";
    return {
      accountId: account.id,
      state,
      lastSyncAt: account.lastSyncAt,
      error: broken
        ? account.lastError
          ?? (state === "auth-required" ? "授权已失效，请在账号设置里重新填写授权码。" : "上次刷新失败，但没拿到具体原因。")
        : null,
      // 退避期内不重试：把「还要等多久」明确给界面，避免用户以为点刷新没反应。
      retryAt: retryAfter > 0 ? failure?.nextAttemptAt ?? null : null,
    };
  }

  list(query: MailListQuery): MailListResult {
    const result = this.deps.repository.listMessages({ ...query, includeCounts: false });
    // 首屏正文后台预热：用户点开时直接命中缓存。失败静默，不改任何可见状态。
    if (this.deps.prefetch) this.deps.sync.prefetchRecent(12);
    return result;
  }

  async detail(messageId: string, options: { markRead?: boolean } = {}): Promise<MailMessageDetail | null> {
    const resolved = this.deps.repository.resolveMessageId(messageId);
    if (!resolved) return null;
    // 只有「原本未读、这次真的变成已读」才广播；已读邮件点开不该再触发一轮全局刷新。
    const wasUnread = !(this.deps.repository.getMessageRow(resolved)?.isRead ?? true);
    const detail = await this.deps.sync.detail(resolved, options);
    if (detail && options.markRead && wasUnread) this.touch(detail.accountId, "flags");
    return detail;
  }

  async setFlags(messageIds: string[], action: MailFlagAction): Promise<MailSnapshot> {
    await this.deps.sync.setFlags(messageIds, action);
    this.touch(null, "flags");
    return this.snapshot();
  }

  // ---------------------------------------------------------------- 分组

  createGroup(input: MailGroupInput): Promise<MailSnapshot> {
    const name = input.name?.trim();
    if (!name) throw new Error("请填写分组名称。");
    this.assertGroupNameFree(name, null);
    this.deps.repository.createGroup({ ...input, name });
    this.touch(null, "group");
    return this.snapshot();
  }

  updateGroup(id: string, input: MailGroupInput): Promise<MailSnapshot> {
    const name = input.name?.trim();
    if (!name) throw new Error("请填写分组名称。");
    this.assertGroupNameFree(name, id);
    this.deps.repository.updateGroup(id, { ...input, name });
    this.touch(null, "group");
    return this.snapshot();
  }

  deleteGroup(id: string): Promise<MailSnapshot> {
    this.deps.repository.deleteGroup(id);
    this.touch(null, "group");
    return this.snapshot();
  }

  private assertGroupNameFree(name: string, ignoreId: string | null): void {
    const existing = this.deps.repository.listGroups().find((group) => group.name === name && group.id !== ignoreId);
    if (existing) throw new Error(`已经有一个叫「${name}」的分组。`);
  }

  // ---------------------------------------------------------------- 账号

  async addAccount(input: MailAccountInput): Promise<MailSnapshot> {
    const prepared = await this.prepareAccount(input);
    this.assertEmailFree(prepared.email);
    // 落库前必须连得上：宁可让人在表单里改，也不要留一个「加上了但连不通」的账号。
    const adapter = this.deps.adapters[prepared.protocol];
    if (adapter) {
      const checks = await adapter.test(
        await this.previewAccount(prepared),
        { password: input.password },
      );
      const failed = checks.filter((check) => !check.ok);
      if (failed.length) {
        throw new Error(`连接测试未通过，账号没有添加：${failed.map((check) => `${check.label}（${check.detail}）`).join("；")}`);
      }
    }
    const account = this.deps.repository.createAccount(prepared);
    if (input.password) await this.deps.credentials.save(account.id, { password: input.password });
    this.touch(account.id, "account");
    return this.snapshot();
  }

  async updateAccount(id: string, input: MailAccountInput): Promise<MailSnapshot> {
    const current = this.deps.repository.getAccount(id);
    if (!current) throw new Error("邮箱账号不存在。");
    const prepared = await this.prepareAccount(input, current);
    if (prepared.email !== current.email) this.assertEmailFree(prepared.email);
    const account = this.deps.repository.updateAccount(id, prepared);
    if (input.password) await this.deps.credentials.save(account.id, { password: input.password });
    this.touch(account.id, "account");
    return this.snapshot();
  }

  async removeAccount(id: string): Promise<MailSnapshot> {
    this.deps.repository.deleteAccount(id);
    await this.deps.credentials.clear(id);
    this.touch(id, "account");
    return this.snapshot();
  }

  private assertEmailFree(email: string): void {
    const existing = this.deps.repository.listAccounts().find((account) => account.email === email);
    if (existing) throw new Error(`${email} 已经添加过了。`);
  }

  /**
   * 表单只填了邮箱时，先用预设、再用 MX 记录补齐 IMAP / SMTP 服务器。
   * 企业自建域名（阿里/腾讯/网易企业邮）靠 MX 这一步才能识别出来。
   */
  private async prepareAccount(input: MailAccountInput, current?: MailAccount): Promise<MailAccountInput> {
    const email = input.email?.trim().toLowerCase() ?? "";
    if (!/^[^\s@<>@,;]+@[^\s@<>@,;]+\.[^\s@<>@,;]+$/.test(email)) throw new Error("请填写有效的邮箱地址。");
    const preset = inferImapPreset(email);
    const discovered = !input.imap && !current?.imap && !preset ? await this.discoverServer(email) : null;
    const imap = input.imap ?? current?.imap
      ?? (preset ? { host: preset.host, port: preset.port, secure: preset.secure } : null)
      ?? (discovered ? { host: discovered.host, port: discovered.port, secure: discovered.secure } : null);
    const smtp = input.smtp ?? current?.smtp
      ?? (preset?.smtp ? { ...preset.smtp } : null)
      ?? (discovered?.smtp ? { ...discovered.smtp } : null);
    if (input.protocol === "imap" && !imap) {
      throw new Error("没有识别到这个邮箱的服务器，请在高级设置里填写 IMAP 主机与端口。");
    }
    return {
      ...input,
      email,
      label: (input.label || current?.label || email).trim(),
      providerKey: input.providerKey ?? current?.providerKey ?? (preset ? email.slice(email.lastIndexOf("@") + 1) : "custom"),
      providerLabel: input.providerLabel ?? preset?.provider ?? discovered?.provider ?? current?.providerLabel ?? "自定义邮箱",
      imap,
      smtp,
    };
  }

  /** 域名识别：预设优先，其次 MX 记录反推；网络不可用时返回 null 而不是抛错。 */
  async discoverServer(emailOrDomain: string): Promise<MailDiscoveredServer | null> {
    try {
      return await (this.deps.discover ?? discoverMailServer)(emailOrDomain);
    } catch {
      return null;
    }
  }

  async testAccount(request: MailTestAccountRequest): Promise<MailTestAccountResult> {
    const account = request.accountId
      ? this.deps.repository.getAccount(request.accountId)
      : request.draft
        ? await this.previewAccount(request.draft)
        : undefined;
    if (!account) return { ok: false, checks: [{ label: "账号", ok: false, detail: "没有找到要测试的账号。" }] };
    const adapter = this.deps.adapters[account.protocol];
    if (!adapter) return { ok: false, checks: [{ label: "协议", ok: false, detail: `暂不支持 ${account.protocol}。` }] };
    const credentials: MailAdapterCredentials = request.accountId
      ? (await this.deps.credentials.read(account.id)) ?? {}
      : { password: request.draft?.password };
    if (request.draft?.password) credentials.password = request.draft.password;
    const checks = await adapter.test(account, credentials);
    return { ok: checks.every((check) => check.ok), checks };
  }

  /** 表单还没落库时的只读预览，用于「测试连接」。 */
  private async previewAccount(input: MailAccountInput): Promise<MailAccount> {
    const prepared = await this.prepareAccount(input);
    const now = Date.now();
    return {
      id: "draft",
      groupId: prepared.groupId,
      groupName: null,
      label: prepared.label ?? prepared.email,
      email: prepared.email,
      username: prepared.username ?? prepared.email,
      providerKey: prepared.providerKey ?? "custom",
      providerLabel: prepared.providerLabel ?? "自定义邮箱",
      protocol: prepared.protocol,
      imap: prepared.imap ?? null,
      smtp: prepared.smtp ?? null,
      oauth: prepared.oauth ?? null,
      color: prepared.color ?? null,
      allowDotsRead: Boolean(prepared.allowDotsRead),
      syncEnabled: prepared.syncEnabled !== false,
      status: "idle",
      lastSyncAt: null,
      lastError: null,
      unread: 0,
      createdAt: now,
    };
  }

  async startOAuth(request: MailOAuthRequest): Promise<MailOAuthResult> {
    if (!this.deps.oauth) {
      return { ok: false, account: null, error: "OAuth 授权组件尚未接入，请先用授权码方式添加账号。" };
    }
    try {
      const outcome = await this.deps.oauth.authorize(request.protocol, {
        clientId: request.clientId,
        clientSecret: request.clientSecret,
        tenantId: request.tenantId,
        proxyUrl: request.proxyUrl,
      });
      const email = outcome.email.trim().toLowerCase();
      const existing = this.deps.repository.listAccounts().find((account) => account.email === email);
      const input: MailAccountInput = {
        groupId: request.groupId ?? null,
        email,
        label: outcome.label ?? email,
        protocol: request.protocol,
        providerKey: request.protocol === "google" ? "gmail.com" : "outlook.com",
        providerLabel: request.protocol === "google" ? "Gmail" : "Outlook / Microsoft 365",
        oauth: {
          clientId: request.clientId,
          clientSecret: request.clientSecret,
          tenantId: request.tenantId,
          proxyUrl: request.proxyUrl,
        },
        allowDotsRead: false,
      };
      const account = existing
        ? this.deps.repository.updateAccount(existing.id, {
          ...input,
          id: existing.id,
          // 重新授权不重置用户起的名字与供应商标签。
          label: existing.label || input.label,
          providerLabel: existing.providerLabel || input.providerLabel,
        })
        : this.deps.repository.createAccount(input);
      await this.deps.credentials.save(account.id, { ...outcome.credentials });
      // 这次用到的 Client ID / Tenant / 代理记成默认值，下次不用再填。
      if (this.deps.oauthConfig && (request.clientId || request.clientSecret || request.tenantId || request.proxyUrl)) {
        const provider = request.protocol;
        await this.deps.oauthConfig.save({
          [provider]: {
            ...(request.clientId ? { clientId: request.clientId } : {}),
            ...(request.clientSecret ? { clientSecret: request.clientSecret } : {}),
            ...(request.tenantId ? { tenantId: request.tenantId } : {}),
            ...(request.proxyUrl ? { proxyUrl: request.proxyUrl } : {}),
          },
        } as Partial<MailOAuthConfig>);
      }
      this.touch(account.id, "account");
      return { ok: true, account, error: null };
    } catch (error) {
      return { ok: false, account: null, error: (error as Error).message };
    }
  }

  cancelOAuth(): void {
    this.deps.oauth?.cancel();
  }

  /**
   * 用本机 gws 已有的 Google 授权接入 Gmail：不开浏览器、不需要 Client ID。
   * 账号标记为 `providerKey: "gws"`，后续同步由 CLI 自己带授权。
   */
  async connectGwsGoogle(request: { groupId: string | null }): Promise<MailOAuthResult> {
    if (!this.deps.gwsGoogle) return { ok: false, account: null, error: "本机 gws 通道尚未接入。" };
    try {
      const profile = await this.deps.gwsGoogle.profile();
      const email = profile.email.trim().toLowerCase();
      if (!/^[^\s@<>@,;]+@[^\s@<>@,;]+\.[^\s@<>@,;]+$/.test(email)) return { ok: false, account: null, error: "gws 返回的邮箱地址不合法。" };
      const existing = this.deps.repository.listAccounts().find((account) => account.email === email);
      const input: MailAccountInput = {
        groupId: request.groupId,
        email,
        label: "Gmail（本机授权）",
        protocol: "google",
        providerKey: "gws",
        providerLabel: "Gmail · 本机 gws",
        allowDotsRead: existing?.allowDotsRead ?? false,
      };
      const account = existing
        ? this.deps.repository.updateAccount(existing.id, {
          ...input,
          id: existing.id,
          label: existing.label || input.label,
          providerLabel: existing.providerLabel || input.providerLabel,
        })
        : this.deps.repository.createAccount(input);
      this.touch(account.id, "account");
      return { ok: true, account, error: null };
    } catch (error) {
      return { ok: false, account: null, error: (error as Error).message };
    }
  }

  /** 添加账号弹窗用：显示「还没配置 Client ID」还是「已配置」。 */
  async oauthConfig(): Promise<MailOAuthConfig> {
    if (!this.deps.oauthConfig) {
      return {
        google: { clientId: "", clientSecret: "", tenantId: "", proxyUrl: "" },
        microsoft: { clientId: "", clientSecret: "", tenantId: "", proxyUrl: "" },
      };
    }
    return this.deps.oauthConfig.read();
  }

  /** 分步引导的落点：先存 Client ID，授权成功前也能保留。 */
  async saveOAuthConfig(patch: MailOAuthConfigPatch): Promise<MailOAuthConfig> {
    if (!this.deps.oauthConfig) {
      throw new Error("OAuth 配置存储尚未接入。");
    }
    return this.deps.oauthConfig.save(patch);
  }

  async credentialsState(): Promise<MailCredentialState> {
    return this.deps.credentials.state(this.deps.repository.listAccounts());
  }

  // ---------------------------------------------------------------- 同步 / 发送

  async sync(request: MailSyncRequest = {}): Promise<MailSyncResult> {
    const result = await this.deps.sync.syncAll(request);
    // 手动刷新过就把下一次自动刷新从此刻重新计时，别刚刷完又自动刷一遍。
    this.deps.autoSync?.noteManualRun();
    this.touch(null, "sync");
    return result;
  }

  /**
   * 定时后台同步：每轮结束都广播一次 `status`，让「上次刷新时间 / 连接状态」
   * 在界面上是真的在动；渲染层收到 `status` 只重读快照，不重查列表，
   * 所以不会像 `sync` 那样把整张列表重画一遍。
   */
  async backgroundSync(): Promise<{ ok: boolean; newMessages: number; skipped: number }> {
    const result = await this.deps.sync.syncAll({});
    if (result.newMessages > 0) this.touch(null, "sync");
    else this.touch(null, "status");
    return { ok: result.ok, newMessages: result.newMessages, skipped: result.skippedAccounts.length };
  }

  /** 自动刷新设置：界面打开设置抽屉时读它。 */
  syncSettings(): MailSyncSettings {
    return normalizeMailSyncSettings(this.deps.syncPreferences?.read());
  }

  /**
   * 保存自动刷新设置并立即生效：调度器按新间隔重排，界面拿到新配置。
   * 存储不可用时报错，而不是悄悄只改内存——下次启动就丢会让人以为是程序坏了。
   */
  async updateSyncSettings(patch: Partial<MailSyncSettings>): Promise<MailSyncSettings> {
    if (!this.deps.syncPreferences) throw new Error("邮箱设置存储尚未接入。");
    const saved = await this.deps.syncPreferences.save(patch);
    this.deps.autoSync?.reschedule();
    this.touch(null, "status");
    return saved;
  }

  async send(input: MailSendInput): Promise<MailSendResult> {
    const result = await this.deps.sync.send(input);
    if (result.ok) this.touch(input.accountId, "sync");
    return result;
  }

  /** 附件保存对话框需要的文件名与（可能尚未缓存的）源路径。 */
  attachmentSource(messageId: string, attachmentId: string): { filename: string; sourcePath: string } {
    const attachment = this.deps.repository.listAttachments(messageId).find((item) => item.id === attachmentId);
    if (!attachment) throw new Error("附件不存在或已被删除。");
    return { filename: attachment.filename, sourcePath: attachment.cachedPath ?? "" };
  }

  /** 复制到用户选的路径；同名覆盖由调用方的保存对话框决定。 */
  async saveAttachmentTo(messageId: string, attachmentId: string, targetPath: string): Promise<void> {
    const attachment = this.deps.repository.listAttachments(messageId).find((item) => item.id === attachmentId);
    if (!attachment) throw new Error("附件不存在或已被删除。");
    // 附件不再随正文一起下载：用户点了保存才按 part 拉一次，之后走本地缓存。
    const sourcePath = attachment.cachedPath ?? await this.deps.sync.ensureAttachmentCached(messageId, attachmentId);
    await copyFile(sourcePath, targetPath);
  }

  draftReply(request: MailDraftReplyRequest): Promise<MailDraftReplyResult> {
    return this.deps.sync.draftReply(request);
  }

  translate(messageId: string, target?: string): Promise<{ ok: boolean; text: string; error: string | null }> {
    const resolved = this.deps.repository.resolveMessageId(messageId);
    if (!resolved) return Promise.resolve({ ok: false, text: "", error: "邮件不存在。" });
    return this.deps.sync.translate(resolved, target);
  }

  // ---------------------------------------------------------------- Dots

  /** 交给 Dots 追踪：本地打标记，`mail_messages.dots_task_id` 存追踪态或对应任务 id。 */
  async trackMessage(messageId: string): Promise<MailSnapshot> {
    const resolved = this.deps.repository.resolveMessageId(messageId);
    const row = resolved ? this.deps.repository.getMessageRow(resolved) : undefined;
    if (!row) throw new Error("邮件不存在，可能已被新一轮同步替换，请刷新列表后重试。");
    const next = row.dotsTaskId ? null : TRACKED_SENTINEL;
    this.deps.sync.setDotsTask(row.id, next);
    this.touch(row.accountId, "dots");
    return this.snapshot();
  }

  /** 转成任务：落到 Dots 待办（标题 = 主题，备注 = 发件人 + 摘要）。 */
  async createTask(messageId: string): Promise<{ ok: boolean; taskId: string | null; error: string | null }> {
    const resolved = this.deps.repository.resolveMessageId(messageId);
    const row = resolved ? this.deps.repository.getMessageRow(resolved) : undefined;
    if (!row) return { ok: false, taskId: null, error: "邮件不存在。" };
    if (!this.deps.createTask) return { ok: false, taskId: null, error: "任务服务尚未接入。" };
    try {
      const taskId = await this.deps.createTask({
        title: row.subject || `处理来自 ${row.fromAddress} 的邮件`,
        note: [row.fromName && `${row.fromName} <${row.fromAddress}>`, row.snippet, `邮件 id: ${row.id}`].filter(Boolean).join("\n"),
      });
      this.deps.sync.setDotsTask(row.id, taskId);
      this.touch(row.accountId, "dots");
      return { ok: true, taskId, error: null };
    } catch (error) {
      return { ok: false, taskId: null, error: (error as Error).message };
    }
  }

  /** Dots 常驻可读的账号：必须显式打开 `allowDotsRead`，隐私邮箱不进模型上下文。 */
  dotsAccounts(): MailAccount[] {
    return this.deps.repository.listDotsAccounts();
  }

  /** Dots 常驻的最新邮件feed，只覆盖允许读取的账号。 */
  dotsRecent(limit = 10): Array<{ id: string; accountLabel: string; subject: string; from: string; receivedAt: number }> {
    const accounts = this.deps.repository.listDotsAccounts();
    if (!accounts.length) return [];
    const labels = new Map(accounts.map((account) => [account.id, account.label]));
    return this.deps.repository.recentMessages(accounts.map((account) => account.id), limit).map((message) => ({
      id: message.id,
      accountLabel: labels.get(message.accountId) ?? message.accountLabel,
      subject: message.subject,
      from: message.fromName || message.fromAddress,
      receivedAt: message.receivedAt,
    }));
  }

  /**
   * Dots 常驻的统一邮箱只读口：直接查本地库，不发一个网络请求。
   * 范围 = `listDotsAccounts()`（开了「允许 AI 读取」且未静音分组），IMAP / Gmail / Outlook 一视同仁。
   */
  listForDots(options: MailDotsListQuery = {}): MailDotsMail[] {
    const accounts = this.deps.repository.listDotsAccounts();
    if (!accounts.length) return [];
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 10), 1), 50);
    const accountIds = accounts.map((account) => account.id);
    const wantsSent = options.folderKind === "sent";
    const search = options.query?.trim();
    if (!search) {
      // 收件箱用 recentMessages（只取 inbox、按时间倒序）；发件箱走 sent 视图。
      const rows = wantsSent
        ? this.deps.repository.listMessages({ view: "sent", accountIds, limit, includeCounts: false }).messages
        : this.deps.repository.recentMessages(accountIds, limit);
      return rows.map((message) => this.toDotsMail(message));
    }
    const result = this.deps.repository.listMessages({
      view: "all",
      accountIds,
      search,
      limit,
      includeCounts: false,
    });
    return result.messages
      .filter((message) => (wantsSent ? message.folderKind === "sent" : message.folderKind !== "sent"))
      .map((message) => this.toDotsMail(message));
  }

  /**
   * 「未回音」扫描的只读快照：发件箱候选 + 同期收件箱候选 + 本人全部地址。
   *
   * 只覆盖开了「允许 AI 读取」的账号；判据不在这里，调用方拿 `EchoPolicy` 自己判，
   * 邮箱模块不反向依赖 Dots 的规则。
   */
  dotsWaitingMailbox(options: { now?: number; lookbackDays?: number } = {}): MailDotsWaitingMailbox {
    const selfAddresses = this.selfAddresses();
    const accounts = this.deps.repository.listDotsAccounts();
    if (!accounts.length) return { sent: [], inbox: [], selfAddresses };
    const now = options.now ?? Date.now();
    const days = Math.min(Math.max(Math.trunc(options.lookbackDays ?? 30), 1), 365);
    const since = now - days * 86_400_000;
    const accountIds = accounts.map(account => account.id);
    const sent = this.deps.repository.sentForWaiting(accountIds, since);
    if (!sent.length) return { sent: [], inbox: [], selfAddresses };
    // 回信不可能早于最早那封待判邮件的发出时间，窗口从那里开始即可，不必整段回看期都捞一遍。
    const replySince = sent.reduce((oldest, row) => Math.min(oldest, row.receivedAt), now);
    return {
      sent: sent.map(row => ({ id: row.id, accountId: row.accountId, subject: row.subject,
        sentAt: row.receivedAt, messageId: row.messageId, inReplyTo: row.inReplyTo,
        references: row.references, recipients: row.to })),
      inbox: this.deps.repository.inboxForWaiting(accountIds, replySince, 2_000).map(row => ({
        id: row.id, accountId: row.accountId, subject: row.subject, fromAddress: row.fromAddress,
        receivedAt: row.receivedAt, messageId: row.messageId, inReplyTo: row.inReplyTo, references: row.references,
      })),
      selfAddresses,
    };
  }

  /**
   * 「最近收到、要不要我回」的只读候选：收件箱行（含 To / 线程头 / 未读 / 摘要）
   * + 同期发件箱（判断我是不是已经回过了）+ 本人全部地址。
   */
  dotsActionableMailbox(options: { now?: number; hours?: number } = {}): MailDotsActionMailbox {
    const selfAddresses = this.selfAddresses();
    const accounts = this.deps.repository.listDotsAccounts();
    if (!accounts.length) return { mails: [], sent: [], selfAddresses };
    const now = options.now ?? Date.now();
    const hours = Math.min(Math.max(Math.trunc(options.hours ?? 24), 1), 168);
    const since = now - hours * 3_600_000;
    const accountIds = accounts.map(account => account.id);
    return {
      mails: this.deps.repository.inboxForWaiting(accountIds, since, 500).map(row => ({
        id: row.id, accountId: row.accountId, folderKind: row.folderKind, subject: row.subject,
        snippet: row.snippet, fromAddress: row.fromAddress, to: row.to, receivedAt: row.receivedAt,
        unread: row.unread, messageId: row.messageId,
      })),
      sent: this.deps.repository.sentForWaiting(accountIds, since, 200).map(row => ({
        id: row.id, accountId: row.accountId, subject: row.subject, sentAt: row.receivedAt,
        messageId: row.messageId, inReplyTo: row.inReplyTo, references: row.references, recipients: row.to,
      })),
      selfAddresses,
    };
  }

  /** 本人的全部邮箱地址：跨账号也算「发给自己」，所以不只取开了 Dots 读取的那几个。 */
  private selfAddresses(): string[] {
    return [...new Set(this.deps.repository.listAccounts()
      .map(account => account.email.trim().toLowerCase()).filter(Boolean))];
  }

  /**
   * Dots 追读正文：先按本地 id 定位，再按主题/关键词在最近邮件里匹配。
   * 全程 `markRead: false`，正文优先命中本地缓存，读不到才由同步层拉一次。
   */
  async readBodyForDots(query: { id?: string; subject?: string; query?: string }): Promise<MailDotsBody | null> {
    const readable = new Set(this.deps.repository.listDotsAccounts().map((account) => account.id));
    if (!readable.size) return null;
    const requestedId = query.id?.trim();
    const resolved = requestedId ? this.deps.repository.resolveMessageId(requestedId) : undefined;
    let row = resolved ? this.deps.repository.getMessageRow(resolved) : undefined;
    if (row && !readable.has(row.accountId)) row = undefined;
    if (!row) {
      // id 解析不出来时把它当成关键词（模型常把主题当 id 传），再退到主题/整句。
      const keyword = (query.subject ?? query.query ?? requestedId ?? "").trim().toLowerCase();
      // 关键词为空时按「最近一封」兜底，避免模型拿不到任何正文。
      const candidates = this.listForDots({ limit: 20, ...(keyword ? { query: keyword } : {}) });
      const match = keyword
        ? candidates.find((mail) => [mail.subject, mail.fromName, mail.fromAddress, mail.snippet]
          .some((field) => field.toLowerCase().includes(keyword)))
          ?? candidates[0]
        : candidates[0];
      row = match ? this.deps.repository.getMessageRow(match.id) : undefined;
    }
    if (!row) return null;
    const detail = await this.detail(row.id, { markRead: false });
    if (!detail) return null;
    const raw = detail.bodyText?.trim() || htmlToPlainText(detail.bodyHtml ?? "");
    const text = raw.length > DOTS_BODY_LIMIT ? raw.slice(0, DOTS_BODY_LIMIT) : raw;
    return {
      ...this.toDotsMail(detail),
      text,
      truncated: detail.bodyTruncated || raw.length > DOTS_BODY_LIMIT,
      attachments: detail.attachments.map((attachment) => attachment.filename),
    };
  }

  private toDotsMail(message: MailMessageSummary): MailDotsMail {
    return {
      id: message.id,
      accountId: message.accountId,
      accountLabel: message.accountLabel,
      folderKind: message.folderKind,
      subject: message.subject,
      from: message.fromName || message.fromAddress,
      fromName: message.fromName,
      fromAddress: message.fromAddress,
      receivedAt: message.receivedAt,
      snippet: message.snippet,
      unread: message.unread,
    };
  }
}

/** `dots_task_id` 的追踪态哨兵值；真实任务 id 与它互斥。 */
export const TRACKED_SENTINEL = "tracked";

export type { MailGroup };
