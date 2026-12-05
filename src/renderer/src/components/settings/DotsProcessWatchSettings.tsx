import { useState } from "react";
import type { DotsProcessTarget, DotsProcessWatchSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection, SettingsSelect } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #23 长任务 / 开发进程看门狗：15 秒轻探测，跳变才推送。 */
export default function DotsProcessWatchSettings({ value, onSave }: {
  value: DotsProcessWatchSettings;
  onSave(next: DotsProcessWatchSettings): Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [kind, setKind] = useState<DotsProcessTarget["kind"]>("port");
  const [error, setError] = useState("");
  const save = async (next: DotsProcessWatchSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  const add = (): void => {
    const trimmed = target.trim();
    if (!trimmed) return;
    const id = `proc-${Date.now().toString(36)}`;
    const entry: DotsProcessTarget = kind === "port"
      ? { id, name: name.trim() || trimmed, kind, host: "127.0.0.1", port: Number(trimmed.replace(/^.*:/u, "")) }
      : { id, name: name.trim() || trimmed, kind, match: trimmed };
    if (kind === "port" && !Number.isFinite(entry.port)) { setError("端口请填数字，例如 5173。"); return; }
    void save({ ...value, targets: [...value.targets, entry] }).then(() => { setName(""); setTarget(""); });
  };
  return <SettingsSection title="进程看门狗" description="盯本地端口或进程关键字：开发服务器挂了、重启了就提醒一次。只读探测，不会结束任何进程。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用进程看门狗</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault(); add(); }}>
      <SettingsSelect label="类型" value={kind} onChange={event => setKind(event.target.value as DotsProcessTarget["kind"])}>
        <option value="port">TCP 端口</option><option value="process">进程关键字</option>
      </SettingsSelect>
      <SettingsInput label="名称（可选）" value={name} onChange={event => setName(event.target.value)} placeholder="如：Vite dev" />
      <SettingsInput label={kind === "port" ? "端口" : "命令行关键字"} value={target} onChange={event => setTarget(event.target.value)}
        placeholder={kind === "port" ? "5173" : "electron.exe"} />
      <button type="submit" className="btn" disabled={value.targets.length >= 20}>添加</button>
    </form>
    {value.targets.map(item => <div className="dots-google-account" key={item.id}>
      <div><strong>{item.name}</strong><div className="settings-field-hint">{item.kind === "port" ? `${item.host}:${item.port}` : `关键字 ${item.match}`}</div></div>
      <div className="dots-google-account-actions">
        <ResidentCapabilityTestBar capabilityId="process-watch" targetId={item.id} label={item.name} />
        <button type="button" className="btn" onClick={() => void save({ ...value, targets: value.targets.filter(entry => entry.id !== item.id) })}>移除</button>
      </div>
    </div>)}
    {!value.targets.length && <p className="settings-field-hint">先添加一个端口或进程；「立即测试」会实时告诉你现在通不通。</p>}
    <div className="dots-google-times">
      <SettingsInput label="探测间隔（秒）" type="number" min={5} max={300} value={value.checkSeconds}
        onChange={event => void save({ ...value, checkSeconds: Number(event.target.value) })} />
    </div>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="process-watch" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
