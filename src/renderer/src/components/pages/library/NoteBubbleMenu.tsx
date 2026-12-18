import { useLayoutEffect, useEffect, useRef, useState, type ReactNode } from "react";
import type { Editor } from "@tiptap/react";
import { useTextPrompt } from "@/components/common/useTextPrompt";
import { IconLink } from "@/components/common/icons";

interface Props {
  editor: Editor | null;
}

interface SelectionBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface Placement {
  top: number;
  left: number;
}

const VIEWPORT_PAD = 8;
const SELECTION_GAP = 8;

function Glyph({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width={16}
      height={16}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

function BoldGlyph(): React.JSX.Element {
  return (
    <Glyph>
      <path d="M5 3v10" />
      <path d="M5 3h3.2a2.5 2.5 0 0 1 0 5H5" />
      <path d="M5 8h3.9a2.5 2.5 0 0 1 0 5H5" />
    </Glyph>
  );
}

function ItalicGlyph(): React.JSX.Element {
  return (
    <Glyph>
      <path d="M9.6 3h3" />
      <path d="M3.4 13h3" />
      <path d="M9.6 3 6.4 13" />
    </Glyph>
  );
}

function StrikeGlyph(): React.JSX.Element {
  return (
    <Glyph>
      <path d="M11 3.5H6.4c-1.4 0-2.4.9-2.4 2.1 0 1.3 1 1.9 2.6 2.3l1.4.4c1.6.4 2.6 1 2.6 2.3 0 1.3-1.1 2.2-2.6 2.2H4.6" />
      <path d="M2.6 8h10.8" />
    </Glyph>
  );
}

function QuoteGlyph(): React.JSX.Element {
  return (
    <Glyph>
      <path d="M3.4 3.4v9.2" />
      <path d="M6.8 5.6h6.2" />
      <path d="M6.8 10.4h6.2" />
    </Glyph>
  );
}

function CodeGlyph(): React.JSX.Element {
  return (
    <Glyph>
      <path d="M6.4 5.4 3.4 8 6.4 10.6" />
      <path d="M9.6 5.4 12.6 8 9.6 10.6" />
    </Glyph>
  );
}

export function NoteBubbleMenu({ editor }: Props): React.JSX.Element | null {
  const menuRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<SelectionBox | null>(null);
  const [place, setPlace] = useState<Placement | null>(null);
  const { requestText, textPromptDialog } = useTextPrompt();

  useEffect(() => {
    if (!editor) {
      setBox(null);
      return;
    }
    const update = (): void => {
      const { from, to } = editor.state.selection;
      if (from === to) {
        setBox(null);
        return;
      }
      const start = editor.view.coordsAtPos(from);
      const end = editor.view.coordsAtPos(to);
      setBox({
        top: Math.min(start.top, end.top),
        bottom: Math.max(start.bottom, end.bottom),
        left: Math.min(start.left, end.left),
        right: Math.max(start.right, end.right),
      });
    };
    update();
    // 只跟选区：transaction 每次按键都触发，等于每敲一个字量两次 coordsAtPos。
    editor.on("selectionUpdate", update);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      editor.off("selectionUpdate", update);
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [editor]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el || !box) {
      setPlace(null);
      return;
    }
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    const viewWidth = document.documentElement.clientWidth;
    const viewHeight = document.documentElement.clientHeight;
    const center = (box.left + box.right) / 2 - width / 2;
    const left = Math.min(Math.max(center, VIEWPORT_PAD), Math.max(VIEWPORT_PAD, viewWidth - width - VIEWPORT_PAD));
    let top = box.top - height - SELECTION_GAP;
    if (top < VIEWPORT_PAD) {
      top = Math.min(box.bottom + SELECTION_GAP, Math.max(VIEWPORT_PAD, viewHeight - height - VIEWPORT_PAD));
    }
    setPlace((prev) => (prev && prev.top === top && prev.left === left ? prev : { top, left }));
  }, [box]);

  if (!editor || !box) return textPromptDialog;

  const insertLink = async (): Promise<void> => {
    const currentHref: string | undefined = editor.getAttributes("link").href;
    const href = await requestText({
      title: "插入链接",
      label: "链接地址",
      initialValue: currentHref ?? "",
      placeholder: "https://",
      confirmLabel: "应用",
      maxLength: 2048,
    });
    const trimmed = href?.trim();
    if (!trimmed) return;
    editor.chain().focus().extendMarkRange("link").setLink({ href: trimmed }).run();
  };

  const items: Array<{ key: string; label: string; active: boolean; run: () => void; icon: React.JSX.Element }> = [
    {
      key: "bold",
      label: "粗体",
      active: editor.isActive("bold"),
      run: () => editor.chain().focus().toggleBold().run(),
      icon: <BoldGlyph />,
    },
    {
      key: "italic",
      label: "斜体",
      active: editor.isActive("italic"),
      run: () => editor.chain().focus().toggleItalic().run(),
      icon: <ItalicGlyph />,
    },
    {
      key: "strike",
      label: "删除线",
      active: editor.isActive("strike"),
      run: () => editor.chain().focus().toggleStrike().run(),
      icon: <StrikeGlyph />,
    },
    {
      key: "blockquote",
      label: "引用",
      active: editor.isActive("blockquote"),
      run: () => editor.chain().focus().toggleBlockquote().run(),
      icon: <QuoteGlyph />,
    },
    {
      key: "code",
      label: "行内代码",
      active: editor.isActive("code"),
      run: () => editor.chain().focus().toggleCode().run(),
      icon: <CodeGlyph />,
    },
    {
      key: "link",
      label: "链接",
      active: editor.isActive("link"),
      run: () => void insertLink(),
      icon: <IconLink size={16} />,
    },
  ];

  return (
    <>
      <div
        ref={menuRef}
        className="note-bubble-menu"
        role="toolbar"
        aria-label="选中文字格式"
        style={{
          position: "fixed",
          top: place ? place.top : 0,
          left: place ? place.left : 0,
          visibility: place ? undefined : "hidden",
        }}
      >
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            className="note-bubble-btn"
            aria-pressed={item.active}
            aria-label={item.label}
            title={item.label}
            onMouseDown={(event) => event.preventDefault()}
            onClick={item.run}
          >
            {item.icon}
          </button>
        ))}
      </div>
      {textPromptDialog}
    </>
  );
}

export default NoteBubbleMenu;
