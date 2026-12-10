import { memo, useEffect, useState } from "react";
import { UiIcon } from "@mybuddy/shared/icons";
import type { MailAccount, MailGroup, MailSnapshot } from "@shared/mail-domain";
import { mailGroupViewId, parseMailView } from "@shared/mail-domain";
import { DesktopSectionRow } from "@/components/desktop/DesktopSection";

const AGGREGATE_VIEWS = [
  { view: "all", label: "全部收件箱", icon: "inbox", countKey: "all" },
  { view: "unread", label: "全部未读", icon: "mail", countKey: "unread" },
  { view: "starred", label: "星标重要", icon: "star", countKey: "starred" },
  { view: "sent", label: "已发送", icon: "send", countKey: "sent" },
] as const;

/** 拖拽账号时写进 dataTransfer 的自定义类型，避免和文本拖拽混淆。 */
const DRAG_TYPE = "application/x-mybuddy-mail-account";
const UNASSIGNED_KEY = "__unassigned__";

export interface MailboxSidebarProps {
  snapshot: MailSnapshot | null;
  view: string;
  /** 当前按账号筛选的 id；账号行据此显示「正在筛选」而不是和分组抢选中态。 */
  activeAccountId?: string | null;
  ready: boolean;
  syncing: boolean;
  onView: (view: string) => void;
  onCompose: () => void;
  onSync: () => void;
  onAddAccount: () => void;
  onAddGroup: () => void;
  onToggleGroupMuted: (group: MailGroup) => void;
  onSelectAccount: (group: MailGroup | null, account: MailAccount) => void;
  /** 打开账号设置（改服务器/授权码/分组/同步开关，或移除）。 */
  onEditAccount: (account: MailAccount) => void;
  /** 打开分组设置（改名/换色/静音/删除）。 */
  onEditGroup: (group: MailGroup) => void;
  /** 把账号拖到分组（null = 移出分组）。 */
  onMoveAccount: (accountId: string, groupId: string | null) => void;
}

/**
 * 邮箱左栏：聚合视图、分组/账号树、写邮件与同步入口。
 * 账号行可拖拽到分组上完成归类；点击账号则是「按账号筛选」。
 */
