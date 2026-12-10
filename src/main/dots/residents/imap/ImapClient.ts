import { connect } from "node:tls";
import { connect as netConnect } from "node:net";
import type { Socket } from "node:net";

/**
 * 极简 IMAP 客户端（只读）。
 *
 * 不引入 imapflow：这里只需要「最近几封的头部」和「按需的正文前 32 KB」，
 * 一个按行读写的标签协议客户端就够了，也避免把 IMAP 库塞进主进程启动路径。
 * 只用 EXAMINE（只读打开）与 BODY.PEEK（不置已读）。
 *
 * 传输层按字节保真：套接字不做 UTF-8 解码，协议行按 latin1 解析，字面量原样保留字节，
 * 这样 GBK / UTF-8 正文都能按 Content-Type 里声明的字符集正确解码。
 */
export interface ImapMessageHeader {
  uid: string;
  subject: string;
  from: string;
  date: string;
}

export interface ImapLogin {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
}

/** 传输层条目：协议行，或服务器用 `{N}` 声明的字面量（保留原始字节）。 */
type ImapEntry = { kind: "line"; text: string } | { kind: "literal"; text: string };

export interface ImapMailBody {
  /** 已解码并清理过的正文文本（最多 4000 字）。 */
  text: string;
  /** 是否因为 32 KB 上限或 4000 字上限被截断。 */
  truncated: boolean;
  /** 实际取回的原始字节数。 */
  bytes: number;
}

export class ImapClient {
  private socket?: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private tag = 0;
  private taken: ImapEntry[] = [];
  private inflight: Array<{ done(entries: ImapEntry[], error?: Error): void }> = [];
  private waiters: Array<{ resolve(): void; reject(error: Error): void }> = [];
  private failure?: Error;
  private mailboxExists = 0;

