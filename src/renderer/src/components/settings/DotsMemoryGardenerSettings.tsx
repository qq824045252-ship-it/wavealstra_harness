import { useState } from "react";
import type { DotsMemoryGardenerSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/**
 * #18 长期记忆园丁（本阶段只读）：找出疑似过期与疑似重复的记忆，只给建议。
 * 自动归档需要单独的实现与用户显式同意，这一版不会删除或改写任何记忆。
 */
export default function DotsMemoryGardenerSettings({ value, onSave }: {
  value: DotsMemoryGardenerSettings;
  onSave(next: DotsMemoryGardenerSettings): Promise<boolean>;
}) {
  const [error, setError] = useState("");
  const save = async (next: DotsMemoryGardenerSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="记忆园丁" description="扫描现有记忆，找出长期没更新的临时记录与高度重复的条目。本阶段只给建议，不会自动删除或归档。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用记忆园丁</span>
    </label>
    <div className="dots-google-times">
      <SettingsInput label="过期天数" type="number" min={7} max={3650} value={value.staleDays}
        hint="超过这么多天未更新的临时类记忆算疑似过期"
        onChange={event => void save({ ...value, staleDays: Number(event.target.value) })} />
      <SettingsInput label="重复相似度（0–1）" type="number" min={0.5} max={0.99} step={0.05} value={value.duplicateThreshold}
        onChange={event => void save({ ...value, duplicateThreshold: Number(event.target.value) })} />
      <SettingsInput label="巡检间隔（天）" type="number" min={1} max={90} value={value.checkDays}
        onChange={event => void save({ ...value, checkDays: Number(event.target.value) })} />
    </div>
    <p className="settings-field-hint">「立即测试」是严格只读的：只统计总条数、疑似过期数与疑似重复组数，并确认没有写入任何记忆。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="memory-gardener" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
