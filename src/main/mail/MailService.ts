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
  MailMessageDetail,
  MailDiscoveredServer,
  MailOAuthConfigPatch,
  MailSendInput,
  MailSendResult,
  MailSnapshot,
} from "../../shared/mail-domain";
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

export type MailChangeReason = "sync" | "account" | "group" | "flags" | "ai" | "dots";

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
    return {
      groups: this.deps.repository.listGroups(),
      accounts,
      counts: this.deps.repository.counts(),
      credentials,
      aiAvailable: this.deps.aiAvailable?.() ?? false,
      revision: this.revision,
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
    this.touch(null, "sync");
    return result;
  }

  /**
   * 定时后台同步：只在真有新邮件或出错时广播，平时安静轮询不刷界面。
   * 与手动 `sync()` 分开，避免每 10 分钟把列表重查一遍。
   */
  async backgroundSync(): Promise<{ ok: boolean; newMessages: number }> {
    const result = await this.deps.sync.syncAll({});
    if (result.newMessages > 0 || !result.ok) this.touch(null, "sync");
    return { ok: result.ok, newMessages: result.newMessages };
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
}

/** `dots_task_id` 的追踪态哨兵值；真实任务 id 与它互斥。 */
export const TRACKED_SENTINEL = "tracked";

export type { MailGroup };
