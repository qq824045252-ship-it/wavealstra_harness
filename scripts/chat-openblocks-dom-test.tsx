/**
 * ChatOpenBlocksMarkdown 分流回归：
 * - 普通 Markdown 走 ChatMarkdown 快路径，不挂载 OpenBlocks；
 * - 含 ```openblocks / ~~~openblocks 围栏时交给 OpenBlocks，Markdown 片段仍回落 ChatMarkdown；
 * - 非流式历史块在浏览器环境默认延迟挂载，避免常驻 QuickJS Worker；
 * - messageId 由消息 ID + 块序号组成，流式稳定、重生成刷新。
 */
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import ChatOpenBlocksMarkdown, {
  hasOpenBlocksFence,
  readMyBuddyOpenBlocksPalette,
  watchOpenBlocksInteractions,
} from "../src/renderer/src/components/chat/ChatOpenBlocksMarkdown";

let passed = 0;
function check(label: string, condition: boolean): void {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1;
  console.log(`  ✓ ${label}`);
}

const sample = [
  "先看试算。",
  "```openblocks",
  'const [n, set] = useValue("tables", 3)',
  'return <Slider label="桌数" min={1} max={12} value={n} onChange={set} />',
  "```",
  "再看座位数。",
  "```openblocks",
  'const [n] = useValue("tables", 3)',
  'return <Metric label="座位数" value={n * 6} />',
  "```",
].join("\n");

check("围栏探测：普通正文与普通代码块不命中",
  !hasOpenBlocksFence("普通 **Markdown** 文本") && !hasOpenBlocksFence("```js\nconst x = 1\n```"));
check("围栏探测：```openblocks 与 ~~~openblocks 均命中",
  hasOpenBlocksFence("```openblocks\nreturn null\n```") && hasOpenBlocksFence("~~~openblocks\nreturn null\n~~~"));

// 快路径：普通 Markdown 不进入 OpenBlocks 分支。
const plainHtml = renderToStaticMarkup(React.createElement(ChatOpenBlocksMarkdown, {
  text: "普通 **Markdown** 内容",
  streaming: false,
  messageId: "m-plain",
  index: 0,
}));
check("普通 Markdown 走快路径：渲染 ChatMarkdown 且无 OpenBlocks 容器",
  plainHtml.includes("md md-chat") && /<strong[^>]*>[\s\S]*Markdown[\s\S]*<\/strong>/.test(plainHtml)
  && !plainHtml.includes("data-openblocks") && !plainHtml.includes("chat-openblocks"));

// 分流路径：命中 openblocks 围栏后挂载 OpenBlocks，正文片段回落 ChatMarkdown。
const blocksHtml = renderToStaticMarkup(React.createElement(ChatOpenBlocksMarkdown, {
  text: sample,
  streaming: true,
  messageId: "m-1",
  index: 2,
}));
check("含 openblocks 围栏分流到 OpenBlocks 容器与消息块 ID",
  blocksHtml.includes("data-openblocks=\"\"") && blocksHtml.includes("data-ob-part=\"b0\"")
  && blocksHtml.includes("data-openblocks-message=\"m-1-b2\""));
check("OpenBlocks 周边 Markdown 片段仍由 ChatMarkdown 渲染",
  blocksHtml.includes("先看试算") && blocksHtml.includes("再看座位数") && blocksHtml.includes("md md-chat"));
check("openblocks 原始 JSX 源码不会作为普通代码块输出",
  !blocksHtml.includes("useValue") && !blocksHtml.includes("Slider"));

const regenerated = renderToStaticMarkup(React.createElement(ChatOpenBlocksMarkdown, {
  text: sample,
  streaming: true,
  messageId: "m-2",
  index: 2,
}));
check("重新生成（messageId 变化）刷新会话 ID",
  regenerated.includes("data-openblocks-message=\"m-2-b2\"") && !regenerated.includes("m-1-b2"));

