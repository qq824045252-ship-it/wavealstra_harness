/**
 * #1 GitHub 监控：ETag 304 不重复解析、Release 增量推送、401 给修复提示、令牌来源。
 * HTTP 全部走注入替身，不联网。
 */
import { GitHubResident, type GitHubHttp } from "../src/main/dots/residents/GitHubResident";
import { releaseChangeSummary, releaseDate } from "../src/main/dots/residents/GitHubReleaseNotes";
import { normalizeDotsGitHub } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const settings = normalizeDotsGitHub({ enabled: true, repos: [{ id: "gh-a", repo: "earendil-works/pi", watch: ["releases", "prs"] }] });
const calls: string[] = [];
let releases: Array<{ tag_name?: string; name?: string; body?: string; html_url?: string; published_at?: string }> = [
  { tag_name: "v1.2.0", name: "Pi v1.2.0", html_url: "https://example.com/r1", published_at: "2026-12-04T00:00:00Z",
    body: "## ⚠️ 升级前必须完整备份\n\n先退出旧版。\n\n## 本版变化\n\n- **天气常驻**：补上体感与降水概率。\n- **待办摘要**：一行说清是什么事。\n\n## 下载与验证\n\n- Windows x64\n" }];
const http: GitHubHttp = async (url, headers) => {
  calls.push(`${url}${headers["if-none-match"] ? " (etag)" : ""}`);
  if (url.endsWith("/user")) return { status: 200, body: { login: "me" } };
  if (url.endsWith("/rate_limit")) return { status: 200, body: { rate: { remaining: 4999, limit: 5000 } } };
  if (url.includes("/releases")) return { status: 200, etag: '"rel-1"', body: releases };
  if (url.includes("/pulls")) return { status: 200, body: [{ number: 42, title: "feat: 加天气", html_url: "https://example.com/p/42", user: { login: "me" } }] };
  return { status: 404, body: null };
};
const resident = () => new GitHubResident({ settings: () => settings,
  token: async () => ({ token: "ghp_test1234", source: "gh-cli" }), http });

const selfTest = await resident().selfTest({ targetId: "gh-a" }, new AbortController().signal);
check("自检显示认证身份", selfTest.checks.some(item => item.name === "身份" && item.detail.includes("me")));
check("自检显示 API 配额", selfTest.checks.some(item => item.name === "API 配额" && item.detail.includes("4999")));
check("自检拿到 Release 样例", (selfTest.samples?.length ?? 0) === 1 && selfTest.samples![0]!.title.includes("v1.2.0"));
check("有令牌时状态为 pass", selfTest.status === "pass");
check("自检回执带 GitHub 卡（Release 一行一条）", selfTest.card?.kind === "github" && selfTest.card.repo === "earendil-works/pi"
  && selfTest.card.items[0]?.kind === "release" && selfTest.card.items[0]?.url === "https://example.com/r1");

const delivered: Array<{ key: string; body: string; intro?: string; items?: Array<{ title: string; url: string; summary?: string }> }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("首轮推送 Release 与 PR", delivered.length === 1 && delivered[0]!.body.includes("v1.2.0") && delivered[0]!.body.includes("#42"));
check("通知结论先说有几个新版本", delivered[0]!.intro === "1 个新版本、1 条新 PR。");
check("版本行带上「这版改了什么」", delivered[0]!.body.includes("天气常驻、待办摘要"));
check("版本行不写升级须知和下载清单", !delivered[0]!.body.includes("升级前必须完整备份") && !delivered[0]!.body.includes("Windows x64"));
check("对话条目带可点链接与摘要", delivered[0]!.items?.[0]?.url === "https://example.com/r1"
  && delivered[0]!.items?.[0]?.summary === "天气常驻、待办摘要");
