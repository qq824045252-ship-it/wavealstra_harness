import { useEffect, useState } from "react";
import { inferImapPreset, type DotsImapSettings } from "@shared/dots-residents";
import type { DotsImapCredentialState, DotsImapDiscoveredServer } from "@shared/dots-imap-auth";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #3 通用 IMAP 邮箱 & CalDAV：只需填邮箱号与密码，主机/端口按域名或 MX/SRV 自动识别；密码只进 safeStorage 加密文件。 */
export default function DotsImapSettings({ value, onSave }: {
  value: DotsImapSettings;
  onSave(next: DotsImapSettings): Promise<boolean>;
}) {
  const [email, setEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [label, setLabel] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("993");
  const [caldav, setCaldav] = useState("");
  const [discovered, setDiscovered] = useState<DotsImapDiscoveredServer | null>(null);
  const [secrets, setSecrets] = useState<DotsImapCredentialState>();
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");

  const save = async (next: DotsImapSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const refresh = (): void => { void window.api?.dotsImapAuth.state().then(setSecrets).catch(() => setSecrets(undefined)); };
  useEffect(refresh, []);

  const onEmailChange = (nextEmail: string): void => {
    setEmail(nextEmail);
    const preset = inferImapPreset(nextEmail);
    if (preset) {
      setDiscovered({ ...preset, source: "preset" });
    } else {
      setDiscovered(null);
    }
  };

  const handleAddAccount = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const user = email.trim();
    if (!user || !user.includes("@")) {
      setError("请填写有效的邮箱地址。");
      return;
    }
    const manualHost = host.trim();
    if (manualHost.includes("@")) {
      setError("IMAP 主机应填服务器域名（如 imap.exmail.qq.com），不能填邮箱地址；留空可自动识别。");
      return;
    }
    if (newPassword && newPassword.length < 4) {
      setError("应用专用密码 / 授权码至少 4 位。");
      return;
    }
    setAdding(true);
    setError("");
    try {
      let detected: DotsImapDiscoveredServer | null = discovered;
      if (!manualHost) {
        detected = (await window.api?.dotsImapAuth.discover?.(user)) ?? discovered;
        setDiscovered(detected);
      }
      const finalHost = manualHost || detected?.host || "";
      if (!finalHost) {
        setShowAdvanced(true);
        setError(`未自动识别出「${user.split("@")[1]}」的邮件服务器，请在下方「高级设置」里填写 IMAP 主机。`);
        return;
      }
      const finalPort = Number(port) || detected?.port || 993;
      const finalLabel = label.trim() || detected?.provider || user;
      const finalCaldav = caldav.trim() || detected?.caldavUrl;
      const id = `imap-${Date.now().toString(36)}`;
      const ok = await onSave({
        ...value,
        enabled: true,
        accounts: [
          ...value.accounts,
          {
            id,
            label: finalLabel,
            imap: { host: finalHost, port: finalPort, secure: true, user },
            ...(finalCaldav ? { caldav: { url: finalCaldav } } : {}),
          },
        ],
      });
      if (!ok) {
        setError("保存失败，请重试。");
        return;
      }
      if (newPassword) {
        setSecrets(await window.api!.dotsImapAuth.save({ accountId: id, password: newPassword }));
      }
      setEmail("");
      setNewPassword("");
      setLabel("");
      setHost("");
      setPort("993");
      setCaldav("");
      setDiscovered(null);
      setShowAdvanced(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加邮箱失败。");
    } finally {
      setAdding(false);
    }
  };

  const savePassword = async (accountId: string): Promise<void> => {
    setError("");
    try {
      const password = passwords[accountId] ?? "";
      if (password.length < 4) { setError("请填写应用专用密码（不是登录密码）。"); return; }
      setSecrets(await window.api!.dotsImapAuth.save({ accountId, password }));
      setPasswords(current => ({ ...current, [accountId]: "" }));
    } catch (e) { setError(e instanceof Error ? e.message : "保存密码失败。"); }
  };

  return <SettingsSection title="邮箱与日历" description="只需填写邮箱地址与授权码（密码），服务器域名会自动按邮箱或企业域名 MX 记录识别；只读拉取邮件，不会标记已读。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用邮箱与日历</span>
    </label>
    {!secrets?.encryptionAvailable && secrets && <p role="alert">当前系统不支持安全存储，无法保存邮箱密码。</p>}
    <form className="dots-google-times" onSubmit={event => void handleAddAccount(event)}>
      <SettingsInput label="邮箱地址" value={email} onChange={event => onEmailChange(event.target.value)} placeholder="me@qq.com / name@company.com" />
      <SettingsInput label="授权码 / 应用专用密码" type="password" value={newPassword} onChange={event => setNewPassword(event.target.value)} placeholder="可留空稍后填" />
      <button type="submit" className="btn" disabled={adding || value.accounts.length >= 10}>{adding ? "识别并添加中…" : "添加邮箱"}</button>
      <button type="button" className="btn" onClick={() => setShowAdvanced(v => !v)}>{showAdvanced ? "收起高级设置" : "高级设置"}</button>
    </form>
    {discovered && <p className="settings-field-hint">已识别：{discovered.provider}（{discovered.host}:{discovered.port}）· {discovered.authGuide}</p>}
    {showAdvanced && (
      <div className="dots-google-times">
        <SettingsInput label="账号备注名（可选）" value={label} onChange={event => setLabel(event.target.value)} placeholder="如：工作邮箱" />
        <SettingsInput label="IMAP 主机（留空自动识别）" value={host} onChange={event => setHost(event.target.value)} placeholder="imap.example.com" />
        <SettingsInput label="端口" type="number" value={port} onChange={event => setPort(event.target.value)} />
        <SettingsInput label="CalDAV（可选）" value={caldav} onChange={event => setCaldav(event.target.value)} placeholder="https://example.com/caldav/" />
      </div>
    )}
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
    {!value.accounts.length && <p className="settings-field-hint">输入邮箱与授权码点「添加邮箱」即可；添加后点「立即测试」验证只读连接。</p>}
    <div className="dots-google-times">
      <SettingsInput label="检查间隔（分钟）" type="number" min={5} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="imap" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
