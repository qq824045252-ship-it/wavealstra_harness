import { useEffect, useState } from "react";
import type { DotsRenewalSettings } from "@shared/dots-residents";
import type { DotsRenewalCategory, DotsRenewalCycle, DotsRenewalDto } from "@shared/dots-renewals";
import { SettingsInput, SettingsSection, SettingsSelect } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

const categories: Array<{ value: DotsRenewalCategory; label: string }> = [
  { value: "subscription", label: "订阅" }, { value: "domain", label: "域名" },
  { value: "document", label: "证件" }, { value: "contract", label: "合同" },
];
const cycles: Array<{ value: DotsRenewalCycle; label: string }> = [
  { value: "none", label: "一次性" }, { value: "monthly", label: "每月" }, { value: "yearly", label: "每年" },
];

/** #20 到期台账：行在 dots_renewals 表里，按 30/7/1 天分级提醒。 */
export default function DotsRenewalSettings({ value, onSave }: {
  value: DotsRenewalSettings;
  onSave(next: DotsRenewalSettings): Promise<boolean>;
}) {
  const [rows, setRows] = useState<DotsRenewalDto[]>([]);
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  const [category, setCategory] = useState<DotsRenewalCategory>("subscription");
  const [cycle, setCycle] = useState<DotsRenewalCycle>("yearly");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const load = (): void => { void window.api?.dotsRenewal.list().then(setRows).catch(() => setRows([])); };
  useEffect(load, []);
  const save = async (next: DotsRenewalSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const daysLeft = (at: number): number => Math.ceil((at - Date.now()) / 86_400_000);
  return <SettingsSection title="到期台账" description="订阅、域名、证件、合同的到期日集中在这张台账里，按 30/7/1 天分级提醒；周期项提醒后自动顺延。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用到期提醒</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault();
      if (!title.trim() || !due) { setError("请填写名称与到期日。"); return; }
      const dueAt = Date.parse(due); if (!Number.isFinite(dueAt)) { setError("到期日格式不对。"); return; }
      void window.api?.dotsRenewal.create({ title: title.trim(), category, dueAt, cycle,
        amount: Number(amount) || 0 }).then(() => { setTitle(""); setDue(""); setAmount(""); load(); })
        .catch(e => setError(e instanceof Error ? e.message : "添加失败。")); }}>
      <SettingsInput label="名称" value={title} onChange={event => setTitle(event.target.value)} placeholder="如：域名 example.com" />
      <SettingsInput label="到期日" type="date" value={due} onChange={event => setDue(event.target.value)} />
      <SettingsSelect label="类别" value={category} onChange={event => setCategory(event.target.value as DotsRenewalCategory)}>
        {categories.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
      </SettingsSelect>
      <SettingsSelect label="周期" value={cycle} onChange={event => setCycle(event.target.value as DotsRenewalCycle)}>
        {cycles.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
      </SettingsSelect>
      <SettingsInput label="金额（可选）" type="number" value={amount} onChange={event => setAmount(event.target.value)} />
      <button type="submit" className="btn">添加</button>
    </form>
    {rows.map(row => <div className="dots-google-account" key={row.id}>
      <div><strong>{row.title}</strong>
        <div className="settings-field-hint">{categories.find(item => item.value === row.category)?.label}
          {" · "}{new Date(row.dueAt).toLocaleDateString()}{" · "}
          {daysLeft(row.dueAt) >= 0 ? `${daysLeft(row.dueAt)} 天后到期` : "已过期"}
          {row.cycle !== "none" ? ` · ${cycles.find(item => item.value === row.cycle)?.label}` : ""}
          {row.notifiedStage ? ` · 已提醒 ${row.notifiedStage}` : ""}</div></div>
      <div className="dots-google-account-actions">
        <button type="button" className="btn" onClick={() => void window.api?.dotsRenewal.remove(row.id).then(load)}>移除</button>
      </div>
    </div>)}
    {!rows.length && <p className="settings-field-hint">台账还是空的。先添加一条；「立即测试」会读表并列出 30 天内的到期项。</p>}
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="renewals" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
