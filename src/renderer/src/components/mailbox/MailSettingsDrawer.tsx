import type { MailAccount, MailGroup, MailSnapshot } from "@shared/mail-domain";
import { UiIcon } from "@mybuddy/shared/icons";

export interface MailSettingsDrawerProps {
  snapshot: MailSnapshot | null;
  accounts: MailAccount[];
  groups: MailGroup[];
  onClose: () => void;
  onAddAccount: () => void;
  onAddGroup: () => void;
  onEditAccount: (account: MailAccount) => void;
  onEditGroup: (group: MailGroup) => void;
  onMoveAccount: (accountId: string, groupId: string | null) => void;
  onToggleDotsRead: (account: MailAccount) => void;
  onToggleGroupMuted: (group: MailGroup) => void;
}

/**
 * 右侧滑出的「账号与分组管理」抽屉。
 *
 * 常驻侧栏被砍掉后，低频管理全部收在这里；每个账号直接把
 * 「允许 AI / Dots 读取」（`allowDotsRead`）做成一级开关，隐私边界一眼可见。
 */
export default function MailSettingsDrawer({
  snapshot,
  accounts,
  groups,
  onClose,
  onAddAccount,
  onAddGroup,
  onEditAccount,
  onEditGroup,
  onMoveAccount,
  onToggleDotsRead,
  onToggleGroupMuted,
}: MailSettingsDrawerProps): React.JSX.Element {
  const counts = snapshot?.counts;
  return (
    <div
      className="mb-drawer-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <aside className="mb-drawer" role="dialog" aria-modal="true" aria-label="账号与分组管理">
        <header className="mb-drawer-head">
          <div>
            <h3>账号与分组</h3>
            <p>低频设置都收在这里；日常收发只留双栏。</p>
          </div>
          <button type="button" className="mb-icon-btn" aria-label="关闭设置" onClick={onClose}>×</button>
        </header>

        <div className="mb-drawer-scroll">
          <section className="mb-drawer-section">
            <h4>邮箱账号</h4>
            {accounts.length === 0 && <p className="mb-note">还没有邮箱账号，先添加一个。</p>}
            {accounts.map((account) => {
              const unread = counts?.byAccount[account.id] ?? 0;
              return (
                <div className="mb-drawer-account" key={account.id}>
                  <span
                    className={account.status === "error" || account.lastError ? "mb-dot mb-dot--account is-error" : "mb-dot mb-dot--account"}
                    style={account.status === "error" || account.lastError ? undefined : { background: account.color ?? "var(--palette-accent)" }}
                  />
                  <div className="mb-drawer-account-info">
                    <strong>{account.label || account.email}</strong>
                    <small>{account.email} · {account.providerLabel}{unread > 0 ? ` · ${unread} 未读` : ""}</small>
                  </div>
                  <select
                    className="mb-drawer-select"
                    aria-label={`${account.label || account.email} 所属分组`}
                    value={account.groupId ?? ""}
                    onChange={(event) => onMoveAccount(account.id, event.target.value || null)}
                  >
                    <option value="">未分组</option>
                    {groups.map((group) => (
                      <option key={group.id} value={group.id}>{group.name}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="mb-icon-btn"
                    aria-label={`设置 ${account.label || account.email}`}
                    title="服务器 / 授权码 / 移除"
                    onClick={() => onEditAccount(account)}
                  >
                    ⋯
                  </button>
                  {/* AI 读取权限：一级开关，不再藏进账号编辑弹窗。 */}
                  <label className="mb-ai-switch" title="允许 AI / Dots 读取这个邮箱">
                    <input
                      type="checkbox"
                      checked={account.allowDotsRead}
                      onChange={() => onToggleDotsRead(account)}
                    />
                    <span className="mb-ai-switch-track" aria-hidden="true" />
                    <span className="mb-ai-switch-label">允许 AI 读取</span>
                  </label>
                </div>
              );
            })}
            <button type="button" className="mb-drawer-add" onClick={onAddAccount}>
              <UiIcon name="add" size={12} />
              添加邮箱
            </button>
          </section>

          <section className="mb-drawer-section">
            <h4>分组</h4>
            {groups.length === 0 && <p className="mb-note">还没有分组。分组用来把邮箱归到一起，也可以整体静音。</p>}
            {groups.map((group) => (
              <div className="mb-drawer-group" key={group.id}>
                <span className="mb-dot" style={{ background: group.color ?? "var(--palette-accent)" }} />
                <span className="mb-drawer-group-name">{group.name}</span>
                <span className="mb-drawer-group-count">{counts?.byGroup[group.id] ?? 0} 未读</span>
                <button
                  type="button"
                  className={group.muted ? "mb-mute is-muted" : "mb-mute"}
                  aria-pressed={group.muted}
                  title={group.muted ? "取消静音" : "静音这个分组（不进 Dots）"}
                  onClick={() => onToggleGroupMuted(group)}
                >
                  <UiIcon name="notifications" size={12} />
                </button>
                <button type="button" className="mb-icon-btn" aria-label={`设置分组 ${group.name}`} onClick={() => onEditGroup(group)}>⋯</button>
              </div>
            ))}
            <button type="button" className="mb-drawer-add" onClick={onAddGroup}>
              <UiIcon name="add" size={12} />
              新建分组
            </button>
          </section>
        </div>
      </aside>
    </div>
  );
}
