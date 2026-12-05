import { useState } from "react";
import { dotsLogWatchDefaultPattern, type DotsLogWatchSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #24 本地日志异常哨兵：按 inode + 偏移增量尾读，轮转自动归零，命中按冷却合并。 */
export default function DotsLogWatchSettings({ value, onSave }: {
  value: DotsLogWatchSettings;
  onSave(next: DotsLogWatchSettings): Promise<boolean>;
}) {
  const [path, setPath] = useState("");
  const [pattern, setPattern] = useState(dotsLogWatchDefaultPattern);
  const [error, setError] = useState("");
  const save = async (next: DotsLogWatchSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="日志哨兵" description="盯着本地日志追加内容，命中关键字时截取上下文提醒。文件被轮转或截断会自动从头读，冷却窗口内不重复刷屏。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用日志哨兵</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); if (!path.trim()) return;
      void save({ ...value, files: [...value.files, { id: `log-${Date.now().toString(36)}`,
        name: path.trim().split(/[\\/]/u).pop() ?? path.trim(), path: path.trim(),
        pattern: pattern.trim() || dotsLogWatchDefaultPattern, cooldownMinutes: 10 }] })
        .then(() => { setPath(""); }); }}>
      <SettingsInput label="日志路径" value={path} onChange={event => setPath(event.target.value)} placeholder="C:\\logs\\app.log" />
      <SettingsInput label="匹配正则" value={pattern} onChange={event => setPattern(event.target.value)} hint="默认 ERROR|FATAL|PANIC|Unhandled" />
      <button type="submit" className="btn" disabled={value.files.length >= 20}>添加</button>
    </form>
    {value.files.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name}</strong><div className="settings-field-hint">{item.path} · /{item.pattern}/ · 冷却 {item.cooldownMinutes} 分钟</div></div>
      <div className="dots-google-account-actions">
        <ResidentCapabilityTestBar capabilityId="log-watch" targetId={item.id} label={item.name} />
        <button type="button" className="btn" onClick={() => void save({ ...value, files: value.files.filter(entry => entry.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.files.length && <p className="settings-field-hint">先添加一个日志文件；「立即测试」会跑一次正则，且不推进已读偏移。</p>}
    <div className="dots-google-times">
      <SettingsInput label="检查间隔（分钟）" type="number" min={1} max={120} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="log-watch" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
