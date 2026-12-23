import { createHash } from "node:crypto";
import { DOMParser, type Element } from "@xmldom/xmldom";
import { fetchRemoteUrl, loadFetchContentDomainPolicy } from "../capabilities/web-access/ssrf-protection";
import { discoveryUrl, type DiscoveryItem } from "../../shared/dots-discovery";

/** 订阅正文里的一条要闻：标题、原文地址，以及正文给的一句话导语。 */
export interface RssHeadline { title: string; url: string; digest?: string }
export interface RssEntry extends DiscoveryItem { id: string; headlines?: RssHeadline[] }
export interface RssValidators { etag?: string; modified?: string }
export type RssResponse = RssValidators & { entries?: RssEntry[] };

const feedLimit = 1024 * 1024;
// 单条正文上限按「一整期早报」留量（橘鸦早报一期约 1.4 万字）。多条推送的合计预算
// 由 DotsDiscovery.perItemTextLimit 收口，这里只是单条的硬上限。
const summaryLimit = 20_000;
// 卡片上最多列多少条要闻；单条导语截多长（一行能读完的长度）。
const headlineLimit = 30;
const digestLimit = 160;
const titleLimit = 180;
/** Fallback headline taken from the summary when a feed ships no <title> of its own. */
const fallbackTitleLimit = 120;
const elementName = (node: Element) => (node.localName ?? node.tagName).toLowerCase();
const children = (node: Element) => Array.from(node.childNodes)
  .filter((child): child is Element => child.nodeType === 1);
const child = (node: Element, name: string) => children(node).find(item => elementName(item) === name);
/**
 * Text of a child element with whitespace folded. CDATA sections come back through `textContent`,
 * but some feeds double-encode them, so a residual wrapper is stripped instead of leaking markup
 * into a title.
 */
const text = (node: Element, name: string) => child(node, name)?.textContent
  ?.replace(/<!\[CDATA\[|\]\]>/g, "")
  .replace(/\s+/g, " ")
  .trim() ?? "";

const namedEntities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
function decodeEntity(_match: string, token: string) {
  const name = token.toLowerCase();
  if (!name.startsWith("#")) return namedEntities[name] ?? "";
  const code = name.startsWith("#x") ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

// 订阅正文几乎总是 HTML（CDATA 包裹），先去掉标记和脚本，再把实体还原成可读文本。
function plainText(value: string) {
  return value
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(?:p|div|li|ul|ol|h[1-6]|blockquote|tr|td)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, decodeEntity)
    .replace(/\s+/g, " ")
    .trim();
}

