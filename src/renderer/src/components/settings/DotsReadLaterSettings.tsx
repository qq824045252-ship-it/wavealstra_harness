import { useEffect, useState } from "react";
import type { DotsReadLaterSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

interface QueueRow { id: string; url: string; title?: string; status?: string; summary?: string; message?: string }

/** #8 稍后阅读：丢链接进队列，后台抓正文 + 三句摘要，晚上汇总一条。 */
export default function DotsReadLaterSettings({ value, onSave }: {
  value: DotsReadLaterSettings;
  onSave(next: DotsReadLaterSettings): Promise<boolean>;
}) {
  const [items, setItems] = useState<QueueRow[]>([]);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const save = async (next: DotsReadLaterSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  useEffect(() => {
    void window.api?.dotsResident.test({ capabilityId: "read-later" })
      .then(result => setItems(Array.isArray(result.samples) ? result.samples.map((sample, index) => ({
        id: String(index), url: sample.subtitle ?? "", title: sample.title })) : []))
      .catch(() => setItems([]));
  }, []);
  return <SettingsSection title="稍后阅读" description="把链接丢进队列，后台空闲时抓正文提炼三句摘要，到点汇总成一条推送。抓取走 SSRF 守卫，内网地址会被拒。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用稍后阅读</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); const target = url.trim();
      if (!/^https?:\/\//iu.test(target)) { setError("请填写 http(s) 链接。"); return; }
      void window.api?.dotsReadLater?.enqueue(target).then(() => { setUrl(""); setError(""); })
        .catch(e => setError(e instanceof Error ? e.message : "加入队列失败。")); }}>
      <SettingsInput label="加入队列" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://example.com/article" />
      <button type="submit" className="btn">加入</button>
    </form>
    <div className="dots-google-times">
      <SettingsInput label="每日汇总时间" value={value.digestAt} onChange={event => void save({ ...value, digestAt: event.target.value })} hint="HH:mm" />
      <SettingsInput label="检查间隔（分钟）" type="number" min={15} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    {items.length > 0 && <div className="settings-field-hint">最近一条：{items[0]!.title}</div>}
    <p className="settings-field-hint">「立即测试」是 dry-run：只演示抓取与摘要，不会写入队列或改变状态。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="read-later" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
