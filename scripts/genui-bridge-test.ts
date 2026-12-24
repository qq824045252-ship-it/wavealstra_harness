/**
 * GenUI 双向桥：nonce/来源校验、高度限幅、指令长度与注入位置。
 *
 * 沙箱 iframe 用 `targetOrigin: "*"`，所以这里守住三件事：只认本帧 + 本 nonce、
 * 高度必须落在限幅内、传给对话的指令不得超长。
 */
import { GENUI_BRIDGE_VERSION, GENUI_MAX_HEIGHT, GENUI_MAX_PROMPT_LENGTH, GENUI_MIN_HEIGHT,
  buildGenuiBridgeScript, clampGenuiHeight, createGenuiNonce, injectGenuiBridge,
  parseGenuiFrameMessage, readHostGenuiTheme, type GenuiThemeVars } from "../src/renderer/src/lib/genuiBridge";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const theme: GenuiThemeVars = { mode: "dark", vars: { "--mb-bg": "#221e1a", "--mb-accent": "#eea280" } };
const nonce = "nonce-under-test";

// 用普通对象替身模拟 iframe.contentWindow 与 event.source：桥只做身份比较，不需要真实 DOM。
const frameWindow = {};
const frame = { contentWindow: frameWindow } as unknown as HTMLIFrameElement;
const event = (data: unknown, source: unknown = frameWindow): MessageEvent =>
  ({ data, source }) as unknown as MessageEvent;

const base = { channel: "mybuddy:genui", version: GENUI_BRIDGE_VERSION, nonce };

check("不认识的消息形状返回 null", parseGenuiFrameMessage(event({ hello: "world" }), frame, nonce) === null);
check("来源不是本帧的消息被拒", parseGenuiFrameMessage(event({ ...base, type: "ui:ready" }, {}), frame, nonce) === null);
check("nonce 对不上的消息被拒", parseGenuiFrameMessage(event({ ...base, nonce: "other", type: "ui:ready" }), frame, nonce) === null);
check("旧版本协议被拒", parseGenuiFrameMessage(event({ ...base, version: 0, type: "ui:ready" }), frame, nonce) === null);
check("ui:ready 通过", parseGenuiFrameMessage(event({ ...base, type: "ui:ready" }), frame, nonce)?.type === "ui:ready");

check("高度按限幅收敛", (() => {
  const low = parseGenuiFrameMessage(event({ ...base, type: "ui:resize", height: 10 }), frame, nonce);
  return low?.type === "ui:resize" && low.height === GENUI_MIN_HEIGHT;
})());
check("超高的上报被压到上限", (() => {
  const high = parseGenuiFrameMessage(event({ ...base, type: "ui:resize", height: 9000 }), frame, nonce);
  return high?.type === "ui:resize" && high.height === GENUI_MAX_HEIGHT;
})());
check("NaN / 负数高度被丢弃", clampGenuiHeight(Number.NaN) === null && clampGenuiHeight(-1) === null);
check("ui:resize 不带 explicit 时透传为 false", (() => {
  const msg = parseGenuiFrameMessage(event({ ...base, type: "ui:resize", height: 320 }), frame, nonce);
  return msg?.type === "ui:resize" && msg.explicit === false;
})());
check("ui:resize 带 explicit: true 时透传为 true", (() => {
  const msg = parseGenuiFrameMessage(event({ ...base, type: "ui:resize", height: 320, explicit: true }), frame, nonce);
  return msg?.type === "ui:resize" && msg.explicit === true;
})());
check("ui:resize 的 explicit 仅接受严格 true", (() => {
  const msg = parseGenuiFrameMessage(event({ ...base, type: "ui:resize", height: 320, explicit: "yes" }), frame, nonce);
  return msg?.type === "ui:resize" && msg.explicit === false;
})());

check("空指令不发给对话", parseGenuiFrameMessage(event({ ...base, type: "ui:send_prompt", text: "   " }), frame, nonce) === null);
check("超长指令被截到上限", (() => {
  const sent = parseGenuiFrameMessage(event({ ...base, type: "ui:send_prompt", text: "查".repeat(2000) }), frame, nonce);
  return sent?.type === "ui:send_prompt" && sent.text.length === GENUI_MAX_PROMPT_LENGTH;
})());
check("指令两端空白被去掉", (() => {
  const sent = parseGenuiFrameMessage(event({ ...base, type: "ui:send_prompt", text: "  明天的安排  " }), frame, nonce);
  return sent?.type === "ui:send_prompt" && sent.text === "明天的安排";
})());

check("每次挂载的 nonce 都不同", createGenuiNonce() !== createGenuiNonce());

