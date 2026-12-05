import { useState } from "react";
import type { DotsMultiRepoPulseSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #13 多仓库日报：只跑 git log，按作者过滤后按仓库聚合。 */
export default function DotsMultiRepoPulseSettings({ value, onSave }: {
  value: DotsMultiRepoPulseSettings;
  onSave(next: DotsMultiRepoPulseSettings): Promise<boolean>;
}) {
  const [path, setPath] = useState("");
  const [author, setAuthor] = useState(value.author);
  const [error, setError] = useState("");
  const save = async (next: DotsMultiRepoPulseSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="多仓库日报" description="读取配置仓库最近 24 小时的提交（为空时自动回退到 7 天），按仓库聚合成可贴进日报的几行。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用多仓库日报</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); const repoPath = path.trim(); if (!repoPath) return;
      void save({ ...value, repos: [...value.repos, { id: `repo-${Date.now().toString(36)}`, path: repoPath }] }).then(() => setPath("")); }}>
      <SettingsInput label="添加仓库路径" value={path} onChange={event => setPath(event.target.value)} placeholder="如：C:\\Users\\me\\project" />
      <button type="submit" className="btn" disabled={value.repos.length >= 20}>添加</button>
    </form>
    {value.repos.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name ?? item.path.split(/[\\/]/u).pop()}</strong><div className="settings-field-hint">{item.path}</div></div>
      <div className="dots-google-account-actions">
        <ResidentCapabilityTestBar capabilityId="repo-pulse" targetId={item.id} label={item.name ?? item.path} />
        <button type="button" className="btn" onClick={() => void save({ ...value, repos: value.repos.filter(repo => repo.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.repos.length && <p className="settings-field-hint">先添加仓库；「立即测试」会拉取真实提交并给出 2–3 条样例。</p>}
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); void save({ ...value, author: author.trim() }); }}>
      <SettingsInput label="只统计作者" value={author} onChange={event => setAuthor(event.target.value)}
        hint="留空统计所有作者；通常填 git config user.email" />
      <input className="dots-hidden-submit" type="submit" value="保存" aria-hidden tabIndex={-1} />
      <button type="submit" className="btn">保存作者</button>
    </form>
    <div className="dots-google-times">
      <SettingsInput label="日报时间（HH:mm）" value={value.dailyAt} onChange={event => void save({ ...value, dailyAt: event.target.value })} />
      <SettingsInput label="检查间隔（分钟）" type="number" min={15} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="repo-pulse" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
