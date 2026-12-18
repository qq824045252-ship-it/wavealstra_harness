/**
 * #9 晨报/复盘：并发聚合、单源超时不拖垮、空源省略、去重推送、试看。
 */
import { DailyBriefingResident, type BriefingSource } from "../src/main/dots/residents/DailyBriefingResident";
import { normalizeDotsDailyBriefing } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean, detail?: string): void => {
  if (!condition) throw new Error(`✗ ${label}${detail === undefined ? "" : `\n${detail}`}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

// Local-clock construction: the resident window check uses getHours()/getMinutes(),
// so a fixed +08:00 instant becomes 13:30 on a UTC CI runner and never matches.
const now = new Date(2026, 11, 5, 21, 30, 0, 0).getTime();
const settings = normalizeDotsDailyBriefing({ enabled: true, morningAt: "08:30", eveningAt: "21:00" });
check("默认把待回复邮件算进紧急待办", settings.includeMailActions === true);
check("开关可以关掉", normalizeDotsDailyBriefing({ includeMailActions: false }).includeMailActions === false);
const sources: BriefingSource[] = [
  { id: "renewals", label: "到期台账", section: "schedule", read: async () => "域名 26 天后到期" },
  { id: "waiting-for", label: "未回音", section: "todos", read: async () => "2 条没回音：周报确认、合同盖章" },
  { id: "imap", label: "邮箱", section: "mail", read: async () => "最近 24 小时 3 封（未读 1）" },
  { id: "github", label: "GitHub", section: "engineering", read: async () => "1 个仓库有新动态" },
  { id: "rss", label: "RSS", section: "feeds", read: async () => undefined },
  { id: "focus-pulse", label: "专注", section: "focus", read: async () => { throw new Error("专注统计当前未开启。"); } },
  { id: "slow", label: "慢源", section: "engineering", read: async signal => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 5_000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("The operation was aborted")); }, { once: true });
    });
    return "不应该出现";
  } },
];
const resident = () => new DailyBriefingResident({ settings: () => settings, sources: () => sources,
  now: () => now, timeoutMs: 120 });

const result = await resident().collect();
check("并发聚合拿到四个有内容的源", result.lines.length === 4);
check("空源自动省略", !result.lines.some(line => line.sourceId === "rss"));
check("失败源只记录不抛出", result.status.some(item => item.id === "focus-pulse" && !item.ok));
check("单源超时被独立掐断", result.status.some(item => item.id === "slow" && !item.ok && (item.reason ?? "").includes("超时")));
check("失败不影响其他源", result.lines.some(line => line.sourceId === "github"));
check("按版式顺序排列", result.lines.map(line => line.section).join(",") === "schedule,todos,mail,engineering");

const brief = resident().render(result, "evening");
check("简报带分节标题", brief.includes("【今日日程】") && brief.includes("【工程与监控】"));
check("邮箱独立成节，不再挂在紧急待办下", brief.includes("【邮箱】") && brief.includes("【紧急待办】"));
// 聊天里的 Markdown 只认空行分段：单个换行会把整份简报折成一坨。
check("简报按空行分节", /【今日日程】\n\n/.test(brief) && /【紧急待办】\n\n/.test(brief), JSON.stringify(brief.slice(0, 200)));
check("失败来源在文末说明", brief.includes("个来源本次没取到"));

const notices: Array<{ key: string; title: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("同一时段每天只推一次", notices.length === 1 && notices[0]!.title.includes("晚间复盘"));
check("推送正文含聚合内容", notices[0]!.body.includes("域名 26 天后到期"));

const selfTest = await resident().selfTest();
check("自检给出耗时与容错说明", selfTest.status === "warn"
  && selfTest.checks.some(item => item.name === "并发聚合" && item.detail.includes("ms"))
  && selfTest.checks.some(item => item.name === "单源容错"));
check("自检提示失败来源可重试", Boolean(selfTest.remediation?.includes("重试")));
check("自检回执带简报卡与分节", selfTest.card?.kind === "briefing" && (selfTest.card.sections?.length ?? 0) > 0
  && selfTest.card.highlights.length > 0);

const early = new DailyBriefingResident({ settings: () => ({ ...settings, morningAt: "23:00", eveningAt: "23:30" }),
  sources: () => sources, now: () => now, timeoutMs: 120 });
const earlyNotices: unknown[] = [];
await early.runCycle(new AbortController().signal, notice => earlyNotices.push(notice));
check("没到汇总时间不推送", earlyNotices.length === 0);

const disabled = new DailyBriefingResident({ settings: () => ({ ...settings, enabled: false }), sources: () => sources, now: () => now });
check("能力关闭 → 自检 fail", (await disabled.selfTest()).status === "fail");

console.log(`\ndots-resident-briefing: ${passed} checks PASS`);
