import { ImapFlow, type ListResponse } from "imapflow";
import nodemailer, { type Transporter } from "nodemailer";
import { simpleParser } from "mailparser";
import type { MailAccount, MailFolderKind } from "../../../shared/mail-domain";
import type { MailFolderWrite, MailMessageWrite } from "../MailRepository";
import {
  MAIL_BODY_BYTE_LIMIT,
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
  snippetOf,
  splitAddress,
  truncateBody,
} from "./MailAdapter";

const NAMESPACE_ID = { name: "MyBuddy", version: "1.0.0", vendor: "MyBuddy" } as const;

export interface ImapConnectionOptions {
  host: string;
  port: number;
  secure: boolean;
  doSTARTTLS?: boolean;
  auth: { user: string; pass: string };
  clientInfo: typeof NAMESPACE_ID;
  logger: false;
  emitLogs: false;
  disableAutoIdle: true;
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  tls: { minVersion: "TLSv1.2"; rejectUnauthorized?: boolean };
}

export interface SmtpTransportOptions {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  auth: { user: string; pass: string };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  tls: { minVersion: "TLSv1.2" };
}

/**
 * IMAP 连接参数。
 *
 * 三条硬约束：
 * 1) 始终带 `clientInfo` —— 163 / 126 / yeah.net 只有收到 RFC 2971 `ID` 才不返回 `Unsafe Login`；
 * 2) `secure: false` 一律走 STARTTLS，绝不在明文链路上发 LOGIN；
 * 3) 校园 / 自建 Coremail 常带自签证书，通过账号级 `tlsInsecure` 显式放行。
 */
export function buildImapOptions(account: MailAccount, credentials: MailAdapterCredentials): ImapConnectionOptions {
  if (!account.imap) throw new Error("该账号还没有配置 IMAP 服务器，请在高级设置里填写。");
  const user = account.username?.trim() || account.email;
  const pass = credentials.password;
  if (!pass) throw new Error("还没有保存授权码，请先填写邮箱授权码 / 应用专用密码。");
  if (!account.imap.secure && ![143, 993].includes(account.imap.port)) {
    throw new Error(`IMAP 端口 ${account.imap.port} 既不是 TLS（993）也不是 STARTTLS（143），请改成 993。`);
  }
  return {
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    doSTARTTLS: !account.imap.secure,
    auth: { user, pass },
    clientInfo: NAMESPACE_ID,
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    tls: { minVersion: "TLSv1.2" },
  };
}

/** SMTP 参数：465/994 直连 TLS，587 强制 STARTTLS，其它明文端口直接拒绝。 */
export function buildSmtpOptions(account: MailAccount, credentials: MailAdapterCredentials): SmtpTransportOptions {
  if (!account.smtp) throw new Error("该账号还没有配置 SMTP 服务器，暂时只能收信、不能发信。");
  const user = account.username?.trim() || account.email;
  const pass = credentials.password;
  if (!pass) throw new Error("还没有保存授权码，无法发信。");
  const requireTLS = account.smtp.requireTls ?? !account.smtp.secure;
  if (!account.smtp.secure && !requireTLS) {
    throw new Error(`SMTP 端口 ${account.smtp.port} 不支持加密，请改用 465（TLS）或 587（STARTTLS）。`);
  }
  return {
    host: account.smtp.host,
    port: account.smtp.port,
    secure: account.smtp.secure,
    requireTLS,
    auth: { user, pass },
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 90_000,
    tls: { minVersion: "TLSv1.2" },
  };
}

const SPECIAL_USE: Record<string, MailFolderKind> = {
  "\\sent": "sent",
  "\\drafts": "drafts",
  "\\trash": "trash",
  "\\junk": "junk",
  "\\spam": "junk",
  "\\archive": "archive",
};

export function folderKindOf(mailbox: Pick<ListResponse, "path" | "specialUse" | "flags">): MailFolderKind {
  if (mailbox.path.toUpperCase() === "INBOX") return "inbox";
  const special = (mailbox.specialUse ?? "").toLowerCase();
  if (special && SPECIAL_USE[special]) return SPECIAL_USE[special];
  const flags = [...(mailbox.flags ?? [])].map((flag) => String(flag).toLowerCase());
  for (const flag of flags) if (SPECIAL_USE[flag]) return SPECIAL_USE[flag];
  return "folder";
}