  async connect(timeoutMs = 15_000): Promise<void> {
    const socket = this.socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("IMAP 握手超时。")), timeoutMs);
      this.waiters.push({ resolve: () => { clearTimeout(timer); resolve(); }, reject: error => { clearTimeout(timer); reject(error); } });
    });
    void socket;
  }

  /** 建立连接并等待服务端问候语。 */
  static async open(login: ImapLogin, timeoutMs = 15_000): Promise<ImapClient> {
    const client = new ImapClient();
    const socket = login.secure
      ? connect({ host: login.host, port: login.port, servername: login.host, timeout: timeoutMs })
      : netConnect({ host: login.host, port: login.port, timeout: timeoutMs });
    client.socket = socket;
    socket.on("data", chunk => client.onData(chunk as Buffer));
    socket.on("error", error => client.fail(new Error(`IMAP 连接失败：${error.message}`)));
    socket.on("timeout", () => client.fail(new Error("IMAP 连接超时。")));
    socket.on("close", () => client.fail(new Error("IMAP 连接被对端关闭。")));
    await client.connect(timeoutMs);
    return client;
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  /**
   * 按 RFC 3501 读响应：普通行以 CRLF 结束；行尾 `{N}` 表示后面紧跟 N 字节字面量，
   * 字面量之后继续按行解析（通常是 `)` 与标签结果行）。
   */
  private drain(): void {
    for (;;) {
      const index = this.buffer.indexOf("\r\n");
      if (index < 0) return;
      const line = this.buffer.subarray(0, index).toString("latin1");
      const marker = /\{(\d+)\+?\}$/u.exec(line);
      if (marker) {
        const size = Number(marker[1]);
        const start = index + 2;
        if (this.buffer.length < start + size) return;
        this.buffer = this.buffer.subarray(start);
        this.taken.push({ kind: "line", text: line });
        this.taken.push({ kind: "literal", text: this.buffer.subarray(0, size).toString("latin1") });
        this.buffer = this.buffer.subarray(size);
        continue;
      }
      this.buffer = this.buffer.subarray(index + 2);
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    // 服务端问候语：* OK / * PREAUTH
    if (this.waiters.length && /^\* (OK|PREAUTH)/iu.test(line)) {
      this.waiters.shift()!.resolve();
      return;
    }
    const tagged = /^(A\d+) (OK|NO|BAD)\b(.*)$/iu.exec(line);
    if (!tagged) { this.taken.push({ kind: "line", text: line }); return; }
    const request = this.inflight.shift();
    if (!request) return;
    if (tagged[2]!.toUpperCase() === "OK") request.done(this.taken);
    else request.done(this.taken, new Error(`IMAP 拒绝了请求：${(tagged[3] ?? "").trim()}`));
    this.taken = [];
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
    for (const request of this.inflight.splice(0)) request.done([], error);
    this.socket?.destroy();
  }

  private commandEntries(text: string, timeoutMs = 20_000): Promise<ImapEntry[]> {
    if (this.failure) return Promise.reject(this.failure);
    this.tag += 1;
    const tag = `A${this.tag}`;
    return new Promise<ImapEntry[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("IMAP 命令超时。")), timeoutMs);
      this.inflight.push({ done: (entries, error) => { clearTimeout(timer); if (error) reject(error); else resolve(entries); } });
      this.socket?.write(`${tag} ${text}\r\n`);
    });
  }

  /** 兼容旧调用：把字面量按行拆平，返回纯文本行。 */
  private async command(text: string, timeoutMs = 20_000): Promise<string[]> {
    const entries = await this.commandEntries(text, timeoutMs);
    return entries.flatMap(entry => (entry.kind === "literal" ? entry.text.split("\r\n") : [entry.text]));
  }

  private static quote(value: string): string {
    return `"${value.replace(/["\\]/gu, character => `\\${character}`)}"`;
  }

  async login(login: ImapLogin): Promise<void> {
    try {
      const responses = await this.command(`LOGIN ${ImapClient.quote(login.user)} ${ImapClient.quote(login.password)}`);
      // 有的服务端把登录失败塞在 * NO 里而不报 BAD：这里显式识别。
      const rejected = responses.find(line => /^\* NO\b/iu.test(line));
      if (rejected) throw new Error(rejected.replace(/^\* NO\s*/iu, "").slice(0, 160));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`IMAP 登录失败：${message.replace(/^IMAP 拒绝了请求：/u, "")}`);
    }
  }

  /** 只读打开：EXAMINE 不会改变任何邮件的已读标记。返回邮箱里的邮件总数。 */
  async examine(mailbox = "INBOX"): Promise<{ exists: number }> {
    const responses = await this.command(`EXAMINE ${ImapClient.quote(mailbox)}`);
    const line = responses.find(item => /^\* \d+ EXISTS\b/iu.test(item)) ?? "";
    this.mailboxExists = Number(/^\* (\d+) EXISTS\b/iu.exec(line)?.[1] ?? 0);
    return { exists: this.mailboxExists };
  }

  async searchRecent(limit: number): Promise<string[]> {
    const responses = await this.command("UID SEARCH ALL");
    const uids = responses
      .filter(item => /^\* SEARCH\b/iu.test(item))
      .flatMap(line => line.replace(/^\* SEARCH\s*/iu, "").trim().split(/\s+/u))
      .filter(token => /^\d+$/u.test(token));
    if (uids.length > 0) return uids.slice(-limit);
    // 有的服务端会省略/截断 SEARCH 结果：用 EXAMINE 报告的 EXISTS 按序号取最近 N 封的 UID。
    if (this.mailboxExists > 0) {
      const start = Math.max(1, this.mailboxExists - Math.max(1, limit) + 1);
      const seqResponses = await this.command(`FETCH ${start}:${this.mailboxExists} (UID)`);
      const fetched = seqResponses
        .map(line => /\bUID (\d+)\b/u.exec(line)?.[1])
        .filter((uid): uid is string => Boolean(uid));
      if (fetched.length > 0) return fetched.slice(-limit);
    }
    return [];
  }

  /** BODY.PEEK：读头部但不把邮件标成已读。 */
  async headers(uids: string[]): Promise<ImapMessageHeader[]> {
    if (!uids.length) return [];
    const responses = await this.command(`UID FETCH ${uids.join(",")} (UID BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])`);
    return this.parseHeaders(responses).slice(0, uids.length);
  }

  /**
   * 按邮件序号读取头部。用于服务端不支持（或限制）SEARCH 时的兜底：
   * 只要 EXAMINE 报告了 EXISTS，就能直接取最后 N 封。
   */
  async headersBySequence(from: number, to: number): Promise<ImapMessageHeader[]> {
    if (to < from || from < 1) return [];
    const responses = await this.command(`FETCH ${from}:${to} (UID BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])`);
    return this.parseHeaders(responses);
  }

  /**
   * 按需读一封邮件的正文：只拉前 maxBytes 字节（默认 32 KB），
   * BODY.PEEK 只读、不置已读，同时天然避开大附件。
   */
  async body(uid: string, maxBytes = 32_768): Promise<ImapMailBody> {
    if (!/^\d+$/u.test(uid)) throw new Error("邮件 UID 非法。");
    const entries = await this.commandEntries(`UID FETCH ${uid} (BODY.PEEK[]<0.${maxBytes}>)`);
    const literal = entries.find(entry => entry.kind === "literal");
    if (!literal) return { text: "", truncated: false, bytes: 0 };
    const bytes = Buffer.from(literal.text, "latin1");
    return decodeMailBody(bytes);
  }

  /**
   * 解析 FETCH 响应。不假设服务端返回顺序：UID 可能在 `* n FETCH (` 之后，
   * 也可能出现在字面量结束后的 ` UID 8)` 里（部分国内服务端就是这样）。
   * 同时拼接 RFC 5322 折叠头，并在输出前解码 RFC 2047 编码字。
   */
  private parseHeaders(responses: string[]): ImapMessageHeader[] {
    const headers: ImapMessageHeader[] = [];
    type Field = "subject" | "from" | "date";
    let current: { seq: string; uid?: string; subject: string; from: string; date: string; lastField?: Field } | undefined;
    const flush = (): void => {
      if (!current) return;
      const uid = current.uid ?? current.seq;
      const hasData = Boolean(current.uid) || current.subject !== "" || current.from !== "" || current.date !== "";
      if (uid && hasData) headers.push({
        uid,
        subject: decodeMimeWords(normalizeHeaderBytes(current.subject)).slice(0, 200),
        from: decodeMimeWords(normalizeHeaderBytes(current.from)).slice(0, 200),
        date: current.date.trim().slice(0, 120),
      });
      current = undefined;
    };
    for (const line of responses) {
      const start = /^\* (\d+) FETCH \(/iu.exec(line);
      if (start) {
        flush();
        current = { seq: start[1]!, subject: "", from: "", date: "" };
        const uid = /\bUID (\d+)\b/u.exec(line)?.[1];
        if (uid) current.uid = uid;
        continue;
      }
      if (!current) continue;
      if (!current.uid) {
        const lateUid = /(?:^|\s)UID (\d+)\)?\s*$/u.exec(line);
        if (lateUid) { current.uid = lateUid[1]; current.lastField = undefined; continue; }
      }
      if (!line.trim() || line.trim() === ")") { current.lastField = undefined; continue; }
      if (/^[ \t]/u.test(line) && current.lastField) {
        current[current.lastField] += ` ${line.trim()}`;
        continue;
      }
      const field = /^(subject|from|date):\s*(.*)$/iu.exec(line);
      if (field) {
        const key = field[1]!.toLowerCase() as Field;
        current[key] = field[2]!.trim();
        current.lastField = key;
      } else {
        current.lastField = undefined;
      }
    }
    flush();
    return headers;
  }

  async logout(): Promise<void> {
    try { await this.command("LOGOUT", 5_000); } catch { /* 已断开就算了 */ }
    this.socket?.destroy();
    this.socket = undefined;
  }
}

