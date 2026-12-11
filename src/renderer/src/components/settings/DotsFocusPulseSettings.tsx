import { useState } from "react";
import type { DotsFocusPulseSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #26 纯本地专注统计：默认关闭；只读前台应用名与标题，不截图、不联网。 */
export default function DotsFocusPulseSettings({ value, onSave }: {
  value: DotsFocusPulseSettings;
  onSave(next: DotsFocusPulseSettings): Promise<boolean>;
}) {
  const [ignore, setIgnore] = useState(value.ignore.join(", "));
  const [error, setError] = useState("");
  const save = async (next: DotsFocusPulseSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="专注统计" description="按分钟桶记录前台应用与使用时长（只读进程名与窗口标题，不截图、不联网）。锁屏或空闲超过 5 分钟自动暂停；按本地日期分桶。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用专注统计（默认关闭）</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault();
      void save({ ...value, ignore: ignore.split(/[,，\n]/u).map(item => item.trim()).filter(Boolean) }); }}>
      <SettingsInput label="忽略的应用/标题关键字" value={ignore} onChange={event => setIgnore(event.target.value)} placeholder="password, 银行" />
      <button type="submit" className="btn">保存忽略列表</button>
    </form>
    <div className="dots-google-times">
      <SettingsInput label="采样间隔（秒）" type="number" min={10} max={300} value={value.sampleSeconds}
        onChange={event => void save({ ...value, sampleSeconds: Number(event.target.value) })} />
    </div>
    <p className="settings-field-hint">分类：编码 / 设计 / 文档 / 会议 / 沟通 / 浏览 / 其他。先按进程名归类，认不出再看窗口标题，所以浏览器里的文档不会被算成编码。采样间隔同时决定「多久采一次」和「每轮记多少秒」。</p>
    <p className="settings-field-hint">「立即测试」只读判断当前窗口能否采集，不会写入任何时长。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="focus-pulse" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
