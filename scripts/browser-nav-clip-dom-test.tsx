import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import BrowserNavBar from "../src/renderer/src/components/artifact/BrowserNavBar";

/**
 * 右栏工具栏的剪藏入口：原先文字条浮在网页上方挡住页面，现在必须是工具栏里的一枚图标按钮。
 * 这里按真实渲染断言：有可剪藏网页时可点、点击开剪藏流程；没网页/能力缺失时禁用并说明原因；
 * 产物预览（HtmlArtifactView）不传该入口时不能凭空多出按钮。
 */
const { window } = parseHTML('<html><body></body></html>');
const document = window.document;
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  HTMLButtonElement: window.HTMLButtonElement,
  MouseEvent: window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});

interface Harness {
  host: HTMLElement;
  unmount: () => void;
}

async function renderNavBar(clipNote?: { disabledReason?: string; onOpen: () => void }): Promise<Harness> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<BrowserNavBar url="http://localhost:3001/company" clipNote={clipNote} />);
  });
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function clipButton(host: HTMLElement): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>('button[aria-label="剪藏到笔记"]');
}

async function run(): Promise<void> {
  // 1) 网页就绪：工具栏里出现剪藏图标，图标是图标集里的 note-bookmark，点击进入剪藏流程。
  {
    let opened = 0;
    const view = await renderNavBar({ onOpen: () => { opened += 1; } });
    const button = clipButton(view.host);
    assert.ok(button, "右栏工具栏必须有剪藏到笔记按钮");
    assert.equal(button.disabled, false, "有可剪藏网页时按钮应可用");
    assert.equal(button.title, "剪藏到笔记");
    assert.equal(button.querySelector("svg")?.getAttribute("data-icon"), "note-bookmark", "按钮要用笔记类图标，不能是纯文字");
    assert.equal(button.textContent, "", "图标按钮不写文字，避免再占一行挡住网页");
    await act(async () => { button.click(); });
    assert.equal(opened, 1, "点击要打开剪藏对话框");
    view.unmount();
  }

  // 2) 没有可剪藏的网页：同一位置保留按钮但禁用，title 说明原因（不静默消失）。
  {
    let opened = 0;
    const reason = "请先打开网页，再剪藏到笔记";
    const view = await renderNavBar({ disabledReason: reason, onOpen: () => { opened += 1; } });
    const button = clipButton(view.host);
    assert.ok(button, "禁用态也要占位，让用户知道这里有剪藏");
    assert.equal(button.disabled, true);
    assert.equal(button.title, reason);
    assert.equal(button.getAttribute("aria-description"), reason);
    button.click();
    assert.equal(opened, 0, "禁用时点击不能打开对话框");
    view.unmount();
  }

  // 3) HTML 产物预览复用同一工具栏但不传剪藏：不应凭空出现按钮。
  {
    const view = await renderNavBar(undefined);
    assert.equal(clipButton(view.host), null);
    view.unmount();
  }

  console.log("BrowserNavBar clip entry tests passed");
}

void run();
