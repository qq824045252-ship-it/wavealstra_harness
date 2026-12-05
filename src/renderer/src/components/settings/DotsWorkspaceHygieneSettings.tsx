import { useState } from "react";
import type { DotsWorkspaceHygieneSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #12 工作区卫生：只读 git status + 磁盘余量，按仓库出提醒。 */
export default function DotsWorkspaceHygieneSettings({ value, onSave }: {
  value: DotsWorkspaceHygieneSettings;
  onSave(next: DotsWorkspaceHygieneSettings): Promise<boolean>;
}) {
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const save = async (next: DotsWorkspaceHygieneSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="工作区卫生" description="只读检查本地仓库的未提交文件、未推送 commit 与磁盘余量，需要处理时提醒一次。不会自动提交或清理任何东西。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用工作区卫生</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); const repoPath = path.trim(); if (!repoPath) return;
      void save({ ...value, repos: [...value.repos, { id: `repo-${Date.now().toString(36)}`, path: repoPath }] }).then(() => setPath("")); }}>
      <SettingsInput label="添加仓库路径" value={path} onChange={event => setPath(event.target.value)} placeholder="如：C:\\Users\\me\\project" />
      <button type="submit" className="btn" disabled={value.repos.length >= 20}>添加</button>
    </form>
    {value.repos.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name ?? item.path.split(/[\\/]/u).pop()}</strong><div className="settings-field-hint">{item.path}</div></div>
      <div className="dots-google-account-actions">
        <ResidentCapabilityTestBar capabilityId="workspace-hygiene" targetId={item.id} label={item.name ?? item.path} />
        <button type="button" className="btn" onClick={() => void save({ ...value, repos: value.repos.filter(repo => repo.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.repos.length && <p className="settings-field-hint">先添加一个本地 git 仓库，「立即测试」会读出分支、脏文件数、未推 commit 与磁盘余量。</p>}
    <div className="dots-google-times">
      <SettingsInput label="检查间隔（分钟）" type="number" min={15} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
      <SettingsInput label="磁盘剩余警告（GB）" type="number" min={0.5} max={500} step={0.5} value={value.diskFreeGb}
        hint="0.5–500；默认 5" onChange={event => void save({ ...value, diskFreeGb: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="workspace-hygiene" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
