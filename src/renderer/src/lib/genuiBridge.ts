/**
 * 极简双向 GenUI 桥：给对话里的 HTML 预览 iframe 与宿主之间传三类消息。
 *
 * - 宿主 → 沙箱：`host:init` / `host:theme_change`（下发 CSS 变量，跟随亮/暗主题）
 * - 沙箱 → 宿主：`ui:ready` / `ui:resize` / `ui:send_prompt`（高度上报、按钮回传指令）
 *
 * iframe 是 `sandbox="allow-scripts"`（不透明 origin），所以 postMessage 必须用
 * `targetOrigin: "*"`；真实性靠每次挂载新生成的 nonce + `event.source` 双重校验。
 */
export const GENUI_BRIDGE_VERSION = 1 as const;
export const GENUI_MIN_HEIGHT = 80;
export const GENUI_MAX_HEIGHT = 1200;
export const GENUI_MAX_PROMPT_LENGTH = 1000;
export const GENUI_PROMPT_COOLDOWN_MS = 2000;
/** 聊天内联 HTML 预览的首帧高度收敛区间。 */
export const GENUI_INLINE_MIN_HEIGHT = 120;
export const GENUI_INLINE_MAX_HEIGHT = 720;
/** 内容真实高度超过上限时，落定到该高度并允许 iframe 内部滚动。 */
export const GENUI_OVERFLOW_HEIGHT = 560;

export type GenuiThemeMode = "dark" | "light";

export interface GenuiThemeVars {
  mode: GenuiThemeMode;
  vars: Record<string, string>;
}

export type GenuiHostMessage =
  | {
      channel: "mybuddy:genui";
      version: typeof GENUI_BRIDGE_VERSION;
      nonce: string;
      type: "host:init";
      theme: GenuiThemeVars;
    }
  | {
      channel: "mybuddy:genui";
      version: typeof GENUI_BRIDGE_VERSION;
      nonce: string;
      type: "host:theme_change";
      theme: GenuiThemeVars;
    };

export type GenuiFrameMessage =
  | {
      channel: "mybuddy:genui";
      version: typeof GENUI_BRIDGE_VERSION;
      nonce: string;
      type: "ui:ready";
    }
  | {
      channel: "mybuddy:genui";
      version: typeof GENUI_BRIDGE_VERSION;
      nonce: string;
      type: "ui:resize";
      height: number;
      /** 沙箱内用户交互主动调用 requestResize() 时为 true；自动 ResizeObserver 上报不带。 */
      explicit?: boolean;
    }
  | {
      channel: "mybuddy:genui";
      version: typeof GENUI_BRIDGE_VERSION;
      nonce: string;
      type: "ui:send_prompt";
      text: string;
    };

