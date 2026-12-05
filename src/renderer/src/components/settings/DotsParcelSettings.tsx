import { useState } from "react";
import type { DotsParcelSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/**
 * #21 快递追踪：单号识别 + 状态跳变推送 + 签收后停轮询。
 * 物流轨迹查询需要承运商接口，未接入前「立即测试」会如实报告，不会伪造轨迹。
 */
export default function DotsParcelSettings({ value, onSave }: {
  value: DotsParcelSettings;
  onSave(next: DotsParcelSettings): Promise<boolean>;
}) {
  const [number, setNumber] = useState("");
  const [label, setLabel] = useState("");
  const [error, setError] = useState("");
  const save = async (next: DotsParcelSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="快递追踪" description="只在关键节点（派送中 / 已签收 / 滞留）提醒一次，签收后自动停止轮询。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用快递追踪</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); if (!number.trim()) return;
      void save({ ...value, items: [...value.items, { id: `parcel-${Date.now().toString(36)}`, number: number.trim(),
        ...(label.trim() ? { label: label.trim() } : {}) }] }).then(() => { setNumber(""); setLabel(""); }); }}>
      <SettingsInput label="单号" value={number} onChange={event => setNumber(event.target.value)} placeholder="SF1234567890" />
      <SettingsInput label="备注（可选）" value={label} onChange={event => setLabel(event.target.value)} placeholder="如：显示器" />
      <button type="submit" className="btn" disabled={value.items.length >= 40}>添加</button>
    </form>
    {value.items.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.label ?? item.number}</strong><div className="settings-field-hint">{item.number}</div></div>
      <div className="dots-google-account-actions">
        <ResidentCapabilityTestBar capabilityId="parcel" targetId={item.id} label={item.label ?? item.number} />
        <button type="button" className="btn" onClick={() => void save({ ...value, items: value.items.filter(entry => entry.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.items.length && <p className="settings-field-hint">先添加一个单号；「立即测试」会先做承运商识别，再尝试查询轨迹。</p>}
    <div className="dots-google-times">
      <SettingsInput label="滞留提醒（小时）" type="number" min={6} max={480} value={value.stuckHours}
        onChange={event => void save({ ...value, stuckHours: Number(event.target.value) })} />
      <SettingsInput label="检查间隔（分钟）" type="number" min={15} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="parcel" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
