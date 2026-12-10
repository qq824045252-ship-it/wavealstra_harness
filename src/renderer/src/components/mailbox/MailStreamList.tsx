import { useEffect, useRef } from "react";
import { UiIcon } from "@mybuddy/shared/icons";
import type { MailAccount, MailFlagAction, MailListResult, MailMessageSummary } from "@shared/mail-domain";
import { formatMailTime, formatSourcePill } from "./mailFormat";

export const LIST_WIDTH_MIN = 280;
export const LIST_WIDTH_MAX = 560;
export const LIST_WIDTH_DEFAULT = 340;

export interface MailStreamListProps {
  viewTitle: string;
  result: MailListResult | null;
  loading: boolean;
  error: string | null;
  ready: boolean;
  accounts: MailAccount[];
  /** 当前账号筛选的显示名；有值时标题和空态都会点明「是被筛选了」。 */
  filterLabel: string | null;
  searchValue: string;
  onSearchValue: (value: string) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  selectedId: string | null;
  onSelect: (messageId: string) => void;
  onFlag: (message: MailMessageSummary, action: MailFlagAction) => void;
  /** 多选集合：批量操作走这一条，单行不再挂悬浮按钮。 */
  selectedIds: string[];
  onToggleSelect: (messageId: string) => void;
  onBulkFlag: (action: MailFlagAction) => void;
  onClearSelection: () => void;
  onMarkAllRead: () => void;
  width: number;
  onResize: (width: number) => void;
}

function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return LIST_WIDTH_DEFAULT;
  return Math.min(LIST_WIDTH_MAX, Math.max(LIST_WIDTH_MIN, Math.round(width)));
}

function MailRow({ message, selected, hideSource, checked, onSelect, onToggleSelect, onFlag }: {
  message: MailMessageSummary;
  selected: boolean;
  /** 已按单个账号筛选时，每行再挂「公司·账号」只是噪音。 */
  hideSource: boolean;
  checked: boolean;
  onSelect: (messageId: string) => void;
  onToggleSelect: (messageId: string) => void;
  /** 行内星标是单封快捷操作，批量动作走顶部工具栏。 */
  onFlag: (message: MailMessageSummary, action: MailFlagAction) => void;
}): React.JSX.Element {
  const subject = message.subject || "（无主题）";
  const sender = message.fromName || message.fromAddress || "（未知发件人）";
  const summary = (message.aiSummary || message.snippet || "").trim();
  const stop = (event: React.MouseEvent): void => event.stopPropagation();
  return (
    <div
      role="option"
      aria-selected={selected}
      tabIndex={-1}
      className={`mb-row${selected ? " is-selected" : ""}${message.unread ? " is-unread" : ""}`}
      onClick={() => onSelect(message.id)}
    >
      <div className="mb-row-line">
        <button
          type="button"
          className={checked ? "mb-select-box is-on" : "mb-select-box"}
          aria-pressed={checked}
          aria-label={checked ? `取消选择：${subject}` : `选择：${subject}`}
          title={checked ? "取消选择" : "选择（可多选后批量操作）"}
          onClick={(event) => {
            stop(event);
            onToggleSelect(message.id);
          }}
        >
          {checked ? "✓" : ""}
        </button>
        <span className={message.unread ? "mb-unread-dot is-on" : "mb-unread-dot"} aria-hidden="true" />
        <button
          type="button"
          className={message.starred ? "mb-star is-on" : "mb-star"}
          aria-pressed={message.starred}
          aria-label={message.starred ? `取消星标：${subject}` : `星标：${subject}`}
          title={message.starred ? "取消星标" : "星标"}
          onClick={(event) => {
            stop(event);
            onFlag(message, message.starred ? "unstar" : "star");
          }}
        >
          <UiIcon name="star" size={12} />
        </button>
        <span className="mb-row-from" title={`${message.fromName} <${message.fromAddress}>`}>{sender}</span>
        <span className="mb-row-subject" title={subject}>{subject}</span>
        <span className="mb-row-time">{formatMailTime(message.receivedAt)}</span>
      </div>
      {/* 两行到底：摘要与标记同排，不再单独占一行脚注。 */}
      <div className="mb-row-subline">
        <span className="mb-row-snippet">{summary || "（无摘要）"}</span>
        <span className="mb-row-tags" onClick={stop}>
          {!hideSource && (
            <span className="mb-pill" title={`来源：${formatSourcePill(message.groupName, message.accountLabel)}`}>
              {formatSourcePill(message.groupName, message.accountLabel)}
            </span>
          )}
          {message.dotsTaskId && <span className="mb-pill mb-pill--dots">Dots 追踪中</span>}
          {message.hasAttachments && <span className="mb-pill mb-pill--quiet">附件</span>}
        </span>
      </div>
    </div>
  );
}

/**
 * 邮箱中栏：视图标题 + 搜索 + 账号二次筛选 + 紧凑邮件列表 + 右侧拖拽调宽。
 * 选中态即右栏阅读内容，不跳转页面。
 */
