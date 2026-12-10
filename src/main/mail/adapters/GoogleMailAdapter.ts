import type {
  MailAccount,
  MailAddress,
  MailFlagAction,
  MailFolderKind,
} from "../../../shared/mail-domain";
import type { MailFolderWrite, MailMessageWrite } from "../MailRepository";
import {
  splitAddress,
  snippetOf,
  truncateBody,
  type MailAdapter,
  type MailAdapterCheck,
  type MailAdapterCredentials,
  type MailAdapterSyncRequest,
  type MailAdapterSyncResult,
  type MailBodyPayload,
  type MailBodyRef,
  type MailFlagTarget,
  type MailOutgoingMessage,
  type MailSyncCursor,
} from "./MailAdapter";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  authorizedRequest,
  htmlToPlainText,
  isAuthorizationError,
  requireOk,
  resolveOAuthClient,
  stripAngleBrackets,
  type MailHttpResult,
  type OAuthClientConfig,
  type OAuthClientContext,
} from "../MailOAuth";

/**
 * Gmail API v1 适配器。
 *
 * 与 IMAP 的差异：
 * - 没有 UID，也没有「文件夹」：`uid` 直接用 Gmail message id，文件夹用 label id；
 * - 增量靠 historyId 游标，historyId 失效（404）时退化为全量一次，而不是报错卡死；
 * - 归档 = 摘掉 INBOX 标签，所以 `setFlags` 与「移动文件夹」是同一套 modify 调用。
 */

const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

/** Gmail 的元数据请求头；缺了 Message-ID / Date 就没法串线程和排序。 */
const METADATA_HEADERS = ["Subject", "From", "To", "Cc", "Date", "Message-ID"] as const;

/** 系统标签 → 左侧文件夹类型；其余（含自定义标签）一律当普通文件夹。 */
const LABEL_KINDS: Record<string, MailFolderKind> = {
  INBOX: "inbox",
  SENT: "sent",
  DRAFT: "drafts",
  TRASH: "trash",
  SPAM: "junk",
};

/** 只同步收件箱与已发送；草稿 / 垃圾箱等用户点开再按需处理。 */
const SYNC_TARGETS: ReadonlyArray<{ path: string; kind: MailFolderKind; query: string }> = [
  { path: "INBOX", kind: "inbox", query: "in:inbox" },
  { path: "SENT", kind: "sent", query: "in:sent" },
];

const UNKNOWN_FOLDER: GoogleMessageHint = { folderPath: "INBOX", folderKind: "inbox" };

/** 每批并发取多少封邮件头：Gmail 单账号配额有限，5 个一批不会触发限流。 */
const METADATA_BATCH_SIZE = 5;

/** Gmail 的 messages.list / history.list 单次 maxResults 上限就是 500，超了直接 400。 */
const GMAIL_MAX_RESULTS = 500;

export interface GoogleAdapterHooks {
  /** 测试注入：默认用全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试注入：控制「过期前 60 秒」的判断基准。 */
  now?: () => number;
  /**
   * 本机 gws 通道：存在时不再走 OAuth REST，也不需要任何凭据。
   * 参数形状与适配器内部的 request 一致，便于两条通道共用映射逻辑。
   */
  requester?: (request: {
    path: string;
    method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    query?: Record<string, string | number | readonly string[] | undefined>;
    body?: string;
  }) => Promise<MailHttpResult>;
}

export function gmailLabelKind(labelId: string): MailFolderKind {
  return LABEL_KINDS[labelId.toUpperCase()] ?? "folder";
}

export interface GoogleMessageHint {
  folderPath: string;
  folderKind: MailFolderKind;
}

/** 从 labelIds 反推真实所在文件夹：同一条消息可能同时在 INBOX 与自定义标签里。 */
function folderForLabels(labelIds: readonly string[], hint: GoogleMessageHint): GoogleMessageHint {
  const upper = labelIds.map((id) => id.toUpperCase());
  if (upper.includes("SENT")) return { folderPath: "SENT", folderKind: "sent" };
  if (upper.includes("INBOX")) return { folderPath: "INBOX", folderKind: "inbox" };
  return hint;
}

