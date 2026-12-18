/**
 * 轻量下拉（替代原生 select）的键盘与关闭行为：
 * 默认只有一行文字 + 细箭头；点击开列表、方向键移动、Enter 选中、Esc/外点关闭、禁用不开。
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import { LightweightSelect } from "../src/renderer/src/components/common/LightweightSelect";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, {
  window, document: window.document, HTMLElement: window.HTMLElement,
  // useDismissOnClickOutside 内部用 `instanceof Node`；linkedom 的 Node 必须挂到全局才认得住。
  Node: window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

/** linkedom 没有完整的 KeyboardEvent/PointerEvent 语义，这里只补组件真正读到的字段。 */
function dispatch(target: Element, type: string, key?: string): void {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  if (key !== undefined) Object.defineProperty(event, "key", { value: key });
  target.dispatchEvent(event);
}

const OPTIONS = [
  { value: "a", label: "按更新时间" },
  { value: "b", label: "按标题" },
  { value: "c", label: "按创建时间" },
];

interface Calls { changes: string[] }

async function mount(initial: { value: string; disabled?: boolean } = { value: "a" }): Promise<{
  container: HTMLElement; calls: Calls; rerender: (next: { value: string; disabled?: boolean }) => Promise<void>;
}> {
  const { createRoot } = await import("react-dom/client");
  const container = window.document.createElement("div");
  window.document.body.appendChild(container);
  const calls: Calls = { changes: [] };
  const root = createRoot(container);
  const render = async (props: { value: string; disabled?: boolean }): Promise<void> => {
    await act(async () => {
      root.render(React.createElement(LightweightSelect, {
        ariaLabel: "笔记排序", title: "笔记排序", value: props.value, options: OPTIONS, disabled: props.disabled,
        onChange: (next: string) => { calls.changes.push(next); },
      }));
    });
  };
  await render(initial);
  return { container, calls, rerender: render };
}

const trigger = (container: HTMLElement): HTMLButtonElement =>
  container.querySelector(".lightweight-select-trigger") as unknown as HTMLButtonElement;
const menu = (container: HTMLElement): HTMLElement | null =>
  container.querySelector('[role="listbox"]') as unknown as HTMLElement | null;

async function main(): Promise<void> {
  {
    const { container } = await mount();
    const button = trigger(container);
    assert.equal(button.getAttribute("aria-label"), "笔记排序", "触发器带上无障碍名");
    assert.equal(button.getAttribute("aria-haspopup"), "listbox");
    assert.equal(button.getAttribute("aria-expanded"), "false");
    assert.equal(button.textContent?.trim(), "按更新时间", "收起时只显示当前项文字");
    assert.ok(container.querySelectorAll(".lightweight-select-trigger svg").length === 1, "触发器带一个细箭头");
    assert.equal(menu(container), null, "收起时不渲染列表");
    console.log("PASS 收起态只显示当前项与一个箭头");
  }

  {
    const { container, calls } = await mount();
    const button = trigger(container);
    await act(async () => { dispatch(button, "click"); });
    const list = menu(container);
    assert.ok(list, "点击后渲染 listbox");
    assert.equal(button.getAttribute("aria-expanded"), "true");
    const options = [...list!.querySelectorAll('[role="option"]')];
    assert.equal(options.length, 3, "列表项数量与 options 一致");
    assert.equal(options[0].getAttribute("aria-selected"), "true", "当前值标成 selected");
    assert.equal(options[0].getAttribute("data-active"), "true", "活动项从当前值开始，方向键不跳格");
    assert.equal(options[1].getAttribute("data-active"), null, "其余选项不是活动项");
    assert.deepEqual(calls.changes, [], "只是打开，还没有回调");
    console.log("PASS 点击打开列表并把当前值设为活动项");
  }

  {
    const { container, calls } = await mount();
    const button = trigger(container);
    await act(async () => { dispatch(button, "click"); });
    await act(async () => { dispatch(container.querySelector(".lightweight-select")!, "keydown", "ArrowDown"); });
    const active = menu(container)!.querySelector('[data-active="true"]');
    assert.equal(active?.textContent, "按标题", "ArrowDown 把活动项下移一格");
    await act(async () => { dispatch(container.querySelector(".lightweight-select")!, "keydown", "Enter"); });
    assert.deepEqual(calls.changes, ["b"], "Enter 提交活动项的值");
    assert.equal(menu(container), null, "选中后关闭列表");
    assert.equal(button.getAttribute("aria-expanded"), "false");
    console.log("PASS 方向键 + Enter 选中后关闭");
  }

  {
    const { container, calls } = await mount({ value: "b" });
    const button = trigger(container);
    await act(async () => { dispatch(button, "keydown", "ArrowUp"); });
    assert.ok(menu(container), "收起状态下方向键直接展开列表");
    const root = container.querySelector(".lightweight-select")!;
    await act(async () => { dispatch(root, "keydown", "Home"); });
    assert.equal(menu(container)!.querySelector('[data-active="true"]')?.textContent, "按更新时间", "Home 回到第一项");
    await act(async () => { dispatch(root, "keydown", "End"); });
    assert.equal(menu(container)!.querySelector('[data-active="true"]')?.textContent, "按创建时间", "End 跳到末项");
    await act(async () => { dispatch(root, "keydown", "Enter"); });
    assert.deepEqual(calls.changes, ["c"]);
    console.log("PASS 收起时方向键展开、Home/End 定位首末项");
  }

  {
    const { container, calls } = await mount();
    const button = trigger(container);
    await act(async () => { dispatch(button, "click"); });
    await act(async () => { dispatch(container.querySelector(".lightweight-select")!, "keydown", "Escape"); });
    assert.equal(menu(container), null, "Esc 关闭列表");
    assert.deepEqual(calls.changes, [], "Esc 不改变取值");
    console.log("PASS Esc 关闭且不改值");
  }

  {
    const { container } = await mount();
    const button = trigger(container);
    await act(async () => { dispatch(button, "click"); });
    await act(async () => { dispatch(window.document.body, "pointerdown"); });
    assert.equal(menu(container), null, "点击外围关闭列表");
    console.log("PASS 点击列表外关闭");
  }

  {
    const { container } = await mount({ value: "a", disabled: true });
    const button = trigger(container);
    await act(async () => { dispatch(button, "click"); });
    assert.equal(menu(container), null, "禁用时点击不展开");
    assert.equal(button.hasAttribute("disabled"), true);
    console.log("PASS 禁用时不展开");
  }

  {
    const { container, calls } = await mount();
    const button = trigger(container);
    await act(async () => { dispatch(button, "click"); });
    const target = [...menu(container)!.querySelectorAll('[role="option"]')][2] as HTMLElement;
    await act(async () => { dispatch(target, "click"); });
    assert.deepEqual(calls.changes, ["c"], "鼠标点选项同样只回调一次");
    assert.equal(menu(container), null);
    console.log("PASS 鼠标点选项回调一次并关闭");
  }

  console.log("library lightweight select: PASS (8 behaviours)");
}

await main();