/** 解码 RFC 2047 编码字（=?charset?B|Q?...?=），覆盖 UTF-8 / GBK 中文主题。 */
function decodeMimeWords(raw: string): string {
  if (!raw.includes("=?")) return raw;
  // 先收敛相邻编码字之间的空白，再修复被折行拆开的 `=?...?=` 记号；
  // 部分国内服务端会把长主题在 `?B?` 之后或 `?=` 之前折行，原样喂给 base64 会解出乱码。
  const collapsed = raw
    .replace(/\?=\s+=\?/gu, "?==?")
    .replace(/=\?([^?\s]+)\?([bqBQ])\?\s+/gu, "=?$1?$2?")
    .replace(/\?\s+=/gu, "?=");
  return collapsed.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/gu, (match, charsetRaw: string, enc: string, payload: string) => {
    try {
      const encoding = enc.toUpperCase();
      let bytes: Buffer;
      if (encoding === "B") {
        bytes = Buffer.from(payload.replace(/\s+/gu, ""), "base64");
      } else {
        const q = payload.replace(/_/gu, " ");
        const out: number[] = [];
        for (let i = 0; i < q.length; i += 1) {
          if (q[i] === "=" && i + 2 < q.length && /^[0-9a-fA-F]{2}$/u.test(q.slice(i + 1, i + 3))) {
            out.push(parseInt(q.slice(i + 1, i + 3), 16));
            i += 2;
          } else {
            out.push(q.charCodeAt(i));
          }
        }
        bytes = Buffer.from(out);
      }
      const charset = charsetRaw.trim().toLowerCase().replace(/^gb2312$/u, "gbk");
      return new TextDecoder(charset, { fatal: false }).decode(bytes);
    } catch {
      return match;
    }
  }).trim();
}