const script = buildGenuiBridgeScript(nonce, theme);
check("桥脚本带本帧 nonce", script.includes(JSON.stringify(nonce)));
check("桥脚本只接受 --mb- 前缀的变量名", script.includes("/^--mb-[a-z0-9-]+$/i"));
check("桥脚本暴露 sendPrompt", script.includes("window.mybuddy"));
check("桥脚本的 requestResize 主动上报带 explicit: true", /requestResize:\s*function \(\) \{ reportHeight\(true\); \}/.test(script)
  && script.includes("explicit: true"));
check("桥脚本只量 body 内容高度，不用 html.scrollHeight 被视口高度卡住", !script.includes("html.scrollHeight")
  && script.includes("body.scrollHeight") && script.includes("body.offsetHeight"));
check("主题里的 < 被转义，不会截断脚本", !buildGenuiBridgeScript(nonce,
  { mode: "light", vars: { "--mb-fg": "</script><script>alert(1)</script>" } }).includes("</script><script>alert"));
check("正文用 host:init 下发主题", script.includes("host:init") && script.includes("host:theme_change"));

const document = "<!DOCTYPE html>\n<html><head><title>t</title></head><body><p>x</p></body></html>";
check("脚本注入到 </head> 前", (() => {
  const injected = injectGenuiBridge(document, nonce, theme);
  return injected.indexOf("mybuddy:genui") < injected.indexOf("</head>") && injected.includes("<p>x</p>");
})());
check("没有 head 时注入到 </body> 前", injectGenuiBridge("<html><body><p>x</p></body></html>", nonce, theme)
  .indexOf("mybuddy:genui") < injectGenuiBridge("<html><body><p>x</p></body></html>", nonce, theme).indexOf("</body>"));
check("裸片段也能注入", injectGenuiBridge("<p>x</p>", nonce, theme).includes("<p>x</p>")
  && injectGenuiBridge("<p>x</p>", nonce, theme).startsWith("<style>"));

const injected = injectGenuiBridge(document, nonce, theme);
check("基础主题样式放在 <head> 最前并兜底 html/body 画布",
  injected.includes("@layer mybuddy-base")
  && injected.includes(":root { color-scheme: light dark; }")
  && injected.includes("html, body { background-color: var(--mb-bg); color: var(--mb-fg); }")
  && injected.indexOf("@layer mybuddy-base") > injected.indexOf("<head>")
  && injected.indexOf("@layer mybuddy-base") < injected.indexOf("<title>")
  && injected.indexOf("@layer mybuddy-base") < injected.indexOf("mybuddy:genui"));

const lightTheme: GenuiThemeVars = {
  mode: "light",
  vars: {
    "--mb-bg": "#f8f2e8", "--mb-surface": "#faf5ec", "--mb-elevated": "#f0e9df",
    "--mb-border": "#e7ddcf", "--mb-fg": "#2b2622", "--mb-fg-secondary": "#5c5147",
    "--mb-accent": "#a44731", "--mb-accent-fg": "#faf5ec",
    "--mb-good": "#21714f", "--mb-warn": "#875417", "--mb-bad": "#a63444",
  },
};
const darkTheme: GenuiThemeVars = {
  mode: "dark",
  vars: {
    "--mb-bg": "#25231f", "--mb-surface": "#322d26", "--mb-elevated": "#302b24",
    "--mb-border": "#3b342b", "--mb-fg": "#f0e9dd", "--mb-fg-secondary": "#c9bdaf",
    "--mb-accent": "#f0a382", "--mb-accent-fg": "#2e1c14",
    "--mb-good": "#8bd5ae", "--mb-warn": "#f2ca85", "--mb-bad": "#f6a3ad",
  },
};

function runBridgeScript(initialTheme: GenuiThemeVars) {
  const styleVars: Record<string, string> = {};
  const style = {
    colorScheme: "",
    setProperty(name: string, value: string) { styleVars[name] = value; },
    removeProperty(name: string) { delete styleVars[name]; },
  };
  const attrs: Record<string, string> = {};
  const root = {
    style,
    setAttribute(name: string, value: string) { attrs[name] = value; },
  };
  const listeners: Record<string, Array<(event: unknown) => void>> = {};
  const parent = { postMessage: () => undefined };
  const win: Record<string, unknown> = {
    parent,
    requestAnimationFrame: () => 1,
    addEventListener(type: string, fn: (event: unknown) => void) {
      (listeners[type] ??= []).push(fn);
    },
  };
  const doc = { documentElement: root, body: null };
  const script = buildGenuiBridgeScript(nonce, initialTheme)
    .replace(/^<script>\s*/, "").replace(/<\/script>\s*$/, "");
  new Function("window", "document", script)(win, doc);
  return { style, styleVars, attrs, listeners, parent, win };
}

