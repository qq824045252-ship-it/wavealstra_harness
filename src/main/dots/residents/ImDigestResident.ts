import type { DotsImDigestSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface ImMessage {
  id: string;
  channel: string;
  channelLabel?: string;
  author: string;
  text: string;
  at: number;
  /** 是否 @ 了我。 */
  mentionsMe?: boolean;
}

/** 收消息的环形缓冲：Gateway 收到消息时调用 record()，摘要到点再取走。 */
export class ImMessageBuffer {
  private readonly items: ImMessage[] = [];

  constructor(private readonly limit = 500) {}

  record(message: ImMessage): void {
    this.items.push(message);
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
  }

  since(at: number): ImMessage[] {
    return this.items.filter(item => item.at >= at);
  }

  size(): number {
    return this.items.length;
  }
}

const label = (message: ImMessage): string => message.channelLabel ?? message.channel;

/**
 * #6 IM 渠道重要消息定时摘要。
 *
 * 不逐条打断：命中 @我、关键词或高优先级联系人的消息先进缓冲，到汇总间隔合并成一条推送。
 * 现在的消息来源是注入的缓冲（Gateway 每收到一条调用 record()）；渠道在线状态同样由外部注入。
 */
export class ImDigestResident {
  private lastDigestAt = 0;

  constructor(private readonly dependencies: {
    settings: () => DotsImDigestSettings | undefined;
    buffer: { since(at: number): ImMessage[]; size(): number };
    channels: () => Array<{ id: string; label: string; online: boolean }>;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  /** 命中规则：@我 / 关键词 / 联系人。 */
  match(message: ImMessage): boolean {
    const settings = this.dependencies.settings();
    if (!settings) return false;
    if (message.mentionsMe) return true;
    const text = `${message.text}`.toLowerCase();
    if (settings.keywords.some(keyword => text.includes(keyword.toLowerCase()))) return true;
    const author = message.author.toLowerCase();
    return settings.contacts.some(contact => contact.toLowerCase() && (author === contact.toLowerCase() || author.includes(contact.toLowerCase())));
  }

  /** 距离下一次汇总还有多久（毫秒），0 表示到点。 */
  private dueIn(): number {
    const interval = (this.dependencies.settings()?.digestMinutes ?? 120) * 60_000;
    const last = this.lastDigestAt || (this.now() - interval);
    return Math.max(0, last + interval - this.now());
  }

  async selfTest(): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const channels = this.dependencies.channels();
    const online = channels.filter(channel => channel.online);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "IM 摘要已开启" : "这项常驻能力当前未开启" },
      { name: "渠道在线", ok: online.length > 0,
        detail: channels.length ? `${online.length} / ${channels.length} 在线` : "还没有已连接的渠道" },
      { name: "消息缓冲", ok: true, detail: `已缓存 ${this.dependencies.buffer.size()} 条` },
    ];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    if (!channels.length) return { status: "fail", summary: "还没有已连接的 IM 渠道。", checks,
      remediation: "先在 Gateway 里接入一个 IM 渠道（微信/飞书/Slack 等），再回来测试。" };
    const since = this.now() - 24 * 3_600_000;
    const hits = this.dependencies.buffer.since(since).filter(message => this.match(message)).slice(-3);
    checks.push({ name: "规则命中", ok: true, detail: `近 24 小时命中 ${hits.length} 条` });
    return { status: online.length ? "pass" : "warn",
      summary: online.length ? `渠道在线，近 24 小时命中 ${hits.length} 条。` : "所有渠道当前离线。",
      checks, samples: hits.map(message => ({ title: `${label(message)} · ${message.author}`,
        subtitle: message.text.slice(0, 120) })) };
  }

  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { hits: [], message: "IM 摘要当前未开启。" };
    const hits = this.dependencies.buffer.since(this.now() - 24 * 3_600_000).filter(message => this.match(message));
    return { hits: hits.slice(-10).map(message => ({ channel: label(message), author: message.author,
      text: message.text.slice(0, 160), at: message.at })), nextDigestInMs: this.dueIn() };
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "ImDigest" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    if (this.dueIn() > 0) return;
    const since = this.lastDigestAt || (this.now() - settings.digestMinutes * 60_000);
    this.lastDigestAt = this.now();
    const hits = this.dependencies.buffer.since(since).filter(message => this.match(message));
    if (!hits.length) return;
    deliver({ key: `im-digest:${this.now()}`, source: "ImDigest",
      title: `Dots · IM 摘要 · ${hits.length} 条重要消息`,
      body: hits.slice(0, 8).map(message => `${label(message)} · ${message.author}：${message.text.slice(0, 80)}`).join("\n") });
  }
}
