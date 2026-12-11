import { useState } from "react";
import type { DotsWaitingForSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/**
 * #16「发出去了没回音」跟进：超期自动建一条跟进待办，对方回复后自动销号。
 *
 * 「回音」的判据见 docs/dots-waiting-for.md：只盯发给真人、还值得等的事；
 * 发给自己的备忘、no-reply 通知、超出回看窗口的历史邮件都不算。
 */
export default function DotsWaitingForSettings({ value, onSave }: {
  value: DotsWaitingForSettings;
  onSave(next: DotsWaitingForSettings): Promise<boolean>;
}) {
  const [ignored, setIgnored] = useState(value.ignoreRecipients.join(", "));
  const [error, setError] = useState("");
  const save = async (next: DotsWaitingForSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const split = (text: string): string[] => text.split(/[,，\n]/u).map(item => item.trim()).filter(Boolean);
  return <SettingsSection title="未回音跟进" description="盯住「发出去等对方回应」的事：超过阈值建一条跟进待办，对方回复后自动销号。发给自己的备忘、no-reply 通知、群发列表不算。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用未回音跟进</span>
    </label>
    <div className="dots-google-times">
      <SettingsInput label="超时小时数" type="number" min={1} max={720} value={value.hours}
        onChange={event => void save({ ...value, hours: Number(event.target.value) })} />
      <SettingsInput label="回看天数" type="number" min={1} max={365} value={value.lookbackDays}
        onChange={event => void save({ ...value, lookbackDays: Number(event.target.value) })} />
      <SettingsInput label="检查间隔（分钟）" type="number" min={10} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <form className="dots-google-times" onSubmit={event => {
      event.preventDefault();
      void save({ ...value, ignoreRecipients: split(ignored) });
    }}>
      <SettingsInput label="不跟进这些收件人" value={ignored}
        onChange={event => setIgnored(event.target.value)} placeholder="news@x.com, @mailer.x.com" />
      <button type="submit" className="btn">保存排除名单</button>
    </form>
    <div className="dots-google-times">
      <label className="dots-config-check"><input type="checkbox" checked={value.trackMails}
        onChange={event => void save({ ...value, trackMails: event.target.checked })} /><span>已发邮件（邮箱模块）</span></label>
      <label className="dots-config-check"><input type="checkbox" checked={value.trackReviews} disabled
        onChange={event => void save({ ...value, trackReviews: event.target.checked })} /><span>PR Review（待接入）</span></label>
      <label className="dots-config-check"><input type="checkbox" checked={value.trackDelegations} disabled
        onChange={event => void save({ ...value, trackDelegations: event.target.checked })} /><span>委派任务（待接入）</span></label>
    </div>
    <p className="settings-field-hint">「回音」= 同一线程（In-Reply-To/References）或原收件人回了同主题邮件；自动回复和退信不算回音。超过「回看天数」的旧邮件不再跟进。</p>
    <p className="settings-field-hint">「立即测试」是只读扫描：列出排除账与超期条目，不会创建或修改任何待办。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="waiting-for" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