/** 去掉标题结尾的 `#12` 编号与 `↗` 图标链接。 */
function headlineText(value: string) {
  return plainText(value).replace(/\s*#\d+\s*$/, "").replace(/\s*↗\s*$/, "").trim();
}

/**
 * 正文里的一条条要闻：早报类源在正文开头用 <ul><li> 列出 20~30 条标题，每条带 ⧸#n 编号和
 * 原文链接；详情区再用 <h3>标题</h3><blockquote>导语</blockquote> 逐条展开。
 *
 * 卡片是拿来扫的：一条要闻一行，行内展开能看那句导语，点「阅读」跳原文。整期正文塞进一行
 * 就是一团字，读不下去，所以卡片只用这份清单，全文留给 summary（模型与 _read 回执）。
 */
function entryHeadlines(html: string, base: string, limit: number): RssHeadline[] | undefined {
  // 详情区：标题 → 紧跟的引用块，作为这一条的导语。
  const digests = new Map<string, string>();
  for (const block of html.matchAll(/<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>([\s\S]*?)(?=<h[2-4]\b|$)/gi)) {
    const title = headlineText(block[1] ?? "");
    const quote = /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/i.exec(block[2] ?? "");
    const digest = quote ? plainText(quote[1] ?? "") : "";
    if (title && digest && !digests.has(title)) digests.set(title, digest.slice(0, digestLimit));
  }
  const headlines: RssHeadline[] = [];
  const seen = new Set<string>();
  for (const item of html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const raw = item[1] ?? "";
    const title = headlineText(raw);
    // 导航、图片说明、末尾的「相关链接」不是要闻：太短、太长、纯网址的一律不要。
    if (title.length < 8 || title.length > 90 || seen.has(title) || /^https?:\/\//i.test(title)) continue;
    const href = /<a\b[^>]*href=["']([^"']+)["']/i.exec(raw)?.[1];
    const url = href ? discoveryUrl(href, base) : undefined;
    if (!url) continue;
    seen.add(title);
    const digest = digests.get(title);
    headlines.push({ title, url, ...(digest ? { digest } : {}) });
    if (headlines.length >= limit) break;
  }
  return headlines.length >= 3 ? headlines : undefined;
}

// Atom 用 summary/content，RSS 用 description/content:encoded；带前缀的同名节点（media: 等）只作后备。
//
// 不能「取到第一个非空就返回」：早报、公众号这类源把 description 写成站点自己已经截断的
// 导语（结尾就是「…」，实测只有 180 字），整期正文在 content:encoded 里。以前固定优先
// description，卡片和 dots_resident_read 就永远只有一行半，全文白读。这里取解析后最长的
// 一支，全文才有机会进卡片；短导语与全文并存的源，多的那一份本来也就是用户想看的正文。
function entryBody(entry: Element, names: readonly string[]) {
  const nodes = children(entry);
  let best = "";
  for (const name of names) {
    const matches = nodes.filter(node => elementName(node) === name && (node.textContent ?? "").trim());
    const node = matches.find(item => !item.prefix) ?? matches[0];
    const value = node ? (node.textContent ?? "") : "";
    if (value.length > best.length) best = value;
  }
  return best || undefined;
}

/** 发布时间：RSS 用 pubDate，Atom 用 published/updated，RDF 常用 dc:date；统一收敛成 ISO。 */
function entryPublishedAt(entry: Element): string | undefined {
  for (const name of ["pubdate", "published", "updated", "date", "created"]) {
    const raw = text(entry, name) || text(entry, `dc:${name}`);
    if (!raw) continue;
    const parsed = new Date(raw);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  }
  return undefined;
}

export function parseDotsRss(xml: string, base: string): RssEntry[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("订阅包含不支持的 XML 声明。");
  let feed: Element | null;
  try {
    feed = new DOMParser({ onError: (level) => { if (level !== "warning") throw new Error("RSS XML"); } })
      .parseFromString(xml, "application/xml").documentElement;
  } catch { throw new Error("订阅 XML 无法解析。"); }
  if (!feed) throw new Error("订阅是空的。");
  const format = elementName(feed);
  const container = format === "rss" ? child(feed, "channel") : feed;
  if (!container || !["rss", "feed", "rdf"].includes(format)) throw new Error("网址没有返回 RSS 或 Atom 订阅。");
  const unique = new Map<string, RssEntry>();
  for (const entry of children(container).filter(node => elementName(node) === (format === "feed" ? "entry" : "item")).slice(0, 300)) {
    const body = entryBody(entry, format === "feed" ? ["summary", "content"] : ["description", "encoded", "summary", "content"]);
    // 两个去处、两种尺寸：summary 是全文，给 _read 回执与模型；headlines 是逐条要闻，给卡片。
    // 卡片放整期正文没人读（实测 1.8 万字一整团），原文交给每条自己的「阅读」链接。
    const summary = body ? plainText(body).slice(0, summaryLimit).trim() : undefined;
    const headlines = body ? entryHeadlines(body, base, headlineLimit) : undefined;
    // 公众号、早报类 RSSHub 源经常不写 <title>：整条丢掉会让推送只剩「发现 N 条新内容」。
    // 标题缺失时用摘要首行兜底（上限 120 字），保证每条都有可读标题。
    // 标题偶尔是 CDATA 里的 HTML（`<b>…</b>`）：和正文一样剥标记，别把标签原样喂给模型。
    const title = (plainText(text(entry, "title")).slice(0, titleLimit) || (summary ?? "").slice(0, fallbackTitleLimit).trim());
    const atomLink = children(entry).find(node => node.localName === "link" && (!node.getAttribute("rel") || node.getAttribute("rel") === "alternate"));
    const link = atomLink?.getAttribute("href") || text(entry, "link");
    const url = link && discoveryUrl(link, base);
    if (!title || !url) continue;
    const id = createHash("sha256").update(text(entry, format === "feed" ? "id" : "guid") || url).digest("hex");
    const publishedAt = entryPublishedAt(entry);
    unique.set(id, { id, title, url, ...(summary ? { summary } : {}), ...(headlines ? { headlines } : {}),
      ...(publishedAt ? { publishedAt } : {}) });
  }
  return [...unique.values()];
}

export async function readDotsRss(url: string, validators: RssValidators, signal: AbortSignal): Promise<RssResponse> {
  const headers = new Headers({ accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1" });
  if (validators.etag) headers.set("If-None-Match", validators.etag);
  if (validators.modified) headers.set("If-Modified-Since", validators.modified);
  const response = await fetchRemoteUrl(url,
    { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(18_000)]) },
    { enabled: true, allowRanges: [], trustEnvProxy: false, maxRedirects: 4, domainPolicy: loadFetchContentDomainPolicy(),
      onRedirect: ({ to, init }) => { if (!discoveryUrl(to.href)) throw new Error("订阅跳转地址无效。"); return init; } },
  );
  if (response.status === 304) return validators;
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`订阅请求失败（HTTP ${response.status}）。`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > feedLimit) throw new Error("订阅超过 1 MB。");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  const encoding = response.headers.get("content-type")?.match(/charset=["']?([\w-]+)/i)?.[1]
    ?? bytes.subarray(0, 256).toString("ascii").match(/encoding=["']([\w-]+)/i)?.[1] ?? "utf-8";
  const entries = parseDotsRss(new TextDecoder(encoding).decode(bytes), response.url || url);
  return { entries, etag: response.headers.get("etag")?.slice(0, 512), modified: response.headers.get("last-modified")?.slice(0, 128) };
}
