/**
 * #13 多仓库日报：按作者过滤、24h 为空回退 7 天、按仓库聚合、每日去重推送。
 * git log 走注入替身，不依赖真实仓库。
 */
import { MultiRepoPulseResident, type RepoLog } from "../src/main/dots/residents/MultiRepoPulseResident";
import { normalizeDotsMultiRepoPulse } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = Date.parse("2026-12-05T18:00:00Z");
const settings = normalizeDotsMultiRepoPulse({ enabled: true, author: "me@example.com", dailyAt: "18:00",
  repos: [{ id: "a", path: "/w/a", name: "alpha" }, { id: "b", path: "/w/b", name: "beta" }] });
const calls: Array<{ path: string; since: string; author: string }> = [];
const log: RepoLog = async (path, since, author) => {
  calls.push({ path, since, author });
  const hours = (now - Date.parse(since)) / 3_600_000;
  if (path === "/w/a") return [{ hash: "abc123", subject: "feat: 加天气常驻" }, { hash: "def456", subject: "fix: 修正 RSS 标题" }];
  // beta 最近 24h 没有提交，只有 7 天窗口里的一条
  return hours > 48 ? [{ hash: "999aaa", subject: "chore: 一周前的收尾" }] : [];
};
const resident = () => new MultiRepoPulseResident({ settings: () => settings, log, now: () => now });

const pulses = await resident().pulse(new AbortController().signal);
check("按作者过滤透传到 git log", calls.every(call => call.author === "me@example.com"));
check("有提交的仓库用 24h 窗口", pulses[0]!.windowHours === 24 && pulses[0]!.commits.length === 2);
check("24h 空仓自动回退 7 天", pulses[1]!.windowHours === 168 && pulses[1]!.commits.length === 1);

const selfTest = await resident().selfTest({}, new AbortController().signal);
check("自检通过并给出真实样例", selfTest.status === "pass" && (selfTest.samples?.length ?? 0) === 3);
check("样例带仓库名与 hash", Boolean(selfTest.samples?.[0]?.title.includes("alpha")) && Boolean(selfTest.samples?.[0]?.subtitle?.includes("abc123")));

const delivered: Array<{ key: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("每日只推一次", delivered.length === 1);
check("正文按仓库聚合", delivered[0]!.body.includes("alpha") && delivered[0]!.body.includes("feat: 加天气常驻"));

const read = await resident().read(new AbortController().signal) as { repos: Array<{ repo: string; commits: Array<{ subject: string }> }> };
check("对话读取返回每仓提交", read.repos.length === 2 && read.repos[0]!.commits[0]!.subject.includes("天气"));

const broken = new MultiRepoPulseResident({ settings: () => settings,
  log: async () => { throw new Error("git log 读取失败：not a git repository"); }, now: () => now });
const failure = await broken.selfTest({}, new AbortController().signal);
check("读不到仓库 → fail 且给修复建议", failure.status === "fail" && Boolean(failure.remediation?.includes("git 仓库")));

console.log(`\ndots-resident-repo-pulse: ${passed} checks PASS`);
