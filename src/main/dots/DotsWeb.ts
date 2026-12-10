import { resolveGitHubToken, githubFetch, type GitHubHttp } from "./residents/GitHubResident";
import { search as searchPublicWeb, type AttributedSearchResponse, type FullSearchOptions } from "../capabilities/web-access/gemini-search";
import { extractContent as extractRemoteContent, type ExtractedContent } from "../capabilities/web-access/extract";
import { getMyBuddyDir } from "../paths";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Dots 的联网面。
 *
 * 不用普通任务的 `web_search` 工具：那条路带互动浏览器策展、会话条目和四件套工具，
 * 面向的是长任务工作台。Dots 是对话，要的是「一次调用、直接拿到可引用的条目」。
 * 所以这里直接复用搜索/抓取/GitHub 的底层能力，把结果收敛成体积可控的纯数据，
 * 表现层留在扩展里，测试只需断言数据与文本。
 */

export const dotsWebSearchMaxQueries = 4;
export const dotsWebMaxResults = 10;
export const dotsWebFetchMaxChars = 20_000;
export const dotsGitHubSearchMaxResults = 10;

const queryMaxChars = 200;
const snippetMaxChars = 300;
const summaryMaxChars = 240;
const totalTimeoutMs = 45_000;
const fetchTimeoutMs = 30_000;
const githubTimeoutMs = 20_000;

export type DotsWebRecency = "day" | "week" | "month" | "year";
export type DotsWebFetchMode = "readable" | "raw";
export type DotsGitHubSearchKind = "repositories" | "code" | "issues" | "users";
export type DotsGitHubSearchSort = "stars" | "updated" | "created";

/** 生产实现走真实网络；测试只注入这些缝，不 mock 模块。 */
export interface DotsWebPorts {
  search?: (query: string, options: FullSearchOptions) => Promise<AttributedSearchResponse>;
  extract?: (url: string, signal?: AbortSignal) => Promise<ExtractedContent>;
  githubHttp?: GitHubHttp;
  githubToken?: () => Promise<{ token?: string } | undefined>;
}

export interface DotsWebSource {
  title: string;
  url: string;
  snippet: string;
  siteName?: string;
}

export interface DotsWebSearchRequest {
  queries: readonly string[];
  numResults?: number;
  recencyFilter?: DotsWebRecency;
  /** Durable 的扩展上下文；OpenAI / Codex 搜索要从它解析 Responses 模型，缺省时这两家自动跳过。 */
  extensionContext?: ExtensionContext;
}

export interface DotsWebSearchOutcome {
  queries: string[];
  sources: DotsWebSource[];
  providers: string[];
  errors: string[];
}

export interface DotsWebFetchRequest {
  url: string;
  mode?: DotsWebFetchMode;
}

export interface DotsWebFetchOutcome {
  url: string;
  title: string;
  content: string;
  truncated: boolean;
  source?: string;
}

export interface DotsGitHubSearchRequest {
  query: string;
  kind?: DotsGitHubSearchKind;
  limit?: number;
  sort?: DotsGitHubSearchSort;
}

export interface DotsGitHubSearchItem {
  /** 仓库、文件、Issue/PR 或用户，四类共用一种可显示的条目形状。 */
  title: string;
  url: string;
  summary: string;
}

export interface DotsGitHubSearchOutcome {
  kind: DotsGitHubSearchKind;
  query: string;
  total: number;
  items: DotsGitHubSearchItem[];
  authenticated: boolean;
  notice?: string;
}

function trimmedText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
}

export function clipText(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: value.slice(0, limit), truncated: true };
}

function positiveInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

/** 搜索词去重、去空、限长；模型传入的复数查询按用户给的顺序保留。 */
export function dotsWebQueries(value: readonly string[] | string): string[] {
  const list = Array.isArray(value) ? value : [value];
  const queries = [...new Set(list.map(item => (typeof item === "string" ? item.trim() : "")).filter(Boolean))];
  if (!queries.length) throw new Error("联网搜索需要一个搜索词。");
  if (queries.length > dotsWebSearchMaxQueries) throw new Error(`一次最多搜索 ${dotsWebSearchMaxQueries} 个搜索词。`);
  for (const query of queries) if (query.length > queryMaxChars) throw new Error(`搜索词最多 ${queryMaxChars} 个字符。`);
  return queries;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}

