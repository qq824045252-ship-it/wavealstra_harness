import { createHash } from "node:crypto";
import type { DotsWebWatchItem, DotsWebWatchSettings } from "../../../shared/dots-residents";
import { fetchRemoteUrl } from "../../capabilities/web-access/ssrf-protection";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface PageSnapshot {
  status: number;
  /** 已剥掉脚本/样式、折叠空白的正文。 */
  text: string;
  chars: number;
}

export type PageFetch = (url: string, signal: AbortSignal) => Promise<PageSnapshot>;

const MAX_TEXT = 400_000;

/** 去掉脚本、样式、注释与不可见模板，只留人能读的正文。 */
export function readableText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/giu, " ")
    .replace(/<style[\s\S]*?<\/style>/giu, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_TEXT);
}

/**
 * 稳定化：去掉会自己变的时间戳和计数器，避免「页面没变但 hash 天天变」。
 * 覆盖 ISO 日期时间、中文年月日、纯时间、以及常见「N 次浏览」。
 */
export function stabilize(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?/gu, "{date}")
    .replace(/\d{4}年\d{1,2}月\d{1,2}日/gu, "{date}")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/gu, "{time}")
    // 「已浏览 1234 次」「阅读: 42」「1234 views」这类计数每次访问都在变，不能当成内容变化。
    .replace(/(?:浏览|阅读|访问|点赞|收藏|阅读量|views?|visits?|likes?|stars?)\s*[:：]?\s*\d+/giu, "{count}")
    .replace(/\b\d+\s*(?:次浏览|views?|likes?|stars?)\b/giu, "{count}")
    .replace(/\s+/gu, " ")
    .trim();
}

export const contentHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** 生产抓取：复用 web-access 的 SSRF 守卫（内网/元数据地址会被直接拒绝）。 */
export const ssrfGuardedPageFetch: PageFetch = async (url, signal) => {
  const response = await fetchRemoteUrl(url, { signal, headers: { "user-agent": "MyBuddy-Dots-Watch/1.0" } });
  const raw = await response.text();
  const text = stabilize(readableText(raw));
  return { status: response.status, text, chars: text.length };
};

/** 找出第一段实质性差异，用来写推送说明。 */
export function changedSnippet(before: string, after: string): string {
  const limit = Math.min(before.length, after.length);
  let index = 0;
  while (index < limit && before[index] === after[index]) index += 1;
  const from = Math.max(0, index - 40);
  return after.slice(from, from + 180).trim();
}

/**
 * #2 无 RSS 网页变更监控。
 *
 * 抓取走 fetchRemoteUrl（内网地址在抓取前就被拦掉），正文去脚本/样式并稳定化时间戳后取 hash；
 * hash 变化才推送，并附上第一段变化片段。基线只存在内存里，重启后第一次抓取重新建立基线、不推送。
 */
export class WebWatchResident {
  private readonly baseline = new Map<string, { hash: string; text: string }>();

  constructor(private readonly dependencies: {
    settings: () => DotsWebWatchSettings | undefined;
    fetchPage?: PageFetch;
    now?: () => number;
  }) {}

  private fetchPage(): PageFetch {
    return this.dependencies.fetchPage ?? ssrfGuardedPageFetch;
  }

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private items(): DotsWebWatchItem[] {
    return this.dependencies.settings()?.items ?? [];
  }

  async snapshot(item: DotsWebWatchItem, signal: AbortSignal): Promise<PageSnapshot & { hash: string }> {
    const page = await this.fetchPage()(item.url, signal);
    return { ...page, hash: contentHash(page.text) };
  }

  /** dots_resident_read(source: "web-watch")：每条监控上次看到的变化。 */
  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { items: [], message: "网页变更常驻能力当前未开启。" };
    if (!this.items().length) return { items: [], message: "还没有配置监控条目。" };
    const items: Array<Record<string, unknown>> = [];
    for (const item of this.items()) {
      try {
        const snapshot = await this.snapshot(item, signal);
        const known = this.baseline.get(item.id);
        items.push({ name: item.name, url: item.url, status: snapshot.status, chars: snapshot.chars,
          changed: known ? known.hash !== snapshot.hash : null, snippet: known && known.hash !== snapshot.hash ? changedSnippet(known.text, snapshot.text) : undefined });
      } catch (error) {
        items.push({ name: item.name, url: item.url, message: error instanceof Error ? error.message : "抓取失败。" });
      }
    }
    return { items };
  }

  async selfTest(request: { targetId?: string }, signal: AbortSignal): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const targets = request.targetId ? this.items().filter(item => item.id === request.targetId) : this.items().slice(0, 1);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "网页变更常驻能力已开启" : "这项常驻能力当前未开启" },
      { name: "监控条目", ok: targets.length > 0, detail: targets.length ? targets.map(item => item.name).join("、") : "还没有配置监控条目" },
    ];
    if (!enabled || !targets.length) return { status: "fail", summary: enabled ? "还没有配置监控条目。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 网页变更里添加 URL 后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    try {
      const snapshot = await this.snapshot(targets[0]!, signal);
      checks.push({ name: "抓取", ok: snapshot.status >= 200 && snapshot.status < 400, detail: `HTTP ${snapshot.status}` });
      checks.push({ name: "正文解析", ok: snapshot.chars > 0, detail: `${snapshot.chars} 字` });
      const known = this.baseline.get(targets[0]!.id);
      checks.push({ name: "变更基线", ok: true, detail: known ? (known.hash === snapshot.hash ? "与上次一致" : "检测到变化") : "本次建立基线" });
      return { status: snapshot.chars ? "pass" : "warn",
        summary: snapshot.chars ? `${targets[0]!.name} 抓到 ${snapshot.chars} 字正文。` : "页面抓到了，但没有可读正文。",
        checks,
        samples: [{ title: `${targets[0]!.name} · ${snapshot.chars} 字`, subtitle: snapshot.text.slice(0, 150) }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const blocked = /private|internal|loopback|not allowed|refus|内网|私有|保留地址/iu.test(message);
      return { status: "fail", summary: blocked ? "这个地址被安全策略拒绝了。" : "抓取失败。",
        checks: [...checks, { name: "抓取", ok: false, detail: message.slice(0, 240) }],
        remediation: blocked ? "只能监控公网地址；内网、localhost 与云厂商元数据地址一律拦截。" : "确认 URL 可访问、站点没有拦截程序访问，再重试。" };
    }
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "WebWatch" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.items.length) return;
    for (const item of settings.items) {
      signal.throwIfAborted();
      let snapshot: PageSnapshot & { hash: string };
      try { snapshot = await this.snapshot(item, signal); }
      catch { continue; }
      const known = this.baseline.get(item.id);
      this.baseline.set(item.id, { hash: snapshot.hash, text: snapshot.text });
      // 第一次抓取只建立基线：不能把「刚配置」当成「页面变了」。
      if (!known || known.hash === snapshot.hash) continue;
      deliver({ key: `web-watch:${item.id}:${snapshot.hash}`, source: "WebWatch", title: `Dots · 页面变化 · ${item.name}`,
        body: `${item.url}\n变化片段：${changedSnippet(known.text, snapshot.text)}` });
      void this.now();
    }
  }
}
