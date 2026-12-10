import type {
  MailAccount,
  MailAddress,
  MailFlagAction,
  MailFolderKind,
} from "../../../shared/mail-domain";
import type { MailFolderWrite, MailMessageWrite } from "../MailRepository";
import {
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
 * Microsoft Graph v1.0 适配器。
 *
 * 与 Gmail 的差异：
 * - 增量是整段 delta 链接（`@odata.deltaLink`），游标本身就是一个 URL；
 * - 已读 / 星标是消息自带的布尔与 flag 字段，用 PATCH 改；
 * - 归档 = move 到 archive 文件夹，Graph 没有「摘标签」这回事。
 */

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

/**
 * 同步用的字段：列表行需要 subject / 发件人 / 收件人 / 时间 / 未读 / 星标 / 附件标记。
 * `bodyPreview` 是 Graph 自带的摘要，省掉一次正文请求就能填列表的 snippet。
 */
const GRAPH_MESSAGE_SELECT = [
  "subject",
  "bodyPreview",
  "from",
  "toRecipients",
  "ccRecipients",
  "receivedDateTime",
  "isRead",
  "flag",
  "hasAttachments",
  "internetMessageId",
  "webLink",
].join(",");

/** wellKnownName → 左侧文件夹类型。 */
const GRAPH_FOLDER_KINDS: Record<string, MailFolderKind> = {
  inbox: "inbox",
  sentitems: "sent",
  drafts: "drafts",
  deleteditems: "trash",
  junkemail: "junk",
  archive: "archive",
};

/** 只同步收件箱与已发送；其它文件夹等用户点开再按需拉取。 */
const SYNC_FOLDERS: ReadonlyArray<{ path: string; kind: MailFolderKind }> = [
  { path: "inbox", kind: "inbox" },
  { path: "sentitems", kind: "sent" },
];

/**
 * 首次 delta 必须翻到最后一页才能拿到 `@odata.deltaLink`；
 * 页数上限只是兜底，挡住异常大邮箱把一次同步拖成几十分钟。
 */
const MAX_DELTA_PAGES = 50;

/** Graph 的 delta 单页上限（1000）保守取 200，慢一点但不会被 503 打断。 */
const GRAPH_MAX_PAGE_SIZE = 200;

export interface MicrosoftAdapterHooks {
  /** 测试注入：默认用全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试注入：控制「过期前 60 秒」的判断基准。 */
  now?: () => number;
}

export function graphFolderKind(wellKnownName: string | null | undefined): MailFolderKind {
  const key = (wellKnownName ?? "").trim().toLowerCase();
  return GRAPH_FOLDER_KINDS[key] ?? "folder";
}

/** 文件夹 path 优先用 wellKnownName（inbox / sentitems），自定义文件夹退回 id。 */
export function graphFolderPath(folder: { wellKnownName?: string | null; id?: string | null }): string {
  const wellKnown = folder.wellKnownName?.trim().toLowerCase() ?? "";
  if (wellKnown) return wellKnown;
  return folder.id?.trim() ?? "";
}

export interface GraphMessageHint {
  folderPath: string;
  folderKind: MailFolderKind;
}

function graphRecipients(value: unknown): MailAddress[] {
  return asArray(value).flatMap((entry): MailAddress[] => {
    const email = asRecord(asRecord(entry)?.emailAddress);
    const address = asString(email?.address)?.trim() ?? "";
    const name = asString(email?.name)?.trim() ?? "";
    return address || name ? [{ name, address }] : [];
  });
}

/**
 * Graph 消息 → 仓储写入结构（纯函数，便于单测）。
 *
 * 三个硬映射：`isRead` → `isRead`、`flag.flagStatus === "flagged"` → `isStarred`、
 * `receivedDateTime`（ISO 8601）→ 毫秒时间戳。
 */
export function toGraphMessageWrite(message: unknown, hint: GraphMessageHint): MailMessageWrite | null {
  const record = asRecord(message);
  const id = asString(record?.id)?.trim() ?? "";
  if (!id) return null;
  const from = graphRecipients([record?.from])[0] ?? { name: "", address: "" };
  const receivedAt = (() => {
    const raw = asString(record?.receivedDateTime);
    if (!raw) return Number.NaN;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  })();
  const flagStatus = (asString(asRecord(record?.flag)?.flagStatus) ?? "").trim().toLowerCase();
  return {
    uid: id,
    folderPath: hint.folderPath,
    folderKind: hint.folderKind,
    messageId: asString(record?.internetMessageId),
    inReplyTo: null,
    subject: asString(record?.subject) ?? "",
    fromName: from.name,
    fromAddress: from.address,
    to: graphRecipients(record?.toRecipients),
    cc: graphRecipients(record?.ccRecipients),
    snippet: asString(record?.bodyPreview)?.replace(/\s+/g, " ").trim() ?? "",
    receivedAt: Number.isFinite(receivedAt) ? receivedAt : Date.now(),
    sizeBytes: 0,
    hasAttachments: record?.hasAttachments === true,
    isRead: record?.isRead === true,
    isStarred: flagStatus === "flagged",
  };
}

/** 已读 / 星标走 PATCH；归档类动作返回 null，由 setFlags 改走 move。 */
export function graphFlagPatch(action: MailFlagAction): Record<string, unknown> | null {
  switch (action) {
    case "read":
      return { isRead: true };
    case "unread":
      return { isRead: false };
    case "star":
      return { flag: { flagStatus: "flagged" } };
    case "unstar":
      return { flag: { flagStatus: "notFlagged" } };
    case "archive":
    case "unarchive":
      return null;
  }
}

/** 归档 / 取消归档的目标文件夹（Graph 的 wellKnownName）。 */
export function graphMoveDestination(action: MailFlagAction): string | null {
  if (action === "archive") return "archive";
  if (action === "unarchive") return "inbox";
  return null;
}

/** Microsoft 365 / Outlook.com（协议名 `microsoft`）。 */
export class MicrosoftMailAdapter implements MailAdapter {
  readonly protocol = "microsoft" as const;

  constructor(private readonly hooks: MicrosoftAdapterHooks = {}) {}

  private clientConfig(account: MailAccount): OAuthClientConfig {
    return resolveOAuthClient(account, "microsoft");
  }

  private context(account: MailAccount): OAuthClientContext {
    const client = this.clientConfig(account);
    return {
      provider: "microsoft",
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
      url: string;
      method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      body?: string;
      label?: string;
    },
  ): Promise<MailHttpResult> {
    // deltaLink / nextLink 是服务端给的绝对地址，其余一律拼到 v1.0 根路径。
    const url = /^https?:\/\//i.test(options.url) ? options.url : `${GRAPH_BASE}${options.url}`;
    return authorizedRequest(this.context(account), credentials, {
      url,
      method: options.method ?? "GET",
      headers: options.body ? { "content-type": "application/json" } : undefined,
      body: options.body,
      label: options.label ?? "Microsoft Graph",
    });
  }

  private deltaUrl(folderPath: string, limit: number): string {
    const query = new URLSearchParams({
      $select: GRAPH_MESSAGE_SELECT,
      $top: String(Math.min(Math.max(limit, 1), GRAPH_MAX_PAGE_SIZE)),
    });
    return `${GRAPH_BASE}/me/mailFolders/${encodeURIComponent(folderPath)}/messages/delta?${query.toString()}`;
  }

  async listFolders(
    account: MailAccount,
    credentials: MailAdapterCredentials,
  ): Promise<MailFolderWrite[]> {
    const url = new URL(`${GRAPH_BASE}/me/mailFolders`);
    url.searchParams.set("$top", "50");
    const result = await this.request(account, credentials, { url: url.toString() });
    requireOk(result, "Microsoft Graph", "读取文件夹列表");
    return asArray(asRecord(result.json)?.value).flatMap((entry): MailFolderWrite[] => {
      const folder = asRecord(entry);
      const path = graphFolderPath({
        wellKnownName: asString(folder?.wellKnownName),
        id: asString(folder?.id),
      });
      if (!path) return [];
      return [
        {
          path,
          name: asString(folder?.displayName)?.trim() || path,
          kind: graphFolderKind(asString(folder?.wellKnownName)),
          unread: asNumber(folder?.unreadItemCount) ?? 0,
          total: asNumber(folder?.totalItemCount) ?? 0,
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
    const messages: MailMessageWrite[] = [];

    for (const target of SYNC_FOLDERS) {
      const previous = request.cursors.find(
        (cursor) => cursor.kind === "graph-delta" && cursor.folderPath === target.path,
      );
      // full 时忽略旧游标；否则从 deltaLink 接着走。
      const startLink = request.full ? null : previous?.value ?? null;
      try {
        const collected = await this.collectDelta(account, credentials, target, startLink, request.limit, warnings);
        messages.push(...collected.messages);
        if (collected.deltaLink) {
          cursors.push({ kind: "graph-delta", value: collected.deltaLink, folderPath: target.path });
        }
      } catch (error) {
        // 授权类错误必须整次同步失败：静默退回空列表会让用户以为「没有新邮件」。
        if (isAuthorizationError(error)) throw error;
        warnings.push(`${target.path}: ${(error as Error).message}`);
      }
    }

    const trimmed =
      messages.length > request.limit
        ? [...messages].sort((a, b) => b.receivedAt - a.receivedAt).slice(0, request.limit)
        : messages;
    return { folders, messages: trimmed, cursors, warnings };
  }

  private async collectDelta(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    target: { path: string; kind: MailFolderKind },
    deltaLink: string | null,
    limit: number,
    warnings: string[],
  ): Promise<{ messages: MailMessageWrite[]; deltaLink: string | null }> {
    const messages: MailMessageWrite[] = [];
    let next: string | null = deltaLink ?? this.deltaUrl(target.path, limit);
    let latestDeltaLink: string | null = null;
    let pages = 0;
    while (next) {
      if (pages >= MAX_DELTA_PAGES) {
        warnings.push(
          `${target.path}: 增量分页超过 ${MAX_DELTA_PAGES} 页，本轮先同步已取到的 ${messages.length} 封，其余下次继续。`,
        );
        break;
      }
      pages += 1;
      const result = await this.request(account, credentials, { url: next, label: "Microsoft Graph 同步" });
      if (result.status === 410 && deltaLink) {
        // delta 游标过期（服务端只保留一段时间）：退回全量重新建游标。
        warnings.push(`${target.path}: Graph 增量游标已失效，本次自动改为全量同步一次。`);
        return this.collectDelta(account, credentials, target, null, limit, warnings);
      }
      requireOk(result, "Microsoft Graph", "同步邮件");
      const record = asRecord(result.json);
      for (const entry of asArray(record?.value)) {
        // 远端已删除（@removed）的条目没有可展示字段，交给下一次全量同步收拾。
        if (asRecord(entry)?.["@removed"]) continue;
        const write = toGraphMessageWrite(entry, { folderPath: target.path, folderKind: target.kind });
        if (write) messages.push(write);
      }
      latestDeltaLink = asString(record?.["@odata.deltaLink"]) ?? latestDeltaLink;
      next = asString(record?.["@odata.nextLink"]);
    }
    return { messages, deltaLink: latestDeltaLink };
  }

  async fetchBody(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    ref: MailBodyRef,
  ): Promise<MailBodyPayload> {
    const detail = await this.request(account, credentials, {
      url: `/me/messages/${encodeURIComponent(ref.remoteId)}?$select=body,uniqueBody,hasAttachments,bodyPreview`,
      label: "Microsoft Graph 正文",
    });
    requireOk(detail, "Microsoft Graph", "读取邮件正文");
    const record = asRecord(detail.json);
    if (!record) throw new Error("Microsoft Graph 返回的正文不是有效 JSON，请稍后重试。");

    const bodyRecord = asRecord(record.body);
    const contentType = (asString(bodyRecord?.contentType) ?? "text").trim().toLowerCase();
    const content = asString(bodyRecord?.content) ?? "";
    const html = contentType === "html" ? content : null;
    const text = contentType === "html" ? htmlToPlainText(content) : content;
    const body = truncateBody(text, html);
    const attachments =
      record.hasAttachments === true
        ? await this.fetchAttachments(account, credentials, ref.remoteId)
        : [];
    return {
      snippet: snippetOf(body.text),
      text: body.text,
      html: body.html,
      truncated: body.truncated,
      attachments,
    };
  }

  private async fetchAttachments(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    messageId: string,
  ): Promise<MailBodyPayload["attachments"]> {
    const result = await this.request(account, credentials, {
      url: `/me/messages/${encodeURIComponent(messageId)}/attachments`,
      label: "Microsoft Graph 附件",
    });
    requireOk(result, "Microsoft Graph", "读取附件列表");
    const attachments: MailBodyPayload["attachments"] = [];
    const list = asArray(asRecord(result.json)?.value);
    for (const [index, entry] of list.entries()) {
      const attachment = asRecord(entry);
      const filename = asString(attachment?.name)?.trim() || `attachment-${index + 1}`;
      const sizeBytes = asNumber(attachment?.size) ?? 0;
      const attachmentId = asString(attachment?.id);
      attachments.push({
        filename,
        mimeType: asString(attachment?.contentType)?.trim() || "application/octet-stream",
        sizeBytes,
        contentId: stripAngleBrackets(asString(attachment?.contentId)),
        partId: attachmentId,
        // 列表接口只回元数据；contentBytes 等用户点保存时再按 id 拉。
        content: null,
      });
    }
    return attachments;
  }

  /** 按需下载单个附件；不参与打开正文的主链路。 */
  async fetchAttachment(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    ref: { folderPath: string; remoteId: string; partId: string },
  ): Promise<Buffer> {
    if (!ref.partId) throw new Error("这封邮件的附件缺少 id，无法按需下载。");
    const result = await this.request(account, credentials, {
      url: `/me/messages/${encodeURIComponent(ref.remoteId)}/attachments/${encodeURIComponent(ref.partId)}`,
      label: "Microsoft Graph 附件",
    });
    requireOk(result, "Microsoft Graph", "下载附件");
    const contentBytes = asString(asRecord(result.json)?.contentBytes);
    if (!contentBytes) throw new Error("Microsoft Graph 没有返回附件内容。");
    return Buffer.from(contentBytes, "base64");
  }

  async setFlags(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    targets: MailFlagTarget[],
    action: MailFlagAction,
  ): Promise<void> {
    if (!targets.length) return;
    const patch = graphFlagPatch(action);
    const destination = graphMoveDestination(action);
    for (const target of targets) {
      const path = `/me/messages/${encodeURIComponent(target.remoteId)}`;
      if (patch) {
        const result = await this.request(account, credentials, {
          url: path,
          method: "PATCH",
          body: JSON.stringify(patch),
          label: "Microsoft Graph 标记",
        });
        requireOk(result, "Microsoft Graph", `更新邮件标记（${target.remoteId}）`);
        continue;
      }
      if (!destination) continue;
      const moved = await this.request(account, credentials, {
        url: `${path}/move`,
        method: "POST",
        body: JSON.stringify({ destinationId: destination }),
        label: "Microsoft Graph 归档",
      });
      requireOk(moved, "Microsoft Graph", `归档邮件（${target.remoteId}）`);
    }
  }

  async send(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    message: MailOutgoingMessage,
  ): Promise<{ messageId: string | null }> {
    const payload: Record<string, unknown> = {
      message: {
        subject: message.subject,
        // 与发送契约保持一致：正文固定按纯文本发，Graph 自己负责排版。
        body: { contentType: "Text", content: message.text },
        toRecipients: message.to.map(toRecipient),
        ccRecipients: (message.cc ?? []).map(toRecipient),
        bccRecipients: (message.bcc ?? []).map(toRecipient),
        ...(message.inReplyTo
          ? { internetMessageHeaders: [{ name: "In-Reply-To", value: message.inReplyTo }] }
          : {}),
        ...(message.attachments?.length
          ? {
              // 小附件用 fileAttachment 内联上传；超过 3MB 应改走 createUploadSession（当前版本不做）。
              attachments: message.attachments.map((attachment) => ({
                "@odata.type": "#microsoft.graph.fileAttachment",
                name: attachment.filename,
                contentType: attachment.mimeType,
                contentBytes: attachment.content.toString("base64"),
              })),
            }
          : {}),
      },
      saveToSentItems: true,
    };
    const result = await this.request(account, credentials, {
      url: "/me/sendMail",
      method: "POST",
      body: JSON.stringify(payload),
      label: "Microsoft Graph 发信",
    });
    requireOk(result, "Microsoft Graph", "发送邮件");
    // sendMail 只回 202 Accepted，不返回消息 id；上层不需要它也能继续。
    return { messageId: null };
  }

  async test(
    account: MailAccount,
    credentials: MailAdapterCredentials,
  ): Promise<MailAdapterCheck[]> {
    const checks: MailAdapterCheck[] = [];
    try {
      const me = await this.request(account, credentials, {
        url: "/me?$select=displayName,mail,userPrincipalName",
      });
      requireOk(me, "Microsoft Graph", "读取账号资料");
      const record = asRecord(me.json);
      const who =
        asString(record?.mail) ?? asString(record?.userPrincipalName) ?? asString(record?.displayName);
      checks.push({ label: "Graph 授权", ok: true, detail: who ?? "已连接" });
    } catch (error) {
      checks.push({ label: "Graph 授权", ok: false, detail: (error as Error).message });
      return checks;
    }
    try {
      const folders = await this.request(account, credentials, {
        url: "/me/mailFolders?$top=5",
      });
      requireOk(folders, "Microsoft Graph", "读取文件夹列表");
      const count = asArray(asRecord(folders.json)?.value).length;
      checks.push({ label: "文件夹列表", ok: true, detail: `可读，前 ${count} 个已返回` });
    } catch (error) {
      checks.push({ label: "文件夹列表", ok: false, detail: (error as Error).message });
    }
    return checks;
  }
}

function toRecipient(address: string): { emailAddress: { address: string } } {
  return { emailAddress: { address: address.trim() } };
}
