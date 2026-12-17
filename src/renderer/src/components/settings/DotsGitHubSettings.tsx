import { useEffect, useState } from "react";
import type { DotsGitHubSettings, DotsGitHubWatch } from "@shared/dots-residents";
import type { DotsGitHubRepoSummary, DotsGitHubTokenState } from "@shared/dots-github-auth";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

const watchOptions: Array<{ id: DotsGitHubWatch; label: string }> = [
  { id: "prs", label: "PR" }, { id: "issues", label: "Issue" },
  { id: "ci", label: "CI 失败" }, { id: "mentions", label: "被 @提及" }, { id: "releases", label: "Release" },
];

/** A repo count cap for the resident watcher. */
const MAX_REPOS = 20;

export default function DotsGitHubSettings({ value, onSave }: {
  value: DotsGitHubSettings;
  onSave(next: DotsGitHubSettings): Promise<boolean>;
}) {
  const [error, setError] = useState("");
  const [tokenState, setTokenState] = useState<DotsGitHubTokenState>();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [myRepos, setMyRepos] = useState<DotsGitHubRepoSummary[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [reposLoaded, setReposLoaded] = useState(false);

  const loadMyRepos = async (): Promise<void> => {
    setLoadingRepos(true);
    setError("");
    try {
      setMyRepos(await window.api!.dotsGitHubAuth.listRepos());
      setReposLoaded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "载入 GitHub 仓库失败。");
    } finally {
      setLoadingRepos(false);
    }
  };

  useEffect(() => { void window.api?.dotsGitHubAuth.state().then(setTokenState).catch(() => setTokenState(undefined)); }, []);

  useEffect(() => {
    if (!tokenState || tokenState.source === "none") return;
    void loadMyRepos();
  }, [tokenState?.source]);

  const save = async (next: DotsGitHubSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const tokenCall = async (action: () => Promise<DotsGitHubTokenState>): Promise<void> => {
    setBusy(true); setError("");
    try {
      const next = await action();
      setTokenState(next);
      setToken("");
    } catch (e) { setError(e instanceof Error ? e.message : "令牌操作失败。"); }
    finally { setBusy(false); }
  };

  const selectedRepo = (fullName: string) => value.repos.find(repo => repo.repo.toLowerCase() === fullName.toLowerCase());

  const toggleRepo = (item: DotsGitHubRepoSummary, checked: boolean): void => {
    if (checked) {
      if (value.repos.length >= MAX_REPOS) { setError(`最多监控 ${MAX_REPOS} 个仓库。`); return; }
      if (selectedRepo(item.fullName)) return;
      void save({ ...value, enabled: true, repos: [...value.repos, { id: `gh-${item.fullName}`, repo: item.fullName, watch: ["prs", "issues", "releases"] }] });
    } else {
      const existing = selectedRepo(item.fullName);
      if (existing) void save({ ...value, repos: value.repos.filter(repo => repo.id !== existing.id) });
    }
  };

  return <SettingsSection title="GitHub" description="盯自己的仓库（PR / Issue / CI 失败 / @提及）与上游仓库的新 Release。令牌优先用本机 gh CLI，其次用这里保存的只读 PAT。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用 GitHub 监控</span>
    </label>
    <div className="dots-google-times">
      <p className="settings-field-hint">当前令牌：{tokenState
        ? tokenState.source === "gh-cli" ? "本机 gh CLI 登录态"
          : tokenState.source === "stored" ? `本地加密保存（${tokenState.hint ?? "已保存"}）`
            : "没有可用令牌（可在终端运行 gh auth login 或保存只读 PAT）"
        : "读取中…"}</p>
      <button type="button" className="btn" disabled={busy}
        onClick={() => void tokenCall(() => window.api!.dotsGitHubAuth.state())}>刷新状态</button>
      {tokenState && tokenState.source !== "none" && (
        <button type="button" className="btn" disabled={loadingRepos}
          onClick={() => void loadMyRepos()}>{loadingRepos ? "载入中…" : "刷新仓库"}</button>
      )}
    </div>
    {tokenState && tokenState.source !== "none" ? (
      <div className="dots-github-picker">
        <p className="settings-field-hint">
          {loadingRepos ? "正在读取本机 gh 登录态对应的仓库…"
            : reposLoaded ? `共 ${myRepos.length} 个仓库，勾选要监控的仓库。`
              : "点击「刷新仓库」读取本机 gh 登录态对应的仓库。"}
        </p>
        {myRepos.length > 0 && (
          <div className="dots-repo-pick-list">
            {myRepos.map(item => {
              const added = Boolean(selectedRepo(item.fullName));
              return <label className="dots-config-check dots-repo-pick" key={item.fullName}>
                <input type="checkbox" checked={added} disabled={!added && value.repos.length >= MAX_REPOS}
                  onChange={event => toggleRepo(item, event.target.checked)} />
                <span>
                  <strong>{item.fullName}</strong>
                  <small>{item.private ? "私有" : "公开"}{item.description ? ` · ${item.description}` : ""}</small>
                </span>
              </label>;
            })}
          </div>
        )}
        {reposLoaded && myRepos.length === 0 && !loadingRepos && (
          <p className="settings-field-hint">没有找到可监控的仓库；请确认本机 gh 登录态或令牌权限。</p>
        )}
      </div>
    ) : (
      <p className="settings-field-hint">先在本机完成 gh auth login，或在下方保存只读 PAT，仓库列表会自动载入。</p>
    )}
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); void tokenCall(() => window.api!.dotsGitHubAuth.saveToken(token)); }}>
      <SettingsInput label="个人访问令牌" type="password" value={token} onChange={event => setToken(event.target.value)}
        hint="只读权限即可；用 safeStorage 加密后单独存盘，不写入设置文件" placeholder="ghp_… / github_pat_…" />
      <button type="submit" className="btn" disabled={busy || token.trim().length < 8}>保存令牌</button>
      {tokenState?.source === "stored" && <button type="button" className="btn" disabled={busy}
        onClick={() => void tokenCall(() => window.api!.dotsGitHubAuth.clearToken())}>清除令牌</button>}
    </form>
    {value.repos.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.repo}</strong><div className="settings-field-hint">{item.watch.map(id => watchOptions.find(option => option.id === id)?.label ?? id).join(" · ")}</div></div>
      <div className="dots-google-account-actions">
        {watchOptions.map(option => <label className="dots-config-check" key={option.id}>
          <input type="checkbox" checked={item.watch.includes(option.id)}
            onChange={event => void save({ ...value, repos: value.repos.map(repo => repo.id === item.id ? { ...repo,
              watch: event.target.checked ? [...repo.watch, option.id] : repo.watch.filter(id => id !== option.id) } : repo) })} />
          <span>{option.label}</span>
        </label>)}
        <ResidentCapabilityTestBar capabilityId="github" targetId={item.id} label={item.repo} />
        <button type="button" className="btn" onClick={() => void save({ ...value, repos: value.repos.filter(repo => repo.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.repos.length && <p className="settings-field-hint">先勾选一个仓库；「立即测试」会显示认证身份、API 剩余配额与最新 Release。</p>}
    <div className="dots-google-times">
      <SettingsInput label="检查间隔（分钟）" type="number" min={10} max={720} value={value.checkMinutes}
        onChange={event => void save({ ...value, checkMinutes: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="github" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
