/**
 * 消息渲染接线：带卡片标记的 Dots 提醒渲染成固定卡片，历史消息仍走 Markdown。
 *
 * 只渲染 MessageBlockView，不启动应用；这里守的是「卡片与 Markdown 二选一」这条线，
 * 以及隐藏标记永远不出现在用户可见文本里。
 */
import { parseHTML } from "linkedom";
import React, { act } from "react";
import { encodeDotsCardMarker, type DotsResidentCard } from "../src/shared/dots-resident-card";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const nodeWindow = window as unknown as Record<string, unknown>;
if (typeof nodeWindow.requestAnimationFrame !== "function") {
  Object.assign(window, { requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
}
Object.assign(globalThis, { requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame });

const { createRoot } = await import("react-dom/client");
const { default: MessageBlockView } = await import("../src/renderer/src/components/chat/MessageBlockView");

const container = (window.document as unknown as Document).getElementById("root") as HTMLElement;
const reactRoot = createRoot(container);

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const weather: DotsResidentCard = {
  kind: "weather", city: "杭州", condition: "sunny", conditionLabel: "晴", tempC: 26, feelsLikeC: 27,
  humidityPct: 40, windKmh: 8, updatedAt: "更新于 09:00", hourlyTempsC: [24, 26, 28, 25], alerts: [],
};
const notice = "**Dots · 天气 · 杭州**\n\n· 今日最高 36°C。";

const mount = (text: string, streaming = false): void => {
  act(() => {
    reactRoot.render(React.createElement(MessageBlockView, {
      block: { type: "text", text } as never, index: 0, streaming, messageId: "m1",
    }));
  });
};

// 让懒加载的 ChatMarkdown 有机会落位（卡片分支不需要它）。
const settle = async (): Promise<void> => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
};

mount(notice + encodeDotsCardMarker(weather));
await settle();
check("带标记的提醒渲染成固定卡片", Boolean(container.querySelector(".drc-card")));
check("卡片内容取自负载", (container.textContent ?? "").includes("杭州") && (container.textContent ?? "").includes("26°C"));
const visible = container.textContent ?? "";
check("用户可见文本不含隐藏标记与裸 JSON", !visible.includes("dots-card") && !visible.includes("\"kind\":"));
check("卡片替身不会同时再画一遍 Markdown 正文", !container.querySelector(".md-chat, .md"));

mount(notice);
await settle();
check("历史消息（无标记）仍走 Markdown", !container.querySelector(".drc-card"));
check("Markdown 正文照旧出现", (container.textContent ?? "").includes("Dots · 天气 · 杭州"));

mount(notice + "\n\n<!--dots-card:{坏掉的负载}-->");
await settle();
check("畸形负载不渲染卡片也不留裸 JSON", !container.querySelector(".drc-card")
  && !(container.textContent ?? "").includes("dots-card") && (container.textContent ?? "").includes("Dots · 天气 · 杭州"));

const dispatch: DotsResidentCard = { kind: "task_dispatch", workspace: "微量水", title: "验证并搭建低 token docx 修改工作流",
  taskId: "task-1", operationId: "op-1", path: "/work/微量水", tracked: true };
const dispatchText = "任务已派发到「微量水」空间，并加入了任务追踪。\n\n说明正文要保留在卡片下方。";
mount(dispatchText + encodeDotsCardMarker(dispatch));
await settle();
const dispatchVisible = container.textContent ?? "";
check("任务派发卡与说明正文同时保留", Boolean(container.querySelector(".drc-card.is-task-dispatch"))
  && dispatchVisible.includes("任务已派发到「微量水」空间，并加入了任务追踪。")
  && dispatchVisible.includes("说明正文要保留在卡片下方。")
  && !dispatchVisible.includes("dots-card") && !dispatchVisible.includes("\"kind\":"));

console.log(`\ndots-card-message-dom: ${passed} checks PASS`);
