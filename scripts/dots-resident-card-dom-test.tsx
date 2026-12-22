/**
 * Dots 固定卡片渲染：常驻 7 种负载 + 待办跟催 + 任务派发。
 *
 * 只渲染组件，不启动应用；`onSendPrompt` 注入替身，避免真的发消息。
 */
import { parseHTML } from "linkedom";
import React, { act } from "react";
import { DotsResidentCard } from "../src/renderer/src/components/dots/DotsResidentCard";
import type { DotsResidentCard as CardData } from "../src/shared/dots-resident-card";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const nodeWindow = window as unknown as Record<string, unknown>;
if (typeof nodeWindow.requestAnimationFrame !== "function") {
  Object.assign(window, { requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
}
Object.assign(globalThis, { requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame });
// 天气卡的 Canvas 动效在 DOM 替身里没有 2D 上下文，这里显式兜住缺失实现。
Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", { value: () => null, configurable: true });

const root = (window.document as unknown as Document).getElementById("root") as HTMLElement;

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const sent: string[] = [];

// React 需要真实的 createRoot：用 react-dom 在 linkedom 里挂载一次，之后复用同一个 root。
const { createRoot } = await import("react-dom/client");
const container = (window.document as unknown as Document).getElementById("root") as HTMLElement;
const reactRoot = createRoot(container);

const mount = (card: CardData): void => {
  act(() => {
    reactRoot.render(React.createElement(DotsResidentCard, { card, onSendPrompt: (text: string) => sent.push(text) }));
  });
};
const html = (): string => (container.textContent ?? "");

const weather: CardData = {
  kind: "weather", city: "杭州", condition: "rain", conditionLabel: "阵雨", tempC: 21.4, feelsLikeC: 20,
  humidityPct: 78, windKmh: 12, updatedAt: "更新于 08:30", hourlyTempsC: [20, 22, 19, 21],
  alerts: [{ kind: "rain_prob", label: "未来 24 小时降雨概率最高 85%", thresholdLabel: "阈值 ≥ 70%" }],
};
mount(weather);
check("天气卡显示城市、温度与预警", html().includes("杭州") && html().includes("21°C")
  && html().includes("降雨概率最高 85%") && html().includes("阈值 ≥ 70%"));
check("天气卡带 24 小时曲线与轴标签", Boolean(container.querySelector(".drc-chart-svg"))
  && html().includes("+24h"));

const github: CardData = { kind: "github", repo: "o/r", intro: "2 条新 PR。", items: [
  { kind: "ci_failed", title: "CI 失败 · build", status: "bad" },
  { kind: "pr", title: "PR #12 修登录", subtitle: "小李提交", status: "ok", url: "https://github.com/o/r/pull/12" }] };
mount(github);
check("GitHub 卡按状态上色并列出条目", container.querySelectorAll(".drc-row").length === 2
  && Boolean(container.querySelector(".drc-status-dot.bad")) && html().includes("PR #12 修登录"));
check("GitHub 卡的外链带 rel=noreferrer", (() => {
  const link = container.querySelector(".drc-link") as HTMLElement | null;
  return Boolean(link) && link!.getAttribute("rel") === "noreferrer" && link!.getAttribute("href") === "https://github.com/o/r/pull/12";
})());

const hygiene: CardData = { kind: "workspace_hygiene", repoName: "wavealstra_harness", branch: "main",
  dirtyCount: 3, aheadCount: 1, problems: [{ label: "3 个文件未提交", detail: "", severity: "warn" },
    { label: "磁盘剩余 2 GB，低于 5 GB", detail: "", severity: "bad" }] };
mount(hygiene);
check("工作区卡给出未提交/领先与逐条问题", html().includes("未提交 3") && html().includes("领先 1")
  && container.querySelectorAll(".drc-row").length === 2 && html().includes("磁盘剩余 2 GB"));

const rss: CardData = { kind: "rss", totalNew: 5, entries: [
  { title: "Rust 1.90 发布", source: "Rust Blog", url: "https://blog.rust-lang.org/", summary: "改进编译" }] };
mount(rss);
check("RSS 卡显示条数与来源", html().includes("5 条新内容") && html().includes("Rust Blog"));

const longSummary = "完整摘要段落".repeat(60);
const bigRss: CardData = { kind: "rss", totalNew: 8, entries: Array.from({ length: 8 }, (_, index) => ({
  title: `订阅条目 ${index + 1}`, source: "橘鸦AI早报", url: `https://news.example.test/${index + 1}`,
  publishedLabel: "12月20日 09:24", ...(index === 0 ? { summary: longSummary } : { summary: "简短摘要" }) })) };
mount(bigRss);
check("RSS 大卡片展示全部条目与完整摘要", html().includes("8 条新内容")
  && container.querySelectorAll(".drc-rss-row").length === 8
  && html().includes("订阅条目 8") && html().includes(longSummary) && html().includes("橘鸦AI早报"));

const expiry: CardData = { kind: "expiry_ledger", items: [
  { id: "a", title: "域名续费", categoryLabel: "域名", dueDateLabel: "2026/6/1", daysLeft: 2, amountCny: 60, cycleLabel: "每年" },
  { id: "b", title: "保险", categoryLabel: "合同", dueDateLabel: "2026/7/1", daysLeft: 40, amountCny: 1200 }] };
mount(expiry);
check("到期卡按剩余天数分档", html().includes("剩 2 天") && html().includes("剩 40 天")
  && Boolean(container.querySelector(".drc-status-dot.bad")) && Boolean(container.querySelector(".drc-status-dot.ok"))
  && html().includes("¥60"));

const focus: CardData = { kind: "focus_stats", dayLabel: "2026-5-1", totalMinutes: 95,
  categories: [{ category: "coding", label: "编码", minutes: 70 }, { category: "meeting", label: "会议", minutes: 25 }],
  topApps: [{ app: "Code.exe", label: "编码", minutes: 70 }] };
mount(focus);
check("专注卡显示总时长、分类条与主要应用", html().includes("1h 35m") && container.querySelectorAll(".drc-bar-row").length === 2
  && html().includes("Code.exe"));

const briefing: CardData = { kind: "briefing", period: "morning", title: "Dots · 早报", dayLabel: "2026/5/1",
  highlights: ["6 个来源 · 全部成功"], sections: [{ heading: "今日日程", lines: ["10:00 评审会", "15:30 客户电话"] }] };
mount(briefing);
check("晨报卡默认展开分节", html().includes("今日日程") && html().includes("10:00 评审会") && html().includes("全部成功"));

const todo: CardData = { kind: "todo", sourceKind: "digest", sourceLabel: "订阅",
  title: "Dots · RSS · 橘鸦AI早报（订阅）", body: "发现 2 条新内容。\nAnthropic 宣布扩大 Claude 的 AI 研究保护措施。",
  dueLabel: "2026/12/20", mergedCount: 2, hint: "打开「待办」可以直接处理；点开后这条就不再提醒了。" };
mount(todo);
check("待办卡显示来源、标题、完整正文与引导", html().includes("待办 · 还没看") && html().includes("订阅")
  && html().includes("Dots · RSS · 橘鸦AI早报（订阅）") && html().includes("发现 2 条新内容。")
  && html().includes("Anthropic 宣布扩大 Claude 的 AI 研究保护措施。")
  && html().includes("打开「待办」可以直接处理") && html().includes("合 2 条"));

const dispatch: CardData = { kind: "task_dispatch", workspace: "20261216宁波长鸿高科微量水",
  title: "验证并搭建低 token docx 修改工作流", taskId: "task-1", operationId: "op-1",
  path: "/work/20261216宁波长鸿高科微量水", tracked: true };
mount(dispatch);
check("任务派发卡显示空间、追踪状态、任务与落点", html().includes("任务派发 · 20261216宁波长鸿高科微量水")
  && html().includes("并加入了任务追踪") && html().includes("验证并搭建低 token docx 修改工作流")
  && html().includes("/work/20261216宁波长鸿高科微量水"));

// 卡片底部动作按钮全部移除；RSS 行在「阅读」左侧提供展开/收起。
check("所有卡片均不渲染底部文字按钮", (() => {
  for (const card of [weather, github, hygiene, rss, expiry, focus, briefing, todo, dispatch]) {
    mount(card);
    if (container.querySelector(".drc-actions") || container.querySelector(".drc-btn")) return false;
  }
  return true;
})());

mount(rss);
const expand = [...container.querySelectorAll("button")].find(btn => (btn.textContent ?? "").trim() === "展开") as HTMLElement | undefined;
check("RSS 每行在阅读左侧提供展开按钮", Boolean(expand)
  && expand!.nextElementSibling?.textContent?.trim() === "阅读"
  && expand!.getAttribute("aria-expanded") === "false");
act(() => { expand!.dispatchEvent(new (window as unknown as { Event: typeof Event }).Event("click", { bubbles: true })); });
const collapse = [...container.querySelectorAll("button")].find(btn => (btn.textContent ?? "").trim() === "收起") as HTMLElement | undefined;
check("RSS 行可展开并收起", Boolean(collapse)
  && Boolean(container.querySelector(".drc-row.is-expanded"))
  && collapse!.getAttribute("aria-expanded") === "true");
check("卡片不再回传对话指令", sent.length === 0);

console.log(`\ndots-resident-card-dom: ${passed} checks PASS`);
void root;