function headerMap(payload: unknown): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of asArray(asRecord(payload)?.headers)) {
    const header = asRecord(entry);
    const name = asString(header?.name)?.trim().toLowerCase();
    const value = asString(header?.value);
    if (name && value !== null) map.set(name, value);
  }
  return map;
}

/** 按逗号拆地址簿，跳过引号 / 尖括号里的逗号（`"Doe, John" <x@y>` 不能拆坏）。 */
export function splitAddressList(raw: string | null | undefined): MailAddress[] {
  if (!raw) return [];
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let angled = false;
  for (const char of raw) {
    if (char === '"') quoted = !quoted;
    else if (char === "<" && !quoted) angled = true;
    else if (char === ">" && !quoted) angled = false;
    if (char === "," && !quoted && !angled) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current);
  return parts
    .map((part) => splitAddress(part))
    .filter((address) => Boolean(address.address) || Boolean(address.name));
}

function dateHeaderToMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Gmail `messages.get` 回包 → 仓储写入结构（纯函数，便于单测）。
 * `hint` 是调用方已经知道的文件夹，labelIds 里能看出来时以 labelIds 为准。
 */
export function toGoogleMessageWrite(message: unknown, hint: GoogleMessageHint): MailMessageWrite | null {
  const record = asRecord(message);
  const id = asString(record?.id)?.trim() ?? "";
  if (!id) return null;
  const labelIds = asArray(record?.labelIds)
    .map((entry) => asString(entry))
    .filter((entry): entry is string => Boolean(entry));
  const folder = folderForLabels(labelIds, hint);
  const headers = headerMap(record?.payload);
  const from = splitAddress(headers.get("from") ?? "");
  const internalDate = asNumber(record?.internalDate);
  const headerDate = dateHeaderToMs(headers.get("date"));
  const receivedAt = internalDate ?? headerDate ?? Date.now();
  return {
    uid: id,
    folderPath: folder.folderPath,
    folderKind: folder.folderKind,
    messageId: headers.get("message-id") ?? null,
    inReplyTo: null,
    subject: headers.get("subject") ?? "",
    fromName: from.name,
    fromAddress: from.address,
    to: splitAddressList(headers.get("to")),
    cc: splitAddressList(headers.get("cc")),
    snippet: asString(record?.snippet)?.trim() ?? "",
    receivedAt,
    sizeBytes: asNumber(record?.sizeEstimate) ?? 0,
    hasAttachments: false,
    isRead: !labelIds.includes("UNREAD"),
    isStarred: labelIds.includes("STARRED"),
  };
}

/** 标记动作 → Gmail 标签增删。gmail.modify 权限覆盖已读 / 星标 / 归档三件事。 */
export function googleFlagDelta(action: MailFlagAction): { addLabelIds: string[]; removeLabelIds: string[] } {
  switch (action) {
    case "read":
      return { addLabelIds: [], removeLabelIds: ["UNREAD"] };
    case "unread":
      return { addLabelIds: ["UNREAD"], removeLabelIds: [] };
    case "star":
      return { addLabelIds: ["STARRED"], removeLabelIds: [] };
    case "unstar":
      return { addLabelIds: [], removeLabelIds: ["STARRED"] };
    case "archive":
      return { addLabelIds: [], removeLabelIds: ["INBOX"] };
    case "unarchive":
      return { addLabelIds: ["INBOX"], removeLabelIds: [] };
  }
}

/** Gmail：OAuth 账号（协议名 `google`）。 */
export class GoogleMailAdapter implements MailAdapter {
  readonly protocol = "google" as const;

  constructor(private readonly hooks: GoogleAdapterHooks = {}) {}

  /** 走本机 gws 的账号凭据由 CLI 自己维护，不要 Token；OAuth 账号必须有 Token。 */
  requiresCredentials(account: MailAccount): boolean {
    return account.providerKey !== "gws";
  }

  private clientConfig(account: MailAccount): OAuthClientConfig {
    return resolveOAuthClient(account, "google");
  }

  private context(account: MailAccount): OAuthClientContext {
    const client = this.clientConfig(account);
    return {
      provider: "google",
      accountId: account.id,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      tenantId: client.tenantId,
      proxyUrl: client.proxyUrl,
      fetchImpl: this.hooks.fetchImpl,
      now: this.hooks.now,
    };
  }

