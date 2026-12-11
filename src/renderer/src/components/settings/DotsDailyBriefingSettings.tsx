import { useState } from "react";
import type { DotsDailyBriefingSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #9 统一晨报 / 晚间复盘总装：并发拉取各常驻源，单源 4 秒超时不拖垮整份简报。 */
export default function DotsDailyBriefingSettings({ value, onSave }: {
  value: DotsDailyBriefingSettings;
  onSave(next: DotsDailyBriefingSettings): Promise<boolean>;
}) {
  const [error, setError] = useState("");
  const save = async (next: DotsDailyBriefingSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="晨报与复盘" description="到点把各常驻能力的当日增量按固定版式合成一屏：日程 → 紧急待办 → 邮箱 → 工程动态 → 信息流 → 专注复盘。单源失败只会在文末标注。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用晨报与晚间复盘</span>
    </label>
    <label className="dots-config-check">
      <input type="checkbox" checked={value.includeMailActions}
        onChange={event => void save({ ...value, includeMailActions: event.target.checked })} />
      <span>把最近 24 小时待回复的邮件算进紧急待办</span>
    </label>
    <div className="dots-google-times">
      <SettingsInput label="晨报时间" value={value.morningAt} onChange={event => void save({ ...value, morningAt: event.target.value })} hint="HH:mm" />
      <SettingsInput label="复盘时间" value={value.eveningAt} onChange={event => void save({ ...value, eveningAt: event.target.value })} hint="HH:mm" />
      <SettingsInput label="检查间隔（分钟）" type="number" min={5} max={120} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <p className="settings-field-hint">「紧急待办」只列今天到期或已逾期的（带逾期天数）；「邮箱」只列最近 24 小时并按主题合并，旧邮件不会冒充紧急。专注给总时长、中文分类与主要应用。</p>
    <p className="settings-field-hint">「立即测试」会真的并发跑一遍当前所有已启用来源（每个源独立 4 秒超时），展示耗时、各源状态与成稿预览，不写入任何数据。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="daily-briefing" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
