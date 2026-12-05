import { useState } from "react";
import type { DotsMediaFeedSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #7 视频/播客追更：频道 RSS/Atom + Show Notes 要点提炼。 */
export default function DotsMediaFeedSettings({ value, onSave }: {
  value: DotsMediaFeedSettings;
  onSave(next: DotsMediaFeedSettings): Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const save = async (next: DotsMediaFeedSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="视频与播客" description="订阅频道 Atom / 播客 RSS，新一期出现时用 Show Notes 提炼三句话要点与关键时间戳。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用追更</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); if (!url.trim()) return;
      void save({ ...value, channels: [...value.channels, { id: `media-${Date.now().toString(36)}`,
        name: name.trim() || url.trim(), url: url.trim(), summarize: true }] }).then(() => { setName(""); setUrl(""); }); }}>
      <SettingsInput label="频道名" value={name} onChange={event => setName(event.target.value)} placeholder="如：某播客" />
      <SettingsInput label="RSS / Atom 地址" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://example.com/feed.xml" />
      <button type="submit" className="btn" disabled={value.channels.length >= 20}>添加</button>
    </form>
    {value.channels.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name}</strong><div className="settings-field-hint">{item.url}{item.summarize ? " · 提炼要点" : ""}</div></div>
      <div className="dots-google-account-actions">
        <label className="dots-config-check"><input type="checkbox" checked={item.summarize}
          onChange={event => void save({ ...value, channels: value.channels.map(channel => channel.id === item.id
            ? { ...channel, summarize: event.target.checked } : channel) })} /><span>提炼要点</span></label>
        <button type="button" className="btn" onClick={() => void save({ ...value, channels: value.channels.filter(channel => channel.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.channels.length && <p className="settings-field-hint">先添加一个频道；「立即测试」会拉最新一期并试着提炼要点。</p>}
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="media-feed" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