check("PR 条目带谁开的", delivered[0]!.items?.[1]?.title === "#42 feat: 加天气"
  && delivered[0]!.items?.[1]?.summary === "作者 me");
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("同一批事件不重复推送", delivered.length === 1);
check("条件请求带 If-None-Match", calls.some(call => call.includes("(etag)")));

releases = [{ tag_name: "v1.3.0", html_url: "https://example.com/r2", published_at: "2026-12-05T00:00:00Z" }, ...releases];
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("新 Release 会再次推送", delivered.length === 2 && delivered[1]!.body.includes("v1.3.0"));
check("没有发布说明时只报版本号，不编造改动",
  delivered[1]!.body.split("\n").some(line => line.trim() === "- 新版本 v1.3.0（12-05）"));

const notModified = new GitHubResident({ settings: () => settings, token: async () => ({ token: "t", source: "stored" }),
  http: async () => ({ status: 304, body: null }) });
const stillOk = await notModified.selfTest({ targetId: "gh-a" }, new AbortController().signal);
check("304 不会让自检崩掉", stillOk.status === "warn" || stillOk.status === "pass");

const broken = new GitHubResident({ settings: () => settings, token: async () => ({ token: "expired", source: "stored" }),
  http: async () => { throw new Error("GitHub 令牌无效或已过期。"); } });
const failure = await broken.selfTest({ targetId: "gh-a" }, new AbortController().signal);
check("401 → fail 且提示核对令牌", failure.status === "fail" && Boolean(failure.remediation?.includes("令牌")));

const anonymous = await new GitHubResident({ settings: () => settings, token: async () => ({ source: "none" }), http })
  .selfTest({ targetId: "gh-a" }, new AbortController().signal);
check("无令牌 → warn 并建议登录 gh", anonymous.status === "warn" && Boolean(anonymous.remediation?.includes("gh auth login")));

// ---- 发布说明摘要：只取「本版变化」里的粗体标题，拼成一句 ----
check("只取本版变化小节的要点", releaseChangeSummary("## 升级前\n\n- 备份\n\n## 本版变化\n\n"
  + "- **记忆系统 Phase 1–3**：分层隔离。\n- **白盒记忆条与纠偏**：可折叠。\n- **记忆召回升级**：图谱扩展。\n- **每周复盘修复**：不再闪运行中。\n- **桌面与对话**：导航更新。\n\n## 下载\n\n- Windows x64")
  === "记忆系统 Phase 1–3、白盒记忆条与纠偏、记忆召回升级、每周复盘修复等");
check("长句子在条目之间收尾，不在词中间切", releaseChangeSummary("## 本版变化\n\n"
  + "- 桌面导航、侧栏任务状态、通知和任务分组更新\n- 资料库增加笔记、网页剪藏和大文件检索改进\n- 集成更多桌面工具与文档格式并改进长句拆分和摘要截断行为与验收说明\n")
  === "桌面导航、侧栏任务状态、通知和任务分组更新、资料库增加笔记、网页剪藏和大文件检索改进等");
check("Markdown 加粗和链接只留文字", releaseChangeSummary("## 本版变化\n- **[天气](https://x.y)**：体感与降水。")
  === "天气");
check("没有小节标题时只取第一组 bullet", releaseChangeSummary("- 修复同步崩溃\n- 新增离线缓存\n\n下载：\n\n- Windows") === "修复同步崩溃、新增离线缓存");
check("空的发布说明返回 undefined", releaseChangeSummary(undefined) === undefined && releaseChangeSummary("") === undefined);
check("只有 Full Changelog 时不编造改动", releaseChangeSummary("**Full Changelog**: https://github.com/a/b/compare/v1...v2") === undefined);
check("日期取 MM-DD，解析不出来就不写", releaseDate("2026-12-06T11:54:56Z", Date.parse("2026-12-14T00:00:00Z")) === "12-06"
  && releaseDate(undefined) === undefined && releaseDate("不是时间") === undefined);

console.log(`\ndots-resident-github: ${passed} checks PASS`);
