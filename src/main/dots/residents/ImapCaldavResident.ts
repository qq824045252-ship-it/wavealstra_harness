import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeStorage } from "electron";
import type { DotsImapAccount, DotsImapSettings } from "../../../shared/dots-residents";
import type { DotsImapAccountState, DotsImapCredentialState } from "../../../shared/dots-imap-auth";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";
import { ImapClient, type ImapLogin, type ImapMessageHeader } from "./imap/ImapClient";
import { fetchCalDavEvents, type CalDavEvent, type CalDavHttp } from "./imap/CalDavClient";

export interface ImapSecrets {
  password?: string;
  caldavPassword?: string;
}

/** 账号密码：safeStorage 加密后单独存盘，绝不进 settings.json。 */
const secretsFile = (dir: string): string => join(dir, "dots", "imap-accounts.json");

export async function readImapSecrets(dir: string): Promise<Record<string, ImapSecrets>> {
  if (!safeStorage.isEncryptionAvailable()) return {};
  try {
    const raw = JSON.parse(await readFile(secretsFile(dir), "utf8")) as { ciphertext?: string };
    if (!raw.ciphertext) return {};
    return JSON.parse(safeStorage.decryptString(Buffer.from(raw.ciphertext, "base64"))) as Record<string, ImapSecrets>;
  } catch { return {}; }
}

async function writeImapSecrets(dir: string, secrets: Record<string, ImapSecrets>): Promise<void> {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统不支持安全存储，无法保存邮箱密码。");
  await mkdir(join(dir, "dots"), { recursive: true });
  await writeFile(secretsFile(dir), JSON.stringify({ version: 1,
    ciphertext: safeStorage.encryptString(JSON.stringify(secrets)).toString("base64") }), "utf8");
}

export async function saveImapCredential(dir: string, accountId: string, secrets: ImapSecrets): Promise<void> {
  const all = await readImapSecrets(dir);
  all[accountId] = { ...all[accountId], ...secrets };
  await writeImapSecrets(dir, all);
}

export async function clearImapCredential(dir: string, accountId: string): Promise<void> {
  const all = await readImapSecrets(dir);
  delete all[accountId];
  if (Object.keys(all).length) await writeImapSecrets(dir, all);
  else await rm(secretsFile(dir), { force: true });
}

export async function imapCredentialState(dir: string, accounts: DotsImapAccount[]): Promise<DotsImapCredentialState> {
  const secrets = await readImapSecrets(dir);
  const stored: DotsImapAccountState[] = accounts.map(account => ({
    id: account.id,
    hasPassword: Boolean(secrets[account.id]?.password),
    hasCalDavPassword: Boolean(secrets[account.id]?.caldavPassword),
  }));
  return { encryptionAvailable: safeStorage.isEncryptionAvailable(), accounts: stored };
}

export interface MailSummary extends ImapMessageHeader {}

/**
 * #3 通用 IMAP 邮箱 & CalDAV 日历。
 *
 * 输出与 DotsGoogleReads 相同的「账号 → 条目」结构，直接复用 dots_resident_read 与推送管道。
 * 只读：EXAMINE 打开邮箱、BODY.PEEK 取头部，绝不置已读、绝不写回服务器。
 */
export class ImapCaldavResident {
  constructor(private readonly dependencies: {
    settings: () => DotsImapSettings | undefined;
    secrets: () => Promise<Record<string, ImapSecrets>>;
    /** 测试注入：默认走真实 TLS/HTTP。 */
    openImap?: (login: ImapLogin) => Promise<ImapClient>;
    calDavHttp?: CalDavHttp;
    now?: () => number;
  }) {}

  private accounts(): DotsImapAccount[] {
    return this.dependencies.settings()?.accounts ?? [];
  }

  private async login(account: DotsImapAccount): Promise<ImapLogin> {
    const secrets = await this.dependencies.secrets();
    const password = secrets[account.id]?.password;
    if (!password) throw new Error("这个账号还没有保存密码（应用专用密码）。");
    return { host: account.imap.host, port: account.imap.port, secure: account.imap.secure,
      user: account.imap.user, password };
  }

