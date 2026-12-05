import { execFile } from "node:child_process";
import type { DotsMultiRepoPulseSettings, DotsRepoEntry } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface RepoCommit {
  hash: string;
  subject: string;
}

export interface RepoPulse {
  repo: DotsRepoEntry;
  name: string;
  /** 本次实际使用的统计窗口（小时）：24h 无提交时回退到 7 天。 */
  windowHours: number;
  commits: RepoCommit[];
}

export type RepoLog = (path: string, sinceIso: string, author: string, signal: AbortSignal) => Promise<RepoCommit[]>;

/** 真实 git log：新 → 旧，制表符分隔 hash 与标题；不经过 shell。 */
export const gitLogPulse: RepoLog = (path, sinceIso, author, signal) => new Promise((resolve, reject) => {
  const args = ["log", `--since=${sinceIso}`, "--pretty=format:%h%x09%s"];
  if (author) args.push(`--author=${author}`);
  execFile("git", args, { cwd: path, timeout: 15_000, windowsHide: true, signal, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    if (error) { reject(new Error(`git log 读取失败：${error.message.split("\n")[0]}`)); return; }
    resolve(String(stdout).split(/\r?\n/u).filter(Boolean).flatMap(line => {
      const [hash, ...rest] = line.split("\t");
      const subject = rest.join("\t").trim();
      return hash && subject ? [{ hash: hash.trim(), subject: subject.slice(0, 160) }] : [];
    }));
  });
});

const HOUR = 3_600_000;

/**
 * #13 多仓库日报 / 周报素材。
 *
 * 只跑 `git log`（按作者过滤、有时间窗口），把提交按仓库聚合成可以直接贴进日报的几行。
 * 先看最近 24 小时；一条都没有就把窗口放宽到 7 天并在回执里说明，避免「今天没提交」被当成能力坏了。
 */
export class MultiRepoPulseResident {
  private readonly delivered = new Map<string, string>();

  constructor(private readonly dependencies: {
    settings: () => DotsMultiRepoPulseSettings | undefined;
    log?: RepoLog;
    now?: () => number;
  }) {}

  private log(): RepoLog {
    return this.dependencies.log ?? gitLogPulse;
  }

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private repos(): DotsRepoEntry[] {
    return this.dependencies.settings()?.repos ?? [];
  }

  /** 每个仓库的当日进展；24 小时为空时回退 7 天。 */
  async pulse(signal: AbortSignal, hours = 24): Promise<RepoPulse[]> {
    const settings = this.dependencies.settings();
    const author = settings?.author ?? "";
    const now = this.now();
    return Promise.all(this.repos().map(async repo => {
      const name = repo.name ?? repo.path.split(/[\\/]/u).pop() ?? repo.path;
      const recent = await this.log()(repo.path, new Date(now - hours * HOUR).toISOString(), author, signal);
      if (recent.length || hours >= 168) return { repo, name, windowHours: hours, commits: recent };
      const week = await this.log()(repo.path, new Date(now - 168 * HOUR).toISOString(), author, signal);
      return { repo, name, windowHours: 168, commits: week };
    }));
  }

  /** dots_resident_read(source: "repo-pulse")：今天/本周各仓库做了什么。 */
  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { repos: [], message: "多仓库日报常驻能力当前未开启。" };
    if (!this.repos().length) return { repos: [], message: "还没有配置仓库。" };
    const pulses = await this.pulse(signal).catch(() => [] as RepoPulse[]);
    return { repos: pulses.map(item => ({ repo: item.name, windowHours: item.windowHours,
      commits: item.commits.slice(0, 12) })),
    ...(pulses.some(item => !item.commits.length) ? { message: "有仓库在窗口内没有提交。" } : {}) };
  }

  async selfTest(request: { targetId?: string }, signal: AbortSignal): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "多仓库日报常驻能力已开启" : "这项常驻能力当前未开启" },
      { name: "仓库配置", ok: this.repos().length > 0, detail: this.repos().length ? `${this.repos().length} 个仓库` : "还没有配置仓库" }];
    if (!enabled || !this.repos().length) return { status: "fail", summary: enabled ? "还没有配置仓库。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 多仓库日报里添加仓库路径后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    try {
      const selected = request.targetId ? this.repos().filter(repo => repo.id === request.targetId) : this.repos();
      const pulses = await this.pulse(signal);
      const scoped = pulses.filter(item => selected.some(repo => repo.id === item.repo.id));
      const total = scoped.reduce((sum, item) => sum + item.commits.length, 0);
      checks.push({ name: "提交读取", ok: true, detail: `共 ${total} 条提交` });
      checks.push({ name: "作者过滤", ok: true, detail: settings!.author ? `仅统计 ${settings!.author}` : "未过滤作者" });
      const samples = scoped.flatMap(item => item.commits.slice(0, 2).map(commit => ({ title: `${item.name} · ${commit.subject}`,
        subtitle: `${commit.hash} · 窗口 ${item.windowHours}h` }))).slice(0, 3);
      return { status: total ? "pass" : "warn",
        summary: total ? `窗口内共 ${total} 条提交。` : "窗口内没有提交（24 小时为空时已回退到 7 天）。",
        checks, samples };
    } catch (error) {
      return { status: "fail", summary: "读取 git 记录失败。",
        checks: [...checks, { name: "提交读取", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认路径是 git 仓库、当前用户可读，再重试。" };
    }
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "RepoPulse" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !this.repos().length) return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.delivered.get(day)) return;
    const pulses = await this.pulse(signal).catch(() => [] as RepoPulse[]);
    const withCommits = pulses.filter(item => item.commits.length);
    if (!withCommits.length) return;
    this.delivered.set(day, new Date(this.now()).toISOString());
    deliver({ key: `repo-pulse:${day}`, source: "RepoPulse", title: "Dots · 今日仓库进展",
      body: withCommits.map(item => `${item.name}（${item.commits.length} 条）：`
        + item.commits.slice(0, 5).map(commit => commit.subject).join("；")).join("\n") });
  }
}
