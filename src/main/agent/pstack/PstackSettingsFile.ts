import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizePstackSettings, type PstackSettings } from "../../../shared/pstack";

/** pstack 配置不再属于场景 policy：独立放在 ~/.mybuddy/pstack.json，缺失即出厂默认。 */
export const PSTACK_SETTINGS_FILE = "pstack.json";

export function pstackSettingsPath(myBuddyDir: string): string {
  return join(myBuddyDir, PSTACK_SETTINGS_FILE);
}

/**
 * 装配 potato 任务时读取一次（用于决定是否挂载 pstack 工具），并且每次 pstack 工具调用都会重读：
 * 改完 pstack.json 后，下一次 status/start 就使用新配置；进行中的运行在 start 时冻结协议、
 * 评测与路径参数，但角色模型、推理预算、排除模型与验收命令等运行设置持续热读最新文件。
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
