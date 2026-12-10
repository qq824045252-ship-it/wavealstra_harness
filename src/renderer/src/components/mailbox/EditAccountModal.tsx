import { useState } from "react";
import { createPortal } from "react-dom";
import type { MailAccount, MailAccountInput, MailGroup } from "@shared/mail-domain";
import type { MailApi, MailTestAccountResult } from "@shared/mail-ipc";
import { mailErrorMessage } from "./mailClient";

export interface EditAccountModalProps {
  client: MailApi;
  account: MailAccount;
  groups: MailGroup[];
  onClose: () => void;
  onCompleted: (message: string) => void;
}

/**
 * 已添加账号的设置：改服务器 / 改授权码 / 换分组 / 开关同步与 Dots 读取 / 移除。
 *
 * 密码框留空表示「不修改」，避免每次改个分组都要重填授权码。
 */
export default function EditAccountModal({
  client,
  account,
  groups,
  onClose,
  onCompleted,
}: EditAccountModalProps): React.JSX.Element {
  const [label, setLabel] = useState(account.label);
  const [groupId, setGroupId] = useState(account.groupId ?? "");
  const [imapHost, setImapHost] = useState(account.imap?.host ?? "");
  const [imapPort, setImapPort] = useState(account.imap ? String(account.imap.port) : "993");
  const [imapSecure, setImapSecure] = useState(account.imap?.secure ?? true);
  const [smtpHost, setSmtpHost] = useState(account.smtp?.host ?? "");
  const [smtpPort, setSmtpPort] = useState(account.smtp ? String(account.smtp.port) : "465");
  const [smtpSecure, setSmtpSecure] = useState(account.smtp?.secure ?? true);
  const [username, setUsername] = useState(account.username ?? "");
  const [password, setPassword] = useState("");
  const [allowDotsRead, setAllowDotsRead] = useState(account.allowDotsRead);
  const [syncEnabled, setSyncEnabled] = useState(account.syncEnabled);
  const [busy, setBusy] = useState<null | "save" | "test" | "remove">(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<MailTestAccountResult | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const onlyImap = account.protocol === "imap";

  const buildInput = (): MailAccountInput => ({
    groupId: groupId || null,
    email: account.email,
    label: label.trim() || account.email,
    protocol: account.protocol,
    providerKey: account.providerKey,
    providerLabel: account.providerLabel,
    imap: onlyImap && imapHost.trim()
      ? { host: imapHost.trim(), port: Number(imapPort) || 993, secure: imapSecure }
      : account.imap,
    smtp: onlyImap && smtpHost.trim()
      ? { host: smtpHost.trim(), port: Number(smtpPort) || 465, secure: smtpSecure, ...(account.smtp?.requireTls ? { requireTls: true } : {}) }
      : account.smtp,
    oauth: account.oauth,
    username: username.trim() || account.username || account.email,
    allowDotsRead,
    syncEnabled,
    color: account.color,
    ...(password ? { password } : {}),
  });

  const save = async (): Promise<void> => {
    if (busy) return;
    setBusy("save");
    setError(null);
    try {
      await client.updateAccount({ id: account.id, input: buildInput() });
      onCompleted(`已保存「${label.trim() || account.email}」`);
      onClose();
    } catch (cause) {
      setError(mailErrorMessage(cause, "保存失败。"));
    } finally {
      setBusy(null);
    }
  };

  const test = async (): Promise<void> => {
    if (busy) return;
    setBusy("test");
    setError(null);
    setReport(null);
    try {
      setReport(password ? await client.testAccount({ draft: buildInput() }) : await client.testAccount({ accountId: account.id }));
    } catch (cause) {
      setError(mailErrorMessage(cause, "测试连接失败。"));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (): Promise<void> => {
    if (busy) return;
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setBusy("remove");
    setError(null);
    try {
      await client.removeAccount(account.id);
      onCompleted(`已移除「${label.trim() || account.email}」`);
      onClose();
    } catch (cause) {
      setError(mailErrorMessage(cause, "移除失败。"));
    } finally {
      setBusy(null);
    }
  };

  return createPortal(
    <div
      className="mb-overlay"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}
    >
      <section className="mb-dialog" role="dialog" aria-modal="true" aria-labelledby="mb-edit-account-title">
        <header className="mb-dialog-head">
          <div>
            <h2 id="mb-edit-account-title">邮箱设置</h2>
            <p>{account.email}</p>
          </div>
          <button type="button" className="mb-dialog-close" aria-label="关闭" onClick={onClose}>×</button>
        </header>

        <div className="mb-dialog-body">
          <div className="mb-field-row">
            <label className="mb-field">
              <span>显示名称</span>
              <input type="text" value={label} onChange={(event) => setLabel(event.target.value)} />
            </label>
            <label className="mb-field">
              <span>分组</span>
              <select value={groupId} onChange={(event) => setGroupId(event.target.value)}>
                <option value="">未分组</option>
                {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
              </select>
            </label>
          </div>

          {onlyImap ? (
            <>
              <div className="mb-field-row">
                <label className="mb-field">
                  <span>IMAP 服务器</span>
                  <input type="text" value={imapHost} onChange={(event) => setImapHost(event.target.value)} />
                </label>
                <label className="mb-field">
                  <span>IMAP 端口</span>
                  <input type="text" inputMode="numeric" value={imapPort} onChange={(event) => setImapPort(event.target.value)} />
                </label>
              </div>
              <label className="mb-check">
                <input type="checkbox" checked={imapSecure} onChange={(event) => setImapSecure(event.target.checked)} />
                IMAP 直连 TLS（993 / 994）
              </label>
              <div className="mb-field-row">
                <label className="mb-field">
                  <span>SMTP 服务器</span>
                  <input type="text" value={smtpHost} onChange={(event) => setSmtpHost(event.target.value)} />
                </label>
                <label className="mb-field">
                  <span>SMTP 端口</span>
                  <input type="text" inputMode="numeric" value={smtpPort} onChange={(event) => setSmtpPort(event.target.value)} />
                </label>
              </div>
              <label className="mb-check">
                <input type="checkbox" checked={smtpSecure} onChange={(event) => setSmtpSecure(event.target.checked)} />
                SMTP 直连 TLS（465 / 994）
              </label>
              <div className="mb-field-row">
                <label className="mb-field">
                  <span>登录名</span>
                  <input type="text" value={username} onChange={(event) => setUsername(event.target.value)} />
                </label>
                <label className="mb-field">
                  <span>新授权码（留空 = 不修改）</span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={password}
                    placeholder="只在需要换授权码时填写"
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </label>
              </div>
            </>
          ) : (
            <p className="mb-field-hint">
              这是 OAuth 账号：授权过期时移除后重新添加即可。{password ? "" : "（这里不能改授权码）"}
            </p>
          )}

          <label className="mb-check">
            <input type="checkbox" checked={syncEnabled} onChange={(event) => setSyncEnabled(event.target.checked)} />
            自动同步这个账号
          </label>
          <label className="mb-check">
            <input type="checkbox" checked={allowDotsRead} onChange={(event) => setAllowDotsRead(event.target.checked)} />
            允许 Dots 常驻读取（关闭后这个邮箱不进模型上下文）
          </label>

          {report && (
            <ul className="mb-test-report" aria-label="连接测试结果">
              {report.checks.map((check) => (
                <li key={check.label} className={check.ok ? "is-ok" : "is-bad"}>
                  <span>{check.ok ? "✓" : "✗"} {check.label}</span>
                  <span className="mb-test-detail">{check.detail}</span>
                </li>
              ))}
            </ul>
          )}
          {error && <div className="mb-dialog-error" role="alert">{error}</div>}
        </div>

        <footer className="mb-dialog-foot">
          <button type="button" className="mb-detail-btn mb-danger" disabled={busy !== null} onClick={() => void remove()}>
            {confirmRemove ? "确认移除" : "移除账号"}
          </button>
          <button type="button" className="mb-detail-btn" disabled={busy !== null} onClick={() => void test()}>
            {busy === "test" ? "测试中…" : "测试连接"}
          </button>
          <button type="button" className="mb-detail-btn" disabled={busy !== null} onClick={onClose}>取消</button>
          <button type="button" className="mb-detail-btn" disabled={busy !== null} onClick={() => void save()}>
            {busy === "save" ? "保存中…" : "保存"}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
