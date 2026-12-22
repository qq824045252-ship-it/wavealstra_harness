/**
 * Dots 联网：搜索去重与查询配额、网页正文截断、GitHub 四类搜索归一化与认证前置、
 * 以及扩展层的设置开关。网络全部走注入替身，不联网。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DOTS_GITHUB_SEARCH, DOTS_WEB_FETCH, DOTS_WEB_SEARCH, normalizeDotsSettings } from "../src/shared/dots-settings";
import { dotsGitHubSearch, dotsWebFetch, dotsWebQueries, dotsWebSearch, formatDotsGitHubSearch, formatDotsWebFetch,
  formatDotsWebSearch, type DotsWebPorts } from "../src/main/dots/DotsWeb";
import { dotsWebExtension } from "../src/main/dots/DotsWebExtension";
import { durableDomainTools } from "../src/main/agent/durable/DurableDomainTools";

let passed = 0;
/** 扩展注册出来的工具只需用到这三个入参，结果按文本块断言。 */
interface RegisteredTool {
  execute: (id: string, args: never, signal: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }> }>;
}
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};
const rejects = async (label: string, run: () => Promise<unknown>, pattern: RegExp): Promise<void> => {
  try {
    await run();
  } catch (error) {
    check(label, pattern.test(error instanceof Error ? error.message : String(error)));
    return;
  }
  check(label, false);
};

// ---- 搜索文案与查询校验 ----
check("搜索词去空去重并保序", JSON.stringify(dotsWebQueries(["第一", " 第一 ", "第二", ""])) === JSON.stringify(["第一", "第二"]));
await rejects("空搜索词被拒", async () => dotsWebQueries(["  "]), /需要一个搜索词/);
await rejects("超过 4 个查询被拒", async () => dotsWebQueries(["a", "b", "c", "d", "e"]), /最多搜索 4 个/);

// ---- 网页搜索 ----
const optionsSeen: Array<{ query: string; numResults?: number; queriesRemaining?: number }> = [];
const sourcesByQuery: Record<string, Array<{ title: string; url: string; snippet: string; summary?: string }>> = {
  第一: [
    { title: "仓库 A", url: "https://example.com/a", snippet: "snippet a" },
    { title: "仓库 B", url: "https://example.com/b", snippet: "snippet b" },
  ],
  第二: [
    { title: "仓库 A（重复）", url: "https://example.com/a", snippet: "dup" },
    { title: "文档 C", url: "https://example.com/c", snippet: "snippet c", summary: "供应商摘要" },
  ],
};
const search: NonNullable<DotsWebPorts["search"]> = async (query, options) => {
  optionsSeen.push({ query, numResults: options.numResults, queriesRemaining: options.queriesRemaining });
  return {
    answer: "", provider: "tavily", results: sourcesByQuery[query] ?? [],
    providerRuns: [{ query, provider: "tavily", status: "success", durationMs: 1, results: [], answer: "" }],
  };
};
const searched = await dotsWebSearch({ queries: ["第一", "第二"], numResults: 3 }, undefined, { search });
check("两个查询都发出去", optionsSeen.length === 2 && optionsSeen[0]!.numResults === 3);
check("查询配额随本轮查询数下发", optionsSeen[0]!.queriesRemaining === 2);
check("跨查询按 URL 去重", searched.sources.length === 3 && new Set(searched.sources.map(item => item.url)).size === 3);
check("供应商被记录", JSON.stringify(searched.providers) === JSON.stringify(["tavily"]));
check("供应商摘要优先于 snippet", searched.sources.some(item => item.snippet === "供应商摘要"));
const rendered = formatDotsWebSearch(searched);
check("搜索回执带条目与链接", rendered.includes("3 条结果") && rendered.includes("https://example.com/c") && rendered.includes("tavily"));

const failingSearch: NonNullable<DotsWebPorts["search"]> = async query => ({
  answer: "", results: [], provider: "all",
  providerRuns: [{ query, provider: "serper", status: "error", durationMs: 0, results: [], answer: "", error: "配额已用完" }],
});
const failed = await dotsWebSearch({ queries: ["x"] }, undefined, { search: failingSearch });
check("供应商错误被归并", failed.sources.length === 0 && failed.errors.some(item => item.includes("serper") && item.includes("配额")));
check("无结果回执仍可读", formatDotsWebSearch(failed).includes("没有可用结果"));
const thrown = await dotsWebSearch({ queries: ["y"] }, undefined, { search: async () => { throw new Error("网络中断"); } });
check("搜索抛错转成错误回执", thrown.errors.some(item => item.includes("网络中断")));

