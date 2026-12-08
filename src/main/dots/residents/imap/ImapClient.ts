import { connect } from "node:tls";
import { connect as netConnect } from "node:net";
import type { Socket } from "node:net";

/**
 * 极简 IMAP 客户端（只读）。
 *
 * 不引入 imapflow：这里只需要「最近几封的头部」，一个按行读写的标签协议客户端就够了，
 * 也避免把 IMAP 库塞进主进程启动路径。只用 EXAMINE（只读打开）与 BODY.PEEK（不置已读）。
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

export class ImapClient {
  private socket?: Socket;
  private buffer = "";
  private tag = 0;
  private taken: string[] = [];
  private inflight: Array<{ done(data: string[], error?: Error): void }> = [];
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
    socket.setEncoding("utf8");
    socket.on("data", chunk => client.onData(String(chunk)));
    socket.on("error", error => client.fail(new Error(`IMAP 连接失败：${error.message}`)));
    socket.on("timeout", () => client.fail(new Error("IMAP 连接超时。")));
    socket.on("close", () => client.fail(new Error("IMAP 连接被对端关闭。")));
    await client.connect(timeoutMs);
    return client;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\r\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      this.handleLine(line);
      index = this.buffer.indexOf("\r\n");
    }
  }

  private handleLine(line: string): void {
    // 服务端问候语：* OK / * PREAUTH
    if (this.waiters.length && /^\* (OK|PREAUTH)/iu.test(line)) {
      this.waiters.shift()!.resolve();
      return;
    }
    const tagged = /^(A\d+) (OK|NO|BAD)\b(.*)$/iu.exec(line);
    if (!tagged) { this.taken.push(line); return; }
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

  private command(text: string, timeoutMs = 20_000): Promise<string[]> {
    if (this.failure) return Promise.reject(this.failure);
    this.tag += 1;
    const tag = `A${this.tag}`;
    return new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("IMAP 命令超时。")), timeoutMs);
      this.inflight.push({ done: (data, error) => { clearTimeout(timer); if (error) reject(error); else resolve(data); } });
      this.socket?.write(`${tag} ${text}\r\n`);
    });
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
        subject: decodeMimeWords(current.subject).slice(0, 200),
        from: decodeMimeWords(current.from).slice(0, 200),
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
  const collapsed = raw.replace(/\?=\s+=\?/gu, "?==?");
  return collapsed.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/gu, (match, charsetRaw: string, enc: string, payload: string) => {
    try {
      const encoding = enc.toUpperCase();
      let bytes: Buffer;
      if (encoding === "B") {
        bytes = Buffer.from(payload, "base64");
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
