import type { DotsMediaFeedChannel, DotsMediaFeedSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";
import { fetchRemoteUrl } from "../../capabilities/web-access/ssrf-protection";

export interface FeedItem {
  title: string;
  url?: string;
  summary?: string;
  publishedAt?: number;
}

export interface ParsedFeed {
  title: string;
  items: FeedItem[];
}

export type MediaFetch = (url: string, signal: AbortSignal) => Promise<ParsedFeed>;

const decodeEntities = (value: string): string => value
  .replace(/<!\[CDATA\[|\]\]>/gu, "")
  .replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"')
  .replace(/&#39;/gu, "'").replace(/&amp;/gu, "&")
  .replace(/<[^>]+>/gu, " ")
  .replace(/\s+/gu, " ")
  .trim();

const tagText = (block: string, names: string[]): string | undefined => {
  for (const name of names) {
    const found = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "u").exec(block);
    if (found?.[1]) return decodeEntities(found[1]);
  }
  return undefined;
};

/** Atom / RSS 通用解析：只要标题、链接、摘要与发布时间。 */
export function parseFeedXml(xml: string): ParsedFeed {
  const feedTitle = tagText(xml, ["title"]) ?? "未命名频道";
  const blocks = [...xml.matchAll(/<(entry|item)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gu)].map(match => match[2] ?? "");
  const items: FeedItem[] = blocks.slice(0, 10).map(block => {
    const link = /<link[^>]*href="([^"]+)"/u.exec(block)?.[1]
      ?? tagText(block, ["link", "guid", "id"]);
    const published = tagText(block, ["published", "updated", "pubDate", "dc:date"]);
    const publishedAt = published ? Date.parse(published) : undefined;
    return { title: tagText(block, ["title"]) ?? "无标题",
      ...(link ? { url: link } : {}),
      ...(tagText(block, ["summary", "content:encoded", "content", "description"])
        ? { summary: tagText(block, ["summary", "content:encoded", "content", "description"])!.slice(0, 800) } : {}),
      ...(publishedAt && Number.isFinite(publishedAt) ? { publishedAt } : {}) };
  }).filter(item => item.title);
  return { title: feedTitle, items };
}

/** 生产抓取：复用 web-access 的 SSRF 守卫。 */
export const ssrfGuardedFeedFetch: MediaFetch = async (url, signal) => {
  const response = await fetchRemoteUrl(url, { signal, headers: { "user-agent": "MyBuddy-Dots-Media/1.0" } });
  if (!response.ok) throw new Error(`频道返回 HTTP ${response.status}。`);
  return parseFeedXml(await response.text());
};

/** 从 Show Notes / 字幕里挑关键时间戳（0:00 / 12:34 / 1:02:03）。 */
export function keyTimestamps(summary: string, limit = 3): string[] {
  const found = summary.match(/(?:^|\s)(\d{1,2}:\d{2}(?::\d{2})?)/gu) ?? [];
  return [...new Set(found.map(value => value.trim()))].slice(0, limit);
}

/** 三句话结论：取 Show Notes 的前几个句子，做一次长度裁剪。 */
export function threeLines(summary: string): string {
  const sentences = summary.split(/(?<=[。！？.!?])\s*/u).map(value => value.trim()).filter(Boolean);
  return sentences.slice(0, 3).join(" ").slice(0, 240);
}

/**
 * #7 视频 / 播客频道追更。
 *
 * 复用 RSS 解析拿频道条目（Atom / 播客 RSS 都吃），新条目优先用 Show Notes 提炼要点，
 * 附上关键时间戳再推送。抓取走 fetchRemoteUrl（SSRF 守卫），不接 YouTube 私有接口。
 */
export class MediaFeedResident {
  private readonly seen = new Set<string>();

  constructor(private readonly dependencies: {
    settings: () => DotsMediaFeedSettings | undefined;
    fetchFeed?: MediaFetch;
    now?: () => number;
  }) {}

  private fetch(): MediaFetch {
    return this.dependencies.fetchFeed ?? ssrfGuardedFeedFetch;
  }

  private channels(): DotsMediaFeedChannel[] {
    return this.dependencies.settings()?.channels ?? [];
  }

  async selfTest(request: { targetId?: string }): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const channels = request.targetId ? this.channels().filter(channel => channel.id === request.targetId) : this.channels().slice(0, 1);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "视频/播客追更已开启" : "这项常驻能力当前未开启" },
      { name: "频道配置", ok: channels.length > 0, detail: channels.length ? `${channels.length} 个频道` : "还没有配置频道" },
    ];
    if (!enabled || !channels.length) return { status: "fail", summary: enabled ? "还没有配置频道。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 视频与播客里添加频道 RSS/Atom 地址后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const channel = channels[0]!;
    try {
      const feed = await this.fetch()(channel.url, new AbortController().signal);
      const latest = feed.items[0];
      checks.push({ name: "频道读取", ok: true, detail: `${feed.title}，${feed.items.length} 条` });
      const notes = latest?.summary ? threeLines(latest.summary) : "";
      checks.push({ name: "要点提取", ok: Boolean(notes), detail: notes ? `提取 ${notes.length} 字` : "最新一条没有 Show Notes" });
      const stamps = latest?.summary ? keyTimestamps(latest.summary) : [];
      return { status: latest ? "pass" : "warn",
        summary: latest ? `${feed.title} 最新：${latest.title}` : "频道能读，但没有条目。",
        checks, samples: latest ? [{ title: latest.title,
          subtitle: [notes, stamps.length ? `时间戳 ${stamps.join(" / ")}` : ""].filter(Boolean).join(" · ").slice(0, 200) }] : [] };
    } catch (error) {
      return { status: "fail", summary: "频道读取失败。",
        checks: [...checks, { name: "频道读取", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认地址是公开的 RSS/Atom；内网地址会被安全策略拦截。" };
    }
  }

  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { channels: [], message: "视频/播客追更当前未开启。" };
    const channels: Array<Record<string, unknown>> = [];
    for (const channel of this.channels()) {
      try {
        const feed = await this.fetch()(channel.url, signal);
        channels.push({ name: channel.name, feed: feed.title,
          items: feed.items.slice(0, 5).map(item => ({ title: item.title, url: item.url,
            notes: item.summary ? threeLines(item.summary) : undefined,
            timestamps: item.summary ? keyTimestamps(item.summary) : [] })) });
      } catch (error) {
        channels.push({ name: channel.name, message: error instanceof Error ? error.message : "读取失败" });
      }
    }
    return { channels };
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "MediaFeed" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.channels.length) return;
    for (const channel of settings.channels) {
      signal.throwIfAborted();
      let feed: ParsedFeed;
      try { feed = await this.fetch()(channel.url, signal); }
      catch { continue; }
      const fresh = feed.items.filter(item => !this.seen.has(`${channel.id}:${item.title}`));
      for (const item of fresh) this.seen.add(`${channel.id}:${item.title}`);
      if (!fresh.length) continue;
      deliver({ key: `media:${channel.id}:${fresh[0]!.title}`, source: "MediaFeed",
        title: `Dots · 追更 · ${channel.name}`,
        body: fresh.slice(0, 3).map(item => {
          const notes = channel.summarize && item.summary ? threeLines(item.summary) : "";
          const stamps = channel.summarize && item.summary ? keyTimestamps(item.summary) : [];
          return `${item.title}${notes ? `\n  ${notes}` : ""}${stamps.length ? `\n  时间戳 ${stamps.join(" / ")}` : ""}${item.url ? `\n  ${item.url}` : ""}`;
        }).join("\n") });
    }
  }
}