// ---- 网页正文 ----
await rejects("非 http 链接被拒", async () => dotsWebFetch({ url: "file:///etc/passwd" }), /http\(s\)/);
await rejects("非法链接被拒", async () => dotsWebFetch({ url: "不是链接" }), /完整的 http\(s\)/);
const longContent = "甲".repeat(25_000);
const page = await dotsWebFetch({ url: "https://example.com/long" }, undefined,
  { extract: async url => ({ url, title: "长文", content: longContent, error: null }) });
check("正文按上限截断", page.content.length === 20_000 && page.truncated);
check("截断在回执里标明", formatDotsWebFetch(page).includes("正文已截断"));
await rejects("抽取失败向上报错", async () => dotsWebFetch({ url: "https://example.com/denied" }, undefined,
  { extract: async url => ({ url, title: "", content: "", error: "被 SSRF 守卫拒绝" }) }), /读取失败.*SSRF/);
await rejects("空正文不当成功", async () => dotsWebFetch({ url: "https://example.com/empty" }, undefined,
  { extract: async url => ({ url, title: "", content: "   ", error: null }) }), /没有可读正文/);

// ---- GitHub 搜索 ----
const githubCalls: Array<{ url: string; headers: Record<string, string> }> = [];
const githubRows: Record<string, unknown> = {
  "/search/repositories": { total_count: 2, items: [
    { full_name: "axllent/mailpit", html_url: "https://github.com/axllent/mailpit", description: "Email and SMTP testing tool",
      stargazers_count: 12_345, language: "Go", updated_at: "2026-11-02T10:00:00Z" },
    { full_name: "old/repo", html_url: "https://github.com/old/repo", description: "", archived: true, updated_at: "2020-01-01T00:00:00Z" },
  ] },
  "/search/issues": { total_count: 1, items: [
    { number: 42, title: "IMAP 登录失败", html_url: "https://github.com/axllent/mailpit/issues/42", state: "open",
      comments: 3, updated_at: "2026-12-01T00:00:00Z", user: { login: "me" }, repository_url: "https://api.github.com/repos/axllent/mailpit" },
  ] },
  "/search/code": { total_count: 1, items: [
    { name: "client.ts", path: "src/client.ts", html_url: "https://github.com/axllent/mailpit/blob/main/src/client.ts",
      repository: { full_name: "axllent/mailpit" }, text_matches: [{ fragment: "export function connect(host: string) {" }] },
  ] },
  "/search/users": { total_count: 1, items: [{ login: "axllent", html_url: "https://github.com/axllent", type: "User" }] },
};
const githubHttp: NonNullable<DotsWebPorts["githubHttp"]> = async (url, headers) => {
  const path = new URL(url).pathname;
  githubCalls.push({ url, headers });
  return { status: 200, body: githubRows[path] ?? { total_count: 0, items: [] } };
};
const githubPorts: DotsWebPorts = { githubHttp, githubToken: async () => ({ token: "ghp_test1234" }) };

const repos = await dotsGitHubSearch({ query: "email client", sort: "stars" }, undefined, githubPorts);
check("仓库搜索带 stars 排序与分页", githubCalls[0]!.url.includes("sort=stars") && githubCalls[0]!.url.includes("per_page=8"));
check("仓库条目归一化", repos.items[0]!.title === "axllent/mailpit" && repos.items[0]!.summary.includes("★12345")
  && repos.items[0]!.summary.includes("Go") && repos.items[0]!.summary.includes("更新 2026-11-02"));
check("归档仓库有标记", repos.items[1]!.summary.includes("已归档"));
check("认证请求带 Bearer", githubCalls[0]!.headers.authorization === "Bearer ghp_test1234");

const issues = await dotsGitHubSearch({ query: "IMAP", kind: "issues" }, undefined, githubPorts);
check("Issue 条目带仓库与编号", issues.items[0]!.title === "axllent/mailpit#42 IMAP 登录失败");
check("Issue 摘要带状态与评论数", issues.items[0]!.summary.includes("open") && issues.items[0]!.summary.includes("3 评论"));

const code = await dotsGitHubSearch({ query: "repo:axllent/mailpit connect", kind: "code" }, undefined, githubPorts);
check("代码搜索请求 text-match 头", githubCalls[2]!.headers.accept === "application/vnd.github.text-match+json");
check("代码条目带仓库路径与片段", code.items[0]!.title === "axllent/mailpit/src/client.ts" && code.items[0]!.summary.includes("export function connect"));

const users = await dotsGitHubSearch({ query: "axllent", kind: "users" }, undefined, githubPorts);
check("用户条目归一化", users.items[0]!.title === "axllent" && users.items[0]!.summary === "User");

const callsBefore = githubCalls.length;
await rejects("代码搜索缺令牌时在请求前失败", async () => dotsGitHubSearch({ query: "connect", kind: "code" }, undefined,
  { githubHttp, githubToken: async () => ({}) }), /gh auth login.*代码搜索|代码搜索.*gh auth login/);