/** 传输层按 latin1 保真，未做 RFC 2047 编码的 UTF-8 头在这里还原；失败则原样保留。 */
function normalizeHeaderBytes(raw: string): string {
  if (!/[\u0080-\u00ff]/u.test(raw)) return raw;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw, "latin1"));
  } catch {
    return raw;
  }
}

/** 正文最多返回的字数；超过的部分在工具回执里标记 truncated。 */
const MAX_BODY_CHARS = 4000;
/** 按字节截断的判定线（部分拉取 32 KB，接近上限即视作截断）。 */
const BODY_TRUNCATE_BYTES = 30_000;

interface MailPart {
  type: "text/plain" | "text/html";
  text: string;
}

/**
 * 把 BODY.PEEK 拉回的原始字节解成可读正文：
 * - multipart 递归，优先 text/plain，没有则用 text/html 去标签；
 * - 支持 base64 / quoted-printable / 7bit-8bit；
 * - 按 Content-Type 的 charset 解码（UTF-8、GBK/GB2312 等）；
 * - 截取前 maxChars 字。
 */
export function decodeMailBody(bytes: Buffer, maxChars = MAX_BODY_CHARS): ImapMailBody {
  const raw = bytes.toString("latin1");
  const split = splitHeaderBlock(raw);
  const parts: MailPart[] = [];
  collectMailParts(split.headers, split.body, parts, 0);
  const plain = parts.filter(part => part.type === "text/plain").map(part => part.text).join("\n\n").trim();
  const html = parts.filter(part => part.type === "text/html").map(part => part.text).join("\n\n").trim();
  const text = tidyMailText(plain || html);
  return {
    text: text.slice(0, maxChars),
    truncated: bytes.length >= BODY_TRUNCATE_BYTES || text.length > maxChars,
    bytes: bytes.length,
  };
}

function splitHeaderBlock(raw: string): { headers: string; body: string } {
  const crlf = raw.indexOf("\r\n\r\n");
  if (crlf >= 0) return { headers: raw.slice(0, crlf), body: raw.slice(crlf + 4) };
  const lf = raw.indexOf("\n\n");
  if (lf >= 0) return { headers: raw.slice(0, lf), body: raw.slice(lf + 2) };
  return { headers: "", body: raw };
}

