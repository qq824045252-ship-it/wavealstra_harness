import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type {
  MailAccount,
  MailDraftReplyRequest,
  MailDraftReplyResult,
  MailFlagAction,
  MailMessageDetail,
  MailSendInput,
  MailSendResult,
} from "../../shared/mail-domain";
import { oneLineSummary } from "../../shared/mail-domain";
import type { MailSyncResult } from "../../shared/mail-ipc";
import type { MailRepository } from "./MailRepository";
import {
  nextBackoffMs,
  type MailAdapter,
  type MailAdapterCredentials,
  type MailBodyPayload,
  type MailSyncCursor,
} from "./adapters/MailAdapter";

export interface MailSyncDeps {
  repository: MailRepository;
  /** `~/.mybuddy`，正文缓存写在 `<dir>/mail/bodies`。 */
  dir: string;
  adapters: Partial<Record<MailAccount["protocol"], MailAdapter>>;
  readCredentials: (accountId: string) => Promise<MailAdapterCredentials | undefined>;
  writeCredentials: (accountId: string, credentials: MailAdapterCredentials) => Promise<void>;
  /** 适配器在 401 刷新后交回的新令牌；由凭据存储落盘。 */
  takeRefreshed?: (accountId: string) => MailAdapterCredentials | undefined;
  /** AI 起草的模型接入点；未注入时退回本地模板。 */
  generate?: (context: MailDraftContext) => Promise<string>;
  /** AI 翻译的模型接入点；未注入时返回「不可用」。 */
  translate?: (input: { subject: string; text: string; target: string }) => Promise<string>;
  onChanged?: (accountId: string | null, reason: "sync" | "account" | "group" | "flags" | "ai" | "dots") => void;
  /** 账号进出「同步中」时通知：界面靠它显示哪个邮箱正在连。 */
  onStateChange?: () => void;
  now?: () => number;
  /** 同时同步几个账号，默认 2；IMAP 连接较重，别一次开太多。 */
  maxConcurrent?: number;
  /** 同步完成 / 列表加载后后台预取首屏正文；默认关闭，运行时显式打开。 */
  prefetch?: boolean;
}

interface BackoffState {
  attempts: number;
  nextAttemptAt: number;
  message: string;
}

/**
 * 正文缓存目录。v2 起换了目录：v1 里存的是 **未解码** 的 IMAP 段（quoted-printable/base64
 * 原文，界面上显示成 `=E5=8F=B7`），旧缓存不清理也没关系，换目录即整体失效、下次打开重取。
 */
const BODY_CACHE_DIR = "mail/bodies-v2";

/**
 * 同步编排：账号级增量同步、退避重试、正文按需缓存。
 *
 * 失败不静默：账号状态落到 `mail_accounts.status`，错误原文留在 `last_error`，
 * 并按指数退避推迟下一次尝试（30s 起，1h 封顶）。
 */
export class MailSyncService {
  private readonly failures = new Map<string, BackoffState>();
  /** 正在连接的账号：界面据此显示「同步中」，并发刷新据此跳过。 */
  private readonly inflight = new Set<string>();
  private readonly bodiesDir: string;
  /** 首屏正文预热：同一封不重复排、整轮最多每 60 秒触发一次。 */
  private readonly prefetching = new Set<string>();
  private lastPrefetchAt = 0;

