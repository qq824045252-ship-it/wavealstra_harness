import { memo, useEffect, useRef, useState } from "react";
import { UiIcon } from "@mybuddy/shared/icons";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { MailAccount, MailCounts, MailFlagAction, MailGroup, MailListResult, MailMessageSummary } from "@shared/mail-domain";
import { formatMailTime } from "./mailFormat";

export const LIST_WIDTH_MIN = 220;
export const LIST_WIDTH_MAX = 520;
/** 默认宽度必须与 desktop.css 的 --desktop-section-width 相同：邮箱没有二级侧栏，
 *  这条列表就是左列，宽度对齐后切模块左列不会跳；下限跟着默认值一起放开。 */
export const LIST_WIDTH_DEFAULT = 235;

/** 账号没有自定义颜色时，按顺序给一组可区分的点色（和效果图一致）。 */
const DOT_COLORS = ["#2563eb", "#0d9488", "#d97706", "#7c3aed", "#dc2626", "#0891b2"];

export type MailTab = "all" | "unread" | "starred" | "sent";
export type MailScope = { type: "all" | "group" | "account"; id: string | null };

export interface MailStreamListProps {
  result: MailListResult | null;
  loading: boolean;
  error: string | null;
  ready: boolean;
  accounts: MailAccount[];
  groups: MailGroup[];
  counts: MailCounts | null;
  scope: MailScope;
  scopeLabel: string;
  onScope: (scope: MailScope) => void;
  tab: MailTab;
  onTab: (tab: MailTab) => void;
  searchValue: string;
  onSearchValue: (value: string) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  syncing: boolean;
  onSync: () => void;
  onCompose: () => void;
  onOpenSettings: () => void;
  selectedId: string | null;
  onSelect: (messageId: string) => void;
  onFlag: (message: MailMessageSummary, action: MailFlagAction) => void;
  selectedIds: string[];
  onToggleSelect: (messageId: string) => void;
  onBulkFlag: (action: MailFlagAction) => void;
  onClearSelection: () => void;
  /** 追加下一页（offset 分页）。 */
  onLoadMore: () => void;
  loadingMore: boolean;
  width: number;
  onResize: (width: number) => void;
}

function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return LIST_WIDTH_DEFAULT;
  return Math.min(LIST_WIDTH_MAX, Math.max(LIST_WIDTH_MIN, Math.round(width)));
}

const TABS: Array<{ id: MailTab; label: string }> = [
  { id: "all", label: "全部" },
  { id: "unread", label: "未读" },
  { id: "starred", label: "星标" },
  { id: "sent", label: "已发送" },
];

