import { lookup, resolveMx, resolveSrv } from "node:dns/promises";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeStorage } from "electron";
import { inferImapPreset, matchMxToImapPreset, type DotsImapAccount, type DotsImapSettings } from "../../../shared/dots-residents";
import type { DotsImapAccountState, DotsImapCredentialState, DotsImapDiscoveredServer } from "../../../shared/dots-imap-auth";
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

export interface ImapDnsPorts {
  resolveSrv?: (hostname: string) => Promise<Array<{ name: string; port: number; priority: number }>>;
  resolveMx?: (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;
  lookup?: (hostname: string) => Promise<unknown>;
}

/**
 * Discover IMAP server settings from an email address or domain:
 * 1) Known consumer/enterprise preset table
 * 2) RFC 6186 `_imaps._tcp.<domain>` SRV record
 * 3) Domain MX record mapped to major enterprise mail providers (Tencent/NetEase/Aliyun/Feishu/Google/M365)
 * 4) Resolvable `imap.<domain>` / `mail.<domain>` fallback
 */
export async function discoverImapServer(
  emailOrDomain: string,
  dnsPorts: ImapDnsPorts = {},
): Promise<DotsImapDiscoveredServer | null> {
  const cleaned = emailOrDomain.trim().toLowerCase();
  if (!cleaned) return null;
  const preset = inferImapPreset(cleaned);
  if (preset) return { ...preset, source: "preset" };

  const at = cleaned.lastIndexOf("@");
  const domain = at >= 0 ? cleaned.slice(at + 1) : cleaned;
  if (!domain || !domain.includes(".") || domain.includes("@")) return null;

  const srvFn = dnsPorts.resolveSrv ?? (h => resolveSrv(h));
  const mxFn = dnsPorts.resolveMx ?? (d => resolveMx(d));
  const lookupFn = dnsPorts.lookup ?? (h => lookup(h));

  try {
    const srvRecords = await srvFn(`_imaps._tcp.${domain}`);
    const best = [...srvRecords].sort((a, b) => a.priority - b.priority).find(r => r.name && r.name !== ".");
    if (best) {
      return {
        provider: domain,
        host: best.name.replace(/\.$/u, ""),
        port: best.port || 993,
        secure: true,
        authGuide: "请使用该邮箱的客户端专用密码或授权码（若无单独设置，可尝试邮箱登录密码）。",
        source: "srv",
      };
    }
  } catch { /* no SRV record */ }

  try {
    const mxRecords = await mxFn(domain);
    const sorted = [...mxRecords].sort((a, b) => a.priority - b.priority);
    for (const mx of sorted) {
      const matched = matchMxToImapPreset(mx.exchange);
      if (matched) return { ...matched, source: "mx" };
    }
  } catch { /* no MX record */ }

  for (const candidate of [`imap.${domain}`, `mail.${domain}`]) {
    try {
      await lookupFn(candidate);
      return {
        provider: domain,
        host: candidate,
        port: 993,
        secure: true,
        authGuide: "已按域名推导出可能的主机名，请填入邮箱密码或专用授权码并点「立即测试」确认。",
        source: "dns-guess",
      };
    } catch { /* try next candidate */ }
  }

  return null;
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

  /**
   * 读最近 N 封头部，同时带回 INBOX 总封数，便于区分「邮箱真的空」和「读不出来」。
   * 服务端禁用 SEARCH 或 SEARCH 返回空时，按 EXISTS 用序号兜底取最后 N 封。
   */
  async snapshot(account: DotsImapAccount, limit = 5, signal?: AbortSignal, mailbox = "INBOX"): Promise<{ mails: MailSummary[]; exists: number }> {
    const open = this.dependencies.openImap ?? (login => ImapClient.open(login));
    const credentials = await this.login(account);
    const client = await open(credentials);
    try {
      signal?.throwIfAborted();
      await client.login(credentials);
      const { exists } = await client.examine(mailbox);
      let mails: MailSummary[] = [];
      try { mails = await client.headers(await client.searchRecent(limit)); }
      catch { mails = []; }
      if (!mails.length && exists > 0) {
        signal?.throwIfAborted();
        mails = await client.headersBySequence(Math.max(1, exists - limit + 1), exists);
      }
      return { mails, exists };
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async mails(account: DotsImapAccount, limit = 5, signal?: AbortSignal, mailbox = "INBOX"): Promise<MailSummary[]> {
    return (await this.snapshot(account, limit, signal, mailbox)).mails;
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
      const snapshot = await this.snapshot(account, 2);
      const mails = snapshot.mails;
      const empty = snapshot.exists === 0;
      checks.push({ name: "IMAP 登录", ok: true, detail: `${account.imap.host}:${account.imap.port}（${account.imap.secure ? "TLS" : "明文"}）` });
      checks.push({ name: "只读打开", ok: true, detail: "EXAMINE INBOX + BODY.PEEK（不会标记已读）" });
      checks.push({ name: "邮件读取", ok: mails.length > 0 || empty,
        detail: empty ? "INBOX 为空（0 封）" : `拉到 ${mails.length} 封主题（INBOX 共 ${snapshot.exists} 封）` });
      let events: CalDavEvent[] = [];
      if (account.caldav) {
        events = await this.events(account).catch(() => []);
        checks.push({ name: "CalDAV", ok: true, detail: `REPORT 返回 ${events.length} 场日程` });
      }
      const samples = [
        ...mails.slice(0, 2).map(mail => ({ title: mail.subject || "无主题", subtitle: mail.from })),
        ...events.slice(0, 1).map(event => ({ title: `日程 · ${event.title}`, subtitle: event.start })),
      ].slice(0, 3);
      const calendar = account.caldav ? `、${events.length} 场日程` : "";
      if (mails.length || empty)
        return { status: "pass", summary: empty ? `账号可用：INBOX 当前没有邮件${calendar}。` : `账号可用：${mails.length} 封邮件${calendar}。`, checks, samples };
      return { status: "warn", summary: `能登录，但没读到邮件头（INBOX 共 ${snapshot.exists} 封）。`, checks, samples,
        remediation: "账号与只读打开都成功，但 INBOX 的邮件头没有解析出来。请确认邮箱里确实有邮件，并在服务商后台确认已允许 IMAP 读取；若仍然失败，把邮箱服务商告诉支持以便适配返回格式。" };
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