  private async request(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    options: {
      path: string;
      method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      query?: Record<string, string | number | readonly string[] | undefined>;
      body?: string;
      label?: string;
    },
  ): Promise<MailHttpResult> {
    if (this.hooks.requester) {
      return this.hooks.requester({
        path: options.path,
        method: options.method ?? "GET",
        query: options.query,
        body: options.body,
      });
    }
    const url = new URL(`${GMAIL_BASE}${options.path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, String(item));
      else url.searchParams.set(key, String(value));
    }
    return authorizedRequest(this.context(account), credentials, {
      url: url.toString(),
      method: options.method ?? "GET",
      headers: options.body ? { "content-type": "application/json" } : undefined,
      body: options.body,
      label: options.label ?? "Gmail",
    });
  }

  async listFolders(
    account: MailAccount,
    credentials: MailAdapterCredentials,
  ): Promise<MailFolderWrite[]> {
    const result = await this.request(account, credentials, { path: "/labels" });
    requireOk(result, "Gmail", "读取标签列表");
    return asArray(asRecord(result.json)?.labels).flatMap((entry): MailFolderWrite[] => {
      const label = asRecord(entry);
      const id = asString(label?.id)?.trim() ?? "";
      if (!id) return [];
      return [
        {
          path: id,
          name: asString(label?.name)?.trim() || id,
          kind: gmailLabelKind(id),
          unread: asNumber(label?.messagesUnread) ?? 0,
          total: asNumber(label?.messagesTotal) ?? 0,
        },
      ];
    });
  }

  async sync(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    request: MailAdapterSyncRequest,
  ): Promise<MailAdapterSyncResult> {
    const warnings: string[] = [];
    const folders = await this.listFolders(account, credentials);
    const cursors: MailSyncCursor[] = [];
    const hints = new Map<string, GoogleMessageHint>();
    const cursor = request.cursors.find((item) => item.kind === "gmail-history");
    let incremental = false;

    if (!request.full && cursor?.value) {
      const history = await this.collectHistory(account, credentials, cursor.value, request.limit);
      if (history.expired) {
        warnings.push("Gmail 增量游标（historyId）已失效，本次自动改为全量同步一次。");
      } else {
        incremental = true;
        for (const [id, hint] of history.entries) hints.set(id, hint);
      }
    }

    if (!incremental) {
      for (const target of SYNC_TARGETS) {
        const ids = await this.listRecentIds(account, credentials, target.query, request.limit);
        for (const id of ids) hints.set(id, { folderPath: target.path, folderKind: target.kind });
      }
    }

    // 元数据一封一封取，总量控制在 limit 的两倍以内，避免首同步把配额打穿。
    const ids = [...hints.keys()].slice(0, Math.max(request.limit * 2, 20));
    const messages = await this.fetchMetadata(account, credentials, ids, hints, warnings);

    const historyId = await this.currentHistoryId(account, credentials);
    cursors.push({ kind: "gmail-history", value: historyId });

    const trimmed =
      messages.length > request.limit
        ? [...messages].sort((a, b) => b.receivedAt - a.receivedAt).slice(0, request.limit)
        : messages;
    return { folders, messages: trimmed, cursors, warnings };
  }

  /** 全量：按 Gmail 搜索语法取最近 N 封的 id。 */
  private async listRecentIds(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    query: string,
    limit: number,
  ): Promise<string[]> {
    const result = await this.request(account, credentials, {
      path: "/messages",
      query: { maxResults: Math.min(Math.max(limit, 1), GMAIL_MAX_RESULTS), q: query },
    });
    requireOk(result, "Gmail", "列取最近邮件");
    return asArray(asRecord(result.json)?.messages)
      .map((entry) => asString(asRecord(entry)?.id))
      .filter((id): id is string => Boolean(id));
  }

  /**
   * 增量：history.list 只回「新增了什么」，最多翻 5 页。
   * 只保留落在收件箱 / 已发送里的消息——草稿、垃圾箱的变更等用户点开再处理，
   * 否则会把草稿错当成收件箱邮件写进索引。
   * 404 表示 startHistoryId 太旧（Gmail 只保留一段时间），交给调用方退化全量。
   */
  private async collectHistory(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    startHistoryId: string,
    limit: number,
  ): Promise<{ entries: Array<[string, GoogleMessageHint]>; expired: boolean }> {
    const entries = new Map<string, GoogleMessageHint>();
    let pageToken: string | null = null;
    let expired = false;
    for (let page = 0; page < 5; page += 1) {
      const result = await this.request(account, credentials, {
        path: "/history",
        query: {
          startHistoryId,
          maxResults: Math.min(Math.max(limit, 1), GMAIL_MAX_RESULTS),
          historyTypes: "messageAdded",
          pageToken: pageToken ?? undefined,
        },
        label: "Gmail 增量同步",
      });
      if (result.status === 404) {
        expired = true;
        break;
      }
      requireOk(result, "Gmail", "拉取增量变更");
      const record = asRecord(result.json);
      for (const entry of asArray(record?.history)) {
        for (const item of asArray(asRecord(entry)?.messages)) {
          const id = asString(asRecord(item)?.id);
          if (!id) continue;
          const labels = asArray(asRecord(item)?.labelIds)
            .map((value) => asString(value)?.toUpperCase())
            .filter((value): value is string => Boolean(value));
          if (labels.includes("SENT")) entries.set(id, { folderPath: "SENT", folderKind: "sent" });
          else if (labels.includes("INBOX")) entries.set(id, { folderPath: "INBOX", folderKind: "inbox" });
        }
      }
      pageToken = asString(record?.nextPageToken);
      if (!pageToken || entries.size >= limit) break;
    }
    return { entries: [...entries.entries()], expired };
  }

  private async currentHistoryId(
    account: MailAccount,
    credentials: MailAdapterCredentials,
  ): Promise<string | null> {
    const result = await this.request(account, credentials, { path: "/profile" });
    requireOk(result, "Gmail", "读取邮箱资料");
    return asString(asRecord(result.json)?.historyId);
  }

  private async fetchMetadata(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    ids: string[],
    hints: Map<string, GoogleMessageHint>,
    warnings: string[],
  ): Promise<MailMessageWrite[]> {
    const messages: MailMessageWrite[] = [];
    for (let index = 0; index < ids.length; index += METADATA_BATCH_SIZE) {
      const chunk = ids.slice(index, index + METADATA_BATCH_SIZE);
      const batch = await Promise.all(
        chunk.map(async (id): Promise<MailMessageWrite | null> => {
          try {
            const result = await this.request(account, credentials, {
              path: `/messages/${encodeURIComponent(id)}`,
              query: { format: "metadata", metadataHeaders: [...METADATA_HEADERS] },
              label: "Gmail 邮件头",
            });
            if (result.status === 404) return null;
            requireOk(result, "Gmail", `读取邮件头（${id}）`);
            return toGoogleMessageWrite(result.json, hints.get(id) ?? UNKNOWN_FOLDER);
          } catch (error) {
            if (isAuthorizationError(error)) throw error;
            warnings.push(`${id}: ${(error as Error).message}`);
            return null;
          }
        }),
      );
      for (const message of batch) if (message) messages.push(message);
    }
    return messages;
  }

  async fetchBody(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    ref: MailBodyRef,
  ): Promise<MailBodyPayload> {
    const result = await this.request(account, credentials, {
      path: `/messages/${encodeURIComponent(ref.remoteId)}`,
      query: { format: "full" },
      label: "Gmail 正文",
    });
    requireOk(result, "Gmail", "读取邮件正文");
    const record = asRecord(result.json);
    if (!record) throw new Error("Gmail 返回的正文不是有效 JSON，请稍后重试。");

    const collected = collectBodyParts(record.payload);
    const rawText = collected.text.join("\n\n");
    const html = collected.html.join("\n").trim() || null;
    const text = rawText.trim() || (html ? htmlToPlainText(html) : "");
    const body = truncateBody(text, html);
    const attachments = await this.downloadAttachments(
      account,
      credentials,
      ref.remoteId,
      collected.attachments,
    );
    return {
      snippet: snippetOf(body.text),
      text: body.text,
      html: body.html,
      truncated: body.truncated,
      attachments,
    };
  }

  private async downloadAttachments(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    messageId: string,
    parts: GoogleAttachmentPart[],
  ): Promise<MailBodyPayload["attachments"]> {
    const attachments: MailBodyPayload["attachments"] = [];
    for (const [index, part] of parts.entries()) {
      // 附件内容一律缓存到磁盘（正文进磁盘不进 SQLite），不再按体积跳过。
      let content: Buffer | null = null;
      if (part.data) content = Buffer.from(part.data, "base64url");
      else if (part.attachmentId) {
        try {
          const result = await this.request(account, credentials, {
            path: `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(part.attachmentId)}`,
            label: "Gmail 附件",
          });
          requireOk(result, "Gmail", `下载附件（${part.filename}）`);
          const data = asString(asRecord(result.json)?.data);
          content = data ? Buffer.from(data, "base64url") : null;
        } catch (error) {
          if (isAuthorizationError(error)) throw error;
          content = null;
        }
      }
      attachments.push({
        filename: part.filename || `attachment-${index + 1}`,
        mimeType: part.mimeType || "application/octet-stream",
        sizeBytes: part.sizeBytes || content?.length || 0,
        contentId: part.contentId,
        partId: part.attachmentId,
        content,
      });
    }
    return attachments;
  }

  async setFlags(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    targets: MailFlagTarget[],
    action: MailFlagAction,
  ): Promise<void> {
    if (!targets.length) return;
    const delta = googleFlagDelta(action);
    for (const target of targets) {
      const result = await this.request(account, credentials, {
        path: `/messages/${encodeURIComponent(target.remoteId)}/modify`,
        method: "POST",
        body: JSON.stringify({ addLabelIds: delta.addLabelIds, removeLabelIds: delta.removeLabelIds }),
        label: "Gmail 标记",
      });
      requireOk(result, "Gmail", `更新邮件标记（${target.remoteId}）`);
    }
  }

  async send(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    message: MailOutgoingMessage,
  ): Promise<{ messageId: string | null }> {
    const raw = buildMimeMessage({
      from: { name: account.label, address: account.username?.trim() || account.email },
      message,
    });
    const result = await this.request(account, credentials, {
      path: "/messages/send",
      method: "POST",
      // Gmail 要求整封 RFC 5322 邮件放在 raw 里，且用 base64url 编码。
      body: JSON.stringify({ raw: Buffer.from(raw, "utf8").toString("base64url") }),
      label: "Gmail 发信",
    });
    requireOk(result, "Gmail", "发送邮件");
    return { messageId: asString(asRecord(result.json)?.id) };
  }

  async test(
    account: MailAccount,
    credentials: MailAdapterCredentials,
  ): Promise<MailAdapterCheck[]> {
    const checks: MailAdapterCheck[] = [];
    try {
      const profile = await this.request(account, credentials, { path: "/profile" });
      requireOk(profile, "Gmail", "读取账号资料");
      const email = asString(asRecord(profile.json)?.emailAddress);
      checks.push({ label: "Gmail 授权", ok: true, detail: email ?? "已连接" });
    } catch (error) {
      checks.push({ label: "Gmail 授权", ok: false, detail: (error as Error).message });
      return checks;
    }
    try {
      const labels = await this.request(account, credentials, { path: "/labels" });
      requireOk(labels, "Gmail", "读取标签列表");
      const count = asArray(asRecord(labels.json)?.labels).length;
      checks.push({ label: "标签列表", ok: true, detail: `共 ${count} 个标签` });
    } catch (error) {
      checks.push({ label: "标签列表", ok: false, detail: (error as Error).message });
    }
    return checks;
  }
}

interface GoogleAttachmentPart {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  contentId: string | null;
  attachmentId: string | null;
  data: string | null;
}

interface CollectedBody {
  text: string[];
  html: string[];
  attachments: GoogleAttachmentPart[];
}

function headerValue(payload: unknown, name: string): string | null {
  const target = name.toLowerCase();
  for (const entry of asArray(asRecord(payload)?.headers)) {
    const header = asRecord(entry);
    if (asString(header?.name)?.trim().toLowerCase() !== target) continue;
    return asString(header?.value);
  }
  return null;
}

/** 递归遍历 payload.parts：抽 text/plain、text/html，附件按 attachmentId 单独下载。 */
function collectBodyParts(part: unknown, collected: CollectedBody = { text: [], html: [], attachments: [] }): CollectedBody {
  const record = asRecord(part);
  if (!record) return collected;
  const mimeType = (asString(record.mimeType) ?? "").trim().toLowerCase();
  const filename = asString(record.filename)?.trim() ?? "";
  const body = asRecord(record.body);
  const data = asString(body?.data);
  const attachmentId = asString(body?.attachmentId);
  const sizeBytes = asNumber(body?.size) ?? 0;

  if (filename || attachmentId) {
    collected.attachments.push({
      filename,
      mimeType: mimeType || "application/octet-stream",
      sizeBytes,
      contentId: stripAngleBrackets(headerValue(record, "content-id")),
      attachmentId,
      data,
    });
  } else if (data) {
    if (mimeType === "text/plain") collected.text.push(Buffer.from(data, "base64url").toString("utf8"));
    else if (mimeType === "text/html") collected.html.push(Buffer.from(data, "base64url").toString("utf8"));
  }

  for (const child of asArray(record.parts)) collectBodyParts(child, collected);
  return collected;
}

/* ------------------------------------------------------------------ */
/* RFC 5322 MIME 组装（纯函数，导出给测试断言头部）                    */
/* ------------------------------------------------------------------ */

export interface BuildMimeMessageInput {
  from: { name?: string; address: string };
  message: MailOutgoingMessage;
  /** 固定 Date / Message-ID，便于测试与重放。 */
  date?: Date;
  messageId?: string;
}

function sanitizeHeaderText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function quoteHeader(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * 非 ASCII 头按 RFC 2047 编码成 `=?utf-8?B?...?=`。
 * 每个 encoded-word 按「整字符」切到 45 字节以内（base64 后 60 字符，加上 `?=` 不超 75 上限），
 * 这样在单词边界处折行也不会把 UTF-8 字符切成两半。
 */
function encodeHeaderValue(value: string): string {
  const text = sanitizeHeaderText(value);
  if (!/[^\x20-\x7e]/.test(text)) {
    return /[:;<>@,"\\]/.test(text) ? quoteHeader(text) : text;
  }
  const chunks: string[] = [];
  let buffer = "";
  for (const char of text) {
    if (buffer && Buffer.byteLength(buffer + char, "utf8") > 45) {
      chunks.push(buffer);
      buffer = char;
    } else {
      buffer += char;
    }
  }
  if (buffer) chunks.push(buffer);
  return chunks.map((chunk) => `=?utf-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`).join("\r\n ");
}

function formatFrom(address: { name?: string; address: string }): string {
  const name = address.name?.trim() ?? "";
  const mailbox = sanitizeHeaderText(address.address);
  return name ? `${encodeHeaderValue(name)} <${mailbox}>` : mailbox;
}

/** 地址头：超过 70 字符按 RFC 5322 的折叠规则换行，避免被中继当成非法头。 */
function addressHeader(name: string, addresses: string[]): string[] {
  const list = addresses.map((address) => sanitizeHeaderText(address)).filter(Boolean);
  if (!list.length) return [];
  const lines: string[] = [];
  let current = `${name}: `;
  for (const [index, address] of list.entries()) {
    const piece = index === 0 ? address : `, ${address}`;
    if (current.length + piece.length > 78 && current.length > `${name}: `.length) {
      lines.push(current);
      current = ` ${piece.trimStart()}`;
    } else {
      current += piece;
    }
  }
  lines.push(current);
  return lines;
}

function wrapBase64(base64: string): string {
  const lines: string[] = [];
  for (let index = 0; index < base64.length; index += 76) lines.push(base64.slice(index, index + 76));
  return lines.join("\r\n");
}

function base64Body(text: string): string {
  return wrapBase64(Buffer.from(text, "utf8").toString("base64"));
}

function textPartHeaders(mimeType: string): string[] {
  return [`Content-Type: ${mimeType}; charset=UTF-8`, "Content-Transfer-Encoding: base64"];
}

function mimePart(headers: string[], body: string): string {
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}

function contentPart(message: MailOutgoingMessage, alternativeBoundary: string): string {
  if (message.html) {
    const inner = [
      `--${alternativeBoundary}`,
      mimePart(textPartHeaders("text/plain"), base64Body(message.text)),
      `--${alternativeBoundary}`,
      mimePart(textPartHeaders("text/html"), base64Body(message.html)),
      `--${alternativeBoundary}--`,
    ].join("\r\n");
    return mimePart([`Content-Type: multipart/alternative; boundary="${alternativeBoundary}"`], inner);
  }
  return mimePart(textPartHeaders("text/plain"), base64Body(message.text));
}

function toAsciiFallback(filename: string): string {
  return filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "attachment";
}

function attachmentPart(attachment: { filename: string; content: Buffer; mimeType: string }): string {
  const filename = sanitizeHeaderText(attachment.filename) || "attachment";
  const ascii = /^[\x20-\x7e]*$/.test(filename);
  const fallback = toAsciiFallback(filename);
  const nameParam = `name="${fallback}"`;
  const disposition = ascii
    ? `attachment; filename="${fallback}"`
    : `attachment; filename="${fallback}"; filename*=utf-8''${encodeURIComponent(filename)}`;
  return mimePart(
    [
      `Content-Type: ${sanitizeHeaderText(attachment.mimeType) || "application/octet-stream"}; ${nameParam}`,
      `Content-Disposition: ${disposition}`,
      "Content-Transfer-Encoding: base64",
    ],
    wrapBase64(attachment.content.toString("base64")),
  );
}

/**
 * 生成 RFC 5322 文本，供 `users.messages.send` 的 `raw` 字段使用。
 *
 * 只覆盖 MyBuddy 真正会发的三种形态：
 * - 纯文本；
 * - text + html（multipart/alternative）；
 * - 带附件（multipart/mixed，首个分支仍是上面两者之一）。
 */
export function buildMimeMessage(input: BuildMimeMessageInput): string {
  const { message } = input;
  const date = input.date ?? new Date();
  if (!sanitizeHeaderText(input.from.address)) throw new Error("发件人地址为空，请在账号设置里填写邮箱地址。");
  if (!message.to.length) throw new Error("这封邮件还没有收件人，请先填写收件人。");

  const suffix = `${date.getTime().toString(36)}.${Math.random().toString(36).slice(2, 10)}`;
  const domain = input.from.address.split("@")[1]?.trim() || "mybuddy.local";
  const messageId = sanitizeHeaderText(input.messageId ?? `<${suffix}@${domain}>`);
  const alternativeBoundary = `=_alt_${suffix}`;
  const mixedBoundary = `=_mixed_${suffix}`;

  const headers: string[] = [
    `From: ${formatFrom(input.from)}`,
    ...addressHeader("To", message.to),
    ...addressHeader("Cc", message.cc ?? []),
    ...addressHeader("Bcc", message.bcc ?? []),
    `Subject: ${encodeHeaderValue(message.subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: ${messageId}`,
  ];
  if (message.inReplyTo) headers.push(`In-Reply-To: ${sanitizeHeaderText(message.inReplyTo)}`);
  const references = (message.references ?? []).map(sanitizeHeaderText).filter(Boolean);
  if (references.length) headers.push(`References: ${references.join(" ")}`);
  headers.push("MIME-Version: 1.0");

  const attachments = message.attachments ?? [];
  if (!attachments.length) {
    return `${headers.join("\r\n")}\r\n${contentPart(message, alternativeBoundary)}\r\n`;
  }

  const parts = [contentPart(message, alternativeBoundary), ...attachments.map(attachmentPart)];
  const body = `${parts.map((part) => `--${mixedBoundary}\r\n${part}`).join("\r\n")}\r\n--${mixedBoundary}--\r\n`;
  return `${headers.join("\r\n")}\r\nContent-Type: multipart/mixed; boundary="${mixedBoundary}"\r\n\r\n${body}`;
}