const MailRow = memo(function MailRow({ message, selected, checked, accountColor, onSelect, onToggleSelect, onFlag }: {
  message: MailMessageSummary;
  selected: boolean;
  checked: boolean;
  /** 未按单账号筛选时，用色点区分来源。 */
  accountColor: string | null;
  onSelect: (messageId: string) => void;
  onToggleSelect: (messageId: string) => void;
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
      className={`mb-row${selected ? " is-selected" : ""}${message.unread ? " is-unread" : ""}${checked ? " is-checked" : ""}`}
      onClick={() => onSelect(message.id)}
    >
      {/* 左侧固定槽位：默认未读点，hover / 多选态变成勾选框。 */}
      <div className="mb-row-slot">
        <span className={message.unread ? "mb-unread-dot is-on" : "mb-unread-dot"} aria-hidden="true" />
        <button
          type="button"
          className={checked ? "mb-select-box is-on" : "mb-select-box"}
          aria-pressed={checked}
          aria-label={checked ? `取消选择：${subject}` : `选择：${subject}`}
          title={checked ? "取消选择" : "选择"}
          onClick={(event) => {
            stop(event);
            onToggleSelect(message.id);
          }}
        >
          {checked ? "✓" : ""}
        </button>
      </div>

      <div className="mb-row-line-1">
        <span className="mb-row-from" title={`${message.fromName} <${message.fromAddress}>`}>{sender}</span>
        {accountColor && <span className="mb-row-account-dot" style={{ background: accountColor }} title={`来源：${message.accountLabel}`} />}
        <span className="mb-row-time">{formatMailTime(message.receivedAt)}</span>
      </div>
      <div className="mb-row-line-2">
        <span className="mb-row-subject" title={subject}>{subject}</span>
        <span className="mb-row-meta">
          {message.starred && <UiIcon name="star" size={11} className="mb-row-star-static" />}
          {message.hasAttachments && <span className="mb-row-attach" title="含附件">附件</span>}
        </span>
      </div>
      <div className="mb-row-snippet">{summary || "（无摘要）"}</div>

      {/* 渐进披露：hover 才浮出三个快捷动作。 */}
      <div className="mb-row-actions" role="toolbar" aria-label="快捷操作" onClick={stop}>
        <button
          type="button"
          className="mb-row-action"
          aria-label={message.unread ? `标为已读：${subject}` : `标为未读：${subject}`}
          title={message.unread ? "标为已读" : "标为未读"}
          onClick={() => onFlag(message, message.unread ? "read" : "unread")}
        >
          <UiIcon name="mail" size={12} />
        </button>
        <button
          type="button"
          className={message.starred ? "mb-row-action is-on" : "mb-row-action"}
          aria-pressed={message.starred}
          aria-label={message.starred ? `取消星标：${subject}` : `星标：${subject}`}
          title={message.starred ? "取消星标" : "星标"}
          onClick={() => onFlag(message, message.starred ? "unstar" : "star")}
        >
          <UiIcon name="star" size={12} />
        </button>
        <button
          type="button"
          className="mb-row-action"
          aria-label={`归档：${subject}`}
          title="归档"
          onClick={() => onFlag(message, "archive")}
        >
          <UiIcon name="archive" size={12} />
        </button>
      </div>
    </div>
  );
});

/**
 * 方案 A 左栏：账号切换 + 同步/写信/设置 + 全宽搜索 + 4 页签 + 三层列表。
 * 管理动作全部让位给抽屉，这里只留高频操作。
 */
