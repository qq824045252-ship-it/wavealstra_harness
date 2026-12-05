import { useState } from "react";
import type { DotsFolderAction, DotsFolderWatcherSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection, SettingsSelect } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

const actions: Array<{ value: DotsFolderAction; label: string }> = [
  { value: "notify", label: "只提醒" }, { value: "todo", label: "建待办" }, { value: "library", label: "归档资料库" },
];

/** #4 本地文件夹哨兵：只在有规则时挂原生监听，关掉就立刻释放句柄。 */
export default function DotsFolderWatcherSettings({ value, onSave }: {
  value: DotsFolderWatcherSettings;
  onSave(next: DotsFolderWatcherSettings): Promise<boolean>;
}) {
  const [path, setPath] = useState("");
  const [extensions, setExtensions] = useState("");
  const [error, setError] = useState("");
  const save = async (next: DotsFolderWatcherSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="文件夹哨兵" description="监听本地目录，新文件落盘（大小稳定后）按规则提醒。关闭开关或退出 MyBuddy 时会释放目录监听句柄。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用文件夹哨兵</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); if (!path.trim()) return;
      void save({ ...value, rules: [...value.rules, { id: `folder-${Date.now().toString(36)}`,
        name: path.trim().split(/[\\/]/u).pop() ?? path.trim(), path: path.trim(),
        extensions: extensions.split(/[,，\s]+/u).map(item => item.trim()).filter(Boolean), action: "notify" }] })
        .then(() => { setPath(""); setExtensions(""); }); }}>
      <SettingsInput label="目录路径" value={path} onChange={event => setPath(event.target.value)} placeholder="C:\\Users\\me\\Downloads" />
      <SettingsInput label="后缀过滤（可选）" value={extensions} onChange={event => setExtensions(event.target.value)} placeholder=".pdf, .xlsx, .png" />
      <button type="submit" className="btn" disabled={value.rules.length >= 20}>添加</button>
    </form>
    {value.rules.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name}</strong><div className="settings-field-hint">{item.path}{item.extensions.length ? ` · ${item.extensions.join(" ")}` : " · 全部文件"}</div></div>
      <div className="dots-google-account-actions">
        <SettingsSelect label="新文件动作" value={item.action}
          onChange={event => void save({ ...value, rules: value.rules.map(rule => rule.id === item.id
            ? { ...rule, action: event.target.value as DotsFolderAction } : rule) })}>
          {actions.map(action => <option key={action.value} value={action.value}>{action.label}</option>)}
        </SettingsSelect>
        <ResidentCapabilityTestBar capabilityId="folder-watch" targetId={item.id} label={item.name} />
        <button type="button" className="btn" onClick={() => void save({ ...value, rules: value.rules.filter(rule => rule.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.rules.length && <p className="settings-field-hint">先添加一个目录；「立即测试」会校验可读性并列出最近 3 个匹配文件。</p>}
    <div className="dots-google-times">
      <SettingsInput label="稳定等待（毫秒）" type="number" min={200} max={10000} step={100} value={value.settleMs}
        hint="复制中的文件要等大小不再变化才算落盘" onChange={event => void save({ ...value, settleMs: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="folder-watch" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
