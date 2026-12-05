/**
 * #1 GitHub 监控：ETag 304 不重复解析、Release 增量推送、401 给修复提示、令牌来源。
 * HTTP 全部走注入替身，不联网。
 */
import { GitHubResident, type GitHubHttp } from "../src/main/dots/residents/GitHubResident";
import { normalizeDotsGitHub } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const settings = normalizeDotsGitHub({ enabled: true, repos: [{ id: "gh-a", repo: "earendil-works/pi", watch: ["releases", "prs"] }] });
const calls: string[] = [];
let releases = [{ tag_name: "v1.2.0", html_url: "https://example.com/r1", published_at: "2026-12-04T00:00:00Z" }];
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

const delivered: Array<{ key: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("首轮推送 Release 与 PR", delivered.length === 1 && delivered[0]!.body.includes("v1.2.0") && delivered[0]!.body.includes("#42"));
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("同一批事件不重复推送", delivered.length === 1);
check("条件请求带 If-None-Match", calls.some(call => call.includes("(etag)")));

releases = [{ tag_name: "v1.3.0", html_url: "https://example.com/r2", published_at: "2026-12-05T00:00:00Z" }, ...releases];
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("新 Release 会再次推送", delivered.length === 2 && delivered[1]!.body.includes("v1.3.0"));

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

console.log(`\ndots-resident-github: ${passed} checks PASS`);
