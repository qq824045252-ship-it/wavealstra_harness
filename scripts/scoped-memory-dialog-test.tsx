/**
 * 「新增记忆」弹窗（CreateScopedMemory）真实渲染验收：
 * 点开弹窗后，骨架类名必须与既有弹窗（useTextPrompt）一致，且每个类名都在 global.css 里有定义；
 * 类型下拉框（select）必须落在 .text-prompt-field 内，否则暗色主题下会渲染成裸原生控件。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";

async function main(): Promise<void> {
  const css = readFileSync("src/renderer/src/styles/global.css", "utf-8");
  const { window, document } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  });
  Object.assign(window, { api: { memory: { create: async () => ({}) } } });
  const { createRoot } = await import("react-dom/client");
  const { default: CreateScopedMemory } = await import("../src/renderer/src/components/settings/CreateScopedMemory");

  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const root = createRoot(mount);
  await act(async () => {
    root.render(createElement(CreateScopedMemory, { scopeType: "global", onChanged: async () => {} }));
  });
  const openButton = mount.querySelector("button");
  assert(openButton, "应渲染「新增记忆」触发按钮");
  await act(async () => {
    openButton.dispatchEvent(new window.Event("click", { bubbles: true }) as never);
  });

  const dialog = document.querySelector('[role="dialog"]');
  assert(dialog, "点击后应打开弹窗");
  const classNames = (dialog.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  assert(
    classNames.includes("full-access-dialog") && classNames.includes("text-prompt-dialog"),
    `弹窗骨架类名须与既有弹窗一致，实际=${classNames.join(" ")}`,
  );
  assert(dialog.querySelector(".full-access-dialog-head .full-access-dialog-title"), "标题需放在 full-access-dialog-head 内");
  assert(dialog.querySelector(".full-access-dialog-actions .btn.primary"), "操作区需用 full-access-dialog-actions 布局");
  assert(dialog.querySelector(".text-prompt-field select"), "类型下拉框需在 text-prompt-field 内");

  for (const name of ["full-access-dialog", "text-prompt-dialog", "full-access-dialog-head", "full-access-dialog-title",
    "full-access-dialog-actions", "text-prompt-field"]) {
    assert(css.includes(`.${name}`), `global.css 缺少 .${name} 样式定义`);
  }
  assert(css.includes(".text-prompt-field select"), "global.css 需为 select 提供暗色主题样式");
  assert(/\.text-prompt-field select:focus/.test(css), "select 聚焦态需与 input/textarea 一致");
  console.log("PASS scoped memory dialog: skeleton classes match existing dialog, select styled, no undefined class names");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