export default function MailStreamList({
  viewTitle,
  result,
  loading,
  error,
  ready,
  accounts,
  filterLabel,
  searchValue,
  onSearchValue,
  searchInputRef,
  selectedId,
  onSelect,
  onFlag,
  selectedIds,
  onToggleSelect,
  onBulkFlag,
  onClearSelection,
  onMarkAllRead,
  width,
  onResize,
}: MailStreamListProps): React.JSX.Element {
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const messages = result?.messages ?? [];
  const hasUnread = messages.some((message) => message.unread);

  useEffect(() => {
    if (!selectedId) return;
    const row = rowsRef.current?.querySelector('[aria-selected="true"]');
    row?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId]);


  const emptyText = !ready
    ? "邮箱服务尚未就绪。"
    : accounts.length === 0
      ? "还没有邮箱账号。点左侧「+ 添加邮箱」接入第一个邮箱。"
      : searchValue.trim()
        ? "没有匹配的邮件。换个关键词或清空搜索。"
        : filterLabel
          ? `「${filterLabel}」在这个视图下没有邮件。点左侧「全部收件箱」即可清除账号筛选。`
          : "这个视图还没有邮件。";

  return (
    <section className="mb-stream" style={{ width }} aria-label="邮件列表">
      <header className="mb-stream-head">
        {selectedIds.length > 0 ? (
          // 选中后标题行原地变成批量操作栏：不额外占高度，也不会和列表争空间。
          <div className="mb-bulk-bar" role="toolbar" aria-label="批量操作">
            <span className="mb-bulk-count">已选 {selectedIds.length} 封</span>
            <button type="button" className="mb-link-btn" onClick={() => onBulkFlag("read")}>标为已读</button>
            <button type="button" className="mb-link-btn" onClick={() => onBulkFlag("unread")}>标为未读</button>
            <button type="button" className="mb-link-btn" onClick={() => onBulkFlag("star")}>星标</button>
            <button type="button" className="mb-link-btn" onClick={() => onBulkFlag("archive")}>归档</button>
            <button type="button" className="mb-link-btn" onClick={onClearSelection}>取消选择</button>
          </div>
        ) : (
          <div className="mb-stream-title-row">
            <h2 className="mb-stream-title">
              {viewTitle}
              {filterLabel && <span className="mb-stream-filter">· {filterLabel}</span>}
            </h2>
            {result && <span className="mb-stream-total">共 {result.total} 封</span>}
            <button
              type="button"
              className="mb-link-btn"
              disabled={!ready || !hasUnread}
              onClick={onMarkAllRead}
              title="把当前列表里的未读邮件标为已读"
            >
              全部标为已读
            </button>
          </div>
        )}
        {/* 账号切换在左侧账号列表里（点账号即可筛选），这里只留一个全宽搜索框。 */}
        <div className="mb-stream-search">
          <UiIcon name="search" size={12} />
          <input
            ref={searchInputRef}
            type="search"
            value={searchValue}
            placeholder="搜索邮件"
            aria-label="搜索邮件"
            onChange={(event) => onSearchValue(event.target.value)}
          />
          {searchValue && (
            <button type="button" className="mb-clear-search" aria-label="清空搜索" onClick={() => onSearchValue("")}>
              ×
            </button>
          )}
        </div>
      </header>

      {error && <div className="mb-pane-error" role="alert">{error}</div>}
      {loading && !result && <p className="mb-pane-status" role="status">正在加载邮件…</p>}
      {!loading && !error && messages.length === 0 && <p className="mb-empty">{emptyText}</p>}
      {messages.length > 0 && (
        <div className="mb-rows" role="listbox" aria-label={`${viewTitle}邮件`} ref={rowsRef}>
          {messages.map((message) => (
            <MailRow
              key={message.id}
              message={message}
              selected={message.id === selectedId}
              hideSource={Boolean(filterLabel)}
              checked={selectedIds.includes(message.id)}
              onSelect={onSelect}
              onFlag={onFlag}
              onToggleSelect={onToggleSelect}
            />
          ))}
        </div>
      )}
      {result?.hasMore && (
        <p className="mb-pane-status">只显示最近 {messages.length} 封；缩小搜索范围可以找到更早的邮件。</p>
      )}

      <div
        className="mb-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整邮件列表宽度"
        aria-valuemin={LIST_WIDTH_MIN}
        aria-valuemax={LIST_WIDTH_MAX}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={(event) => {
          drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          event.preventDefault();
        }}
        onPointerMove={(event) => {
          const state = drag.current;
          if (!state || state.pointerId !== event.pointerId) return;
          onResize(clampWidth(state.startWidth + (event.clientX - state.startX)));
        }}
        onPointerUp={(event) => {
          if (drag.current) {
            drag.current = null;
            event.currentTarget.releasePointerCapture?.(event.pointerId);
          }
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            onResize(clampWidth(width - 20));
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            onResize(clampWidth(width + 20));
          }
        }}
      />
    </section>
  );
}
