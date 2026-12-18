/**
 * 执行诊断弹窗：默认是居中弹窗（不是整页铺满），并且能切换最大化。
 *
 * 真机背景：`ExecutionDiagnosticsDialog` 过去在 `<dialog>` 上内联写死
 * `width:100vw; height:100dvh; margin:0; border:0`，把 `.modal-overlay` 的居中布局顶成
 * "占满整屏、没有弹窗边界"；同时 `.runtime-inspector` 的尺寸/滚动 CSS 在重构里丢了。
 * 所以这里同时守护两件事：
 *  1. 组件不再用内联尺寸，视觉主体 = `.runtime-inspector`，内容在 `.runtime-inspector-body` 里滚动；
 *  2. 样式表里那两条规则真的存在（CSS 由构建期打包，运行时读不到真实层叠结果，只能解析规则块）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import { ExecutionDiagnosticsDialog } from "../src/renderer/src/components/chat/TaskDiagnosticsDialog";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const nodeWindow = window as unknown as Record<string, unknown>;
if (typeof nodeWindow.requestAnimationFrame !== "function") {
  Object.assign(window, { requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
}
Object.assign(globalThis, { requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame });
// linkedom 没有实现 <dialog> 的原生方法；组件在挂载时调用 showModal()/close()，这里补上替身。
const dialogProto = Object.getPrototypeOf((window.document as unknown as Document).createElement("dialog")) as Record<string, unknown>;
if (typeof dialogProto.showModal !== "function") Object.assign(dialogProto, { showModal() {}, close() {} });
// 原生 surface blocker 会读 window.api；这个测试只验证弹窗布局，不需要真 IPC。
Object.assign(window, { api: undefined });

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const { createRoot } = await import("react-dom/client");
const container = (window.document as unknown as Document).getElementById("root") as HTMLElement;
const reactRoot = createRoot(container);

let closed = 0;
act(() => {
  reactRoot.render(
    React.createElement(ExecutionDiagnosticsDialog, {
      title: "任务执行诊断",
      subtitle: "只读执行记录",
      onClose: () => { closed += 1; },
      children: React.createElement("p", null, "诊断内容"),
    }),
  );
});

const doc = window.document as unknown as Document;
const dialog = doc.querySelector("dialog") as (HTMLElement & { style: CSSStyleDeclaration }) | null;
const section = doc.querySelector(".runtime-inspector") as HTMLElement | null;
const body = doc.querySelector(".runtime-inspector-body") as HTMLElement | null;
check("弹窗已挂载", Boolean(dialog && section && body));

// 1) 组件不再自己写尺寸：居中/尺寸/滚动都归 CSS。
check("dialog 上没有内联宽高（不铺满整屏）", Boolean(dialog) && !dialog!.getAttribute("style")?.includes("100vw")
  && !dialog!.getAttribute("style")?.includes("100dvh"));
check("dialog 保留遮罩层与居中类", Boolean(dialog?.classList.contains("modal-overlay")) && Boolean(dialog?.classList.contains("runtime-inspector-overlay")));
check("视觉主体是 .runtime-inspector，默认非最大化", Boolean(section) && !section!.classList.contains("runtime-inspector--expanded"));
check("正文区包在 .runtime-inspector-body 里（滚动容器）", doc.querySelector(".runtime-inspector-body p")?.textContent === "诊断内容");

// 2) 最大化按钮：切 class，且可回到普通尺寸。
const toggle = doc.querySelector('button[aria-label="最大化诊断窗口"]') as HTMLElement | null;
check("标题栏有关闭与最大化两个按钮", Boolean(toggle) && Boolean(doc.querySelector('button[aria-label="关闭执行诊断"]')));
check("默认图标是 maximize（与 aria-label 同源）", toggle?.querySelector("svg")?.getAttribute("data-icon") === "maximize");
act(() => { toggle?.dispatchEvent(new window.Event("click", { bubbles: true })); });
const expanded = doc.querySelector(".runtime-inspector") as HTMLElement | null;
check("点最大化后带 expanded 类", Boolean(expanded?.classList.contains("runtime-inspector--expanded")));
const restore = doc.querySelector('button[aria-label="还原诊断窗口大小"]') as HTMLElement | null;
check("最大化后按钮语义变为还原", Boolean(restore) && restore!.getAttribute("aria-pressed") === "true");
check("最大化后图标切成 minimize（不再停在最大化）", restore?.querySelector("svg")?.getAttribute("data-icon") === "minimize");
act(() => { restore?.dispatchEvent(new window.Event("click", { bubbles: true })); });
check("再点一次回到普通尺寸", !(doc.querySelector(".runtime-inspector") as HTMLElement | null)?.classList.contains("runtime-inspector--expanded"));
check("还原后图标回到 maximize", doc.querySelector('button[aria-label="最大化诊断窗口"] svg')?.getAttribute("data-icon") === "maximize");

// 3) 关闭仍然走 onClose（不受布局改动影响）。
const closeBtn = doc.querySelector('button[aria-label="关闭执行诊断"]') as HTMLElement | null;
act(() => { closeBtn?.dispatchEvent(new window.Event("click", { bubbles: true })); });
check("关闭按钮回调 onClose", closed === 1);

// 4) 样式契约：解析 chat-design.css 的规则块（CSS 由构建期打包，测试里没有真实层叠）。
// 编译产物在 .test-tsgo 下，路径要相对仓库根（runner 以 root 为 cwd 启动）。
const css = readFileSync(join(process.cwd(), "src", "renderer", "src", "styles", "chat-design.css"), "utf8");
const ruleBody = (selector: string): string => {
  const at = css.indexOf(`${selector} {`);
  if (at < 0) return "";
  return css.slice(at, css.indexOf("}", at));
};
const inspector = ruleBody(".runtime-inspector");
const expandedRule = ruleBody(".runtime-inspector--expanded");
const bodyRule = ruleBody(".runtime-inspector-body");
check(".runtime-inspector 声明了居中弹窗宽度", /width:\s*min\(\s*1040px/.test(inspector));
check(".runtime-inspector 声明了最大高度与纵向 flex", /max-height:\s*86dvh/.test(inspector) && /flex-direction:\s*column/.test(inspector));
check(".runtime-inspector--expanded 只是放大版", /width:\s*min\(1840px/.test(expandedRule) && /max-height:\s*94dvh/.test(expandedRule));
check(".runtime-inspector-body 自己滚动", /overflow:\s*auto/.test(bodyRule) && /min-height:\s*0/.test(bodyRule));

console.log(`\ntask-diagnostics-dialog-dom: ${passed} checks PASS`);
