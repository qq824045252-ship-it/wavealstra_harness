import { memo, useEffect, useMemo, useRef, useState } from "react";
import { OpenBlocks, type OpenBlocksProps } from "openblocks-ui/react";
import { useAppStore } from "@/store/appStore";
import { SYSTEM_DARK_MEDIA } from "@/lib/theme";
import ChatMarkdown, { type ChatMarkdownProps } from "./ChatMarkdown";
import "./ChatOpenBlocksMarkdown.css";

type OpenBlocksTheme = "light" | "dark";
type OpenBlocksPalette = NonNullable<OpenBlocksProps["palette"]>;

/** 与 openblocks-ui 的顶层围栏一致：三个及以上反引号/波浪线，可跟空白，再跟 openblocks。 */
const OPENBLOCKS_FENCE_HINT = /(?:`{3,}|~{3,})[ \t]*openblocks\b/;

export function hasOpenBlocksFence(text: string): boolean {
  return OPENBLOCKS_FENCE_HINT.test(text);
}

const PALETTE_VARS: Record<keyof OpenBlocksPalette, readonly string[]> = {
  bg: ["--bg", "--surface-main"],
  panel: ["--bg-elevated", "--surface-elevated"],
  ink: ["--fg"],
  line: ["--border-default", "--border-subtle"],
  muted: ["--fg-muted", "--fg-secondary"],
  accent: ["--accent", "--palette-accent"],
  pill: ["--bg-secondary", "--surface-active"],
  good: ["--success"],
  warn: ["--warning"],
  bad: ["--danger"],
  brand: ["--accent-button", "--accent"],
  "on-brand": ["--accent-button-fg", "--primary-fg"],
};

const PALETTE_FALLBACK: Record<OpenBlocksTheme, Record<keyof OpenBlocksPalette, string>> = {
  light: {
    bg: "#f8f2e8", panel: "#faf5ec", ink: "#2b2622", line: "#dbcebd", muted: "#716456",
    accent: "#a44731", pill: "#f0e9df", good: "#21714f", warn: "#875417", bad: "#a63444",
    brand: "#8f5947", "on-brand": "#faf5ec",
  },
  dark: {
    bg: "#25231f", panel: "#322d26", ink: "#f0e9dd", line: "#4a4035", muted: "#ada090",
    accent: "#f0a382", pill: "#302b24", good: "#8bd5ae", warn: "#f2ca85", bad: "#f6a3ad",
    brand: "#f0a382", "on-brand": "#2e1c14",
  },
};

/** 把 MyBuddy 的主题 CSS 变量映射为 openblocks 的 palette（iframe 内不继承宿主变量）。 */
export function readMyBuddyOpenBlocksPalette(theme: OpenBlocksTheme): OpenBlocksPalette {
  let style: CSSStyleDeclaration | undefined;
  try {
    if (typeof document !== "undefined" && typeof getComputedStyle === "function") {
      style = getComputedStyle(document.documentElement);
    }
  } catch {
    style = undefined;
  }
  const fallback = PALETTE_FALLBACK[theme];
  const pick = (names: readonly string[], value: string): string => {
    for (const name of names) {
      const resolved = style?.getPropertyValue(name)?.trim();
      if (resolved) return resolved;
    }
    return value;
  };
  const palette: OpenBlocksPalette = {};
  for (const key of Object.keys(PALETTE_VARS) as (keyof OpenBlocksPalette)[]) {
    palette[key] = pick(PALETTE_VARS[key], fallback[key]);
  }
  return palette;
}

function readDocumentTheme(): OpenBlocksTheme | null {
  if (typeof document === "undefined") return null;
  const value = document.documentElement?.dataset?.theme;
  return value === "dark" || value === "light" ? value : null;
}

const INTERACTION_EVENTS = ["pointerdown", "keydown", "input", "change", "click"] as const;

/**
 * 监听 openblocks 面板内的首次用户交互。控件位于同源 srcdoc iframe 中，事件不会
 * 冒泡到宿主，因此同时监听容器与各 iframe 的 contentDocument（后续新增的 iframe
 * 通过 MutationObserver 补挂）。返回清理函数。
 */
export function watchOpenBlocksInteractions(root: HTMLElement, onInteract: () => void): () => void {
  const cleanups: Array<() => void> = [];
  const boundDocuments = new WeakSet<Document>();
  const boundFrames = new WeakSet<HTMLIFrameElement>();
  let active = true;

  const handleInteraction = (): void => {
    if (!active) return;
    active = false;
    onInteract();
  };

  for (const type of INTERACTION_EVENTS) root.addEventListener(type, handleInteraction, true);
  cleanups.push(() => {
    for (const type of INTERACTION_EVENTS) root.removeEventListener(type, handleInteraction, true);
  });

  const bindDocument = (doc: Document | null | undefined): void => {
    if (!doc || boundDocuments.has(doc)) return;
    boundDocuments.add(doc);
    for (const type of INTERACTION_EVENTS) doc.addEventListener(type, handleInteraction, true);
    cleanups.push(() => {
      for (const type of INTERACTION_EVENTS) doc.removeEventListener(type, handleInteraction, true);
    });
  };

  const bindFrame = (frame: HTMLIFrameElement): void => {
    if (boundFrames.has(frame)) return;
    boundFrames.add(frame);
    const attach = (): void => {
      try {
        bindDocument(frame.contentDocument);
      } catch {
        // 无权限读取的 iframe 无法观测交互，保持原有回收行为。
      }
    };
    frame.addEventListener("load", attach);
    cleanups.push(() => frame.removeEventListener("load", attach));
    attach();
  };

  const scan = (node: ParentNode): void => {
    if (typeof node.querySelectorAll !== "function") return;
    node.querySelectorAll("iframe").forEach((frame) => bindFrame(frame as HTMLIFrameElement));
  };

  scan(root);
  if (typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver((records) => {
      if (!active) return;
      for (const record of records) {
        for (const node of record.addedNodes) {
          const element = node as Element;
          if (element.nodeType !== 1 || typeof element.tagName !== "string") continue;
          if (element.tagName === "IFRAME") bindFrame(element as HTMLIFrameElement);
          else scan(element);
        }
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    cleanups.push(() => observer.disconnect());
  }

  return () => {
    active = false;
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
}

interface OpenBlocksSurfaceProps {
  text: string;
  streaming: boolean;
  replySources?: ChatMarkdownProps["replySources"];
  messageId?: string;
  taskId?: string;
  index: number;
  resolveTaskFiles?: boolean;
}

function OpenBlocksSurface({
  text,
  streaming,
  replySources,
  messageId,
  taskId,
  index,
  resolveTaskFiles,
}: OpenBlocksSurfaceProps): React.JSX.Element {
  const storeTheme = useAppStore((state) => state.theme);
  const [documentTheme, setDocumentTheme] = useState<OpenBlocksTheme | null>(readDocumentTheme);
  const [paletteRevision, setPaletteRevision] = useState(0);
  const theme: OpenBlocksTheme = documentTheme ?? (storeTheme === "dark" ? "dark" : "light");
  const palette = useMemo(() => readMyBuddyOpenBlocksPalette(theme), [theme, paletteRevision]);

  // 跟随 MyBuddy 的 data-theme / 调色板内联变量变化，并响应系统深浅色切换，
  // 保持 openblocks iframe 与 GenUI/宿主主题一致。
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncTheme = (): void => {
      setDocumentTheme(readDocumentTheme());
      setPaletteRevision((value) => value + 1);
    };
    const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(syncTheme);
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-palette", "class", "style"],
    });
    const systemDark = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(SYSTEM_DARK_MEDIA)
      : null;
    systemDark?.addEventListener?.("change", syncTheme);
    return () => {
      observer?.disconnect();
      systemDark?.removeEventListener?.("change", syncTheme);
    };
  }, []);

  // 长会话保护：流式消息与用户交互过的面板始终挂载；未交互过的历史消息只在
  // 进入视口附近时挂载，离开后释放 Worker，避免滚回时丢失调好的参数。
  const rootRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [interacted, setInteracted] = useState(false);
  const [mounted, setMounted] = useState<boolean>(
    () => Boolean(streaming) || typeof IntersectionObserver === "undefined",
  );
  const [collapsedHeight, setCollapsedHeight] = useState<number | undefined>(undefined);
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;

  useEffect(() => {
    if (streaming || expanded || interacted) {
      setMounted(true);
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      setMounted(true);
      return;
    }
    const node = rootRef.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      if (entry.isIntersecting) {
        setMounted(true);
        return;
      }
      if (mountedRef.current) {
        // 卸载前记录当前高度，折叠占位保持原高度，避免滚动跳动。
        const height = node.offsetHeight;
        if (Number.isFinite(height) && height > 0) setCollapsedHeight(Math.ceil(height));
        setMounted(false);
      }
    }, { rootMargin: "600px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [streaming, expanded, interacted]);

  useEffect(() => {
    if (!mounted || interacted) return;
    const node = rootRef.current;
    if (!node) return;
    return watchOpenBlocksInteractions(node, () => setInteracted(true));
  }, [mounted, interacted]);

  const sessionId = `${messageId ?? "msg"}-b${index}`;

  return (
    <div
      ref={rootRef}
      className="chat-openblocks"
      data-openblocks-message={sessionId}
      style={!mounted && collapsedHeight ? { minHeight: collapsedHeight } : undefined}
    >
      {mounted ? (
        <OpenBlocks
          messageId={sessionId}
          content={text}
          streaming={streaming}
          locale="zh-CN"
          theme={theme}
          palette={palette}
          className="chat-openblocks-surface"
          renderMarkdown={(mdText) => (
            <ChatMarkdown
              text={mdText}
              streaming={streaming}
              replySources={replySources}
              messageId={messageId}
              taskId={taskId}
              {...(resolveTaskFiles === undefined ? {} : { resolveTaskFiles })}
            />
          )}
        />
      ) : (
        <button
          type="button"
          className="chat-openblocks-placeholder"
          onClick={() => setExpanded(true)}
        >
          <span className="chat-openblocks-placeholder-title">交互试算面板</span>
          <span className="chat-openblocks-placeholder-hint">已暂停以节省资源，点击展开</span>
        </button>
      )}
    </div>
  );
}

export interface ChatOpenBlocksMarkdownProps {
  text: string;
  streaming: boolean;
  replySources?: ChatMarkdownProps["replySources"];
  messageId?: string;
  taskId?: string;
  /** 同一消息内的文本块序号；参与 messageId，保证流式期间稳定、重新生成时刷新。 */
  index?: number;
  /** False for Bot conversations, which must not borrow the selected ordinary Task. */
  resolveTaskFiles?: boolean;
}

/**
 * 聊天正文的 openblocks 分流入口：
 * - 不含 openblocks 围栏：原样走 ChatMarkdown（快路径，零 Worker 开销）；
 * - 含 openblocks 围栏：交给 openblocks-ui 的 <OpenBlocks>，普通 Markdown 片段仍回落到 ChatMarkdown。
 */
function ChatOpenBlocksMarkdown({
  text,
  streaming,
  replySources,
  messageId,
  taskId,
  index = 0,
  resolveTaskFiles,
}: ChatOpenBlocksMarkdownProps): React.JSX.Element {
  if (!hasOpenBlocksFence(text)) {
    return (
      <ChatMarkdown
        text={text}
        streaming={streaming}
        replySources={replySources}
        messageId={messageId}
        taskId={taskId}
        {...(resolveTaskFiles === undefined ? {} : { resolveTaskFiles })}
      />
    );
  }
  return (
    <OpenBlocksSurface
      text={text}
      streaming={streaming}
      replySources={replySources}
      messageId={messageId}
      taskId={taskId}
      index={index}
      resolveTaskFiles={resolveTaskFiles}
    />
  );
}

export default memo(ChatOpenBlocksMarkdown);