/** 公共网页搜索：一次调用最多 4 个查询，结果按 URL 去重，错误按供应商归并。 */
export async function dotsWebSearch(request: DotsWebSearchRequest, signal?: AbortSignal, ports: DotsWebPorts = {}): Promise<DotsWebSearchOutcome> {
  const queries = dotsWebQueries(request.queries);
  const search = ports.search ?? searchPublicWeb;
  const numResults = positiveInt(request.numResults, 5, dotsWebMaxResults);
  const budget = { remaining: queries.length + 1, deadline: Date.now() + totalTimeoutMs };
  const sources: DotsWebSource[] = [];
  const providers = new Set<string>();
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const query of queries) {
    signal?.throwIfAborted();
    let response: AttributedSearchResponse;
    try {
      response = await search(query, {
        signal: signal ? withTimeout(signal, totalTimeoutMs) : undefined,
        numResults,
        ...(request.recencyFilter ? { recencyFilter: request.recencyFilter } : {}),
        ...(request.extensionContext ? { extensionContext: request.extensionContext } : {}),
        budget,
        queriesRemaining: queries.length,
      });
    } catch (error) {
      errors.push(`${query}：${errorMessage(error)}`);
      continue;
    }
    for (const run of response.providerRuns ?? []) {
      if (run.provider) providers.add(run.provider);
      if (!run.error) continue;
      const detail = `${run.provider}（${run.status}）：${run.error}`;
      if (!errors.includes(detail)) errors.push(detail);
    }
    if (response.provider && response.provider !== "all") providers.add(response.provider);
    for (const item of response.results) {
      const url = typeof item.url === "string" ? item.url.trim() : "";
      if (!url || seen.has(url)) continue;
      seen.add(url);
      sources.push({
        title: trimmedText(item.title) || url,
        url,
        snippet: clipText(trimmedText(item.summary || item.snippet), snippetMaxChars).text,
        ...(trimmedText(item.siteName) ? { siteName: trimmedText(item.siteName) } : {}),
      });
    }
  }
  if (!sources.length && !errors.length) errors.push("搜索供应商没有返回结果，也没有回执。");
  return { queries, sources, providers: [...providers], errors };
}

