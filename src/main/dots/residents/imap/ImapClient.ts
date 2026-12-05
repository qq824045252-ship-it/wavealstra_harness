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

  /** 只读打开：EXAMINE 不会改变任何邮件的已读标记。 */
  async examine(mailbox = "INBOX"): Promise<void> {
    await this.command(`EXAMINE ${ImapClient.quote(mailbox)}`);
  }

  async searchRecent(limit: number): Promise<string[]> {
    const responses = await this.command("UID SEARCH ALL");
    const line = responses.find(item => /^\* SEARCH/iu.test(item)) ?? "";
    const uids = line.replace(/^\* SEARCH\s*/iu, "").trim().split(/\s+/u).filter(Boolean);
    return uids.slice(-limit);
  }

  /** BODY.PEEK：读头部但不把邮件标成已读。 */
  async headers(uids: string[]): Promise<ImapMessageHeader[]> {
    if (!uids.length) return [];
    const responses = await this.command(`UID FETCH ${uids.join(",")} (UID BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])`);
    const headers: ImapMessageHeader[] = [];
    let current: Partial<ImapMessageHeader> | undefined;
    const flush = (): void => {
      if (current?.uid) headers.push({ uid: current.uid, subject: current.subject ?? "", from: current.from ?? "", date: current.date ?? "" });
      current = undefined;
    };
    for (const line of responses) {
      const start = /^\* \d+ FETCH \(UID (\d+)/u.exec(line);
      if (start) { flush(); current = { uid: start[1] }; continue; }
      if (!current) continue;
      const field = /^(subject|from|date):\s*(.*)$/iu.exec(line);
      if (field) {
        const key = field[1]!.toLowerCase();
        const value = field[2]!.trim().slice(0, 200);
        if (key === "subject") current.subject = value;
        if (key === "from") current.from = value;
        if (key === "date") current.date = value;
      }
    }
    flush();
    return headers.slice(0, uids.length);
  }

  async logout(): Promise<void> {
    try { await this.command("LOGOUT", 5_000); } catch { /* 已断开就算了 */ }
    this.socket?.destroy();
    this.socket = undefined;
  }
}