check("缺令牌不发请求", githubCalls.length === callsBefore);

const anonymous = await dotsGitHubSearch({ query: "email" }, undefined, { githubHttp, githubToken: async () => ({}) });
check("匿名搜索回执提示登录", anonymous.authenticated === false && (anonymous.notice ?? "").includes("gh auth login"));
check("匿名搜索仍能拿到公开结果", anonymous.items.length === 2);

await rejects("代码搜索不支持排序", async () => dotsGitHubSearch({ query: "x", kind: "code", sort: "stars" }, undefined, githubPorts), /不支持排序/);
await rejects("仓库搜索拒绝无效排序", async () => dotsGitHubSearch({ query: "x", sort: "created" }, undefined, githubPorts), /只支持/);
await rejects("配额错误原样透出", async () => dotsGitHubSearch({ query: "x" }, undefined, {
  githubToken: async () => ({ token: "t" }),
  githubHttp: async () => { throw new Error("GitHub API 配额已用完（未认证请求每小时 60 次）。"); },
}), /配额已用完/);
const formatted = formatDotsGitHubSearch(repos);
check("GitHub 回执带总数与链接", formatted.includes("共 2 条") && formatted.includes("https://github.com/axllent/mailpit"));

// ---- 扩展层：设置开关与结果文本 ----
const tools = new Map<string, RegisteredTool>();
dotsWebExtension(() => normalizeDotsSettings({}), { search, extract: async url => ({ url, title: "页面", content: "正文", error: null }),
  githubHttp, githubToken: async () => ({ token: "ghp_test1234" }) })
  ({ registerTool: tool => { tools.set(tool.name, tool as unknown as RegisteredTool); } } as unknown as ExtensionAPI);
check("注册三个联网工具", [DOTS_WEB_SEARCH, DOTS_WEB_FETCH, DOTS_GITHUB_SEARCH].every(name => tools.has(name)));
const durable = await durableDomainTools([dotsWebExtension(() => normalizeDotsSettings({}), { search })]);
check("Durable 后端能装配同样的三个工具", [DOTS_WEB_SEARCH, DOTS_WEB_FETCH, DOTS_GITHUB_SEARCH]
  .every(name => durable.tools.some(tool => tool.name === name)));

const searchTool = tools.get(DOTS_WEB_SEARCH)!;
const block = (await searchTool.execute("call-1", { queries: ["第一"] } as never, new AbortController().signal)).content[0];
check("工具返回可读搜索文本", block?.type === "text" && Boolean(block.text?.includes("https://example.com/a")));

const offTools = new Map<string, RegisteredTool>();
dotsWebExtension(() => normalizeDotsSettings({ webAccess: false }), { search, githubHttp, githubToken: async () => ({ token: "t" }) })
  ({ registerTool: tool => { offTools.set(tool.name, tool as unknown as RegisteredTool); } } as unknown as ExtensionAPI);
await rejects("关闭能力组后工具拒绝执行", async () => offTools.get(DOTS_WEB_SEARCH)!.execute("call-2",
  { queries: ["第一"] } as never, new AbortController().signal), /已关闭「联网搜索」/);

const partial = new Map<string, RegisteredTool>();
dotsWebExtension(() => normalizeDotsSettings({ operations: { [DOTS_GITHUB_SEARCH]: false } }), { githubHttp, githubToken: async () => ({ token: "t" }) })
  ({ registerTool: tool => { partial.set(tool.name, tool as unknown as RegisteredTool); } } as unknown as ExtensionAPI);
await rejects("单项开关关闭后该工具拒绝执行", async () => partial.get(DOTS_GITHUB_SEARCH)!.execute("call-3",
  { query: "x" } as never, new AbortController().signal), /已关闭「搜索 GitHub」/);

const rssTools = new Map<string, RegisteredTool>();
dotsWebExtension(() => normalizeDotsSettings({ rss: [{ id: "feed", name: "早报", url: "https://daily.juya.uk/rss.xml", enabled: true }] }),
  { extract: async url => ({ url, title: "页面", content: "正文", error: null }) })
  ({ registerTool: tool => { rssTools.set(tool.name, tool as unknown as RegisteredTool); } } as unknown as ExtensionAPI);
await rejects("RSS 订阅域名不走 web_fetch，改用常驻 RSS 读取", async () => rssTools.get(DOTS_WEB_FETCH)!.execute("call-rss",
  { url: "https://daily.juya.uk/issues/2026-12-20/" } as never, new AbortController().signal), /dots_resident_read/);
const otherPage = await rssTools.get(DOTS_WEB_FETCH)!.execute("call-other",
  { url: "https://example.com/a" } as never, new AbortController().signal);
check("其它域名仍可用 web_fetch", Boolean(otherPage.content[0]?.text?.includes("正文")));

console.log(`\ndots-web: ${passed} checks PASS`);
