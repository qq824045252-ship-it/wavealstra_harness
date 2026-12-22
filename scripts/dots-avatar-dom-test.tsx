/**
 * Dots 图标预设渲染：经典 π 徽标 / Bloub 扁平头像，以及设置切换后的即时换肤。
 */
import { parseHTML } from "linkedom";
import React, { act } from "react";
import { DotsAvatar, resolveDotsAvatarState } from "../src/renderer/src/components/dots/DotsAvatar";
import { useAppStore } from "../src/renderer/src/store/appStore";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const nodeWindow = window as unknown as Record<string, unknown>;
if (typeof nodeWindow.requestAnimationFrame !== "function") {
  Object.assign(window, { requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
}
Object.assign(globalThis, { requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame });

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

check("状态映射：执行中优先于等待、告警与空闲",
  resolveDotsAvatarState({ busy: true }) === "thinking"
  && resolveDotsAvatarState({ activities: [{ state: "waiting" }] }) === "notify"
  && resolveDotsAvatarState({ failed: true }) === "alert"
  && resolveDotsAvatarState({ activities: [{ state: "blocked" }] }) === "alert"
  && resolveDotsAvatarState({}) === "idle");

const { createRoot } = await import("react-dom/client");
const container = (window.document as unknown as Document).getElementById("root") as HTMLElement;
const reactRoot = createRoot(container);

const mount = (preset: "classic" | "circle" | "ghost"): void => {
  useAppStore.setState({ dotsAvatar: preset });
  act(() => {
    reactRoot.render(React.createElement(DotsAvatar, { variant: "header" }));
  });
};

mount("circle");
check("默认圆形使用 Bloub 头像", Boolean(container.querySelector("svg.dots-avatar")));
check("头像带可访问名称", container.querySelector(".dots-avatar")?.getAttribute("aria-label") === "MyBuddy Dots");

mount("ghost");
check("切换到幽灵后仍渲染 Bloub 头像", Boolean(container.querySelector("svg.dots-avatar")));

mount("classic");
check("切换到经典图标后渲染静态 π 徽标", Boolean(container.querySelector(".dots-avatar-classic"))
  && !container.querySelector("svg.dots-avatar"));

await act(async () => { await new Promise(resolve => setTimeout(resolve, 220)); });
act(() => { reactRoot.unmount(); });
console.log(`\ndots-avatar-dom: ${passed} checks PASS`);