function toFolderWrite(mailbox: ListResponse): MailFolderWrite {
  return { path: mailbox.path, name: mailbox.name || mailbox.path, kind: folderKindOf(mailbox) };
}

/** 只同步收件箱与已发送；其它文件夹等用户真的点开再按需拉取。 */
export function pickSyncFolders(mailboxes: ListResponse[]): ListResponse[] {
  const inbox = mailboxes.find((mailbox) => mailbox.path.toUpperCase() === "INBOX");
  const sent = mailboxes.find((mailbox) => folderKindOf(mailbox) === "sent");
  return [inbox, sent].filter((mailbox): mailbox is ListResponse => Boolean(mailbox));
}

/**
 * 增量拉取的起点序号：
 * - 有可用游标就从 `lastUid + 1` 往后拉；
 * - 首次同步只取最近的 `limit` 封，避免十万封邮箱一次入库。
 */
export function nextFetchStart(options: { exists: number; lastUid: number; limit: number; full?: boolean }): number {
  const { exists, lastUid } = options;
  if (!options.full && lastUid > 0) return lastUid + 1;
  return Math.max(1, exists - Math.max(1, options.limit) + 1);
}

/** imapflow 的 BODYSTRUCTURE 节点（只声明我们用到的字段）。 */
export interface ImapBodyNode {
  part?: string;
  type?: string;
  /** 传输编码：7bit / 8bit / binary / base64 / quoted-printable。 */
  encoding?: string;
  parameters?: Record<string, string>;
  disposition?: string;
  dispositionParameters?: Record<string, string>;
  size?: number;
  id?: string;
  childNodes?: ImapBodyNode[];
}

/** 结构里出现附件 disposition / filename 就算有附件，列表不用下载正文。 */
export function structureHasAttachments(node: ImapBodyNode | undefined): boolean {
  if (!node) return false;
  if ((node.disposition ?? "").toLowerCase() === "attachment") return true;
  if (node.dispositionParameters?.filename || node.parameters?.name) return true;
  return (node.childNodes ?? []).some((child) => structureHasAttachments(child));
}

export interface ImapAttachmentMeta {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  contentId: string | null;
  partId: string;
}

/** 从结构里收集附件元数据：只带 part 编号，正文内容等用户点保存再拉。 */
export function collectAttachmentMeta(node: ImapBodyNode | undefined, out: ImapAttachmentMeta[] = []): ImapAttachmentMeta[] {
  if (!node) return out;
  const disposition = (node.disposition ?? "").toLowerCase();
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  const partId = node.part ?? "";
  if (partId && (disposition === "attachment" || (filename && disposition !== "inline"))) {
    out.push({
      filename: filename || `attachment-${partId}`,
      mimeType: node.type || "application/octet-stream",
      sizeBytes: node.size ?? 0,
      contentId: node.id ? node.id.replace(/^<|>$/g, "") : null,
      partId,
    });
  }
  for (const child of node.childNodes ?? []) collectAttachmentMeta(child, out);
  return out;
}

/** 正文段的定位信息：part 编号 + 传输编码 + 字符集，取回原始字节后要按这三样解码。 */
export interface ImapBodyPartRef {
  partId: string;
  encoding: string;
  charset: string;
}

/** 找纯文本与 HTML 正文段（带编码信息）；摘要只拉纯文本，预览只拉 HTML。 */
export function findBodyParts(node: ImapBodyNode | undefined): { text: ImapBodyPartRef | null; html: ImapBodyPartRef | null } {
  const result: { text: ImapBodyPartRef | null; html: ImapBodyPartRef | null } = { text: null, html: null };
  const walk = (current: ImapBodyNode | undefined): void => {
    if (!current) return;
    const type = (current.type ?? "").toLowerCase();
    const isAttachment = (current.disposition ?? "").toLowerCase() === "attachment"
      || Boolean(current.dispositionParameters?.filename);
    if (current.part && !isAttachment) {
      const ref: ImapBodyPartRef = {
        partId: current.part,
        encoding: (current.encoding ?? "").toLowerCase(),
        charset: current.parameters?.charset ?? "",
      };
      if (type === "text/plain" && !result.text) result.text = ref;
      if (type === "text/html" && !result.html) result.html = ref;
    }
    for (const child of current.childNodes ?? []) walk(child);
  };
  walk(node);
  return result;
}