  constructor(private readonly deps: MailSyncDeps) {
    this.bodiesDir = join(deps.dir, BODY_CACHE_DIR);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * 低优先级正文预取：列表加载后在后台把首屏未缓存的正文悄悄取回来，
   * 用户点开时直接命中缓存。失败静默——预取不该影响任何可见状态。
   */
  prefetchRecent(limit = 12): void {
    if (!this.deps.prefetch) return;
    const now = this.now();
    if (now - this.lastPrefetchAt < 60_000) return;
    this.lastPrefetchAt = now;
    const accountIds = this.deps.repository.listAccounts()
      .filter((account) => account.syncEnabled)
      .map((account) => account.id);
    if (!accountIds.length) return;
    const recent = this.deps.repository.recentMessages(accountIds, Math.max(1, limit));
    const queue = recent.filter((summary) => {
      if (this.prefetching.has(summary.id)) return false;
      const row = this.deps.repository.getMessageRow(summary.id);
      return Boolean(row) && !row?.bodyCached;
    });
    // 同时最多两个连接，避免和正在跑的同步抢 IMAP 配额。
    const lanes = [queue.filter((_, index) => index % 2 === 0), queue.filter((_, index) => index % 2 === 1)];
    void Promise.all(lanes.map(async (lane) => {
      for (const item of lane) {
        if (this.prefetching.has(item.id)) continue;
        this.prefetching.add(item.id);
        await this.loadBody(item.id).catch(() => undefined).finally(() => this.prefetching.delete(item.id));
      }
    })).catch(() => undefined);
  }

  /** 距离下次可重试还有多久；0 表示现在就能同步。 */
  retryAfterMs(accountId: string): number {
    const state = this.failures.get(accountId);
    if (!state) return 0;
    return Math.max(0, state.nextAttemptAt - this.now());
  }

  /** 这个账号此刻是不是正在连服务器。 */
  isSyncing(accountId: string): boolean {
    return this.inflight.has(accountId);
  }

  /** 最近一次失败的原文与退避到期时间；没失败过为 undefined。 */
  failureOf(accountId: string): { message: string; nextAttemptAt: number } | undefined {
    const state = this.failures.get(accountId);
    return state ? { message: state.message, nextAttemptAt: state.nextAttemptAt } : undefined;
  }

  async syncAll(request: { accountIds?: string[]; full?: boolean } = {}): Promise<MailSyncResult> {
    const accounts = this.deps.repository.listAccounts()
      .filter((account) => account.syncEnabled && (!request.accountIds?.length || request.accountIds.includes(account.id)));
    const result: MailSyncResult = { ok: true, syncedAccounts: 0, newMessages: 0, skippedAccounts: [], errors: [] };
    const limit = Math.max(1, this.deps.maxConcurrent ?? 2);
    for (let index = 0; index < accounts.length; index += limit) {
      const batch = accounts.slice(index, index + limit);
      const settled = await Promise.all(batch.map(async (account) => {
        const outcome = await this.syncAccount(account, { full: request.full });
        return { account, outcome };
      }));
      for (const { account, outcome } of settled) {
        if (outcome.skipped) {
          result.skippedAccounts.push(account.id);
          continue;
        }
        if (outcome.ok) {
          result.syncedAccounts += 1;
          result.newMessages += outcome.newMessages;
        } else {
          result.errors.push({ accountId: account.id, message: outcome.error ?? "同步失败" });
        }
      }
    }
    result.ok = result.errors.length === 0;
    // 顺手把上次没推成功的标记试探一次（退避没到期的不会出队）。
    await this.drainFlagRetries().catch(() => undefined);
    // 同步完成后低优先级预取首屏正文：用户点开时直接命中缓存，不现场冷拉。
    this.prefetchRecent(12);
    return result;
  }

  async syncAccount(
    account: MailAccount,
    options: { full?: boolean } = {},
  ): Promise<{ ok: boolean; newMessages: number; error: string | null; skipped?: boolean }> {
    // 同一账号同时只连一次：自动刷新与手动刷新撞车时，后到的直接跳过，
    // 既不会把 IMAP 连接池打爆，也不会让两个游标互相覆盖。
    if (this.inflight.has(account.id)) return { ok: true, newMessages: 0, error: null, skipped: true };
    this.inflight.add(account.id);
    this.deps.onStateChange?.();
    try {
      return await this.runSync(account, options);
    } finally {
      this.inflight.delete(account.id);
      this.deps.onStateChange?.();
    }
  }

  private async runSync(
    account: MailAccount,
    options: { full?: boolean },
  ): Promise<{ ok: boolean; newMessages: number; error: string | null }> {
    const adapter = this.deps.adapters[account.protocol];
    if (!adapter) {
      const error = `暂不支持 ${account.protocol} 协议的同步。`;
      this.deps.repository.setAccountStatus(account.id, "error", error);
      return { ok: false, newMessages: 0, error };
    }
    const wait = this.retryAfterMs(account.id);
    if (wait > 0 && !options.full) {
      const state = this.failures.get(account.id);
      return { ok: false, newMessages: 0, error: `${state?.message ?? "上次同步失败"}（${Math.ceil(wait / 1000)} 秒后可重试）` };
    }

    const credentials = await this.deps.readCredentials(account.id);
    const needsCredentials = adapter.requiresCredentials?.(account) ?? true;
    if (needsCredentials && (!credentials || (!credentials.password && !credentials.accessToken && !credentials.refreshToken))) {
      const error = "还没有保存授权码或 OAuth 授权，请先在账号设置里补齐。";
      this.deps.repository.setAccountStatus(account.id, "auth-required", error);
      return { ok: false, newMessages: 0, error };
    }
    // gws 这类外部授权通道允许「空凭据」：适配器自己持有访问权限。
    const usableCredentials = credentials ?? {};

    this.deps.repository.setAccountStatus(account.id, "syncing", null);
    try {
      const request = {
        full: options.full,
        limit: 60,
        cursors: this.buildCursors(account, adapter.protocol),
      };
      const synced = await adapter.sync(account, usableCredentials, request);
      if (synced.folders.length) this.deps.repository.upsertFolders(account.id, synced.folders);
      const created = this.deps.repository.upsertMessages(account.id, synced.messages);
      this.persistCursor(account.id, synced.cursors);
      await this.persistRefreshed(account.id);
      this.failures.delete(account.id);
      this.deps.repository.setAccountStatus(account.id, "idle", synced.warnings.length ? synced.warnings.join("；") : null, this.now());
      this.deps.onChanged?.(account.id, "sync");
      return { ok: true, newMessages: created, error: null };
    } catch (error) {
      const message = (error as Error).message || "同步失败";
      const attempts = (this.failures.get(account.id)?.attempts ?? 0) + 1;
      this.failures.set(account.id, { attempts, nextAttemptAt: this.now() + nextBackoffMs(attempts), message });
      this.deps.repository.setAccountStatus(account.id, "error", message);
      this.deps.onChanged?.(account.id, "sync");
      return { ok: false, newMessages: 0, error: message };
    }
  }

  private buildCursors(account: MailAccount, protocol: MailAdapter["protocol"]): MailSyncCursor[] {
    if (protocol !== "imap") {
      const stored = this.deps.repository.getSyncCursor(account.id);
      return stored ? [{ kind: stored.kind, value: stored.value }] : [];
    }
    return this.deps.repository.listFolders(account.id).map((folder) => {
      return {
        kind: "imap-uid" as const,
        value: String(this.lastUid(account.id, folder.path)),
        folderPath: folder.path,
        uidValidity: folder.uidValidity ?? undefined,
      };
    });
  }

  /** IMAP 的增量锚点：该文件夹里已有的最大 UID。 */
  private lastUid(accountId: string, folderPath: string): number {
    const row = this.deps.repository.highestUid(accountId, folderPath);
    return row;
  }

  private persistCursor(accountId: string, cursors: MailSyncCursor[]): void {
    const cloud = cursors.find((cursor) => cursor.kind !== "imap-uid");
    if (cloud) this.deps.repository.setSyncCursor(accountId, cloud.kind, cloud.value);
  }

  private async persistRefreshed(accountId: string): Promise<void> {
    const refreshed = this.deps.takeRefreshed?.(accountId);
    if (refreshed) await this.deps.writeCredentials(accountId, refreshed);
  }

  /** 只有落在当前 `bodiesDir` 里的缓存才算数：换过版本目录后，旧正文自然失效重取。 */
  private isCurrentBodyCache(filePath: string): boolean {
    try {
      const relativePath = relative(this.bodiesDir, filePath);
      return Boolean(relativePath) && !relativePath.startsWith("..") && !isAbsolute(relativePath);
    } catch {
      return false;
    }
  }

  /**
   * 正文按需缓存：第一次打开邮件时拉取并写 `<dir>/mail/bodies-v2/<messageId>.json`，
   * 之后切视图、重启都直接读盘，不再打服务器。
   */
  async loadBody(messageId: string): Promise<{ text: string; html: string | null; truncated: boolean }> {
    const row = this.deps.repository.getMessageRow(messageId);
    if (!row) throw new Error("邮件不存在或已被删除。");
    // 旧的缓存可能带着「截断」标记：忽略它重新拉一次完整正文。
    // 另外只认**当前缓存目录**里的文件：换过版本后旧路径存的是未解码的 QP 原文，
    // 必须当缓存未命中重取，否则界面会一直显示 `=E5=8F=B7`。
    if (row.bodyCached && row.bodyPath && !row.bodyTruncated && this.isCurrentBodyCache(row.bodyPath)) {
      try {
        const cached = JSON.parse(await readFile(row.bodyPath, "utf8")) as { text?: string; html?: string | null; truncated?: boolean };
        return { text: cached.text ?? "", html: cached.html ?? null, truncated: Boolean(cached.truncated) };
      } catch {
        /* 缓存坏了就重新拉一次 */
      }
    }
    const account = this.deps.repository.getAccount(row.accountId);
    if (!account) throw new Error("邮件所属账号已被删除。");
    const adapter = this.deps.adapters[account.protocol];
    if (!adapter) throw new Error(`暂不支持 ${account.protocol} 协议的正文读取。`);
    const credentials = await this.deps.readCredentials(account.id);
    if (!credentials && (adapter.requiresCredentials?.(account) ?? true)) throw new Error("账号凭据缺失，请重新填写授权码。");
    const payload: MailBodyPayload = await adapter.fetchBody(account, credentials ?? {}, {
      remoteId: row.uid,
      folderPath: row.folderPath,
      messageId: row.messageId,
    });
    await mkdir(this.bodiesDir, { recursive: true });
    const bodyPath = join(this.bodiesDir, `${messageId}.json`);
    await writeFile(bodyPath, JSON.stringify({ text: payload.text, html: payload.html, truncated: payload.truncated }), "utf8");
    this.deps.repository.setBodyCache(messageId, { bodyPath, truncated: payload.truncated, snippet: payload.snippet });
    // 附件落盘：≤8MB 的随正文一起缓存，超过的只留元数据（点下载时再提示重新拉取）。
    const attachmentsDir = join(this.deps.dir, "mail", "attachments", messageId);
    const attachments: Array<{
      filename: string;
      mimeType: string;
      sizeBytes: number;
      contentId: string | null;
      partId: string | null;
      cachedPath: string | null;
    }> = [];
    for (const [index, attachment] of payload.attachments.entries()) {
      let cachedPath: string | null = null;
      if (attachment.content && attachment.content.length) {
        await mkdir(attachmentsDir, { recursive: true });
        const safeName = attachment.filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 80) || `attachment-${index + 1}`;
        const filePath = join(attachmentsDir, `${index + 1}-${safeName}`);
        await writeFile(filePath, attachment.content);
        cachedPath = filePath;
      }
      attachments.push({
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        contentId: attachment.contentId,
        partId: attachment.partId,
        cachedPath,
      });
    }
    this.deps.repository.replaceAttachments(messageId, attachments);
    this.deps.onChanged?.(account.id, "ai");
    return { text: payload.text, html: payload.html, truncated: payload.truncated };
  }

