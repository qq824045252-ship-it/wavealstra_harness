import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage } from "@/types";
import { findMatchingMessages } from "@/lib/chatFind";
import "./ChatFindBar.css";

interface ChatFindBarProps {
  messages: readonly ChatMessage[];
  canLoadEarlier?: boolean;
  loadingEarlier?: boolean;
  onLoadEarlier?: () => void;
  onJump: (messageId: string) => void;
  onClose: () => void;
}

/**
 * Quiet floating find bar for searching within the active conversation (Ctrl/Cmd+F).
 */
export default function ChatFindBar({
  messages,
  canLoadEarlier = false,
  loadingEarlier = false,
  onLoadEarlier,
  onJump,
  onClose,
}: ChatFindBarProps): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const matches = useMemo(() => findMatchingMessages(messages, query), [messages, query]);
  const activeIndex = matches.length > 0 ? ((cursor % matches.length) + matches.length) % matches.length : -1;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(() => {
    if (activeIndex >= 0 && matches[activeIndex]) {
      onJump(matches[activeIndex].messageId);
    }
  }, [activeIndex, matches, onJump]);

  const step = (delta: number): void => {
    if (matches.length === 0) return;
    setCursor((prev) => (prev + delta + matches.length) % matches.length);
  };

  return (
    <div className="chat-find-bar" role="search" aria-label="在当前对话中查找">
      <input
        ref={inputRef}
        type="text"
        className="chat-find-input"
        value={query}
        placeholder="在当前对话中查找…"
        aria-label="查找关键词"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className="chat-find-count" aria-live="polite">
        {query.trim()
          ? matches.length > 0
            ? `${activeIndex + 1} / ${matches.length}`
            : "0 / 0"
          : ""}
      </span>
      <button
        type="button"
        className="chat-find-btn"
        disabled={matches.length === 0}
        title="上一处 (Shift+Enter)"
        aria-label="上一处"
        onClick={() => step(-1)}
      >
        ↑
      </button>
      <button
        type="button"
        className="chat-find-btn"
        disabled={matches.length === 0}
        title="下一处 (Enter)"
        aria-label="下一处"
        onClick={() => step(1)}
      >
        ↓
      </button>
      {canLoadEarlier && onLoadEarlier && (
        <button
          type="button"
          className="chat-find-earlier"
          disabled={loadingEarlier}
          title="加载更早的历史消息以扩大查找范围"
          onClick={onLoadEarlier}
        >
          {loadingEarlier ? "加载中…" : "加载更早"}
        </button>
      )}
      <button
        type="button"
        className="chat-find-btn"
        title="关闭 (Esc)"
        aria-label="关闭查找"
        onClick={onClose}
      >
        ×
      </button>
    </div>
  );
}
