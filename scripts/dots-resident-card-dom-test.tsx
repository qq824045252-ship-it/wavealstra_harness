/**
 * Dots 常驻卡片渲染：7 种负载各自的可见内容与按钮回传。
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

// 按钮回传：点「未来 24h 详情」应带上城市名。
mount(weather);
const buttons = [...container.querySelectorAll("button")] as HTMLElement[];
const detailBtn = buttons.find(btn => (btn.textContent ?? "").includes("未来 24h 详情"));
check("动作按钮已渲染", Boolean(detailBtn));
act(() => { detailBtn!.dispatchEvent(new (window as unknown as { Event: typeof Event }).Event("click", { bubbles: true })); });
check("按钮把指令回传给对话", sent.length === 1 && sent[0]!.includes("杭州") && sent[0]!.includes("24 小时"));

mount(briefing);
const markRead = [...container.querySelectorAll("button")].find(btn => (btn.textContent ?? "").includes("标记已读")) as HTMLElement | undefined;
check("「标记已读」在卡片内可切换", Boolean(markRead));
act(() => { markRead!.dispatchEvent(new (window as unknown as { Event: typeof Event }).Event("click", { bubbles: true })); });
check("已读后卡片带 drc-done 弱化", Boolean(container.querySelector(".drc-card.drc-done")));

console.log(`\ndots-resident-card-dom: ${passed} checks PASS`);
void root;
