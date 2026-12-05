import { useEffect } from "react";
import type { FailedToolEntry } from "@/lib/failedTools";
import "./FailedToolsPanel.css";

/**
 * #4 失败工具一键过滤。
 *
 * 平时在聊天顶栏只显示一枚「失败 3 处」的小标签（没有失败就完全不出现）；
 * 点开是一列失败调用，点其中一条跳到那条消息。
 */
export default function FailedToolsPanel({ entries, onJump, onClose }: {
  entries: readonly FailedToolEntry[];
  onJump: (messageId: string) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return <div className="failed-tools-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="failed-tools-panel" role="dialog" aria-modal="true" aria-label="失败的步骤">
      <header className="failed-tools-head">
        <strong>失败的步骤（{entries.length}）</strong>
        <button type="button" className="failed-tools-close" aria-label="关闭" onClick={onClose}>×</button>
      </header>
      <ul className="failed-tools-list">
        {entries.map(entry => (
          <li key={`${entry.messageId}:${entry.toolCallId}`}>
            <button type="button" className="failed-tools-row" onClick={() => { onJump(entry.messageId); onClose(); }}>
              <span className="failed-tools-tool">{entry.tool}</span>
              <span className="failed-tools-summary">{entry.summary}</span>
              {entry.detail && <span className="failed-tools-detail">{entry.detail}</span>}
              {entry.denied && <span className="failed-tools-flag">已拒绝</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  </div>;
}