const hostValuesLight: Record<string, string> = {
  "--bg": "#f8f2e8", "--bg-elevated": "#faf5ec", "--bg-secondary": "#f0e9df",
  "--border-subtle": "#e7ddcf", "--fg": "#2b2622", "--fg-secondary": "#5c5147",
  "--accent": "#a44731", "--accent-button-fg": "#faf5ec",
  "--success": "#21714f", "--warning": "#875417", "--danger": "#a63444",
};
const hostValuesDark: Record<string, string> = {
  "--bg": "#25231f", "--bg-elevated": "#322d26", "--bg-secondary": "#302b24",
  "--border-subtle": "#3b342b", "--fg": "#f0e9dd", "--fg-secondary": "#c9bdaf",
  "--accent": "#f0a382", "--accent-button-fg": "#2e1c14",
  "--success": "#8bd5ae", "--warning": "#f2ca85", "--danger": "#f6a3ad",
};
const previousDocument = (globalThis as { document?: unknown }).document;
const previousGetComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
try {
  const makeHost = (themeMode: "light" | "dark", values: Record<string, string>) => {
    (globalThis as Record<string, unknown>).document = {
      documentElement: {
        dataset: { theme: themeMode },
        classList: { contains: () => false },
      },
    };
    (globalThis as Record<string, unknown>).getComputedStyle = () => ({
      getPropertyValue: (name: string) => values[name] ?? "",
    });
  };
  makeHost("light", hostValuesLight);
  const hostLight = readHostGenuiTheme();
  makeHost("dark", hostValuesDark);
  const hostDark = readHostGenuiTheme();
  check("readHostGenuiTheme 从宿主读取亮/暗状态色变量",
    hostLight.mode === "light" && hostDark.mode === "dark"
    && hostLight.vars["--mb-good"] === "#21714f" && hostLight.vars["--mb-warn"] === "#875417"
    && hostLight.vars["--mb-bad"] === "#a63444"
    && hostDark.vars["--mb-good"] === "#8bd5ae" && hostDark.vars["--mb-warn"] === "#f2ca85"
    && hostDark.vars["--mb-bad"] === "#f6a3ad");
  makeHost("light", {});
  const fallbackLight = readHostGenuiTheme();
  makeHost("dark", {});
  const fallbackDark = readHostGenuiTheme();
  check("状态色变量缺失时提供亮/暗兜底并保持全套 --mb-* 变量",
    fallbackLight.vars["--mb-good"] === "#21714f" && fallbackDark.vars["--mb-good"] === "#8bd5ae"
    && Object.keys(lightTheme.vars).every((key) => key in fallbackLight.vars && key in fallbackDark.vars));
} finally {
  if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = previousDocument;
  if (previousGetComputedStyle === undefined) delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
  else (globalThis as { getComputedStyle?: unknown }).getComputedStyle = previousGetComputedStyle;
}

const darkBridge = runBridgeScript(darkTheme);
check("注入脚本初始应用 dark：color-scheme / data-mb-theme / --mb-* 变量",
  darkBridge.style.colorScheme === "dark"
  && darkBridge.attrs["data-mb-theme"] === "dark"
  && darkBridge.styleVars["--mb-bg"] === "#25231f"
  && darkBridge.styleVars["--mb-good"] === "#8bd5ae"
  && darkBridge.styleVars["--mb-bad"] === "#f6a3ad");
const lightBridge = runBridgeScript(lightTheme);
check("注入脚本初始应用 light：color-scheme / data-mb-theme / --mb-* 变量",
  lightBridge.style.colorScheme === "light"
  && lightBridge.attrs["data-mb-theme"] === "light"
  && lightBridge.styleVars["--mb-bg"] === "#f8f2e8"
  && lightBridge.styleVars["--mb-good"] === "#21714f"
  && lightBridge.styleVars["--mb-bad"] === "#a63444");

const themeChangeEvent = {
  source: darkBridge.parent,
  data: {
    channel: "mybuddy:genui",
    version: GENUI_BRIDGE_VERSION,
    nonce,
    type: "host:theme_change",
    theme: lightTheme,
  },
};
for (const listener of darkBridge.listeners.message ?? []) listener(themeChangeEvent);
check("收到 host:theme_change 后实时切换 light 主题与变量",
  darkBridge.style.colorScheme === "light"
  && darkBridge.attrs["data-mb-theme"] === "light"
  && darkBridge.styleVars["--mb-bg"] === "#f8f2e8"
  && darkBridge.styleVars["--mb-fg"] === "#2b2622"
  && darkBridge.styleVars["--mb-good"] === "#21714f"
  && darkBridge.styleVars["--mb-bad"] === "#a63444");

console.log(`\ngenui-bridge: ${passed} checks PASS`);
