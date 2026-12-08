import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeStorage } from "electron";
import type { DotsGitHubRepo, DotsGitHubSettings, DotsGitHubWatch } from "../../../shared/dots-residents";
import type { DotsGitHubRepoSummary, DotsGitHubTokenSource, DotsGitHubTokenState } from "../../../shared/dots-github-auth";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface GitHubHttpResponse {
  status: number;
  etag?: string;
  body: unknown;
}

export type GitHubHttp = (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<GitHubHttpResponse>;

interface GitHubItem {
  key: string;
  title: string;
  url?: string;
  detail?: string;
}

export interface GitHubEvent {
  repo: string;
  kind: DotsGitHubWatch;
  items: GitHubItem[];
}

/** 默认 HTTP：带 ETag 条件请求，401/403 转成人话，304 直接返回空响应体。 */
export const githubFetch: GitHubHttp = async (url, headers, signal) => {
  const response = await fetch(url, { headers: { accept: "application/vnd.github+json", ...headers }, signal,
    ...(signal ? {} : {}) });
  const etag = response.headers.get("etag") ?? undefined;
  if (response.status === 304) return { status: 304, etag, body: null };
  if (response.status === 401) throw new Error("GitHub 令牌无效或已过期。");
  if (response.status === 403) {
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (remaining === "0") throw new Error("GitHub API 配额已用完（未认证请求每小时 60 次）。");
    throw new Error("GitHub 拒绝了这次请求（权限或配额不足）。");
  }
  if (!response.ok) throw new Error(`GitHub API 返回 HTTP ${response.status}。`);
  return { status: response.status, etag, body: await response.json() };
};

/** `gh auth token`：本机已登录时优先用它，避免让用户再填一次 PAT。 */
export const ghAuthToken = (): Promise<string | undefined> => new Promise(resolve => {
  execFile("gh", ["auth", "token"], { timeout: 8_000, windowsHide: true }, (error, stdout) => {
    const token = String(stdout ?? "").trim();
    resolve(!error && token ? token : undefined);
  });
});

const tokenFile = (dir: string): string => join(dir, "dots", "github-token.json");

/** 手填 PAT：safeStorage 加密后单独存盘，绝不写进 settings.json。 */
export async function readStoredGitHubToken(dir: string): Promise<string | undefined> {
  if (!safeStorage.isEncryptionAvailable()) return undefined;
  try {
    const raw = JSON.parse(await readFile(tokenFile(dir), "utf8")) as { ciphertext?: string };
    if (!raw.ciphertext) return undefined;
    return safeStorage.decryptString(Buffer.from(raw.ciphertext, "base64"));
  } catch { return undefined; }
}

export async function writeStoredGitHubToken(dir: string, token: string): Promise<void> {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统不支持安全存储，无法保存令牌。");
  await mkdir(join(dir, "dots"), { recursive: true });
  await writeFile(tokenFile(dir), JSON.stringify({ version: 1, ciphertext: safeStorage.encryptString(token.trim()).toString("base64") }), "utf8");
}

export async function clearStoredGitHubToken(dir: string): Promise<void> {
  await rm(tokenFile(dir), { force: true });
}

/** 令牌来源判定：gh CLI → 本地加密 PAT → 无。 */
export async function resolveGitHubToken(dir: string): Promise<{ token?: string; source: DotsGitHubTokenSource; ghCliAvailable: boolean }> {
  const cli = await ghAuthToken();
  if (cli) return { token: cli, source: "gh-cli", ghCliAvailable: true };
  const stored = await readStoredGitHubToken(dir);
  return stored ? { token: stored, source: "stored", ghCliAvailable: false } : { source: "none", ghCliAvailable: false };
}

export async function gitHubTokenState(dir: string): Promise<DotsGitHubTokenState> {
  const resolved = await resolveGitHubToken(dir);
  const stored = resolved.source === "stored";
  return { source: resolved.source, ghCliAvailable: resolved.ghCliAvailable,
    ...(stored && resolved.token ? { hint: `…${resolved.token.slice(-4)}` } : {}) };
}

/** List recent repos belonging to the authenticated user (gh CLI or stored PAT). */
export async function listUserGitHubRepos(dir: string, signal?: AbortSignal): Promise<DotsGitHubRepoSummary[]> {
  const resolved = await resolveGitHubToken(dir);
  if (!resolved.token) throw new Error("未检测到 GitHub 登录态（请先在本机运行 gh auth login，或保存个人访问令牌）。");
  const controller = signal ? undefined : new AbortController();
  const timer = controller ? setTimeout(() => controller.abort(), 12_000) : undefined;
  try {
    const res = await githubFetch(
      "https://api.github.com/user/repos?sort=updated&per_page=30&affiliation=owner,collaborator,organization_member",
      { authorization: `Bearer ${resolved.token}` },
      signal ?? controller!.signal,
    );
    const rows = Array.isArray(res.body) ? res.body : [];
    return rows.flatMap((row): DotsGitHubRepoSummary[] => {
      if (!row || typeof row !== "object") return [];
      const r = row as Record<string, unknown>;
      if (typeof r.full_name !== "string" || !r.full_name) return [];
      return [{
        fullName: r.full_name,
        private: Boolean(r.private),
        ...(typeof r.description === "string" && r.description.trim() ? { description: r.description.trim().slice(0, 120) } : {}),
        ...(typeof r.updated_at === "string" ? { updatedAt: r.updated_at } : {}),
      }];
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * #1 GitHub 与上游依赖监控。
 *
 * 只读 REST API：自己的仓库盯 PR / Issue / CI / @提及，上游仓库盯 Release。
 * 条件请求带 If-None-Match，304 就跳过解析，省配额。令牌由外部注入（gh CLI 或本地加密 PAT）。
 */
export class GitHubResident {
  private readonly etags = new Map<string, string>();
  private readonly seen = new Set<string>();

  constructor(private readonly dependencies: {
    settings: () => DotsGitHubSettings | undefined;
    token: () => Promise<{ token?: string; source: DotsGitHubTokenSource }>;
    http?: GitHubHttp;
    now?: () => number;
  }) {}

  private http(): GitHubHttp {
    return this.dependencies.http ?? githubFetch;
  }

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private repos(): DotsGitHubRepo[] {
    return this.dependencies.settings()?.repos ?? [];
  }

  private async api(url: string, signal: AbortSignal, accept?: string): Promise<unknown> {
    const { token } = await this.dependencies.token();
    const cached = this.etags.get(url);
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (accept) headers.accept = accept;
    if (cached) headers["if-none-match"] = cached;
    const response = await this.http()(url, headers, signal);
    if (response.status === 304) return null;
    if (response.etag) this.etags.set(url, response.etag);
    return response.body;
  }

  /** 某仓库当前需要关注的新事件；`seen` 里已有的条目不会重复出现。 */
  private async events(repo: DotsGitHubRepo, signal: AbortSignal): Promise<GitHubEvent[]> {
    const events: GitHubEvent[] = [];
    const base = `https://api.github.com/repos/${repo.repo}`;
    if (repo.watch.includes("releases")) {
      const releases = (await this.api(`${base}/releases?per_page=3`, signal)) as Array<{ tag_name?: string; name?: string; html_url?: string }> | null;
      const items = (releases ?? []).flatMap(item => {
        const tag = String(item.tag_name ?? item.name ?? "").trim();
        if (!tag) return [];
        return [{ key: `${repo.repo}:release:${tag}`, title: `${repo.repo} 新版本 ${tag}`, url: item.html_url }];
      });
      if (items.length) events.push({ repo: repo.repo, kind: "releases", items });
    }
    if (repo.watch.includes("prs")) {
      const pulls = (await this.api(`${base}/pulls?state=open&per_page=5&sort=created&direction=desc`, signal)) as Array<{ number?: number; title?: string; html_url?: string; user?: { login?: string } }> | null;
      const items = (pulls ?? []).flatMap(item => item.number ? [{ key: `${repo.repo}:pr:${item.number}`,
        title: `#${item.number} ${String(item.title ?? "").slice(0, 120)}`, url: item.html_url, detail: item.user?.login }] : []);
      if (items.length) events.push({ repo: repo.repo, kind: "prs", items });
    }
    if (repo.watch.includes("issues")) {
      const issues = (await this.api(`${base}/issues?state=open&per_page=5&sort=created&direction=desc`, signal)) as Array<{ number?: number; title?: string; html_url?: string; pull_request?: unknown }> | null;
      const items = (issues ?? []).filter(item => !item.pull_request && item.number).map(item => ({
        key: `${repo.repo}:issue:${item.number}`, title: `#${item.number} ${String(item.title ?? "").slice(0, 120)}`, url: item.html_url }));
      if (items.length) events.push({ repo: repo.repo, kind: "issues", items });
    }
    if (repo.watch.includes("ci")) {
      const runs = (await this.api(`${base}/actions/runs?per_page=5&status=failure`, signal)) as { workflow_runs?: Array<{ id?: number; name?: string; head_branch?: string; html_url?: string }> } | null;
      const items = (runs?.workflow_runs ?? []).flatMap(run => run.id ? [{ key: `${repo.repo}:ci:${run.id}`,
        title: `${String(run.name ?? "工作流")} 失败（${String(run.head_branch ?? "?")}）`, url: run.html_url }] : []);
      if (items.length) events.push({ repo: repo.repo, kind: "ci", items });
    }
    if (repo.watch.includes("mentions")) {
      const mentions = (await this.api("https://api.github.com/issues?filter=mentioned&state=open&per_page=5", signal)) as Array<{ number?: number; title?: string; html_url?: string; repository_url?: string }> | null;
      const items = (mentions ?? []).flatMap(item => item.number ? [{ key: `mention:${item.repository_url ?? ""}:${item.number}`,
        title: `@提及 · #${item.number} ${String(item.title ?? "").slice(0, 100)}`, url: item.html_url }] : []);
      if (items.length) events.push({ repo: repo.repo, kind: "mentions", items });
    }
    return events;
  }

  /** dots_resident_read(source: "github")：当前有哪些待看的事件。 */
  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { repos: [], message: "GitHub 常驻能力当前未开启。" };
    if (!this.repos().length) return { repos: [], message: "还没有配置仓库。" };
    const { token } = await this.dependencies.token();
    const repos: Array<Record<string, unknown>> = [];
    for (const repo of this.repos()) {
      try {
        const events = await this.events(repo, signal);
        repos.push({ repo: repo.repo, watching: repo.watch, events: events.map(event => ({ kind: event.kind, items: event.items.slice(0, 5) })) });
      } catch (error) {
        repos.push({ repo: repo.repo, message: error instanceof Error ? error.message : "读取失败。" });
      }
    }
    return { authenticated: Boolean(token), repos };
  }

  async selfTest(request: { targetId?: string }, signal: AbortSignal): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "GitHub 常驻能力已开启" : "这项常驻能力当前未开启" },
      { name: "仓库配置", ok: this.repos().length > 0, detail: this.repos().length ? `${this.repos().length} 个仓库` : "还没有配置仓库" }];
    const { token, source } = await this.dependencies.token();
    checks.push({ name: "鉴权", ok: Boolean(token), detail: token
      ? (source === "gh-cli" ? "使用本机 gh CLI 登录态" : "使用本地加密保存的个人访问令牌")
      : "没有可用令牌（未登录 gh CLI，也没有保存 PAT）" });
    if (!enabled || !this.repos().length) return { status: "fail", summary: enabled ? "还没有配置仓库。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → GitHub 里添加 owner/name 后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    try {
      const user = await this.api("https://api.github.com/user", signal, "application/vnd.github+json") as { login?: string } | null;
      const rate = await this.api("https://api.github.com/rate_limit", signal) as { rate?: { remaining?: number; limit?: number } } | null;
      checks.push({ name: "身份", ok: true, detail: user?.login ? `已认证为 ${user.login}` : "未认证（匿名请求，配额较低）" });
      checks.push({ name: "API 配额", ok: true, detail: rate?.rate ? `剩余 ${rate.rate.remaining ?? "?"} / ${rate.rate.limit ?? "?"}` : "未返回配额" });
      const targets = request.targetId ? this.repos().filter(repo => repo.id === request.targetId) : this.repos().slice(0, 2);
      const samples: Array<{ title: string; subtitle?: string; url?: string }> = [];
      for (const repo of targets) {
        const releases = await this.api(`https://api.github.com/repos/${repo.repo}/releases?per_page=2`, signal) as
          Array<{ tag_name?: string; published_at?: string; html_url?: string }> | null;
        for (const release of releases ?? []) {
          if (!release.tag_name) continue;
          samples.push({ title: `${repo.repo} · ${release.tag_name}`, subtitle: release.published_at?.slice(0, 10), url: release.html_url });
        }
      }
      checks.push({ name: "预览拉取", ok: true, detail: samples.length ? `拿到 ${samples.length} 条 Release` : "暂无 Release" });
      return { status: token ? "pass" : "warn",
        summary: token ? `已认证，拿到 ${samples.length} 条最新发布。` : "可以读取公开数据，但未认证（配额低、看不到私有仓库）。",
        checks, samples: samples.slice(0, 3),
        ...(token ? {} : { remediation: "在本机执行 `gh auth login`，或在这一页保存一个只读个人访问令牌。" }) };
    } catch (error) {
      return { status: "fail", summary: "GitHub API 没有返回可用数据。",
        checks: [...checks, { name: "预览拉取", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认令牌有 repo 读取权限且未过期；配额用完时等一小时或换成已登录的 gh CLI。" };
    }
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "GitHub" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.repos.length) return;
    for (const repo of settings.repos) {
      signal.throwIfAborted();
      let events: GitHubEvent[];
      try { events = await this.events(repo, signal); }
      catch { continue; }
      const fresh = events.flatMap(event => event.items.filter(item => !this.seen.has(item.key)).map(item => ({ ...item, kind: event.kind })));
      for (const item of fresh) this.seen.add(item.key);
      if (!fresh.length) continue;
      deliver({ key: `github:${repo.repo}:${new Date(this.now()).toISOString().slice(0, 10)}`,
        source: "GitHub", title: `Dots · GitHub · ${repo.repo}`,
        body: fresh.slice(0, 6).map(item => `${item.title}${item.url ? " " + item.url : ""}`).join("\n") });
    }
  }
}