/** 读取网页正文：SSRF 守卫、GitHub 仓库展开和正文抽取都交给 web-access 的抽取器。 */
export async function dotsWebFetch(request: DotsWebFetchRequest, signal?: AbortSignal, ports: DotsWebPorts = {}): Promise<DotsWebFetchOutcome> {
  const url = request.url.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("读取网页需要一个完整的 http(s) 链接。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("只能读取 http(s) 链接。");
  const extract = ports.extract ?? ((target: string, targetSignal?: AbortSignal) =>
    extractRemoteContent(target, targetSignal, { mode: request.mode === "raw" ? "raw" : "readable" }));
  const page = await extract(url, withTimeout(signal, fetchTimeoutMs));
  if (page.error) throw new Error(`${url} 读取失败：${page.error}`);
  const clipped = clipText(page.content ?? "", dotsWebFetchMaxChars);
  if (!clipped.text.trim()) throw new Error(`${url} 没有可读正文。`);
  return {
    url,
    title: trimmedText(page.title) || url,
    content: clipped.text,
    truncated: clipped.truncated,
    ...(page.source ? { source: page.source } : {}),
  };
}

const githubSearchEndpoints: Record<DotsGitHubSearchKind, { path: string; label: string; sort?: boolean }> = {
  repositories: { path: "/search/repositories", label: "仓库", sort: true },
  code: { path: "/search/code", label: "代码", sort: false },
  issues: { path: "/search/issues", label: "Issue 与 PR", sort: true },
  users: { path: "/search/users", label: "用户", sort: false },
};

const githubRepositorySort = new Set(["stars", "updated"]);
const githubIssueSort = new Set(["created", "updated"]);

function githubDate(value: unknown): string {
  return typeof value === "string" && value.length >= 10 ? value.slice(0, 10) : "";
}

function githubItem(kind: DotsGitHubSearchKind, row: unknown): DotsGitHubSearchItem | undefined {
  if (!row || typeof row !== "object") return undefined;
  const item = row as Record<string, unknown>;
  if (kind === "repositories") {
    const name = trimmedText(item.full_name);
    const url = trimmedText(item.html_url);
    if (!name || !url) return undefined;
    const facts = [
      typeof item.stargazers_count === "number" ? `★${item.stargazers_count}` : "",
      trimmedText(item.language),
      item.archived === true ? "已归档" : "",
      githubDate(item.updated_at) ? `更新 ${githubDate(item.updated_at)}` : "",
    ].filter(Boolean);
    const description = clipText(trimmedText(item.description), summaryMaxChars).text;
    return { title: name, url, summary: [description, facts.join(" · ")].filter(Boolean).join(" — ") };
  }
  if (kind === "code") {
    const repository = (item.repository && typeof item.repository === "object" ? item.repository : {}) as Record<string, unknown>;
    const repo = trimmedText(repository.full_name);
    const path = trimmedText(item.path);
    const url = trimmedText(item.html_url);
    if (!path || !url) return undefined;
    const matches = Array.isArray(item.text_matches) ? item.text_matches : [];
    const fragment = matches.flatMap(match => (match && typeof match === "object" ? [trimmedText((match as Record<string, unknown>).fragment)] : []))
      .find(Boolean) ?? "";
    return {
      title: repo ? `${repo}/${path}` : path,
      url,
      summary: clipText(fragment, summaryMaxChars).text || "仓库内匹配该搜索词的文件。",
    };
  }
  if (kind === "issues") {
    const title = trimmedText(item.title);
    const url = trimmedText(item.html_url);
    if (!title || !url) return undefined;
    const repositoryUrl = trimmedText(item.repository_url);
    const repo = repositoryUrl.replace(/^.*\/repos\//u, "");
    const user = (item.user && typeof item.user === "object" ? trimmedText((item.user as Record<string, unknown>).login) : "");
    const facts = [
      trimmedText(item.state),
      item.pull_request ? "PR" : "",
      user ? `@${user}` : "",
      typeof item.comments === "number" ? `${item.comments} 评论` : "",
      githubDate(item.updated_at) ? `更新 ${githubDate(item.updated_at)}` : "",
    ].filter(Boolean);
    const prefix = repo && typeof item.number === "number" ? `${repo}#${item.number}` : repo;
    return { title: `${prefix ? `${prefix} ` : ""}${title}`, url, summary: facts.join(" · ") };
  }
  const login = trimmedText(item.login);
  const url = trimmedText(item.html_url);
  if (!login || !url) return undefined;
  return { title: login, url, summary: trimmedText(item.type) || "GitHub 用户" };
}

/**
 * GitHub 搜索：走官方 search API，令牌优先取 `gh auth token`。
 *
 * code 搜索必须认证，所以缺令牌时在发请求前就说清楚，不把 401 伪装成「令牌过期」。
 */
export async function dotsGitHubSearch(request: DotsGitHubSearchRequest, signal?: AbortSignal, ports: DotsWebPorts = {}): Promise<DotsGitHubSearchOutcome> {
  const query = request.query.trim();
  if (!query) throw new Error("GitHub 搜索需要一个搜索词。");
  if (query.length > queryMaxChars) throw new Error(`GitHub 搜索词最多 ${queryMaxChars} 个字符。`);
  const kind = request.kind ?? "repositories";
  const endpoint = githubSearchEndpoints[kind];
  if (!endpoint) throw new Error("GitHub 搜索类型无效。");
  const limit = positiveInt(request.limit, 8, dotsGitHubSearchMaxResults);
  const sort = request.sort;
  if (sort) {
    if (!endpoint.sort) throw new Error(`GitHub ${endpoint.label}搜索不支持排序。`);
    const allowed = kind === "repositories" ? githubRepositorySort : githubIssueSort;
    if (!allowed.has(sort)) throw new Error(`GitHub ${endpoint.label}搜索只支持 ${[...allowed].join(" / ")} 排序。`);
  }
  const resolveToken = ports.githubToken ?? (() => resolveGitHubToken(getMyBuddyDir()));
  const token = (await resolveToken())?.token?.trim();
  if (kind === "code" && !token)
    throw new Error("GitHub 代码搜索需要登录态：请在本机运行 gh auth login，或在 Dots 设置里保存只读个人访问令牌。");
  const url = new URL(`https://api.github.com${endpoint.path}`);
  url.searchParams.set("q", query);
  url.searchParams.set("per_page", String(limit));
  if (sort) {
    url.searchParams.set("sort", sort);
    url.searchParams.set("order", "desc");
  }
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (kind === "code") headers.accept = "application/vnd.github.text-match+json";
  const http = ports.githubHttp ?? githubFetch;
  let body: unknown;
  try {
    body = (await http(url.toString(), headers, withTimeout(signal, githubTimeoutMs))).body;
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(message.includes("令牌") || message.includes("配额") || message.includes("登录")
      ? message
      : `GitHub ${endpoint.label}搜索失败：${message}${token ? "" : "。可先在本机运行 gh auth login 提高配额"}`);
  }
  const payload = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const rows = Array.isArray(payload.items) ? payload.items : [];
  const items = rows.flatMap(row => { const item = githubItem(kind, row); return item ? [item] : []; });
  const total = typeof payload.total_count === "number" ? payload.total_count : items.length;
  return { kind, query, total, items, authenticated: Boolean(token),
    ...(token ? {} : { notice: "未检测到 GitHub 登录态：只查公开数据，搜索配额很低（每小时 10 次，代码搜索不可用）。在本机运行 gh auth login，或在 Dots 设置里保存只读令牌可提高配额。" }) };
}

function formatCount(value: number): string {
  return String(Math.max(0, Math.floor(value))).replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
}

/** 对话里的搜索回执：条目 + 供应商 + 错误，一句一行，便于模型直接引用。 */
export function formatDotsWebSearch(outcome: DotsWebSearchOutcome): string {
  const header = `联网搜索「${outcome.queries.join("」「")}」`;
  const lines = [outcome.sources.length ? `${header}：${outcome.sources.length} 条结果` : `${header}：没有可用结果`];
  if (outcome.providers.length) lines.push(`供应商：${outcome.providers.join("、")}`);
  outcome.sources.forEach((source, index) => {
    lines.push(`${index + 1}. ${source.title}`);
    lines.push(`   ${source.url}`);
    if (source.snippet) lines.push(`   ${source.snippet}`);
  });
  if (outcome.errors.length) lines.push(`供应商错误：${outcome.errors.join("；")}`);
  return lines.join("\n");
}

export function formatDotsWebFetch(outcome: DotsWebFetchOutcome): string {
  const lines = [`${outcome.title}`, outcome.url, "", outcome.content];
  if (outcome.truncated) lines.push("", `[正文已截断到 ${formatCount(dotsWebFetchMaxChars)} 字符]`);
  return lines.join("\n");
}

export function formatDotsGitHubSearch(outcome: DotsGitHubSearchOutcome): string {
  const endpoint = githubSearchEndpoints[outcome.kind];
  const lines = [`GitHub ${endpoint.label}搜索「${outcome.query}」：共 ${formatCount(outcome.total)} 条，显示 ${outcome.items.length} 条${outcome.authenticated ? "" : "（未认证）"}`];
  if (outcome.notice) lines.push(outcome.notice);
  outcome.items.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.title}`);
    lines.push(`   ${item.url}`);
    if (item.summary) lines.push(`   ${item.summary}`);
  });
  if (!outcome.items.length) lines.push("没有可显示的条目。");
  return lines.join("\n");
}
