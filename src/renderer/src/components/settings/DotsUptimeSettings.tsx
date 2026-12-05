import { useState } from "react";
import type { DotsUptimeSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #11 站点 / 接口 / SSL 证书巡检：连续 2 次失败才告警，恢复时补一条。 */
export default function DotsUptimeSettings({ value, onSave }: {
  value: DotsUptimeSettings;
  onSave(next: DotsUptimeSettings): Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const save = async (next: DotsUptimeSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="站点与证书" description="定时探状态码与首字节耗时，HTTPS 端点顺带读证书剩余天数。连续 2 次异常才告警，恢复后补一条恢复通知。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用站点巡检</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); if (!url.trim()) return;
      void save({ ...value, endpoints: [...value.endpoints, { id: `uptime-${Date.now().toString(36)}`,
        name: name.trim() || url.trim(), url: url.trim(), expectStatus: 200, timeoutMs: 8_000 }] })
        .then(() => { setName(""); setUrl(""); }); }}>
      <SettingsInput label="名称" value={name} onChange={event => setName(event.target.value)} placeholder="如：API 健康检查" />
      <SettingsInput label="URL" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://api.example.com/health" />
      <button type="submit" className="btn" disabled={value.endpoints.length >= 40}>添加</button>
    </form>
    {value.endpoints.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name}</strong><div className="settings-field-hint">{item.url} · 期望 {item.expectStatus} · 超时 {item.timeoutMs} ms</div></div>
      <div className="dots-google-account-actions">
        <ResidentCapabilityTestBar capabilityId="uptime" targetId={item.id} label={item.name} />
        <button type="button" className="btn" onClick={() => void save({ ...value, endpoints: value.endpoints.filter(entry => entry.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.endpoints.length && <p className="settings-field-hint">先添加一个端点；「立即测试」会返回状态码、TTFB 与证书剩余天数。</p>}
    <div className="dots-google-times">
      <SettingsInput label="证书告警（剩余天数）" type="number" min={1} max={120} value={value.certDays}
        onChange={event => void save({ ...value, certDays: Number(event.target.value) })} />
      <SettingsInput label="检查间隔（分钟）" type="number" min={5} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="uptime" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