  /**
   * 附件按需缓存：列表与正文不再整封下载，用户点「另存」时才按 part 取一次。
   * 取到后落盘并回写 `cached_path`，下次保存直接用本地文件。
   */
  async ensureAttachmentCached(messageId: string, attachmentId: string): Promise<string> {
    const row = this.deps.repository.getMessageRow(messageId);
    if (!row) throw new Error("邮件不存在或已被删除。");
    const attachment = this.deps.repository.listAttachments(messageId).find((item) => item.id === attachmentId);
    if (!attachment) throw new Error("附件不存在或已被删除。");
    if (attachment.cachedPath) return attachment.cachedPath;
    if (!attachment.partId) throw new Error("这封邮件的附件缺少 part 标识，无法按需下载。");
    const account = this.deps.repository.getAccount(row.accountId);
    if (!account) throw new Error("邮件所属账号已被删除。");
    const adapter = this.deps.adapters[account.protocol];
    if (!adapter?.fetchAttachment) throw new Error("这个账号不支持按需下载附件，请重新打开邮件后再试。");
    const credentials = await this.deps.readCredentials(account.id);
    if (!credentials && (adapter.requiresCredentials?.(account) ?? true)) throw new Error("账号凭据缺失，请重新填写授权码。");
    const content = await adapter.fetchAttachment(account, credentials ?? {}, {
      folderPath: row.folderPath,
      remoteId: row.uid,
      partId: attachment.partId,
    });
    const dir = join(this.deps.dir, "mail", "attachments", messageId);
    await mkdir(dir, { recursive: true });
    const safeName = attachment.filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 80) || "attachment";
    const filePath = join(dir, `${safeName}`);
    await writeFile(filePath, content);
    this.deps.repository.setAttachmentCached(attachment.id, filePath);
    return filePath;
  }

  /** 阅读区 DTO：正文 + 附件 + 账号/分组上下文一次给全。 */
  async detail(messageId: string, options: { markRead?: boolean } = {}): Promise<MailMessageDetail | null> {
    const row = this.deps.repository.getMessageRow(messageId);
    if (!row) return null;
    if (options.markRead && !row.isRead) await this.setFlags([messageId], "read");
    const body = await this.loadBody(messageId);
    const refreshed = this.deps.repository.getMessageRow(messageId) ?? row;
    const account = this.deps.repository.getAccount(refreshed.accountId);
    return {
      id: refreshed.id,
      accountId: refreshed.accountId,
      accountLabel: account?.label ?? refreshed.accountId,
      groupId: account?.groupId ?? null,
      groupName: account?.groupName ?? null,
      folderPath: refreshed.folderPath,
      folderKind: refreshed.folderKind,
      subject: refreshed.subject,
      fromName: refreshed.fromName,
      fromAddress: refreshed.fromAddress,
      snippet: refreshed.snippet,
      receivedAt: refreshed.receivedAt,
      unread: !refreshed.isRead,
      starred: refreshed.isStarred,
      hasAttachments: refreshed.hasAttachments,
      aiCategory: refreshed.aiCategory,
      aiSummary: refreshed.aiSummary,
      dotsTaskId: refreshed.dotsTaskId,
      messageId: refreshed.messageId,
      inReplyTo: refreshed.inReplyTo,
      to: refreshed.to,
      cc: refreshed.cc,
      sizeBytes: refreshed.sizeBytes,
      bodyHtml: body.html,
      bodyText: body.text,
      bodyTruncated: body.truncated,
      attachments: this.deps.repository.listAttachments(messageId).map((attachment) => ({
        id: attachment.id,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        contentId: attachment.contentId,
        cachedPath: attachment.cachedPath,
      })),
    };
  }

  /** 先改本地索引（立即生效），再把标记推回服务器（失败只记录，不回滚界面）。 */
  async setFlags(messageIds: string[], action: MailFlagAction): Promise<void> {
    if (!messageIds.length) return;
    this.deps.repository.setFlags(messageIds, action);
    this.deps.onChanged?.(null, "flags");
    // 先把本地改完就返回：远端推送放到后台，打开邮件时不再等一次网络往返。
    void this.pushFlags(messageIds, action);
  }

  /** 后台把标记推回服务器；失败进补偿队列，不阻塞界面。 */
  private async pushFlags(messageIds: string[], action: MailFlagAction): Promise<void> {
    const byAccount = new Map<string, Array<{ messageId: string; remoteId: string; folderPath: string }>>();
    for (const id of messageIds) {
      const row = this.deps.repository.getMessageRow(id);
      if (!row) continue;
      const list = byAccount.get(row.accountId) ?? [];
      list.push({ messageId: row.id, remoteId: row.uid, folderPath: row.folderPath });
      byAccount.set(row.accountId, list);
    }
    for (const [accountId, targets] of byAccount) {
      const account = this.deps.repository.getAccount(accountId);
      const adapter = account ? this.deps.adapters[account.protocol] : undefined;
      if (!account || !adapter) continue;
      try {
        const credentials = await this.deps.readCredentials(accountId);
        if (!credentials && (adapter.requiresCredentials?.(account) ?? true)) continue;
        await adapter.setFlags(account, credentials ?? {}, targets, action);
        await this.persistRefreshed(accountId);
      } catch (error) {
        const message = (error as Error).message || "标记同步失败";
        this.deps.repository.setAccountStatus(accountId, "error", `标记未同步到服务器：${message}`);
        // 本地已经改好，远端失败进补偿队列，由 drainFlagRetries 按指数退避重试。
        const nextAttempt = this.now() + nextBackoffMs(0);
        for (const target of targets) this.deps.repository.enqueueFlagRetry(target.messageId, action, message, nextAttempt);
      }
    }
  }

  /**
   * 补偿队列出队：按「账号 + 动作」聚合后重推。
   * 成功即删除，失败按指数退避改下次时间，不会因为一条坏邮件卡住整个队列。
   */
  async drainFlagRetries(): Promise<{ sent: number; failed: number }> {
    const now = this.now();
    const due = this.deps.repository.dueFlagRetries(now);
    if (!due.length) return { sent: 0, failed: 0 };
    const groups = new Map<string, {
      accountId: string;
      action: MailFlagAction;
      attempts: number;
      rows: Array<{ id: number; remoteId: string; folderPath: string }>;
    }>();
    for (const row of due) {
      const message = this.deps.repository.getMessageRow(row.message_id);
      if (!message) {
        this.deps.repository.dropFlagRetry(row.id);
        continue;
      }
      const key = `${message.accountId}\u0000${row.action}`;
      const group = groups.get(key) ?? { accountId: message.accountId, action: row.action, attempts: row.attempts, rows: [] };
      group.attempts = Math.max(group.attempts, row.attempts);
      group.rows.push({ id: row.id, remoteId: message.uid, folderPath: message.folderPath });
      groups.set(key, group);
    }

    let sent = 0;
    let failed = 0;
    for (const group of groups.values()) {
      const account = this.deps.repository.getAccount(group.accountId);
      const adapter = account ? this.deps.adapters[account.protocol] : undefined;
      if (!account || !adapter) continue;
      try {
        const credentials = await this.deps.readCredentials(group.accountId);
        if (!credentials && (adapter.requiresCredentials?.(account) ?? true)) throw new Error("账号凭据缺失");
        await adapter.setFlags(account, credentials ?? {}, group.rows, group.action);
        await this.persistRefreshed(group.accountId);
        for (const row of group.rows) this.deps.repository.dropFlagRetry(row.id);
        sent += group.rows.length;
      } catch (error) {
        const message = (error as Error).message || "标记同步失败";
        const attempts = group.attempts + 1;
        const nextAttempt = this.now() + nextBackoffMs(attempts);
        for (const row of group.rows) this.deps.repository.bumpFlagRetry(row.id, attempts, message, nextAttempt);
        failed += group.rows.length;
      }
    }
    if (sent || failed) this.deps.onChanged?.(null, "flags");
    return { sent, failed };
  }

  /** 侧栏/诊断用：还有多少条标记没推到服务器。 */
  pendingFlagRetries(): number {
    return this.deps.repository.pendingFlagRetryCount();
  }

  async send(input: MailSendInput): Promise<MailSendResult> {
    const account = this.deps.repository.getAccount(input.accountId);
    if (!account) return { ok: false, messageId: null, error: "发件账号不存在。" };
    const adapter = this.deps.adapters[account.protocol];
    if (!adapter) return { ok: false, messageId: null, error: `暂不支持 ${account.protocol} 协议发信。` };
    const credentials = await this.deps.readCredentials(account.id);
    if (!credentials && (adapter.requiresCredentials?.(account) ?? true)) {
      return { ok: false, messageId: null, error: "账号凭据缺失，请先填写授权码。" };
    }
    const to = input.to.map((item) => item.trim()).filter(Boolean);
    if (!to.length) return { ok: false, messageId: null, error: "请填写收件人。" };
    if (!input.subject.trim()) return { ok: false, messageId: null, error: "请填写主题。" };
    try {
      const replyId = input.replyToMessageId ? this.deps.repository.resolveMessageId(input.replyToMessageId) : undefined;
      const reply = replyId ? this.deps.repository.getMessageRow(replyId) : undefined;
      const result = await adapter.send(account, credentials ?? {}, {
        to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject,
        text: input.bodyText,
        inReplyTo: reply?.messageId ?? undefined,
        references: reply?.messageId ? [reply.messageId] : undefined,
      });
      await this.persistRefreshed(account.id);
      this.deps.onChanged?.(account.id, "sync");
      return { ok: true, messageId: result.messageId, error: null };
    } catch (error) {
      return { ok: false, messageId: null, error: (error as Error).message };
    }
  }

  /**
   * AI 起草回复：模型接入点留成 `generate` 钩子；没有钩子时退回本地模板，
   * 明确标记 `fallback: true`，不让用户以为模型真的写过。
   */
  async draftReply(request: MailDraftReplyRequest): Promise<MailDraftReplyResult> {
    const detail = await this.detail(request.messageId, { markRead: false });
    if (!detail) return { ok: false, text: "", fallback: true, error: "邮件不存在。" };
    const intent = request.intent?.trim();
    if (!this.deps.generate) {
      return { ok: true, text: templateReply(detail, intent), fallback: true, error: null };
    }
    try {
      const text = await this.deps.generate({
        subject: detail.subject,
        from: detail.fromAddress,
        body: detail.bodyText ?? detail.snippet,
        intent,
        tone: request.tone ?? "concise",
      });
      return { ok: true, text: text.trim(), fallback: false, error: null };
    } catch (error) {
      return { ok: true, text: templateReply(detail, intent), fallback: true, error: (error as Error).message };
    }
  }

  /** 一键翻译正文：不改邮件内容，只回一份译文给右栏展示。 */
  async translate(messageId: string, target = "简体中文"): Promise<{ ok: boolean; text: string; error: string | null }> {
    const detail = await this.detail(messageId, { markRead: false });
    if (!detail) return { ok: false, text: "", error: "邮件不存在。" };
    if (!this.deps.translate) return { ok: false, text: "", error: "还没有配置模型，无法翻译。" };
    const source = (detail.bodyText ?? "").trim() || detail.snippet;
    if (!source) return { ok: false, text: "", error: "这封邮件没有可翻译的正文。" };
    try {
      const text = await this.deps.translate({ subject: detail.subject, text: source, target });
      return { ok: true, text: text.trim(), error: null };
    } catch (error) {
      return { ok: false, text: "", error: (error as Error).message };
    }
  }

  /** 交给 Dots 追踪 / 转成任务时，把本地标记落到邮件行上。 */
  setDotsTask(messageId: string, taskId: string | null): void {
    this.deps.repository.setDotsTask(messageId, taskId);
    this.deps.onChanged?.(null, "dots");
  }
}

export interface MailDraftContext {
  subject: string;
  from: string;
  body: string;
  intent?: string;
  tone: "concise" | "friendly" | "formal";
}

/** 没有模型时的本地草稿：直接可编辑，不假装是 AI 生成的。 */
export function templateReply(detail: { fromName: string; subject: string; bodyText: string | null; snippet: string }, intent?: string): string {
  const greeting = detail.fromName ? `${detail.fromName}，您好：` : "您好：";
  const summary = oneLineSummary(detail.bodyText ?? detail.snippet, 40);
  const body = intent?.trim()
    || (summary ? `已收到「${detail.subject}」，我们正在处理，稍后给出完整答复。` : "已收到您的邮件，我们正在处理，稍后给出完整答复。");
  return `${greeting}\n\n${body}\n\n如有出入请随时指出。\n\n（此草稿由本地模板生成，请确认后发送）`;
}
