import { useState } from "react";
import type { DotsUsageBudgetSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** 模型用量与额度哨兵：日/周上限 + 单任务突增。超限当天只推一次。 */
export default function DotsUsageBudgetSettings({ value, onSave }: {
  value: DotsUsageBudgetSettings;
  onSave(next: DotsUsageBudgetSettings): Promise<boolean>;
}) {
  const [error, setError] = useState("");
  const save = async (next: DotsUsageBudgetSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="模型用量" description="直接统计本机 usage_events：超日/周费用上限或单任务突增时提醒一次，列出当日消耗最多的任务。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用用量哨兵</span>
    </label>
    <div className="dots-google-times">
      <SettingsInput label="每日费用上限（$）" type="number" min={0} step={0.5} value={value.dailyCostUsd}
        hint="0 表示不设" onChange={event => void save({ ...value, dailyCostUsd: Number(event.target.value) })} />
      <SettingsInput label="近 7 日费用上限（$）" type="number" min={0} step={1} value={value.weeklyCostUsd}
        hint="0 表示不设" onChange={event => void save({ ...value, weeklyCostUsd: Number(event.target.value) })} />
    </div>
    <div className="dots-google-times">
      <SettingsInput label="单任务突增阈值（$）" type="number" min={0} step={0.5} value={value.taskSurgeCostUsd}
        hint="0 表示不设" onChange={event => void save({ ...value, taskSurgeCostUsd: Number(event.target.value) })} />
      <SettingsInput label="突增窗口（分钟）" type="number" min={5} max={720} value={value.surgeWindowMinutes}
        onChange={event => void save({ ...value, surgeWindowMinutes: Number(event.target.value) })} />
      <SettingsInput label="检查间隔（分钟）" type="number" min={5} max={180} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <p className="settings-field-hint">测试只读：不会改动任何用量记录，也不会消耗额度。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="usage" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
