import { useEffect, useState } from "react";
import type { DotsImapSettings } from "@shared/dots-residents";
import type { DotsImapCredentialState } from "@shared/dots-imap-auth";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #3 通用 IMAP 邮箱 & CalDAV：主机/账号进 settings.json，密码只进 safeStorage 加密文件。 */
export default function DotsImapSettings({ value, onSave }: {
  value: DotsImapSettings;
  onSave(next: DotsImapSettings): Promise<boolean>;
}) {
  const [label, setLabel] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("993");
  const [user, setUser] = useState("");
  const [caldav, setCaldav] = useState("");
  const [secrets, setSecrets] = useState<DotsImapCredentialState>();
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const save = async (next: DotsImapSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const refresh = (): void => { void window.api?.dotsImapAuth.state().then(setSecrets).catch(() => setSecrets(undefined)); };
  useEffect(refresh, []);
  const savePassword = async (accountId: string): Promise<void> => {
    setError("");
    try {
      const password = passwords[accountId] ?? "";
      if (password.length < 4) { setError("请填写应用专用密码（不是登录密码）。"); return; }
      setSecrets(await window.api!.dotsImapAuth.save({ accountId, password }));
      setPasswords(current => ({ ...current, [accountId]: "" }));
    } catch (e) { setError(e instanceof Error ? e.message : "保存密码失败。"); }
  };
  return <SettingsSection title="邮箱与日历" description="IMAP 只读拉取最近邮件，CalDAV 读取日程。密码用 safeStorage 加密单独存盘；不会把邮件标记为已读。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用邮箱与日历</span>
    </label>
    {!secrets?.encryptionAvailable && secrets && <p role="alert">当前系统不支持安全存储，无法保存邮箱密码。</p>}
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); if (!host.trim() || !user.trim()) return;
      const id = `imap-${Date.now().toString(36)}`;
      void save({ ...value, accounts: [...value.accounts, { id, label: label.trim() || user.trim(),
        imap: { host: host.trim(), port: Number(port) || 993, secure: true, user: user.trim() },
        ...(caldav.trim() ? { caldav: { url: caldav.trim() } } : {}) }] })
        .then(() => { setLabel(""); setHost(""); setUser(""); setCaldav(""); }); }}>
      <SettingsInput label="账号名" value={label} onChange={event => setLabel(event.target.value)} placeholder="如：工作邮箱" />
      <SettingsInput label="IMAP 主机" value={host} onChange={event => setHost(event.target.value)} placeholder="imap.example.com" />
      <SettingsInput label="端口" type="number" value={port} onChange={event => setPort(event.target.value)} />
      <SettingsInput label="账号" value={user} onChange={event => setUser(event.target.value)} placeholder="me@example.com" />
      <SettingsInput label="CalDAV（可选）" value={caldav} onChange={event => setCaldav(event.target.value)} placeholder="https://example.com/caldav/calendars/me/" />
      <button type="submit" className="btn" disabled={value.accounts.length >= 10}>添加</button>
    </form>
    {value.accounts.map(account => <div className="dots-google-account" key={account.id}>
      <div><strong>{account.label}</strong>
        <div className="settings-field-hint">{account.imap.host}:{account.imap.port} · {account.imap.user}
          {account.caldav ? " · 含 CalDAV" : ""} · {secrets?.accounts.find(item => item.id === account.id)?.hasPassword ? "密码已保存" : "还没有密码"}</div></div>
      <div className="dots-google-account-actions">
        <SettingsInput label="应用专用密码" type="password" value={passwords[account.id] ?? ""}
          onChange={event => setPasswords(current => ({ ...current, [account.id]: event.target.value }))} />
        <button type="button" className="btn" onClick={() => void savePassword(account.id)}>保存密码</button>
        <ResidentCapabilityTestBar capabilityId="imap" targetId={account.id} label={account.label} />
        <button type="button" className="btn" onClick={() => { void window.api?.dotsImapAuth.clear(account.id).then(setSecrets);
          void save({ ...value, accounts: value.accounts.filter(item => item.id !== account.id) }); }}>移除</button>
      </div>
    </div>)}
    {!value.accounts.length && <p className="settings-field-hint">先添加账号并保存应用专用密码；「立即测试」会真的登录一次并只读拉取两封主题。</p>}
    <div className="dots-google-times">
      <SettingsInput label="检查间隔（分钟）" type="number" min={5} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="imap" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