/** 兼容旧调用点：只要 part 编号。 */
export function findBodyPartIds(node: ImapBodyNode | undefined): { text: string | null; html: string | null } {
  const parts = findBodyParts(node);
  return { text: parts.text?.partId ?? null, html: parts.html?.partId ?? null };
}

const CHARSET_ALIASES: Record<string, string> = {
  gb2312: "gb18030",
  gbk: "gb18030",
  "x-gbk": "gb18030",
  "gb_2312-80": "gb18030",
  utf8: "utf-8",
  "unicode-1-1-utf-8": "utf-8",
  ascii: "utf-8",
  "us-ascii": "utf-8",
  latin1: "windows-1252",
  "iso-8859-1": "windows-1252",
  "unknown-8bit": "utf-8",
  "unknown": "utf-8",
};

/**
 * quoted-printable（RFC 2045）：`=XX` 还原成字节，行尾软换行 `=\r\n` 直接丢掉。
 * 不处理这种编码时，163 / 阿里企业邮这类邮件会在正文里直接显示 `=E5=8F=B7…`。
 */
export function decodeQuotedPrintable(buffer: Buffer): Buffer {
  const source = buffer.toString("latin1").replace(/=\r?\n/gu, "");
  const out = Buffer.allocUnsafe(source.length);
  let length = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "=" && /^[0-9A-Fa-f]{2}$/u.test(source.slice(index + 1, index + 3))) {
      out[length] = Number.parseInt(source.slice(index + 1, index + 3), 16);
      index += 2;
    } else {
      out[length] = source.charCodeAt(index) & 0xff;
    }
    length += 1;
  }
  return out.subarray(0, length);
}

/**
 * BODYSTRUCTURE 快路径拿到的是**原始段字节**：先按 `Content-Transfer-Encoding` 解码，
 * 再按 `charset` 转成文本（gb2312/gbk 走 gb18030）。解不出来就退回 utf-8，不抛错。
 */
export function decodeImapText(buffer: Buffer | undefined, encoding?: string, charset?: string): string {
  if (!buffer?.length) return "";
  const transfer = (encoding ?? "").toLowerCase().trim();
  let bytes = buffer;
  if (transfer === "base64") {
    bytes = Buffer.from(buffer.toString("ascii").replace(/[^A-Za-z0-9+/=]/gu, ""), "base64");
  } else if (transfer === "quoted-printable") {
    bytes = decodeQuotedPrintable(buffer);
  }
  const charsetName = (charset ?? "").toLowerCase().trim().replace(/^"|"$/gu, "");
  const normalized = CHARSET_ALIASES[charsetName] ?? charsetName;
  const primary = decodeWithCharset(bytes, normalized || "utf-8");
  /*
   * 国内邮件经常「声明是 utf-8、实际是 GBK」（12306、部分银行账单）。声明字符集解出乱码时，
   * 再按 gb18030 解一遍，取替换字符更少的那个 —— 不靠猜，用结果比。
   */
  if (normalized !== "gb18030" && primary.includes("\uFFFD")) {
    const fallback = decodeWithCharset(bytes, "gb18030");
    if (replacementRatio(fallback) < replacementRatio(primary)) return fallback;
  }
  return primary;
}

