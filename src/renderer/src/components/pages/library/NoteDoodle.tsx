import { Component, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Excalidraw, exportToBlob } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";

// Excalidraw 的字体不在包里，靠这个前缀拼出 `${base}/fonts/<家族>/<文件名>`。
// 不设它就用默认的 CDN，被应用 CSP 的 font-src 'self' 挡掉，白板只能退回系统字体。
const scope = window as Window & { EXCALIDRAW_ASSET_PATH?: string };
if (!scope.EXCALIDRAW_ASSET_PATH) {
  scope.EXCALIDRAW_ASSET_PATH = new URL("excalidraw-assets/", window.location.href).toString();
}

/**
 * 笔记里的白板：Excalidraw 画完导出 PNG 插进正文，再把场景存成图片的 sidecar。
 *
 * 只存 elements + files，绝不存 appState：
 * appState 里的 collaborators 是 Map，JSON 化会变成普通对象，
 * 再塞回 Excalidraw 时它会调 collaborators.forEach 直接崩掉整个界面。
 */
interface Scene {
  elements: readonly unknown[];
  files: Record<string, unknown>;
}

interface LiveScene extends Scene {
  appState: Record<string, unknown>;
}

interface Props {
  /** 这篇笔记里已经存在的涂鸦底稿；为空表示新开一张。 */
  initialScene: string | null;
  onCancel: () => void;
  onSubmit: (file: File, scene: string) => void;
}

type BoardApi = Parameters<NonNullable<ComponentProps<typeof Excalidraw>["excalidrawAPI"]>>[0];

/**
 * 工具是否「用完不退回选择工具」。Excalidraw 默认画完一个图形就回到指北针，
 * 工具栏最左边那个锁就是这个开关；这里默认打开，并记住用户自己切的结果。
 */
const LOCK_KEY = "notes.doodle.toolLocked";

function storedLock(): boolean {
  try { return localStorage.getItem(LOCK_KEY) !== "false"; } catch { return true; }
}

function parseScene(raw: string | null): Scene | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Scene>;
    if (!Array.isArray(parsed.elements)) return null;
    return { elements: parsed.elements, files: parsed.files ?? {} };
  } catch {
    return null;
  }
}

/** 白板出错只关掉白板，不要连累整条笔记。 */
class BoardBoundary extends Component<{ children: ReactNode; onClose: () => void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error): void {
    console.error("[doodle] 白板渲染失败", error);
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <div className="note-doodle-fail">
      <span>白板加载失败，这次画的没有保存。</span>
      <button type="button" onClick={this.props.onClose}>关闭白板</button>
    </div>;
  }
}

export function NoteDoodle({ initialScene, onCancel, onSubmit }: Props) {
  const initial = parseScene(initialScene);
  const latest = useRef<LiveScene | null>(initial ? { ...initial, appState: {} } : null);
  const board = useRef<BoardApi | null>(null);
  const [locked] = useState(storedLock);
  const lockSeen = useRef<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [empty, setEmpty] = useState(!initial || !initial.elements.length);

  // 接着上一张画的时候先把视图缩放到内容上：否则小图躺在巨大的空白里，很难看也很难改。
  useEffect(() => {
    if (!initial?.elements.length) return;
    const timer = setTimeout(() => {
      const api = board.current;
      if (!api) return;
      const elements = api.getSceneElements();
      if (elements.length) api.scrollToContent(elements, { fitToContent: true, animate: false });
    }, 80);
    return () => clearTimeout(timer);
  }, [initial]);

  const submit = async (): Promise<void> => {
    const scene = latest.current;
    if (!scene || !scene.elements.length) return;
    setBusy(true);
    try {
      const blob = await exportToBlob({
        elements: scene.elements as never,
        appState: { ...scene.appState, exportBackground: true, viewBackgroundColor: "#ffffff", exportWithDarkMode: false } as never,
        files: scene.files as never,
        mimeType: "image/png",
        exportPadding: 16,
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      onSubmit(new File([blob], `白板-${stamp}.png`, { type: "image/png" }),
        JSON.stringify({ elements: scene.elements, files: scene.files }));
    } finally {
      setBusy(false);
    }
  };

  return <div className="notes-modal-backdrop" role="presentation">
    <div className="notes-modal note-doodle" role="dialog" aria-modal="true" aria-label="白板">
      <header>
        <h3>白板</h3>
        <span className="notes-muted">画完插入当前笔记；点笔记里那张图可以接着改</span>
      </header>
      <div className="note-doodle-board">
        <BoardBoundary onClose={onCancel}>
          <Excalidraw
            excalidrawAPI={(api) => { board.current = api; }}
            initialData={{
              elements: (initial?.elements ?? []) as never,
              files: (initial?.files ?? {}) as never,
              appState: { activeTool: { type: "selection", customType: null, locked, lastActiveTool: null } } as never,
            }}
            theme="light"
            langCode="zh-CN"
            onChange={(elements, appState, files) => {
              latest.current = {
                elements,
                appState: appState as unknown as Record<string, unknown>,
                files: files as unknown as Record<string, unknown>,
              };
              setEmpty(!elements.length);
              const current = (appState as { activeTool?: { locked?: boolean } }).activeTool?.locked;
              if (typeof current === "boolean" && lockSeen.current !== current) {
                lockSeen.current = current;
                try { localStorage.setItem(LOCK_KEY, String(current)); } catch { /* 忽略存储失败 */ }
              }
            }}
          />
        </BoardBoundary>
      </div>
      <footer>
        <button type="button" onClick={onCancel}>取消</button>
        <button type="button" className="notes-primary" disabled={busy || empty} onClick={() => void submit()}>
          {busy ? "正在导出…" : "插入笔记"}
        </button>
      </footer>
    </div>
  </div>;
}