export function createGenuiNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `genui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function clampGenuiHeight(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.max(GENUI_MIN_HEIGHT, Math.min(GENUI_MAX_HEIGHT, Math.ceil(raw)));
}

export function readHostGenuiTheme(): GenuiThemeVars {
  const root = document.documentElement;
  const datasetTheme = root.dataset.theme;
  const classLight = root.classList.contains("light") || root.classList.contains("theme-light");
  const mode: GenuiThemeMode = datasetTheme === "light" || classLight ? "light" : "dark";
  const cs = getComputedStyle(root);
  // 宿主真实变量名（见 styles/global.css）：先取应用自己的主题，取不到再退到写死的基线。
  const pick = (...names: string[]): string => {
    for (const name of names) {
      const value = cs.getPropertyValue(name).trim();
      if (value) return value;
    }
    return names[names.length - 1] ?? "";
  };

  if (mode === "light") {
    return {
      mode,
      vars: {
        "--mb-bg": pick("--bg", "--surface-main", "#f7f3ee"),
        "--mb-surface": pick("--bg-elevated", "--surface-elevated", "#fffcfa"),
        "--mb-elevated": pick("--bg-secondary", "#f1ebe3"),
        "--mb-border": pick("--border-subtle", "rgba(38, 31, 25, 0.12)"),
        "--mb-fg": pick("--fg", "#261f19"),
        "--mb-fg-secondary": pick("--fg-secondary", "#635549"),
        "--mb-accent": pick("--accent", "#c96b47"),
        "--mb-accent-fg": pick("--accent-button-fg", "--primary-fg", "#ffffff"),
        "--mb-good": pick("--success", "#21714f"),
        "--mb-warn": pick("--warning", "#875417"),
        "--mb-bad": pick("--danger", "#a63444"),
      },
    };
  }

  return {
    mode,
    vars: {
      "--mb-bg": pick("--bg", "--surface-main", "#221e1a"),
      "--mb-surface": pick("--bg-elevated", "--surface-elevated", "#2b2520"),
      "--mb-elevated": pick("--bg-secondary", "#362e28"),
      "--mb-border": pick("--border-subtle", "rgba(239, 232, 225, 0.1)"),
      "--mb-fg": pick("--fg", "#efe8e1"),
      "--mb-fg-secondary": pick("--fg-secondary", "#b9aca0"),
      "--mb-accent": pick("--accent", "#eea280"),
      "--mb-accent-fg": pick("--accent-button-fg", "--primary-fg", "#261c16"),
      "--mb-good": pick("--success", "#8bd5ae"),
      "--mb-warn": pick("--warning", "#f2ca85"),
      "--mb-bad": pick("--danger", "#f6a3ad"),
    },
  };
}

export function postGenuiMessage(frame: HTMLIFrameElement | null, msg: GenuiHostMessage): void {
  const win = frame?.contentWindow;
  if (!win) return;
  // iframe 是 sandbox="allow-scripts"（不透明 origin），targetOrigin 只能是 "*"；
  // 真实性由每次挂载的 nonce + event.source 校验保证。
  win.postMessage(msg, "*");
}

export function parseGenuiFrameMessage(
  event: MessageEvent,
  frame: HTMLIFrameElement | null,
  expectedNonce: string,
): GenuiFrameMessage | null {
  if (!frame || event.source !== frame.contentWindow) return null;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== "object") return null;
  if (data.channel !== "mybuddy:genui" || data.version !== GENUI_BRIDGE_VERSION) return null;
  if (data.nonce !== expectedNonce) return null;

  if (data.type === "ui:ready") {
    return { channel: "mybuddy:genui", version: GENUI_BRIDGE_VERSION, nonce: expectedNonce, type: "ui:ready" };
  }
  if (data.type === "ui:resize" && typeof data.height === "number") {
    const height = clampGenuiHeight(data.height);
    if (height === null) return null;
    return {
      channel: "mybuddy:genui",
      version: GENUI_BRIDGE_VERSION,
      nonce: expectedNonce,
      type: "ui:resize",
      height,
      explicit: data.explicit === true,
    };
  }
  if (data.type === "ui:send_prompt" && typeof data.text === "string") {
    const text = data.text.trim().slice(0, GENUI_MAX_PROMPT_LENGTH);
    if (!text) return null;
    return { channel: "mybuddy:genui", version: GENUI_BRIDGE_VERSION, nonce: expectedNonce, type: "ui:send_prompt", text };
  }
  return null;
}

/**
 * 注入 iframe 文档的桥脚本（无外部依赖、可安全内联）。
 */
export function buildGenuiBridgeScript(nonce: string, initialTheme: GenuiThemeVars): string {
  const safeNonce = JSON.stringify(nonce);
  const safeTheme = JSON.stringify(initialTheme).replace(/</g, "\\u003c");
  return `<script>
