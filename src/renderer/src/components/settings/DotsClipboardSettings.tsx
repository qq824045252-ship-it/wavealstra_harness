import { useState } from "react";
import type { DotsClipboardSettings } from "@shared/dots-residents";
import { SettingsInput, SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/**
 * 剪贴板静默收纳。
 *
 * 数据仍留在托盘剪贴板历史的内存里（不落盘、不进数据库）：口令与密钥经常从剪贴板经过，
 * 跨重启保留需要单独的显式同意。这里配置的敏感词在分类前生效，命中即跳过、连摘要都不产生。
 */
export default function DotsClipboardSettings({ value, onSave }: {
  value: DotsClipboardSettings;
  onSave(next: DotsClipboardSettings): Promise<boolean>;
}) {
  const [error, setError] = useState("");
  const [patterns, setPatterns] = useState(value.ignorePatterns.join(", "));
  const save = async (next: DotsClipboardSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="剪贴板" description="把最近复制的链接、报错栈、单号、代码片段分类，对话里可以直接问「刚复制的那个链接是什么」。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用剪贴板收纳</span>
    </label>
    <form className="dots-google-times" onSubmit={event => { event.preventDefault();
      void save({ ...value, ignorePatterns: patterns.split(/[,，\n]/).map(item => item.trim()).filter(Boolean) }); }}>
      <SettingsInput label="敏感词（命中即跳过）" value={patterns} onChange={event => setPatterns(event.target.value)}
        hint="用逗号分隔，例如 sk-、PRIVATE KEY" />
      <button type="submit" className="btn">保存敏感词</button>
    </form>
    <div className="dots-google-times">
      <SettingsInput label="最多保留条数" type="number" min={5} max={100} value={value.limit}
        onChange={event => void save({ ...value, limit: Number(event.target.value) })} />
    </div>
    <p className="settings-field-hint">历史只在本机内存里，退出 MyBuddy 即清空；测试不会读写你的剪贴板内容。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="clipboard" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