function MailboxSidebar({
  snapshot,
  view,
  activeAccountId = null,
  ready,
  syncing,
  onView,
  onCompose,
  onSync,
  onAddAccount,
  onAddGroup,
  onToggleGroupMuted,
  onSelectAccount,
  onEditAccount,
  onEditGroup,
  onMoveAccount,
}: MailboxSidebarProps): React.JSX.Element {
  // 展开状态持久化：切到别的模块再回来不会全部收起。
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem("mybuddy.mailbox.groups");
      return raw ? JSON.parse(raw) as Record<string, boolean> : {};
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem("mybuddy.mailbox.groups", JSON.stringify(expandedGroups));
    } catch {
      /* 隐私模式或配额满：忽略即可 */
    }
  }, [expandedGroups]);
  const [draggingAccount, setDraggingAccount] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const counts = snapshot?.counts ?? null;
  const groups = snapshot?.groups ?? [];
  const accounts = snapshot?.accounts ?? [];
  const parsed = parseMailView(view);
  const currentGroupId = parsed.kind === "group" ? parsed.groupId : null;
  const unassigned = accounts.filter((account) => !account.groupId);

  const groupIsOpen = (group: MailGroup): boolean => expandedGroups[group.id] ?? currentGroupId === group.id;

  /** 分组行与「未分组」标题都接受拖放；返回可直接摊开的 handler 集合。 */
  const dropProps = (group: MailGroup | null): Record<string, unknown> => {
    const key = group?.id ?? UNASSIGNED_KEY;
    return {
      onDragOver: (event: React.DragEvent<HTMLElement>) => {
        if (!draggingAccount) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropTarget(key);
      },
      onDragLeave: () => setDropTarget((current) => (current === key ? null : current)),
      onDrop: (event: React.DragEvent<HTMLElement>) => {
        event.preventDefault();
        const accountId = event.dataTransfer.getData(DRAG_TYPE) || draggingAccount;
        setDraggingAccount(null);
        setDropTarget(null);
        if (accountId) onMoveAccount(accountId, group?.id ?? null);
      },
    };
  };

  const accountRows = (group: MailGroup | null, list: MailAccount[]): React.JSX.Element[] =>
    list.map((account) => {
      const unread = counts?.byAccount[account.id] ?? 0;
      const label = account.label || account.email;
      return (
        <div key={account.id} className="mb-account-line">
          {/*
            拖拽只挂在左侧把手上：整行 draggable 会把「轻点切换账号」吞成拖拽，
            在触控板和鼠标上都是一次点击没反应的手感。
          */}
          <span
            className="mb-account-drag"
            role="button"
            tabIndex={-1}
            draggable={ready}
            title={`拖动 ${label} 到分组`}
            aria-label={`拖动 ${label} 到分组`}
            onDragStart={(event) => {
              event.dataTransfer.setData(DRAG_TYPE, account.id);
              event.dataTransfer.effectAllowed = "move";
              setDraggingAccount(account.id);
            }}
            onDragEnd={() => {
              setDraggingAccount(null);
              setDropTarget(null);
            }}
            onClick={(event) => event.stopPropagation()}
          >
            ⠿
          </span>
          <DesktopSectionRow
            className={draggingAccount === account.id ? "mb-account-row is-dragging" : "mb-account-row"}
            active={activeAccountId === account.id}
            title={account.lastError
              ?? `${label} <${account.email}> · 点击只看这个邮箱（再点一次取消）· 可拖到分组`}
            onClick={() => onSelectAccount(group, account)}
            icon={<span
              className={account.status === "error" || account.lastError ? "mb-dot mb-dot--account is-error" : "mb-dot mb-dot--account"}
              style={account.status === "error" || account.lastError
                ? undefined
                : { background: account.color ?? "var(--palette-accent)" }}
            />}
            meta={unread > 0 ? <span className="mb-count">{unread}</span> : undefined}
          >
            {/* 显示名优先：重命名后立刻能在侧栏看到，email 只在没有名字时顶上。 */}
            <span className={account.label && account.label !== account.email ? "mb-account-label" : undefined}>
              {account.label && account.label !== account.email ? account.label : account.email}
            </span>
          </DesktopSectionRow>
          <button
            type="button"
            className="mb-account-more"
            title={`设置 ${label}`}
            aria-label={`设置 ${label}`}
            onClick={(event) => { event.stopPropagation(); onEditAccount(account); }}
          >
            ⋯
          </button>
        </div>
      );
    });

  return (
    <div className="mb-sidebar">
      <div className="mb-sidebar-top">
        <button type="button" className="mb-compose-btn" disabled={!ready || accounts.length === 0} onClick={onCompose}>
          <UiIcon name="edit" size={13} />
          写邮件
        </button>
        <button
          type="button"
          className="mb-icon-btn"
          disabled={!ready || syncing}
          onClick={onSync}
          title={syncing ? "正在同步邮箱" : "同步邮箱"}
          aria-label={syncing ? "正在同步邮箱" : "同步邮箱"}
        >
          <UiIcon name="refresh" size={14} className={syncing ? "mb-spin" : undefined} />
        </button>
      </div>

      <div className="mb-sidebar-scroll">
        {AGGREGATE_VIEWS.map(({ view: target, label, icon, countKey }) => {
          const count = counts?.[countKey] ?? 0;
          return (
            <DesktopSectionRow
              key={target}
              // 账号筛选生效时，视图行不再算「选中」，避免同时高亮两行。
              active={view === target && !activeAccountId}
              onClick={() => onView(target)}
              icon={<UiIcon name={icon} size={14} />}
              meta={<span className={count > 0 ? "mb-count" : "mb-count mb-count--empty"}>{count}</span>}
            >
              {label}
            </DesktopSectionRow>
          );
        })}

        <div className="desktop-section-group">分组</div>
        {groups.length === 0 && <p className="mb-note">还没有分组。用下方「+ 分组」建一个。</p>}
        {groups.map((group) => {
          const open = groupIsOpen(group);
          const unread = counts?.byGroup[group.id] ?? 0;
          const groupAccounts = accounts.filter((account) => account.groupId === group.id);
          const isDropTarget = dropTarget === group.id;
          return (
            <div
              className={`mb-group-block${isDropTarget ? " is-drop-target" : ""}`}
              key={group.id}
              {...dropProps(group)}
            >
              <div className="mb-group-row">
                <button
                  type="button"
                  className="mb-group-toggle"
                  aria-expanded={open}
                  aria-label={`${open ? "收起" : "展开"}分组「${group.name}」`}
                  onClick={() => setExpandedGroups((previous) => ({ ...previous, [group.id]: !open }))}
                >
                  <UiIcon name={open ? "chevron-down" : "chevron-right"} size={11} />
                </button>
                <DesktopSectionRow
                  className="mb-group-name"
                  active={view === mailGroupViewId(group.id) && !activeAccountId}
                  title={group.muted ? `${group.name}（已静音）` : `${group.name} · 可把账号拖到这里`}
                  onClick={() => onView(mailGroupViewId(group.id))}
                  icon={<span className="mb-dot" style={{ background: group.color ?? "var(--palette-accent)" }} />}
                  meta={unread > 0 ? <span className="mb-count">{unread}</span> : undefined}
                >
                  {group.name}
                </DesktopSectionRow>
                <button
                  type="button"
                  className={group.muted ? "mb-mute is-muted" : "mb-mute"}
                  aria-pressed={group.muted}
                  title={group.muted ? `取消静音分组「${group.name}」` : `静音分组「${group.name}」`}
                  aria-label={group.muted ? `取消静音分组「${group.name}」` : `静音分组「${group.name}」`}
                  disabled={!ready}
                  onClick={() => onToggleGroupMuted(group)}
                >
                  <UiIcon name="notifications" size={12} />
                </button>
                <button
                  type="button"
                  className="mb-group-more"
                  title={`设置分组「${group.name}」`}
                  aria-label={`设置分组「${group.name}」`}
                  onClick={() => onEditGroup(group)}
                >
                  ⋯
                </button>
              </div>
              {open && (
                <div className="mb-group-accounts">
                  {groupAccounts.length === 0 ? (
                    <p className="mb-note mb-account-empty">拖一个邮箱到这里</p>
                  ) : (
                    accountRows(group, groupAccounts)
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* 未分组落点常驻：账号全在分组里时也要能把它们拖回来。 */}
        {accounts.length > 0 && (
          <div className={`mb-group-block${dropTarget === UNASSIGNED_KEY ? " is-drop-target" : ""}`} {...dropProps(null)}>
            <div className="desktop-section-group">未分组</div>
            <div className="mb-group-accounts">
              {unassigned.length > 0
                ? accountRows(null, unassigned)
                : <p className="mb-note mb-account-empty">把邮箱拖到这里即可移出分组</p>}
            </div>
          </div>
        )}
        {accounts.length > 0 && <p className="mb-note mb-drag-hint">拖动邮箱到分组即可归类。</p>}
      </div>

      <div className="mb-sidebar-footer">
        <DesktopSectionRow onClick={onAddAccount} disabled={!ready}>
          + 添加邮箱
        </DesktopSectionRow>
        <DesktopSectionRow onClick={onAddGroup} disabled={!ready}>
          + 分组
        </DesktopSectionRow>
      </div>
    </div>
  );
}

export default memo(MailboxSidebar);
