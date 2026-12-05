import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizePstackSettings, type PstackSettings } from "../../../shared/pstack";

/** pstack 配置不再属于场景 policy：独立放在 ~/.mybuddy/pstack.json，缺失即出厂默认。 */
export const PSTACK_SETTINGS_FILE = "pstack.json";

export function pstackSettingsPath(myBuddyDir: string): string {
  return join(myBuddyDir, PSTACK_SETTINGS_FILE);
}

/**
 * 每个任务装配 pstack 时读取一次：改完 pstack.json 后从下一条消息生效。
 * 文件缺失用出厂默认；文件损坏直接抛出，避免静默用默认值覆盖用户配置。
 */
export function loadPstackSettings(myBuddyDir: string): PstackSettings {
  try {
    return normalizePstackSettings(JSON.parse(readFileSync(pstackSettingsPath(myBuddyDir), "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return normalizePstackSettings();
    throw error;
  }
}
