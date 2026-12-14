import type {
  MailAccount,
  MailAccountHealth,
  MailGroup,
  MailSnapshot,
  MailSyncSettings,
  MailSyncStatus,
} from "@shared/mail-domain";
import { MAIL_SYNC_INTERVALS } from "@shared/mail-domain";
import { UiIcon } from "@mybuddy/shared/icons";
import {
  MAIL_CONNECTION_TEXT,
  formatMailAge,
  formatMailCountdown,
  mailConnectionTone,
} from "./mailFormat";

export interface MailSettingsDrawerProps {
  snapshot: MailSnapshot | null;
  accounts: MailAccount[];
  groups: MailGroup[];
  /** 自动刷新配置 + 每个账号通没通。 */
  sync: MailSyncStatus | null;
  /** 页面级时钟：相对时间（几分钟前/后）随它推进。 */
  now: number;
  /** 正在刷新的账号 id（按钮转圈 + 禁用）。 */
  refreshingAccountIds: string[];
  /** 单独刷新一个邮箱。 */
  onSyncAccount: (accountId: string) => void;
  /** 保存自动刷新设置（开关 / 间隔）。 */
  onUpdateSync: (patch: Partial<MailSyncSettings>) => void;
  savingSync: boolean;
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
  sync,
  now,
  refreshingAccountIds,
  onSyncAccount,
  onUpdateSync,
  savingSync,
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
  const healthByAccount = new Map<string, MailAccountHealth>(
    (sync?.accounts ?? []).map((health) => [health.accountId, health]),
  );
  const lastSyncAt = (sync?.accounts ?? []).reduce<number | null>(
    (latest, health) => (health.lastSyncAt && (!latest || health.lastSyncAt > latest) ? health.lastSyncAt : latest),
    null,
  );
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
              const health = healthByAccount.get(account.id);
              const refreshing = refreshingAccountIds.includes(account.id) || health?.state === "syncing";
              const broken = health?.state === "error" || health?.state === "auth-required";
              return (
                <div className="mb-drawer-account" key={account.id}>
                  <span
                    className={broken ? "mb-dot mb-dot--account is-error" : "mb-dot mb-dot--account"}
                    style={broken ? undefined : { background: account.color ?? "var(--palette-accent)" }}
                  />
                  <div className="mb-drawer-account-info">
                    <strong>{account.label || account.email}</strong>
                    <small>{account.email} · {account.providerLabel}{unread > 0 ? ` · ${unread} 未读` : ""}</small>
                    {/* 状态与时间写在同一行：用户问的正是「到底通没通、上次是什么时候」。 */}
                    <small className={`mb-drawer-health is-${health ? mailConnectionTone(health.state) : "muted"}`}>
                      {health ? MAIL_CONNECTION_TEXT[health.state] : "状态未知"}
                      {health?.lastSyncAt ? ` · 刷新于 ${formatMailAge(health.lastSyncAt, now)}` : ""}
                      {health?.retryAt ? ` · ${formatMailCountdown(health.retryAt, now)}重试` : ""}
                    </small>
                    {broken && health?.error && (
                      <small className="mb-drawer-health-error">{health.error}</small>
                    )}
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
                    aria-label={`刷新 ${account.label || account.email}`}
                    title={account.syncEnabled ? "立即刷新这个邮箱" : "这个邮箱已暂停同步"}
                    disabled={!account.syncEnabled || refreshing}
                    onClick={() => onSyncAccount(account.id)}
                  >
                    <UiIcon name="refresh" size={12} className={refreshing ? "mb-spin" : undefined} />
                  </button>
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

          {/* 自动刷新：以前固定 10 分钟、没地方改，也没有任何地方说明「到底会不会自己刷」。 */}
          <section className="mb-drawer-section">
            <h4>刷新</h4>
            <div className="mb-drawer-sync">
              <label className="mb-ai-switch" title="到点自动拉取新邮件">
                <input
                  type="checkbox"
                  checked={sync?.autoSyncEnabled ?? true}
                  disabled={savingSync}
                  onChange={() => onUpdateSync({ autoSyncEnabled: !(sync?.autoSyncEnabled ?? true) })}
                />
                <span className="mb-ai-switch-track" aria-hidden="true" />
                <span className="mb-ai-switch-label">自动刷新</span>
              </label>
              <select
                className="mb-drawer-select"
                aria-label="自动刷新间隔"
                value={sync?.intervalMinutes ?? 10}
                disabled={savingSync || !(sync?.autoSyncEnabled ?? true)}
                onChange={(event) => onUpdateSync({ intervalMinutes: Number(event.target.value) })}
              >
                {MAIL_SYNC_INTERVALS.map((minutes) => (
                  <option key={minutes} value={minutes}>每 {minutes} 分钟</option>
                ))}
              </select>
            </div>
            <p className="mb-note">
              {sync
                ? sync.autoSyncEnabled
                  ? `上次刷新 ${formatMailAge(lastSyncAt, now)}；${sync.nextSyncAt ? `${formatMailCountdown(sync.nextSyncAt, now)}自动刷新` : "下一轮正在排队"}。`
                  : "自动刷新已关闭：只有点刷新按钮才会连服务器。"
                : "刷新设置读取中…"}
            </p>
            <p className="mb-note">IMAP 邮箱间隔别设太短（1 分钟容易触发服务商限流）；Gmail / Outlook 走接口，短一点没关系。</p>
            <p className="mb-note">单个邮箱也可以单独刷新：在账号行的刷新按钮，或顶部范围切到该邮箱后点刷新。</p>
          </section>
        </div>
      </aside>
    </div>
  );
}