(function () {
  var CHANNEL = "mybuddy:genui";
  var VERSION = ${GENUI_BRIDGE_VERSION};
  var NONCE = ${safeNonce};

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    var root = document.documentElement;
    root.setAttribute("data-mb-theme", theme.mode === "light" ? "light" : "dark");
    root.style.colorScheme = theme.mode === "light" ? "light" : "dark";
    var vars = theme.vars || {};
    var keys = Object.keys(vars);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (/^--mb-[a-z0-9-]+$/i.test(k) && typeof vars[k] === "string") {
        root.style.setProperty(k, vars[k]);
      }
    }
  }

  function post(payload) {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage(Object.assign({ channel: CHANNEL, version: VERSION, nonce: NONCE }, payload), "*");
  }

  var lastHeight = 0;
  var rafId = 0;
  var pendingExplicit = false;
  function reportHeight(explicit) {
    if (explicit === true) pendingExplicit = true;
    if (rafId) return;
    rafId = window.requestAnimationFrame(function () {
      rafId = 0;
      var isExplicit = pendingExplicit;
      pendingExplicit = false;
      var body = document.body;
      var html = document.documentElement;
      if (!body || !html) return;
      // 根元素的 scrollHeight 至少等于 iframe 视口高度，会让内容变矮后无法回落；只量 body 内容高度。
      var h = Math.max(body.scrollHeight, body.offsetHeight, Math.ceil(body.getBoundingClientRect().height));
      if (h > 0 && (isExplicit || Math.abs(h - lastHeight) >= 2)) {
        lastHeight = h;
        post(isExplicit ? { type: "ui:resize", height: h, explicit: true } : { type: "ui:resize", height: h });
      }
    });
  }

  applyTheme(${safeTheme});

  window.mybuddy = {
    sendPrompt: function (text) {
      if (typeof text !== "string") return;
      var trimmed = text.trim();
      if (!trimmed) return;
      post({ type: "ui:send_prompt", text: trimmed.slice(0, ${GENUI_MAX_PROMPT_LENGTH}) });
    },
    requestResize: function () { reportHeight(true); }
  };

  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent) return;
    var d = ev.data;
    if (!d || d.channel !== CHANNEL || d.version !== VERSION || d.nonce !== NONCE) return;
    if (d.type === "host:init" || d.type === "host:theme_change") {
      applyTheme(d.theme);
      reportHeight();
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    var ro = new ResizeObserver(reportHeight);
    if (document.documentElement) ro.observe(document.documentElement);
    window.addEventListener("DOMContentLoaded", function () {
      if (document.body) ro.observe(document.body);
      reportHeight();
    });
  }
  window.addEventListener("load", function () {
    reportHeight();
    post({ type: "ui:ready" });
  });
})();
</script>`;
}

/**
 * 低优先级基础主题样式：不覆盖卡片内部显式样式，只兜底根画布与默认文字，
 * 避免模型漏写 body 背景时在暗色模式下露出纯白 iframe 画布。
 */
export const GENUI_BASE_STYLE = `<style>
@layer mybuddy-base {
  :root { color-scheme: light dark; }
  html, body { background-color: var(--mb-bg); color: var(--mb-fg); }
}
</style>`;

/**
 * 把基础主题样式与桥脚本注入 HTML 文档。
 * 基础样式放在 `<head>` 最前（配合 @layer 降低优先级）；桥脚本放在 `</head>` 前，
 * 其次 `</body>` 前，最后置顶。
 */
export function injectGenuiBridge(html: string, nonce: string, initialTheme: GenuiThemeVars): string {
  const script = buildGenuiBridgeScript(nonce, initialTheme);
  if (/<\/head>/i.test(html)) {
    const withStyle = /<head\b[^>]*>/i.test(html)
      ? html.replace(/<head\b[^>]*>/i, (head) => `${head}\n${GENUI_BASE_STYLE}`)
      : html.replace(/<\/head>/i, `${GENUI_BASE_STYLE}\n</head>`);
    return withStyle.replace(/<\/head>/i, `${script}\n</head>`);
  }
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${GENUI_BASE_STYLE}\n${script}\n</body>`);
  }
  return `${GENUI_BASE_STYLE}\n${script}\n${html}`;
}
