import { useState } from "react";
import type { DotsWaitingForSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/**
 * #16「发出去了没回音」跟进：超期自动建/顶一条跟进待办，对方回复后自动标完成。
 * 当前只有「已发邮件无回复」有真实数据源，PR / 委派来源待接入，因此默认不勾选。
 */
export default function DotsWaitingForSettings({ value, onSave }: {
  value: DotsWaitingForSettings;
  onSave(next: DotsWaitingForSettings): Promise<boolean>;
}) {
  const [error, setError] = useState("");
  const save = async (next: DotsWaitingForSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="未回音跟进" description="盯住「发出去了但没回音」的事：超过阈值就建一条跟进待办，对方回复后自动销号。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用未回音跟进</span>
    </label>
    <div className="dots-google-times">
      <SettingsInput label="超时小时数" type="number" min={1} max={720} value={value.hours}
        onChange={event => void save({ ...value, hours: Number(event.target.value) })} />
      <SettingsInput label="检查间隔（分钟）" type="number" min={10} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="dots-google-times">
      <label className="dots-config-check"><input type="checkbox" checked={value.trackMails}
        onChange={event => void save({ ...value, trackMails: event.target.checked })} /><span>已发邮件（IMAP Sent）</span></label>
      <label className="dots-config-check"><input type="checkbox" checked={value.trackReviews}
        onChange={event => void save({ ...value, trackReviews: event.target.checked })} /><span>PR Review（待接入）</span></label>
      <label className="dots-config-check"><input type="checkbox" checked={value.trackDelegations}
        onChange={event => void save({ ...value, trackDelegations: event.target.checked })} /><span>委派任务（待接入）</span></label>
    </div>
    <p className="settings-field-hint">「立即测试」是只读扫描：只列超期与即将超期的条目，不会创建或修改任何待办。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="waiting-for" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
