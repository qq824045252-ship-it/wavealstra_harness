import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import type { DotsRepoEntry, DotsWorkspaceHygieneSettings } from "../../../shared/dots-residents";
import type { DotsWorkspaceHygieneCardData } from "../../../shared/dots-resident-card";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

/** `git status --porcelain -b` 的解析结果：分支、脏文件数、领先/落后远端的 commit 数。 */
export interface WorkspaceGitState {
  branch: string;
  dirty: number;
  ahead: number;
  behind: number;
}

export interface WorkspaceHygieneProbe {
  gitState(path: string, signal: AbortSignal): Promise<WorkspaceGitState>;
  diskFreeGb(path: string): Promise<number>;
}

/** 真实探测：git 走 execFile（不经过 shell），磁盘用 fs.statfs。 */
export const workspaceHygieneProbe: WorkspaceHygieneProbe = {
  gitState: (path, signal) => new Promise((resolve, reject) => {
    execFile("git", ["status", "--porcelain", "--branch"], { cwd: path, timeout: 10_000, windowsHide: true, signal }, (error, stdout) => {
      if (error) { reject(new Error(`git 状态读取失败：${error.message.split("\n")[0]}`)); return; }
      const lines = String(stdout).split(/\r?\n/).filter(Boolean);
      const head = lines.find(line => line.startsWith("## ")) ?? "";
      const branch = head.replace(/^## /u, "").split("...")[0]?.trim() || "（未知分支）";
      const ahead = Number(/ahead (\d+)/u.exec(head)?.[1] ?? 0);
      // 落后远端同样是「差什么」：只报 ahead 会让用户以为本地最新。
      const behind = Number(/behind (\d+)/u.exec(head)?.[1] ?? 0);
      resolve({ branch, dirty: lines.filter(line => !line.startsWith("## ")).length, ahead, behind });
    });
  }),
  diskFreeGb: async (path) => {
    const stats = await statfs(path);
    return Math.round(((stats.bavail * stats.bsize) / 1024 ** 3) * 10) / 10;
  },
};

export interface RepoHygiene extends WorkspaceGitState {
  repo: DotsRepoEntry;
  name: string;
  diskFreeGb: number;
  problems: string[];
}

/**
 * #12 本地工作区卫生哨兵。
 *
 * 只读 `git status` 与 `statfs`：不 add、不 commit、不 push，也不会因为仓库脏就去清理任何东西。
 * 提醒里只说事实（分支、脏文件数、未推 commit 数、剩余磁盘），推送按「仓库 + 当天 + 问题类别」去重。
 */
export class WorkspaceHygieneResident {
  private readonly alerted = new Set<string>();

  constructor(private readonly dependencies: {
    settings: () => DotsWorkspaceHygieneSettings | undefined;
    probe?: WorkspaceHygieneProbe;
    now?: () => number;
  }) {}

  private probe(): WorkspaceHygieneProbe {
    return this.dependencies.probe ?? workspaceHygieneProbe;
  }

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private repos(): DotsRepoEntry[] {
    return this.dependencies.settings()?.repos ?? [];
  }

  async inspect(repo: DotsRepoEntry, signal: AbortSignal): Promise<RepoHygiene> {
    const probe = this.probe();
    const state = await probe.gitState(repo.path, signal);
    const diskFreeGb = await probe.diskFreeGb(repo.path);
    const threshold = this.dependencies.settings()?.diskFreeGb ?? 0;
    const problems: string[] = [];
    if (state.dirty > 0) problems.push(`${state.dirty} 个文件未提交`);
    if (state.ahead > 0) problems.push(`${state.ahead} 个 commit 未推送`);
    if (threshold > 0 && diskFreeGb < threshold) problems.push(`磁盘剩余 ${diskFreeGb} GB，低于 ${threshold} GB`);
    return { ...state, repo, name: repo.name ?? repo.path.split(/[\\/]/u).pop() ?? repo.path, diskFreeGb, problems };
  }

  /** 一次探测 → 固定卡片：推送、自检、对话读取共用同一份构造。 */
  card(state: RepoHygiene): DotsWorkspaceHygieneCardData {
    return {
      kind: "workspace_hygiene",
      repoName: state.name,
      branch: state.branch,
      ...(state.dirty > 0 ? { dirtyCount: state.dirty } : {}),
      ...(state.ahead > 0 ? { aheadCount: state.ahead } : {}),
      ...(state.behind > 0 ? { behindCount: state.behind } : {}),
      // 磁盘余量告急要比未推送严重：前者会直接搞坏下一次构建。
      problems: state.problems.map(problem => ({
        label: problem,
        detail: "",
        severity: problem.includes("磁盘") ? "bad" : "warn",
      })),
    };
  }

  /** dots_resident_read(source: "workspace-hygiene")：当前有哪些仓库不干净。 */
  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { repos: [], message: "工作区卫生常驻能力当前未开启。" };
    if (!settings.repos.length) return { repos: [], message: "还没有配置仓库。" };
    const cards: RepoHygiene[] = [];
    const repos = await Promise.all(settings.repos.map(async repo => {
      try {
        const state = await this.inspect(repo, signal);
        cards.push(state);
        return { repo: state.name, branch: state.branch, dirty: state.dirty, ahead: state.ahead, behind: state.behind,
          diskFreeGb: state.diskFreeGb, problems: state.problems };
      } catch (error) {
        return { repo: repo.name ?? repo.path, message: error instanceof Error ? error.message : "读取失败。" };
      }
    }));
    // 卡片优先给有问题的仓库；都干净时给第一个，卡片上照实显示「0 未提交、0 未推送」。
    const featured = cards.find(state => state.problems.length) ?? cards[0];
    return { repos, ...(featured ? { card: this.card(featured) } : {}) };
  }

  async selfTest(request: { targetId?: string }, signal: AbortSignal): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const targets = request.targetId ? this.repos().filter(repo => repo.id === request.targetId) : this.repos().slice(0, 3);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "工作区卫生常驻能力已开启" : "这项常驻能力当前未开启" },
      { name: "仓库配置", ok: targets.length > 0, detail: targets.length ? `${targets.length} 个仓库` : "还没有配置仓库" },
    ];
    if (!enabled || !targets.length) return { status: "fail", summary: enabled ? "还没有配置仓库。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 工作区卫生里添加本地仓库路径后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const results: RepoHygiene[] = [];
    const failures: string[] = [];
    for (const repo of targets) {
      try { results.push(await this.inspect(repo, signal)); }
      catch (error) { failures.push(`${repo.name ?? repo.path}：${error instanceof Error ? error.message : "读取失败"}`); }
    }
    if (!results.length) return { status: "fail", summary: "配置的仓库都读不出来。",
      checks: [...checks, { name: "git 读取", ok: false, detail: failures.join("；") }],
      remediation: "确认路径是 git 仓库且当前用户可读；网络盘/权限受限的目录请换一个。" };
    checks.push({ name: "git 读取", ok: true, detail: results.map(item => `${item.name}（${item.branch}）`).join("、") });
    if (failures.length) checks.push({ name: "部分失败", ok: false, detail: failures.join("；") });
    const diskLow = results.filter(item => item.problems.some(problem => problem.includes("磁盘")));
    checks.push({ name: "磁盘余量", ok: diskLow.length === 0,
      detail: diskLow.length ? diskLow.map(item => `${item.name} ${item.diskFreeGb} GB`).join("、") : `均 ≥ ${settings!.diskFreeGb} GB` });
    const samples = results.slice(0, 3).map(item => ({ title: `${item.name} · ${item.branch}`,
      subtitle: `未提交 ${item.dirty} · 未推送 ${item.ahead} · 磁盘剩余 ${item.diskFreeGb} GB${item.problems.length ? " · " + item.problems.join("、") : ""}` }));
    const featured = results.find(item => item.problems.length) ?? results[0]!;
    return { status: failures.length ? "warn" : "pass",
      summary: results.some(item => item.problems.length) ? `有 ${results.filter(item => item.problems.length).length} 个仓库需要处理。` : "仓库都是干净的。",
      checks, samples, card: this.card(featured) };
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "WorkspaceHygiene";
    card?: DotsWorkspaceHygieneCardData }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.repos.length) return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    for (const repo of settings.repos) {
      signal.throwIfAborted();
      let state: RepoHygiene;
      try { state = await this.inspect(repo, signal); }
      catch { continue; }
      if (!state.problems.length) continue;
      const key = `hygiene:${repo.id}:${day}`;
      if (this.alerted.has(key)) continue;
      this.alerted.add(key);
      deliver({ key, source: "WorkspaceHygiene", title: `Dots · 工作区 · ${state.name}`,
        body: `${state.branch}：${state.problems.join("；")}。`, card: this.card(state) });
    }
  }
}
