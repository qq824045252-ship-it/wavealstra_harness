import { useState } from "react";
import type { DotsImDigestSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/**
 * #6 IM 重要消息定时摘要：命中 @我 / 关键词 / 联系人的消息进缓冲，到点合并成一条推送。
 * 消息来源是 Gateway 的接收缓冲；渠道列表为空时如实显示「还没有已连接的渠道」。
 */
export default function DotsImDigestSettings({ value, onSave }: {
  value: DotsImDigestSettings;
  onSave(next: DotsImDigestSettings): Promise<boolean>;
}) {
  const [keywords, setKeywords] = useState(value.keywords.join(", "));
  const [contacts, setContacts] = useState(value.contacts.join(", "));
  const [error, setError] = useState("");
  const save = async (next: DotsImDigestSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const split = (value2: string): string[] => value2.split(/[,，\n]/u).map(item => item.trim()).filter(Boolean);
  return <SettingsSection title="IM 摘要" description="不逐条打断：把群里 @我、命中关键词或重要联系人的消息攒起来，到点合并成一条摘要。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用 IM 摘要</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault();
      void save({ ...value, keywords: split(keywords), contacts: split(contacts) }); }}>
      <SettingsInput label="关键词" value={keywords} onChange={event => setKeywords(event.target.value)} placeholder="上线, 故障, 合同" />
      <SettingsInput label="重要联系人" value={contacts} onChange={event => setContacts(event.target.value)} placeholder="老板, 客户 A" />
      <button type="submit" className="btn">保存规则</button>
    </form>
    <div className="dots-google-times">
      <SettingsInput label="汇总间隔（分钟）" type="number" min={15} max={1440} value={value.digestMinutes}
        onChange={event => void save({ ...value, digestMinutes: Number(event.target.value) })} />
      <SettingsInput label="检查间隔（分钟）" type="number" min={5} max={240} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <p className="settings-field-hint">消息来自 Gateway 的接收缓冲；没有连接任何渠道时，自检会直接说「还没有已连接的渠道」。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="im-digest" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
