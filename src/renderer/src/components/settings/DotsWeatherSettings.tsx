import { useState } from "react";
import { dotsWeatherDefaults, type DotsWeatherSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/**
 * 天气常驻能力：城市 + 预警阈值。保存后由主进程分钟级巡检按 checkMinutes 触发推送，
 * 对话里也可以直接问「今天要带伞吗」。
 */
export default function DotsWeatherSettings({ value, onSave }: {
  value: DotsWeatherSettings;
  onSave(next: DotsWeatherSettings): Promise<boolean>;
}) {
  const [city, setCity] = useState("");
  const [error, setError] = useState("");
  const save = async (next: DotsWeatherSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const thresholds = value.thresholds ?? dotsWeatherDefaults.thresholds;
  return <SettingsSection title="天气" description="按城市拉取实时天气与未来 24 小时预报，命中降温、降雨、大风或高温阈值时推送一条。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用天气常驻能力</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); const name = city.trim(); if (!name) return;
      void save({ ...value, cities: [...value.cities, { id: `city-${Date.now().toString(36)}`, name }] }).then(() => setCity("")); }}>
      <SettingsInput label="添加城市" value={city} onChange={event => setCity(event.target.value)} placeholder="如：杭州 / 大阪" />
      <button type="submit" className="btn" disabled={value.cities.length >= 8}>添加</button>
    </form>
    {value.cities.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name}</strong><div className="settings-field-hint">每小时缓存 30 分钟；对话里可直接按城市提问。</div></div>
      <div className="dots-google-account-actions">
        <ResidentCapabilityTestBar capabilityId="weather" targetId={item.id} label={item.name} />
        <button type="button" className="btn" onClick={() => void save({ ...value, cities: value.cities.filter(city => city.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.cities.length && <p className="settings-field-hint">还没有城市。先添加一座，再用「立即测试」确认能读到预报。</p>}
    <div className="dots-google-times">
      <SettingsInput label="检查间隔（分钟）" type="number" min={15} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
      <label className="dots-config-check"><input type="checkbox" checked={thresholds.enabled}
        onChange={event => void save({ ...value, thresholds: { ...thresholds, enabled: event.target.checked } })} />
        <span>启用阈值预警</span></label>
    </div>
    <div className="dots-google-times">
      <SettingsInput label="降温超过（°C）" type="number" min={1} max={30} value={thresholds.dropC}
        onChange={event => void save({ ...value, thresholds: { ...thresholds, dropC: Number(event.target.value) } })} />
      <SettingsInput label="降雨概率超过（%）" type="number" min={10} max={100} value={thresholds.rainChance}
        onChange={event => void save({ ...value, thresholds: { ...thresholds, rainChance: Number(event.target.value) } })} />
      <SettingsInput label="阵风超过（km/h）" type="number" min={10} max={200} value={thresholds.windKmh}
        onChange={event => void save({ ...value, thresholds: { ...thresholds, windKmh: Number(event.target.value) } })} />
      <SettingsInput label="高温超过（°C）" type="number" min={10} max={60} value={thresholds.highC}
        onChange={event => void save({ ...value, thresholds: { ...thresholds, highC: Number(event.target.value) } })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="weather" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
