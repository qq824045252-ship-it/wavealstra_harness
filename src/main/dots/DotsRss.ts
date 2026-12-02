import { createHash } from "node:crypto";
import { DOMParser, type Element } from "@xmldom/xmldom";
import { fetchRemoteUrl, loadFetchContentDomainPolicy } from "../capabilities/web-access/ssrf-protection";
import { discoveryUrl, type DiscoveryItem } from "../../shared/dots-discovery";

export interface RssEntry extends DiscoveryItem { id: string }
export interface RssValidators { etag?: string; modified?: string }
export type RssResponse = RssValidators & { entries?: RssEntry[] };

const feedLimit = 1024 * 1024;
const summaryLimit = 500;
const elementName = (node: Element) => (node.localName ?? node.tagName).toLowerCase();
const children = (node: Element) => Array.from(node.childNodes)
  .filter((child): child is Element => child.nodeType === 1);
const child = (node: Element, name: string) => children(node).find(item => elementName(item) === name);
const text = (node: Element, name: string) => child(node, name)?.textContent?.replace(/\s+/g, " ").trim() ?? "";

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

// Atom 用 summary/content，RSS 用 description/content:encoded；带前缀的同名节点（media: 等）只作后备。
function entrySummary(entry: Element, names: readonly string[]) {
  const nodes = children(entry);
  for (const name of names) {
    const matches = nodes.filter(node => elementName(node) === name && (node.textContent ?? "").trim());
    const node = matches.find(item => !item.prefix) ?? matches[0];
    const value = node ? plainText(node.textContent ?? "").slice(0, summaryLimit) : "";
    if (value) return value;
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
    const title = text(entry, "title").slice(0, 180);
    const atomLink = children(entry).find(node => node.localName === "link" && (!node.getAttribute("rel") || node.getAttribute("rel") === "alternate"));
    const link = atomLink?.getAttribute("href") || text(entry, "link");
    const url = link && discoveryUrl(link, base);
    if (!title || !url) continue;
    const id = createHash("sha256").update(text(entry, format === "feed" ? "id" : "guid") || url).digest("hex");
    const summary = entrySummary(entry, format === "feed" ? ["summary", "content"] : ["description", "encoded", "summary", "content"]);
    unique.set(id, { id, title, url, ...(summary ? { summary } : {}) });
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