function MailStreamList({
  result,
  loading,
  error,
  ready,
  accounts,
  groups,
  counts,
  scope,
  scopeLabel,
  onScope,
  tab,
  onTab,
  searchValue,
  onSearchValue,
  searchInputRef,
  syncing,
  onSync,
  onCompose,
  onOpenSettings,
  selectedId,
  onSelect,
  onFlag,
  selectedIds,
  onToggleSelect,
  onBulkFlag,
  onClearSelection,
  onLoadMore,
  loadingMore,
  width,
  onResize,
}: MailStreamListProps): React.JSX.Element {
  const sectionRef = useRef<HTMLElement | null>(null);
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number; width: number } | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  const messages = result?.messages ?? [];
  /** linkedom 测试环境没有 ResizeObserver：虚拟列表自动退回全量渲染。 */
  const canVirtualize = typeof window !== "undefined" && typeof window.ResizeObserver !== "undefined";
  const virtualizer = useVirtualizer({
    count: canVirtualize ? messages.length : 0,
    getScrollElement: () => rowsRef.current,
    estimateSize: () => 88,
    overscan: 8,
  });
  const accountColor = (accountId: string): string | null => {
    const index = accounts.findIndex((account) => account.id === accountId);
    if (index < 0) return null;
    return accounts[index].color ?? DOT_COLORS[index % DOT_COLORS.length];
  };
  const showAccountDot = scope.type !== "account";

  useEffect(() => {
    if (!selectedId) return;
    const index = messages.findIndex((message) => message.id === selectedId);
    if (index < 0) return;
    if (canVirtualize) {
      virtualizer.scrollToIndex(index, { align: "auto" });
      return;
    }
    const row = rowsRef.current?.querySelector('[aria-selected="true"]');
    row?.scrollIntoView?.({ block: "nearest" });
  }, [canVirtualize, messages, selectedId, virtualizer]);

  // 点空白处收起账号下拉。
  useEffect(() => {
    if (!scopeOpen) return;
    const close = (event: MouseEvent): void => {
      if (!sectionRef.current?.contains(event.target as Node)) setScopeOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [scopeOpen]);

  const scopeUnread = scope.type === "account"
    ? counts?.byAccount[scope.id ?? ""] ?? 0
    : scope.type === "group"
      ? counts?.byGroup[scope.id ?? ""] ?? 0
      : counts?.unread ?? 0;

  const emptyText = !ready
    ? "邮箱服务尚未就绪。"
    : accounts.length === 0
      ? "还没有邮箱账号。点右上角齿轮图标接入第一个邮箱。"
      : searchValue.trim()
        ? "没有匹配的邮件。换个关键词或清空搜索。"
        : "这个视图还没有邮件。";

  return (
    <section
      ref={sectionRef}
      className="mb-stream mb-stream--two"
      style={{ width: `var(--mb-list-width, ${width}px)` }}
      aria-label="邮件列表"
    >
      <header className="mb-stream-head">
        <div className="mb-stream-top">
          <div className="mb-scope-wrap">
            <button
              type="button"
              className="mb-scope-btn"
              aria-expanded={scopeOpen}
              onClick={() => setScopeOpen((open) => !open)}
            >
              <span
                className="mb-dot"
                style={{ background: scope.type === "account" ? accountColor(scope.id ?? "") ?? "var(--palette-accent)" : "var(--palette-accent)" }}
              />
              <span className="mb-scope-label">{scopeLabel}</span>
              <UiIcon name="chevron-down" size={12} />
            </button>
            {scopeOpen && (
              <div className="mb-scope-pop" role="menu" aria-label="切换账号或分组">
                <button type="button" className={scope.type === "all" ? "mb-scope-item is-active" : "mb-scope-item"} onClick={() => { setScopeOpen(false); onScope({ type: "all", id: null }); }}>
                  <span className="mb-dot" style={{ background: "var(--palette-accent)" }} />
                  全部邮箱
                  {(counts?.unread ?? 0) > 0 && <span className="mb-scope-meta">{counts?.unread}</span>}
                </button>
                {groups.length > 0 && <div className="mb-scope-section">分组</div>}
                {groups.map((group) => (
                  <button
                    key={group.id}
                    type="button"
                    className={scope.type === "group" && scope.id === group.id ? "mb-scope-item is-active" : "mb-scope-item"}
                    onClick={() => { setScopeOpen(false); onScope({ type: "group", id: group.id }); }}
                  >
                    <span className="mb-dot" style={{ background: group.color ?? "var(--palette-accent)" }} />
                    {group.name}
                    {(counts?.byGroup[group.id] ?? 0) > 0 && <span className="mb-scope-meta">{counts?.byGroup[group.id]}</span>}
                  </button>
                ))}
                {accounts.length > 0 && <div className="mb-scope-section">账号</div>}
                {accounts.map((account) => (
                  <button
                    key={account.id}
                    type="button"
                    className={scope.type === "account" && scope.id === account.id ? "mb-scope-item is-active" : "mb-scope-item"}
                    onClick={() => { setScopeOpen(false); onScope({ type: "account", id: account.id }); }}
                  >
                    <span className="mb-dot" style={{ background: account.color ?? "var(--palette-accent)" }} />
                    {account.label || account.email}
                    {(counts?.byAccount[account.id] ?? 0) > 0 && <span className="mb-scope-meta">{counts?.byAccount[account.id]}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="mb-stream-actions">
            <button
              type="button"
              className="mb-icon-btn"
              disabled={!ready || syncing}
              onClick={onSync}
              title={syncing ? "正在同步" : "同步邮件"}
              aria-label={syncing ? "正在同步" : "同步邮件"}
            >
              <UiIcon name="refresh" size={14} className={syncing ? "mb-spin" : undefined} />
            </button>
            <button type="button" className="mb-icon-btn is-accent" disabled={!ready || accounts.length === 0} onClick={onCompose} title="写邮件" aria-label="写邮件">
              <UiIcon name="edit" size={14} />
            </button>
            <button type="button" className="mb-icon-btn" onClick={onOpenSettings} title="账号与分组管理" aria-label="账号与分组管理">
              <UiIcon name="settings" size={14} />
            </button>
          </div>
        </div>

        <div className="mb-stream-search">
          <UiIcon name="search" size={12} />
          <input
            ref={searchInputRef}
            type="search"
            value={searchValue}
            placeholder="搜索发件人、主题或正文…"
            aria-label="搜索邮件"
            onChange={(event) => onSearchValue(event.target.value)}
          />
          {searchValue ? (
            <button type="button" className="mb-clear-search" aria-label="清空搜索" onClick={() => onSearchValue("")}>×</button>
          ) : (
            <kbd className="mb-search-kbd">/</kbd>
          )}
        </div>

        <div className="mb-tabs" role="tablist" aria-label="邮件分类">
          {selectedIds.length > 0 ? (
            <div className="mb-bulk-bar" role="toolbar" aria-label="批量操作">
              <strong className="mb-bulk-count">已选 {selectedIds.length} 封</strong>
              <button type="button" className="mb-bulk-pill" onClick={() => onBulkFlag("read")}>已读</button>
              <button type="button" className="mb-bulk-pill" onClick={() => onBulkFlag("unread")}>未读</button>
              <button type="button" className="mb-bulk-pill" onClick={() => onBulkFlag("star")}>星标</button>
              <button type="button" className="mb-bulk-pill" onClick={() => onBulkFlag("archive")}>归档</button>
              <span className="mb-bulk-spacer" />
              <button type="button" className="mb-link-btn" onClick={onClearSelection}>取消</button>
            </div>
          ) : TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? "mb-tab is-active" : "mb-tab"}
              onClick={() => onTab(item.id)}
            >
              {item.label}
              {item.id === "unread" && scopeUnread > 0 && <span className="mb-tab-count">{scopeUnread}</span>}
            </button>
          ))}
        </div>
      </header>

      {error && <div className="mb-pane-error" role="alert">{error}</div>}
      {loading && !result && <p className="mb-pane-status" role="status">正在加载邮件…</p>}
      {!loading && !error && messages.length === 0 && <p className="mb-empty">{emptyText}</p>}
      {messages.length > 0 && (
        <div
          className={selectedIds.length > 0 ? "mb-rows is-selecting" : "mb-rows"}
          role="listbox"
          aria-label="邮件流"
          ref={rowsRef}
        >
          {canVirtualize ? (
            <div className="mb-rows-inner" style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {virtualizer.getVirtualItems().map((item) => {
                const message = messages[item.index];
                return (
                  <div
                    key={message.id}
                    data-index={item.index}
                    ref={virtualizer.measureElement}
                    className="mb-row-wrap"
                    style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${item.start}px)` }}
                  >
                    <MailRow
                      message={message}
                      selected={message.id === selectedId}
                      checked={selectedIds.includes(message.id)}
                      accountColor={showAccountDot ? accountColor(message.accountId) : null}
                      onSelect={onSelect}
                      onFlag={onFlag}
                      onToggleSelect={onToggleSelect}
                    />
                  </div>
                );
              })}
            </div>
          ) : messages.map((message) => (
            <MailRow
              key={message.id}
              message={message}
              selected={message.id === selectedId}
              checked={selectedIds.includes(message.id)}
              accountColor={showAccountDot ? accountColor(message.accountId) : null}
              onSelect={onSelect}
              onFlag={onFlag}
              onToggleSelect={onToggleSelect}
            />
          ))}
        </div>
      )}
      {result?.hasMore && (
        <div className="mb-load-more">
          <button type="button" className="mb-link-btn" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? "加载中…" : `加载更多（已显示 ${messages.length} / ${result.total}）`}
          </button>
        </div>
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
          drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width, width };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          sectionRef.current?.style.setProperty("--mb-list-width", `${width}px`);
          event.preventDefault();
        }}
        onPointerMove={(event) => {
          const state = drag.current;
          if (!state || state.pointerId !== event.pointerId) return;
          state.width = clampWidth(state.startWidth + (event.clientX - state.startX));
          sectionRef.current?.style.setProperty("--mb-list-width", `${state.width}px`);
        }}
        onPointerUp={(event) => {
          const state = drag.current;
          if (!state) return;
          drag.current = null;
          event.currentTarget.releasePointerCapture?.(event.pointerId);
          sectionRef.current?.style.removeProperty("--mb-list-width");
          onResize(state.width);
        }}
        onPointerCancel={() => {
          const state = drag.current;
          drag.current = null;
          sectionRef.current?.style.removeProperty("--mb-list-width");
          if (state) onResize(state.width);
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

export default memo(MailStreamList);
