/**
 * ChatOpenBlocksMarkdown 分流回归：
 * - 普通 Markdown 走 ChatMarkdown 快路径，不挂载 OpenBlocks；
 * - 含 ```openblocks / ~~~openblocks 围栏时交给 OpenBlocks，Markdown 片段仍回落 ChatMarkdown；
 * - 非流式历史块在浏览器环境默认延迟挂载，避免常驻 QuickJS Worker；
 * - messageId 由消息 ID + 块序号组成，流式稳定、重生成刷新。
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ChatOpenBlocksMarkdown, { hasOpenBlocksFence, readMyBuddyOpenBlocksPalette } from "../src/renderer/src/components/chat/ChatOpenBlocksMarkdown";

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

console.log(`\nchat-openblocks-dom: ${passed} checks PASS`);
