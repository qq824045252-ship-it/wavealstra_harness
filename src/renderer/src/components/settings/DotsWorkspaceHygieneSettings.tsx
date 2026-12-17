import { useState } from "react";
import type { DotsWorkspaceHygieneSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

const MAX_REPOS = 20;

const normalizePath = (value: string): string => value.replace(/[\\/]+$/u, "").replace(/\//gu, "\\").toLowerCase();

export interface DotsWorkspaceOption {
  id: string;
  name: string;
  label?: string;
  path?: string;
  pathMissing?: boolean;
}

/** #12 工作区卫生：只读 git status + 磁盘余量，按仓库出提醒。 */
export default function DotsWorkspaceHygieneSettings({ value, onSave, workspaces = [] }: {
  value: DotsWorkspaceHygieneSettings;
  onSave(next: DotsWorkspaceHygieneSettings): Promise<boolean>;
  workspaces?: DotsWorkspaceOption[];
}) {
  const [error, setError] = useState("");
  const save = async (next: DotsWorkspaceHygieneSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const selectable = workspaces.filter(workspace => Boolean(workspace.path));
  const selectedFor = (workspace: DotsWorkspaceOption) => value.repos.find(repo => workspace.path
    && normalizePath(repo.path) === normalizePath(workspace.path));
  const known = new Set(selectable.flatMap(workspace => workspace.path ? [normalizePath(workspace.path)] : []));
  const legacyRepos = value.repos.filter(repo => !known.has(normalizePath(repo.path)));

  const toggleWorkspace = (workspace: DotsWorkspaceOption, checked: boolean): void => {
    const existing = selectedFor(workspace);
    if (checked) {
      if (existing || !workspace.path) return;
      if (value.repos.length >= MAX_REPOS) return;
      void save({ ...value, repos: [...value.repos, { id: `repo-${workspace.id}`, path: workspace.path, name: workspace.name }] });
    } else if (existing) {
      void save({ ...value, repos: value.repos.filter(repo => repo.id !== existing.id) });
    }
  };

  return <SettingsSection title="工作区卫生" description="只读检查本地仓库的未提交文件、未推送 commit 与磁盘余量，需要处理时提醒一次。不会自动提交或清理任何东西。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用工作区卫生</span>
    </label>
    <div className="dots-workspace-picker">
      <p className="settings-field-hint">勾选要监控的工作空间；只显示在 MyBuddy 中已绑定文件夹的位置。</p>
      {selectable.length === 0 ? (
        <p className="settings-field-hint">还没有已绑定文件夹的工作空间。请先在 MyBuddy 工作空间里绑定文件夹。</p>
      ) : (
        <div className="dots-repo-pick-list">
          {selectable.map(workspace => {
            const entry = selectedFor(workspace);
            const missing = Boolean(workspace.pathMissing);
            return <div className="dots-workspace-pick-row" key={workspace.id}>
              <label className="dots-config-check dots-repo-pick">
                <input type="checkbox" checked={Boolean(entry)}
                  disabled={missing || (!entry && value.repos.length >= MAX_REPOS)}
                  onChange={event => toggleWorkspace(workspace, event.target.checked)} />
                <span>
                  <strong>{workspace.label ?? workspace.name}</strong>
                  <small>{workspace.path}{missing ? " · 文件夹丢失" : ""}</small>
                </span>
              </label>
              {entry && <ResidentCapabilityTestBar capabilityId="workspace-hygiene" targetId={entry.id} label={entry.name ?? entry.path} />}
            </div>;
          })}
        </div>
      )}
    </div>
    {legacyRepos.length > 0 && (
      <div className="dots-workspace-legacy">
        <p className="settings-field-hint">其他已添加的仓库路径</p>
        {legacyRepos.map(item => <div className="dots-google-account" key={item.id}>
          <div><strong>{item.name ?? item.path.split(/[\\/]/u).pop()}</strong><div className="settings-field-hint">{item.path}</div></div>
          <div className="dots-google-account-actions">
            <ResidentCapabilityTestBar capabilityId="workspace-hygiene" targetId={item.id} label={item.name ?? item.path} />
            <button type="button" className="btn" onClick={() => void save({ ...value, repos: value.repos.filter(repo => repo.id !== item.id) })}>移除</button>
          </div>
        </div>)}
      </div>
    )}
    {!value.repos.length && <p className="settings-field-hint">先勾选一个工作空间；「立即测试」会读出分支、脏文件数、未推 commit 与磁盘余量。</p>}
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
