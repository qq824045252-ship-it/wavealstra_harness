/**
 * 设置页签注册表（纯数据，供 SettingsModal 渲染侧栏、供测试结构化断言）。
 *
 * 每个设置面都必须在这里占一格，`remote`（远程连接）与其它设置面同级；
 * 图标统一走 `@mybuddy/shared/icons` 的 glyph 名称。
 */
import type { UiIconName } from "@mybuddy/shared/icons";
import type { SettingsTab } from "@/store/appStore";

export interface SettingsTabEntry {
  id: SettingsTab;
  glyph: UiIconName;
  label: string;
}

export const SETTINGS_TABS: SettingsTabEntry[] = [
  { id: "system", glyph: "settings", label: "系统设置" },
  { id: "extensions", glyph: "tools", label: "工具能力" },
  { id: "modes", glyph: "modes", label: "模式与提示词" },
  { id: "personalize", glyph: "personalize", label: "个性化" },
  { id: "memory", glyph: "memory", label: "记忆" },
  { id: "materialRetrieval", glyph: "retrieval", label: "资料检索" },
  { id: "dots", glyph: "pi", label: "Dots 设置" },
  { id: "nativeHooks", glyph: "hooks", label: "执行钩子" },
  { id: "nativeImprovement", glyph: "improvement", label: "自我改进" },
  { id: "archive", glyph: "archive", label: "归档管理" },
  { id: "models", glyph: "models", label: "模型" },
  { id: "subagent", glyph: "subagents", label: "子代理设置" },
  { id: "assistant", glyph: "settings-assistant", label: "助理设置" },
  { id: "acp", glyph: "acp", label: "ACP 管理" },
  { id: "data", glyph: "data", label: "数据管理" },
  { id: "python", glyph: "python", label: "Python 运行时" },
  { id: "shortcuts", glyph: "shortcuts", label: "快捷键" },
  { id: "notifications", glyph: "notifications", label: "通知" },
  { id: "remote", glyph: "remote", label: "远程连接" },
  { id: "security", glyph: "settings-security", label: "安全中心" },
  { id: "help", glyph: "help", label: "帮助与反馈" },
];
