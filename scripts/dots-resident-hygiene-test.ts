/**
 * #12 工作区卫生：脏/未推/磁盘阈值判定、按仓库与当天去重推送、部分失败给出 warn。
 * git 与磁盘都走注入探针，不碰真实仓库。
 */
import { WorkspaceHygieneResident, type WorkspaceHygieneProbe } from "../src/main/dots/residents/WorkspaceHygieneResident";
import { normalizeDotsWorkspaceHygiene } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const settings = normalizeDotsWorkspaceHygiene({ enabled: true, diskFreeGb: 5,
  repos: [{ id: "clean", path: "/w/clean" }, { id: "dirty", path: "/w/dirty" }, { id: "broken", path: "/w/broken" }] });
const probe: WorkspaceHygieneProbe = {
  gitState: async (path) => {
    if (path === "/w/clean") return { branch: "main", dirty: 0, ahead: 0, behind: 0 };
    if (path === "/w/dirty") return { branch: "feature/x", dirty: 3, ahead: 2, behind: 1 };
    throw new Error("git 状态读取失败：not a git repository");
  },
  diskFreeGb: async (path) => path === "/w/dirty" ? 3.2 : 42,
};
const resident = () => new WorkspaceHygieneResident({ settings: () => settings, probe, now: () => Date.parse("2026-12-05T10:00:00Z") });

const single = await resident().selfTest({ targetId: "dirty" }, new AbortController().signal);
check("单仓库测试读到分支与问题", single.status === "pass" && Boolean(single.samples?.[0]?.subtitle?.includes("未提交 3")));
check("磁盘低于阈值被标出", Boolean(single.samples?.[0]?.subtitle?.includes("磁盘剩余 3.2 GB")));

const all = await resident().selfTest({}, new AbortController().signal);
check("存在坏路径时降级为 warn", all.status === "warn");
check("坏路径在检查项里说明", all.checks.some(item => item.name === "部分失败" && item.detail.includes("not a git repository")));

const delivered: Array<{ key: string; title: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("只为有问题的仓库推送", delivered.length === 1 && delivered[0]!.title.includes("dirty"));
check("同一仓库当天只推一次", delivered.length === 1);
check("推送里带具体问题", delivered[0]!.body.includes("3 个文件未提交") && delivered[0]!.body.includes("磁盘剩余"));

const read = await resident().read(new AbortController().signal) as {
  repos: Array<{ dirty?: number; behind?: number; message?: string }>;
  card?: { kind: string; behindCount?: number };
};
check("对话读取按仓库返回状态", read.repos.some(item => item.dirty === 3) && read.repos.some(item => Boolean(item.message)));
// 落后远端的 commit 也要如实报出来：只写 ahead 会让用户以为本地是最新的。
check("对话读取带上 behind", read.repos.some(item => item.behind === 1));
check("卡片带 behindCount", read.card?.kind === "workspace_hygiene" && read.card.behindCount === 1);
check("自检回执带同一张卡片", all.card?.kind === "workspace_hygiene");

const disabled = new WorkspaceHygieneResident({ settings: () => ({ ...settings, enabled: false }), probe });
check("能力关闭 → 自检 fail", (await disabled.selfTest({}, new AbortController().signal)).status === "fail");

console.log(`\ndots-resident-hygiene: ${passed} checks PASS`);