function decodeWithCharset(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

function replacementRatio(text: string): number {
  if (!text) return 0;
  let broken = 0;
  for (const char of text) if (char === "\uFFFD") broken += 1;
  return broken / text.length;
}

/**
 * imapflow 客户端的 error 兜底。imapflow 在 socket 超时/断线时 `emit("error")`，
 * EventEmitter 没有监听者就会把异常抛到进程顶层——主进程直接崩。
 * 任何创建 ImapFlow 的地方都走这里挂一次。
 */
export function attachImapErrorGuard<T extends { on(event: "error", listener: (error: Error) => void): unknown }>(
  client: T,
  onError: (error: Error) => void,
): T {
  client.on("error", (error: Error) => onError(error));
  return client;
}

/** 摘要是「前 240 字节正文压成一行」，不是空字符串占位。 */
export function snippetFromBytes(buffer: Buffer | undefined, limit = 240): string {
  if (!buffer?.length) return "";
  return buffer.toString("utf8").replace(/\r/g, "").replace(/\s+/g, " ").trim().slice(0, limit);
}

export interface ImapAdapterHooks {
  createClient?: (options: ImapConnectionOptions) => ImapFlow;
  createTransport?: (options: SmtpTransportOptions) => Transporter;
  parse?: (source: Buffer) => Promise<{ text?: string; html?: string | false; attachments: Array<{ filename?: string; contentType?: string; size?: number; contentId?: string; content?: Buffer }> }>;
}

/** 国内（QQ / 腾讯企业 / 163 / 阿里 / 浙大 / 校友 / 自定义）统一走 IMAP + SMTP。 */
export class ImapSmtpAdapter implements MailAdapter {
  readonly protocol = "imap" as const;
  /**
   * 短期连接复用：点开正文/附件时不再每次冷建 TLS + 登录。
   * 空闲 20 秒自动登出；凭据变化（密码/token）会让 key 不匹配，旧连接直接丢弃。
   */
  private readonly pool = new Map<string, { client: ImapFlow; key: string; active: number; timer?: NodeJS.Timeout }>();

  constructor(private readonly hooks: ImapAdapterHooks = {}) {}

  private poolKey(account: MailAccount, credentials: MailAdapterCredentials): string {
    return [
      account.imap?.host ?? "",
      account.imap?.port ?? "",
      account.username ?? account.email,
      credentials.password ?? "",
      credentials.accessToken ?? "",
      credentials.tokenExpiresAt ?? "",
    ].join("|");
  }

  private async acquireClient(
    account: MailAccount,
    credentials: MailAdapterCredentials,
  ): Promise<{ client: ImapFlow; release: () => void }> {
    const key = this.poolKey(account, credentials);
    const existing = this.pool.get(account.id);
    if (existing && existing.key === key && existing.client.usable) {
      if (existing.timer) {
        clearTimeout(existing.timer);
        existing.timer = undefined;
      }
      existing.active += 1;
      return { client: existing.client, release: () => this.releaseClient(account.id, existing) };
    }
    if (existing) await this.disposeClient(account.id);
    const client = this.client(account, credentials);
    await this.connect(client);
    const entry = { client, key, active: 1 } as { client: ImapFlow; key: string; active: number; timer?: NodeJS.Timeout };
    this.pool.set(account.id, entry);
    return { client, release: () => this.releaseClient(account.id, entry) };
  }

  private releaseClient(accountId: string, entry: { client: ImapFlow; key: string; active: number; timer?: NodeJS.Timeout }): void {
    entry.active = Math.max(0, entry.active - 1);
    if (entry.active > 0 || this.pool.get(accountId) !== entry) return;
    // 空闲 60 秒才登出：连续翻信/看附件都能复用同一条 TLS 连接。
    entry.timer = setTimeout(() => { void this.disposeClient(accountId); }, 60_000);
    entry.timer.unref?.();
  }

  private async disposeClient(accountId: string): Promise<void> {
    const entry = this.pool.get(accountId);
    if (!entry) return;
    this.pool.delete(accountId);
    if (entry.timer) clearTimeout(entry.timer);
    await entry.client.logout().catch(() => undefined);
  }

  private client(account: MailAccount, credentials: MailAdapterCredentials): ImapFlow {
    const options = buildImapOptions(account, credentials);
    const client = this.hooks.createClient ? this.hooks.createClient(options) : new ImapFlow(options);
    /*
     * imapflow 在 socket 超时 / 对端掉线时走 EventEmitter 的 'error'；没人监听时 Node 会把
     * 「Socket timeout」直接抛成**主进程未捕获异常**，弹一个崩溃框、整个应用退出。
     * 这里接管：记一条日志，把这条池化连接摘掉，下一次操作重新建连。
     */
    attachImapErrorGuard(client, (error) => {
      console.warn("[mail] IMAP 连接中断（已自动丢弃，可以重试）：", error?.message ?? error);
      for (const [accountId, entry] of this.pool) {
        if (entry.client !== client) continue;
        if (entry.timer) clearTimeout(entry.timer);
        this.pool.delete(accountId);
      }
      try {
        client.close();
      } catch {
        // 已经断开：不在这里再抛。
      }
    });
    return client;
  }

  private transport(account: MailAccount, credentials: MailAdapterCredentials): Transporter {
    const options = buildSmtpOptions(account, credentials);
    return this.hooks.createTransport ? this.hooks.createTransport(options) : nodemailer.createTransport(options);
  }

  /** 连接失败一律翻成中文下一步，不让 imapflow 的英文原文直接进界面。 */
  private async connect(client: ImapFlow): Promise<void> {
    try {
      await client.connect();
    } catch (error) {
      throw new Error(friendlyImapError((error as Error).message));
    }
  }

  /**
   * 摘要补拉：列表只拉 envelope + BODYSTRUCTURE，这里按纯文本 part 取前 240 字节。
   * 失败不阻断入库——摘要留空总比整次同步失败好。
   */
  private async fillSnippets(
    client: ImapFlow,
    targets: Array<{ uid: string; part: ImapBodyPartRef; message: MailMessageWrite }>,
  ): Promise<void> {
    const byPart = new Map<string, Array<{ uid: string; part: ImapBodyPartRef; message: MailMessageWrite }>>();
    for (const target of targets) {
      const list = byPart.get(target.part.partId) ?? [];
      list.push(target);
      byPart.set(target.part.partId, list);
    }
    for (const [partId, items] of byPart) {
      try {
        const uids = items.map((item) => Number(item.uid)).filter((uid) => Number.isFinite(uid));
        if (!uids.length) continue;
        for await (const data of client.fetch(
          uids,
          { uid: true, bodyParts: [{ key: partId, start: 0, maxLength: 240 }] },
          { uid: true },
        )) {
          const uid = String((data as { uid?: number }).uid ?? "");
          const part = (data as { bodyParts?: Map<string, Buffer> }).bodyParts?.get(partId);
          const item = items.find((entry) => entry.uid === uid);
          // 摘要也走同一套解码：不然列表里会出现 `=E5=8F=B7…` 这种原文。
          const snippet = item ? snippetFromBytes(Buffer.from(decodeImapText(part, item.part.encoding, item.part.charset))) : "";
          if (!snippet) continue;
          if (item) item.message.snippet = snippet;
        }
      } catch {
        // 某些服务器拒绝 bodyParts 拉取：保留空摘要，不影响邮件入库。
      }
    }
  }

  async listFolders(account: MailAccount, credentials: MailAdapterCredentials): Promise<MailFolderWrite[]> {
    const client = this.client(account, credentials);
    await this.connect(client);
    try {
      return (await client.list()).map(toFolderWrite);
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async sync(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    request: MailAdapterSyncRequest,
  ): Promise<MailAdapterSyncResult> {
    const client = this.client(account, credentials);
    const warnings: string[] = [];
    const messages: MailMessageWrite[] = [];
    const cursors: MailSyncCursor[] = [];
    const folders: MailFolderWrite[] = [];

    await this.connect(client);
    try {
      const mailboxes = await client.list();
      for (const mailbox of mailboxes) folders.push(toFolderWrite(mailbox));
      for (const mailbox of pickSyncFolders(mailboxes)) {
        const lock = await client.getMailboxLock(mailbox.path);
        try {
          const status = client.mailbox;
          if (!status) continue;
          const exists = Number(status.exists ?? 0);
          const uidValidity = String(status.uidValidity ?? "");
          const cursor = request.cursors.find((item) => item.folderPath === mailbox.path);
          const usable = !request.full && cursor?.uidValidity === uidValidity && cursor.value;
          const start = nextFetchStart({
            exists,
            lastUid: usable ? Number(cursor.value) : 0,
            limit: request.limit,
            full: request.full,
          });
          const kind = folderKindOf(mailbox);
          const unread = Number((status as unknown as { unseen?: number }).unseen ?? 0);
          folders.push({ path: mailbox.path, name: mailbox.name || mailbox.path, kind, unread, total: exists, uidValidity });
          let lastUid = start - 1;
          const snippetQueue: Array<{ uid: string; part: ImapBodyPartRef; message: MailMessageWrite }> = [];
          if (exists >= start) {
            for await (const data of client.fetch(
              `${start}:*`,
              { uid: true, envelope: true, flags: true, size: true, bodyStructure: true },
              { uid: true },
            )) {
              const parsed = envelopeToMessageWrite(mailbox.path, kind, data);
              if (!parsed) continue;
              const structure = (data as { bodyStructure?: ImapBodyNode }).bodyStructure;
              if (structure) parsed.hasAttachments = structureHasAttachments(structure);
              const parts = findBodyParts(structure);
              if (parts.text) snippetQueue.push({ uid: parsed.uid, part: parts.text, message: parsed });
              messages.push(parsed);
              lastUid = Math.max(lastUid, Number(parsed.uid));
            }
          }
          if (snippetQueue.length) await this.fillSnippets(client, snippetQueue);
          cursors.push({ kind: "imap-uid", value: String(lastUid), folderPath: mailbox.path, uidValidity });
        } catch (error) {
          warnings.push(`${mailbox.path}: ${(error as Error).message}`);
        } finally {
          lock.release();
        }
      }
    } finally {
      await client.logout().catch(() => undefined);
    }

    // 一次最多入库 limit 封，优先保留最新的那批。
    const trimmed = messages.length > request.limit
      ? [...messages].sort((a, b) => b.receivedAt - a.receivedAt).slice(0, request.limit)
      : messages;
    return { folders, messages: trimmed, cursors, warnings };
  }

  async fetchBody(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    ref: MailBodyRef,
  ): Promise<MailBodyPayload> {
    const { client, release } = await this.acquireClient(account, credentials);
    try {
      const lock = await client.getMailboxLock(ref.folderPath);
      try {
        // 快路径：先看结构，只下正文段。大附件不再随「打开邮件」一起拉下来。
        const meta = await client.fetchOne(ref.remoteId, { uid: true, bodyStructure: true }, { uid: true });
        const structure = meta && "bodyStructure" in meta
          ? (meta as { bodyStructure?: ImapBodyNode }).bodyStructure
          : undefined;
        if (structure) {
          const parts = findBodyParts(structure);
          const wanted = [parts.text?.partId, parts.html?.partId].filter((part): part is string => Boolean(part));
          if (wanted.length) {
            const partsData = await client.fetchOne(
              ref.remoteId,
              { uid: true, bodyParts: wanted.map((part) => ({ key: part })) },
              { uid: true },
            );
            const partMap = partsData && "bodyParts" in partsData
              ? (partsData as { bodyParts?: Map<string, Buffer> }).bodyParts
              : undefined;
            // bodyParts 返回的是**未解码**的原始段：必须按 BODYSTRUCTURE 里的
            // Content-Transfer-Encoding / charset 解一次，否则正文就是 QP 原文。
            const text = parts.text
              ? decodeImapText(partMap?.get(parts.text.partId), parts.text.encoding, parts.text.charset)
              : "";
            const html = parts.html
              ? decodeImapText(partMap?.get(parts.html.partId), parts.html.encoding, parts.html.charset) || null
              : null;
            if (text.trim() || html?.trim()) {
              const body = truncateBody(text, html);
              return {
                snippet: snippetFromBytes(Buffer.from(text.slice(0, 240))),
                text: body.text,
                html: body.html,
                truncated: body.truncated,
                // 附件元数据来自结构；内容留空，等用户点保存时按 part 单独拉。
                attachments: collectAttachmentMeta(structure).map((attachment) => ({ ...attachment, content: null })),
              };
            }
          }
        }

        // 回退：服务器不给 BODYSTRUCTURE / 正文段读不出来时，仍按整封解析，保证能读信。
        const fetched = await client.fetchOne(ref.remoteId, { source: true }, { uid: true });
        const source = fetched && "source" in fetched ? fetched.source : undefined;
        if (!source) throw new Error("没有取到邮件正文，可能已被移动或删除。");
        const parse = this.hooks.parse ?? ((buffer: Buffer) => simpleParser(buffer));
        const parsed = await parse(Buffer.from(source));
        const parsedText = typeof parsed.text === "string" ? parsed.text : "";
        const parsedHtml = typeof parsed.html === "string" ? parsed.html : null;
        const body = truncateBody(parsedText, parsedHtml);
        return {
          snippet: snippetOf(body.text),
          text: body.text,
          html: body.html,
          // 只按正文字数判断截断：附件再大也不算「正文被截断」。
          truncated: body.truncated,
          attachments: parsed.attachments.map((attachment, index) => {
            const content = Buffer.isBuffer(attachment.content) ? attachment.content : null;
            return {
              filename: attachment.filename ?? `attachment-${index + 1}`,
              mimeType: attachment.contentType ?? "application/octet-stream",
              sizeBytes: attachment.size ?? content?.length ?? 0,
              contentId: attachment.contentId ?? null,
              partId: String(index + 1),
              content,
            };
          }),
        };
      } finally {
        lock.release();
      }
    } finally {
      release();
    }
  }

  /** 按需下载单个附件；只有用户点保存/预览时才调用。 */
  async fetchAttachment(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    ref: { folderPath: string; remoteId: string; partId: string },
  ): Promise<Buffer> {
    const { client, release } = await this.acquireClient(account, credentials);
    try {
      const lock = await client.getMailboxLock(ref.folderPath);
      try {
        const download = await client.download(ref.remoteId, ref.partId, { uid: true });
        if (!download || !("content" in download) || !download.content) {
          throw new Error("没有取到附件内容，可能已被移动或删除。");
        }
        const chunks: Buffer[] = [];
        for await (const chunk of download.content) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      } finally {
        lock.release();
      }
    } finally {
      release();
    }
  }

  async send(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    message: MailOutgoingMessage,
  ): Promise<{ messageId: string | null }> {
    const transporter = this.transport(account, credentials);
    // SMTP 连接也会在 socket 超时/断线时发 'error' 事件；没有监听者同样会把主进程带崩。
    // 这里只记录，真正的失败仍由 sendMail 的 reject 走到界面。
    if (typeof transporter.on === "function") {
      transporter.on("error", (error: Error) => {
        console.warn("[mail] SMTP 连接异常（发信会按失败重试）：", error?.message ?? error);
      });
    }
    try {
      const info = await transporter.sendMail({
        from: { name: account.label, address: account.email },
        to: message.to,
        cc: message.cc?.length ? message.cc : undefined,
        bcc: message.bcc?.length ? message.bcc : undefined,
        subject: message.subject,
        text: message.text,
        html: message.html ?? undefined,
        inReplyTo: message.inReplyTo ?? undefined,
        references: message.references?.length ? message.references : undefined,
        attachments: message.attachments?.map((attachment) => ({
          filename: attachment.filename,
          content: attachment.content,
          contentType: attachment.mimeType,
        })),
      });
      return { messageId: typeof info.messageId === "string" ? info.messageId : null };
    } finally {
      transporter.close();
    }
  }

  async setFlags(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    targets: MailFlagTarget[],
    action: "read" | "unread" | "star" | "unstar" | "archive" | "unarchive",
  ): Promise<void> {
    if (!targets.length) return;
    if (action === "archive" || action === "unarchive") {
      throw new Error("IMAP 归档需要服务端提供归档文件夹，当前版本请直接在客户端归档。");
    }
    const client = this.client(account, credentials);
    await this.connect(client);
    try {
      const grouped = new Map<string, string[]>();
      for (const target of targets) {
        const list = grouped.get(target.folderPath) ?? [];
        list.push(target.remoteId);
        grouped.set(target.folderPath, list);
      }
      for (const [folderPath, uids] of grouped) {
        const lock = await client.getMailboxLock(folderPath);
        try {
          const range = uids.map((uid) => Number(uid)).filter((uid) => Number.isFinite(uid));
          if (!range.length) continue;
          if (action === "read") await client.messageFlagsAdd(range, ["\\Seen"], { uid: true });
          else if (action === "unread") await client.messageFlagsRemove(range, ["\\Seen"], { uid: true });
          else if (action === "star") await client.messageFlagsAdd(range, ["\\Flagged"], { uid: true });
          else await client.messageFlagsRemove(range, ["\\Flagged"], { uid: true });
        } finally {
          lock.release();
        }
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async test(account: MailAccount, credentials: MailAdapterCredentials): Promise<MailAdapterCheck[]> {
    const checks: MailAdapterCheck[] = [];
    let client: ImapFlow | undefined;
    try {
      client = this.client(account, credentials);
      await this.connect(client);
      checks.push({ label: "IMAP 登录", ok: true, detail: `${account.imap?.host}:${account.imap?.port}` });
      const list = await client.list();
      checks.push({ label: "文件夹列表", ok: true, detail: `共 ${list.length} 个文件夹` });
      const inbox = list.find((mailbox) => mailbox.path.toUpperCase() === "INBOX");
      checks.push({ label: "收件箱", ok: Boolean(inbox), detail: inbox ? "可打开" : "未找到 INBOX" });
    } catch (error) {
      const message = (error as Error).message;
      checks.push({ label: "IMAP 登录", ok: false, detail: friendlyImapError(message) });
    } finally {
      await client?.logout().catch(() => undefined);
    }

    if (!account.smtp) {
      checks.push({ label: "SMTP 发信", ok: false, detail: "未配置 SMTP，只能收信" });
      return checks;
    }
    let transporter: Transporter | undefined;
    try {
      transporter = this.transport(account, credentials);
      await transporter.verify();
      checks.push({ label: "SMTP 发信", ok: true, detail: `${account.smtp.host}:${account.smtp.port}` });
    } catch (error) {
      checks.push({ label: "SMTP 发信", ok: false, detail: friendlyImapError((error as Error).message) });
    } finally {
      transporter?.close();
    }
    return checks;
  }
}

/** 把服务端错误翻成「下一步怎么做」，而不是把 AUTHENTICATIONFAILED 原样丢给用户。 */
export function friendlyImapError(raw: string): string {
  // 最容易被误判成「账号密码错」的一类：服务器在 TLS 握手阶段直接断开。
  if (/Client network socket disconnected before secure TLS|ECONNRESET|socket hang up/i.test(raw)) {
    return "服务器在 TLS 握手前就断开了：多半是这个端口不支持直连 TLS，或本机代理 / DNS 劫持了该域名。"
      + "可以先关掉代理（或让该域名走直连）再试；仍不行就把高级设置里的 SSL 关掉、端口改成 143（IMAP）/ 25（SMTP，走 STARTTLS）。";
  }
  if (/Unsafe Login/i.test(raw)) return "服务端要求客户端先发送 IMAP ID 握手；请重试，若仍失败请到邮箱网页版重新生成授权码。";
  if (/AUTHENTICATIONFAILED|LOGIN failed|Invalid credentials/i.test(raw)) return "账号或授权码不正确；注意 QQ/163 需要「授权码」而不是登录密码。";
  if (/UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|self[- ]signed/i.test(raw)) return "服务器证书不受信任（校园/自建服务器常见）。请确认服务器地址后重试。";
  if (/CERT_HAS_EXPIRED|certificate has expired/i.test(raw)) return "服务器证书已过期，请联系邮箱管理员。";
  if (/ENOTFOUND|EAI_AGAIN/i.test(raw)) return "解析不到这个服务器地址：请检查域名是否写错，或本机 DNS 是否被代理接管。";
  if (/self[- ]signed|unable to verify|CERT/i.test(raw)) return "服务器证书无法验证（校园/自建邮件服务器常见）。请确认服务器地址与端口后重试。";
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(raw)) return "连不上邮件服务器，请检查网络或代理设置。";
  return raw;
}

interface EnvelopeAddress {
  name?: string;
  address?: string;
}

function addressOf(list: EnvelopeAddress[] | undefined): Array<{ name: string; address: string }> {
  return (list ?? []).map((item) => ({
    name: item.name?.trim() ?? "",
    address: item.address?.trim() ?? "",
  }));
}

export function envelopeToMessageWrite(
  folderPath: string,
  kind: MailFolderKind,
  data: {
    uid?: number;
    envelope?: {
      subject?: string;
      date?: Date | string | null;
      messageId?: string;
      inReplyTo?: string;
      from?: EnvelopeAddress[];
      to?: EnvelopeAddress[];
      cc?: EnvelopeAddress[];
    } | null;
    flags?: Set<string> | string[];
    size?: number;
  },
): MailMessageWrite | null {
  if (!data.uid) return null;
  const envelope = data.envelope ?? undefined;
  const flags = data.flags instanceof Set ? data.flags : new Set(data.flags ?? []);
  const fromList = addressOf(envelope?.from);
  const from = fromList[0] ?? { name: "", address: "" };
  const date = envelope?.date instanceof Date ? envelope.date : envelope?.date ? new Date(envelope.date) : new Date();
  const receivedAt = Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
  return {
    uid: String(data.uid),
    folderPath,
    folderKind: kind,
    messageId: envelope?.messageId ?? null,
    inReplyTo: envelope?.inReplyTo ?? null,
    subject: envelope?.subject ?? "",
    fromName: from.name || (from.address ? splitAddress(from.address).name : ""),
    fromAddress: from.address,
    to: addressOf(envelope?.to),
    cc: addressOf(envelope?.cc),
    snippet: "",
    receivedAt,
    sizeBytes: data.size ?? 0,
    hasAttachments: false,
    isRead: [...flags].some((flag) => String(flag).toLowerCase() === "\\seen"),
    isStarred: [...flags].some((flag) => String(flag).toLowerCase() === "\\flagged"),
  };
}
