import { useState } from "react";
import type { DotsQuickDropSettings } from "@shared/dots-residents";
import { SettingsSection } from "./SettingsPrimitives";
import ResidentCapabilityTestBar from "./ResidentCapabilityTestBar";

/** #25 移动端随手记：文本可用；图片/语音管道未接入时按原样存为笔记。 */
export default function DotsQuickDropSettings({ value, onSave }: {
  value: DotsQuickDropSettings;
  onSave(next: DotsQuickDropSettings): Promise<boolean>;
}) {
  const [error, setError] = useState("");
  const save = async (next: DotsQuickDropSettings): Promise<void> => {
    setError("");
    if (!await onSave(next)) setError("保存失败，请重试。");
  };
  return <SettingsSection title="随手记" description="手机端随手发来的文字自动归类成待办或笔记；图片与语音在接入识别服务前会按原样存为笔记。">
    <label className="dots-config-check">
      <input type="checkbox" checked={value.enabled} onChange={event => void save({ ...value, enabled: event.target.checked })} />
      <span>启用随手记</span>
    </label>
    <div className="dots-google-times">
      <label className="dots-config-check"><input type="radio" name="quickdrop-default" checked={value.defaultKind === "todo"}
        onChange={() => void save({ ...value, defaultKind: "todo" })} /><span>默认进待办</span></label>
      <label className="dots-config-check"><input type="radio" name="quickdrop-default" checked={value.defaultKind === "note"}
        onChange={() => void save({ ...value, defaultKind: "note" })} /><span>默认进笔记</span></label>
    </div>
    <div className="dots-google-times">
      <label className="dots-config-check"><input type="checkbox" checked={value.enableImage}
        onChange={event => void save({ ...value, enableImage: event.target.checked })} />
        <span>图片 OCR（未接入识别服务时不会生效）</span></label>
      <label className="dots-config-check"><input type="checkbox" checked={value.enableVoice}
        onChange={event => void save({ ...value, enableVoice: event.target.checked })} />
        <span>语音转写（未接入转写服务时不会生效）</span></label>
    </div>
    <p className="settings-field-hint">「立即测试」会用内置样例跑一遍文本管道并计时，不会写入任何数据。</p>
    <div className="resident-test-row"><ResidentCapabilityTestBar capabilityId="quick-drop" /></div>
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}
