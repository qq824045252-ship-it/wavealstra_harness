import { useState } from "react";
import type { DotsMeetingPrepSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #5 会前 N 分钟自动备忘：日程 + 关联邮件 + 待办合成 5 行以内备忘卡。 */
export default function DotsMeetingPrepSettings({ value, onSave }: {
  value: DotsMeetingPrepSettings;
  onSave(next: DotsMeetingPrepSettings): Promise<boolean>;
}) {
  const [error, setError] = useState("");
  const save = async (next: DotsMeetingPrepSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="会前备忘" description="在会议开始前 N 分钟，用参会人和主题检索关联邮件与未完成待办，合成一张备忘卡。每场会只推一次。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用会前备忘</span>
    </label>
    <div className="dots-google-times">
      <SettingsInput label="提前分钟数" type="number" min={5} max={240} value={value.leadMinutes}
        onChange={event => void save({ ...value, leadMinutes: Number(event.target.value) })} />
      <SettingsInput label="检查间隔（分钟）" type="number" min={5} max={120} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="dots-google-times">
      <label className="dots-config-check"><input type="checkbox" checked={value.includeMails}
        onChange={event => void save({ ...value, includeMails: event.target.checked })} /><span>关联邮件</span></label>
      <label className="dots-config-check"><input type="checkbox" checked={value.includeMemories}
        onChange={event => void save({ ...value, includeMemories: event.target.checked })} /><span>关联记忆（接线中）</span></label>
      <label className="dots-config-check"><input type="checkbox" checked={value.includeTodos}
        onChange={event => void save({ ...value, includeTodos: event.target.checked })} /><span>未完成待办</span></label>
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="meeting-prep" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