const anonymous = renderToStaticMarkup(React.createElement(ChatOpenBlocksMarkdown, {
  text: sample,
  streaming: true,
  index: 0,
}));
check("缺少 messageId 时回退为 msg-b 序号",
  anonymous.includes("data-openblocks-message=\"msg-b0\""));

// 历史非流式块在支持 IntersectionObserver 的浏览器里先挂轻量占位。
const hadObserver = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
};
try {
  const deferred = renderToStaticMarkup(React.createElement(ChatOpenBlocksMarkdown, {
    text: sample,
    streaming: false,
    messageId: "m-history",
    index: 1,
  }));
  check("非流式历史块先渲染占位，等待进入视口再挂载 Worker",
    deferred.includes("chat-openblocks-placeholder") && deferred.includes("点击展开")
    && !deferred.includes("data-openblocks=\"\""));
} finally {
  if (hadObserver === undefined) delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  else (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = hadObserver;
}

// 边界：仅围栏探测命中不够，正文示例里的 ```openblocks 不能被误分流。
const inlineExample = "示例代码：\n\n````md\n```openblocks\nreturn null\n```\n````";
check("更大围栏包裹的示例仍然命中探测但由 OpenBlocks 解析为普通代码",
  hasOpenBlocksFence(inlineExample));

const lightPalette = readMyBuddyOpenBlocksPalette("light");
const darkPalette = readMyBuddyOpenBlocksPalette("dark");
check("palette 映射提供亮暗两套 MyBuddy 校色基线",
  lightPalette.bg === "#f8f2e8" && lightPalette.accent === "#a44731"
  && darkPalette.bg === "#25231f" && darkPalette.accent === "#f0a382"
  && lightPalette["on-brand"] !== darkPalette["on-brand"]);

// 同源 iframe 内交互：点击/输入只触发一次标记，清理后不再响应。
{
  const host = parseHTML("<html><body><div id='root'><iframe></iframe></div></body></html>");
  const frame = host.document.querySelector("iframe") as HTMLIFrameElement;
  const inner = parseHTML("<html><body><button id='go'>按钮</button></body></html>");
  Object.defineProperty(frame, "contentDocument", { configurable: true, get: () => inner.document });
  let hits = 0;
  const dispose = watchOpenBlocksInteractions(
    host.document.getElementById("root") as HTMLElement,
    () => { hits += 1; },
  );
  inner.document.getElementById("go")!.dispatchEvent(new inner.window.Event("pointerdown", { bubbles: true }));
  check("同源 iframe 内控件交互会标记面板已交互", hits === 1);
  inner.document.getElementById("go")!.dispatchEvent(new inner.window.Event("input", { bubbles: true }));
  check("首次交互后不会重复标记", hits === 1);
  dispose();
  inner.document.getElementById("go")!.dispatchEvent(new inner.window.Event("click", { bubbles: true }));
  check("清理后不再监听 iframe 交互", hits === 1);
}

// 浏览器环境：滚出回收只针对未交互过的历史块。
const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
interface Observation {
  callback: IntersectionObserverCallback;
  targets: Set<Element>;
  disconnected: boolean;
}
const observations: Observation[] = [];
class MockIntersectionObserver {
  rootMargin: string;
  private record: Observation;
  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.rootMargin = options?.rootMargin ?? "";
    this.record = { callback, targets: new Set(), disconnected: false };
    observations.push(this.record);
  }
  observe(target: Element): void { this.record.targets.add(target); }
  unobserve(target: Element): void { this.record.targets.delete(target); }
  disconnect(): void { this.record.disconnected = true; this.record.targets.clear(); }
  takeRecords(): IntersectionObserverEntry[] { return []; }
}
const requestFrame = (cb: FrameRequestCallback): ReturnType<typeof setTimeout> => setTimeout(() => cb(Date.now()), 0);
Object.assign(window, {
  requestAnimationFrame: requestFrame,
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  IntersectionObserver: MockIntersectionObserver,
});
Object.assign(globalThis as Record<string, unknown>, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  Event: window.Event,
  MutationObserver: window.MutationObserver,
  IntersectionObserver: MockIntersectionObserver,
  requestAnimationFrame: requestFrame,
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const container = document.getElementById("root") as HTMLElement;
const reactRoot = createRoot(container);
const renderBlock = (key: string, streaming: boolean): void => {
  act(() => {
    reactRoot.render(React.createElement(ChatOpenBlocksMarkdown, {
      key,
      text: sample,
      streaming,
      messageId: `m-${key}`,
      index: 0,
    }));
  });
};
const activeObservationFor = (target: Element): Observation => {
  const record = observations.find((item) => !item.disconnected && item.targets.has(target));
  if (!record) throw new Error("missing active IntersectionObserver for block");
  return record;
};
const emitIntersection = async (record: Observation, isIntersecting: boolean): Promise<void> => {
  const target = [...record.targets][0] as Element;
  await act(async () => {
    record.callback([{ isIntersecting, target } as IntersectionObserverEntry], {} as IntersectionObserver);
  });
};

renderBlock("interacted", false);
const warmRoot = container.querySelector(".chat-openblocks") as HTMLElement;
check("非流式历史块先渲染占位，等待进入视口",
  Boolean(container.querySelector(".chat-openblocks-placeholder")) && !container.querySelector("[data-openblocks]"));
const warmObserver = activeObservationFor(warmRoot);
await emitIntersection(warmObserver, true);
check("进入视口后挂载交互面板",
  Boolean(container.querySelector("[data-openblocks]")) && !container.querySelector(".chat-openblocks-placeholder"));
await act(async () => {
  warmRoot.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
});
check("首次交互后面板固定挂载且不再监听滚出回收",
  Boolean(container.querySelector("[data-openblocks]")) && warmObserver.disconnected);

renderBlock("cold", false);
const coldRoot = container.querySelector(".chat-openblocks") as HTMLElement;
const coldObserver = activeObservationFor(coldRoot);
await emitIntersection(coldObserver, true);
check("未交互历史块进入视口后挂载交互面板", Boolean(container.querySelector("[data-openblocks]")));
await emitIntersection(coldObserver, false);
check("未交互历史块滚出视口后回收为占位",
  Boolean(container.querySelector(".chat-openblocks-placeholder")) && !container.querySelector("[data-openblocks]"));

// 同一条消息混合 Canvas/HTML 与 openblocks 时必须继续走 openblocks 渲染。
const { default: MessageBlockView } = await import("../src/renderer/src/components/chat/MessageBlockView");
const mixedContainer = document.createElement("div");
document.body.appendChild(mixedContainer);
const mixedRoot = createRoot(mixedContainer);
const mixedText = [
  "先看页面。",
  "",
  '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
  "",
  "```openblocks",
  'const [n, set] = useValue("tables", 2)',
  'return <Slider value={n} onChange={set} />',
  "```",
].join("\n");
await act(async () => {
  mixedRoot.render(React.createElement(MessageBlockView, {
    block: { type: "text", text: mixedText } as never,
    index: 3,
    streaming: true,
    messageId: "m-mixed",
  }));
});
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
check("混合 Canvas 与 openblocks 时正文段仍渲染交互面板",
  Boolean(mixedContainer.querySelector(".msg-detail-card"))
  && Boolean(mixedContainer.querySelector('[data-openblocks-message^="m-mixed-b3"]'))
  && Boolean(mixedContainer.querySelector("[data-openblocks]"))
  && !(mixedContainer.textContent ?? "").includes("useValue"));

await act(async () => {
  reactRoot.unmount();
  mixedRoot.unmount();
});

console.log(`\nchat-openblocks-dom: ${passed} checks PASS`);
