import { useState } from "react";
import type { DotsWebWatchSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #2 无 RSS 网页变更：抓取走 SSRF 守卫，正文稳定化后比 hash。 */
export default function DotsWebWatchSettings({ value, onSave }: {
  value: DotsWebWatchSettings;
  onSave(next: DotsWebWatchSettings): Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const save = async (next: DotsWebWatchSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="网页变更" description="没有 RSS 的页面也能盯：剥离脚本与样式、稳定化时间戳后比较正文，只有实质变化才推送。只能监控公网地址。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用网页变更监控</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); if (!url.trim()) return;
      void save({ ...value, items: [...value.items, { id: `web-${Date.now().toString(36)}`,
        name: name.trim() || url.trim(), url: url.trim(), ...(note.trim() ? { note: note.trim() } : {}) }] })
        .then(() => { setName(""); setUrl(""); setNote(""); }); }}>
      <SettingsInput label="名称" value={name} onChange={event => setName(event.target.value)} placeholder="如：Pi 更新日志" />
      <SettingsInput label="URL" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://example.com/changelog" />
      <SettingsInput label="关注点（可选）" value={note} onChange={event => setNote(event.target.value)} placeholder="价格 / 新版本 / 公告" />
      <button type="submit" className="btn" disabled={value.items.length >= 20}>添加</button>
    </form>
    {value.items.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name}</strong><div className="settings-field-hint">{item.url}{item.note ? ` · 关注：${item.note}` : ""}</div></div>
      <div className="dots-google-account-actions">
        <ResidentCapabilityTestBar capabilityId="web-watch" targetId={item.id} label={item.name} />
        <button type="button" className="btn" onClick={() => void save({ ...value, items: value.items.filter(entry => entry.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.items.length && <p className="settings-field-hint">先添加一个页面；「立即测试」会现场抓取，显示 HTTP 状态、正文字符数与前 150 字预览。</p>}
    <div className="dots-google-times">
      <SettingsInput label="检查间隔（分钟）" type="number" min={15} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="web-watch" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