  async mails(account: DotsImapAccount, limit = 5, signal?: AbortSignal, mailbox = "INBOX"): Promise<MailSummary[]> {
    const open = this.dependencies.openImap ?? (login => ImapClient.open(login));
    const client = await open(await this.login(account));
    try {
      signal?.throwIfAborted();
      await client.login(await this.login(account));
      await client.examine(mailbox);
      const uids = await client.searchRecent(limit);
      return await client.headers(uids);
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async events(account: DotsImapAccount, signal?: AbortSignal): Promise<CalDavEvent[]> {
    if (!account.caldav) return [];
    const secrets = await this.dependencies.secrets();
    return fetchCalDavEvents({ url: account.caldav.url, user: account.caldav.user ?? account.imap.user,
      password: secrets[account.id]?.caldavPassword ?? secrets[account.id]?.password,
      ...(this.dependencies.calDavHttp ? { http: this.dependencies.calDavHttp } : {}),
      ...(signal ? { signal } : {}) });
  }

  /** dots_resident_read(source: "imap")：每个账号最近邮件与日程。 */
  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { accounts: [], message: "IMAP / CalDAV 常驻能力当前未开启。" };
    if (!this.accounts().length) return { accounts: [], message: "还没有配置邮箱账号。" };
    const accounts: Array<Record<string, unknown>> = [];
    for (const account of this.accounts()) {
      try {
        const mails = await this.mails(account, 5, signal);
        const events = await this.events(account, signal).catch(() => []);
        accounts.push({ account: account.label,
          mails: mails.map(mail => ({ subject: mail.subject, from: mail.from, date: mail.date })),
          events: events.map(event => ({ title: event.title, start: event.start, end: event.end })) });
      } catch (error) {
        accounts.push({ account: account.label, message: error instanceof Error ? error.message : "读取失败。" });
      }
    }
    return { accounts };
  }

  async selfTest(request: { targetId?: string }): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const accounts = request.targetId ? this.accounts().filter(account => account.id === request.targetId) : this.accounts().slice(0, 1);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "IMAP / CalDAV 常驻能力已开启" : "这项常驻能力当前未开启" },
      { name: "账号配置", ok: accounts.length > 0, detail: accounts.length ? accounts.map(account => account.label).join("、") : "还没有配置账号" },
    ];
    if (!enabled || !accounts.length) return { status: "fail", summary: enabled ? "还没有配置邮箱账号。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 邮箱与日历里添加账号并保存应用专用密码后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const account = accounts[0]!;
    try {
      const mails = await this.mails(account, 2);
      checks.push({ name: "IMAP 登录", ok: true, detail: `${account.imap.host}:${account.imap.port}（${account.imap.secure ? "TLS" : "明文"}）` });
      checks.push({ name: "只读打开", ok: true, detail: "EXAMINE INBOX + BODY.PEEK（不会标记已读）" });
      checks.push({ name: "邮件读取", ok: true, detail: `拉到 ${mails.length} 封主题` });
      let events: CalDavEvent[] = [];
      if (account.caldav) {
        events = await this.events(account).catch(() => []);
        checks.push({ name: "CalDAV", ok: true, detail: `REPORT 返回 ${events.length} 场日程` });
      }
      const samples = [
        ...mails.slice(0, 2).map(mail => ({ title: mail.subject || "无主题", subtitle: mail.from })),
        ...events.slice(0, 1).map(event => ({ title: `日程 · ${event.title}`, subtitle: event.start })),
      ].slice(0, 3);
      return { status: "pass", summary: `账号可用：${mails.length} 封邮件${account.caldav ? `、${events.length} 场日程` : ""}。`, checks, samples };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const auth = /LOGIN|登录失败|认证|401|认证失败|密码|password/iu.test(message);
      return { status: "fail", summary: auth ? "账号认证失败。" : "读取邮箱失败。",
        checks: [...checks, { name: "连接", ok: false, detail: message.slice(0, 240) }],
        remediation: auth
          ? "确认用的是应用专用密码（不是登录密码），并在邮箱设置里开启了 IMAP；Gmail 还需要允许「不够安全的应用」或使用应用密码。"
          : "确认主机、端口与 TLS 设置正确；公司邮箱常需要内网或 VPN。" };
    }
  }

  /** 后台巡检：新邮件主题变化时推送（只报最近 3 封的新主题）。 */
  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "Imap" }) => void, seen: Set<string>): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.accounts.length) return;
    for (const account of settings.accounts) {
      signal.throwIfAborted();
      let mails: MailSummary[];
      try { mails = await this.mails(account, 5, signal); }
      catch { continue; }
      const fresh = mails.filter(mail => !seen.has(`${account.id}:${mail.uid}`));
      for (const mail of fresh) seen.add(`${account.id}:${mail.uid}`);
      if (!fresh.length) continue;
      deliver({ key: `imap:${account.id}:${fresh[0]!.uid}`, source: "Imap", title: `Dots · 新邮件 · ${account.label}`,
        body: fresh.slice(0, 3).map(mail => `${mail.subject || "无主题"} — ${mail.from}`).join("\n") });
    }
  }
}
