/**
 * Dots 图标预设。
 *
 * 经典图标走应用自己的 π 徽标；其余走 Bloub 扁平头像（@meowsora/bloub-react）。
 * `circle` 保持原默认外观：颜色跟随主题；其他预设沿用 Bloub 官方示例配色与表情。
 */
export const DOTS_AVATAR_PRESET_IDS = [
  "classic",
  "circle",
  "ghost",
  "cloud",
  "octopus",
  "triangle",
  "squircle",
] as const;

export type DotsAvatarPresetId = (typeof DOTS_AVATAR_PRESET_IDS)[number];

export interface DotsAvatarPreset {
  id: DotsAvatarPresetId;
  label: string;
  /** Bloub shape；经典图标为 null。`circle` 使用主题色。 */
  shape: string | null;
  color: string | null;
  expression: string | null;
}

export const DOTS_AVATAR_PRESETS: readonly DotsAvatarPreset[] = [
  { id: "classic", label: "经典图标", shape: null, color: null, expression: null },
  { id: "circle", label: "Bloub · 圆形（默认）", shape: "circle", color: null, expression: "attentive" },
  { id: "ghost", label: "Bloub · 幽灵", shape: "ghost", color: "#7561ee", expression: "curious" },
  { id: "cloud", label: "Bloub · 云朵", shape: "cloud", color: "#449bee", expression: "neutral" },
  { id: "octopus", label: "Bloub · 章鱼", shape: "octopus", color: "#17b49a", expression: "confused" },
  { id: "triangle", label: "Bloub · 三角", shape: "triangle", color: "#ffa32b", expression: "excited" },
  { id: "squircle", label: "Bloub · 方圆", shape: "squircle", color: "#f46179", expression: "neutral" },
];

export const DEFAULT_DOTS_AVATAR: DotsAvatarPresetId = "circle";

export function normalizeDotsAvatar(
  value: unknown,
  fallback: DotsAvatarPresetId = DEFAULT_DOTS_AVATAR,
): DotsAvatarPresetId {
  return typeof value === "string" && DOTS_AVATAR_PRESETS.some(item => item.id === value)
    ? value as DotsAvatarPresetId
    : fallback;
}

export function dotsAvatarPreset(id: DotsAvatarPresetId): DotsAvatarPreset {
  return DOTS_AVATAR_PRESETS.find(item => item.id === id) ?? DOTS_AVATAR_PRESETS[1]!;
}