function headerValue(headers: string, name: string): string | undefined {
  let value: string | undefined;
  let collecting = false;
  for (const line of headers.split(/\r?\n/u)) {
    if (collecting && /^[ \t]/u.test(line)) { value += ` ${line.trim()}`; continue; }
    collecting = false;
    const match = new RegExp(`^${name}:\\s*(.*)$`, "iu").exec(line);
    if (match) { value = match[1]!.trim(); collecting = true; }
  }
  return value;
}

function parseHeaderParams(value: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const segment of value.split(";").slice(1)) {
    const eq = segment.indexOf("=");
    if (eq < 0) continue;
    const key = segment.slice(0, eq).trim().toLowerCase();
    let val = segment.slice(eq + 1).trim();
    if (val.startsWith("\"") && val.endsWith("\"")) val = val.slice(1, -1);
    if (key) params[key] = val;
  }
  return params;
}

function splitMultipart(body: string, boundary: string): string[] {
  const parts: string[] = [];
  for (const chunk of body.split(`--${boundary}`).slice(1)) {
    if (chunk.startsWith("--")) break;
    const trimmed = chunk.replace(/^\r?\n/u, "").replace(/\r?\n$/u, "");
    if (trimmed.trim()) parts.push(trimmed);
  }
  return parts;
}

function collectMailParts(headers: string, body: string, out: MailPart[], depth: number): void {
  if (depth > 4) return;
  const contentType = headerValue(headers, "content-type") ?? "";
  const [rawType] = contentType.split(";");
  const type = (rawType ?? "").trim().toLowerCase() || "text/plain";
  const params = parseHeaderParams(contentType);
  if (type.startsWith("multipart/") && params.boundary) {
    for (const part of splitMultipart(body, params.boundary)) {
      const inner = splitHeaderBlock(part);
      collectMailParts(inner.headers, inner.body, out, depth + 1);
    }
    return;
  }
  if (type !== "text/plain" && type !== "text/html") return;
  const encoding = (headerValue(headers, "content-transfer-encoding") ?? "7bit").trim().toLowerCase();
  const bytes = decodeTransferEncoding(body, encoding);
  let text = decodeCharsetBytes(bytes, normalizeCharset(params.charset));
  if (type === "text/html") text = htmlToText(text);
  text = text.replace(/\r\n?/gu, "\n").trim();
  if (text) out.push({ type, text });
}

function decodeTransferEncoding(body: string, encoding: string): Buffer {
  if (encoding === "base64") return Buffer.from(body.replace(/\s+/gu, ""), "base64");
  if (encoding === "quoted-printable") {
    const cleaned = body.replace(/=\r?\n/gu, "");
    const out: number[] = [];
    for (let i = 0; i < cleaned.length; i += 1) {
      if (cleaned[i] === "=" && /^[0-9a-fA-F]{2}$/u.test(cleaned.slice(i + 1, i + 3))) {
        out.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        out.push(cleaned.charCodeAt(i) & 0xff);
      }
    }
    return Buffer.from(out);
  }
  return Buffer.from(body, "latin1");
}

function normalizeCharset(raw: string | undefined): string {
  const value = (raw ?? "").trim().toLowerCase().replace(/^["']|["']$/gu, "");
  if (!value) return "utf-8";
  if (value === "gb2312" || value === "gb_2312-80" || value === "gbk") return "gbk";
  if (value === "utf8") return "utf-8";
  return value;
}

function decodeCharsetBytes(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/giu, " ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, "\"")
    .replace(/&#39;/giu, "'")
    .replace(/&amp;/giu, "&")
    .replace(/&#x([0-9a-f]+);/giu, (_match, hex: string) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return " "; }
    })
    .replace(/&#(\d+);/gu, (_match, dec: string) => {
      try { return String.fromCodePoint(Number(dec)); } catch { return " "; }
    });
}

function tidyMailText(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t\u00a0]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}
