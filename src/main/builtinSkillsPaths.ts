/**
 * 打包内置技能目录定位：`<resources|appRoot>/builtin-skills`。
 * 与 AgentService 历史上拼出的路径一致，这里收敛为单一 helper。
 */
import { app } from "electron";
import { join } from "node:path";

export function getBuiltinSkillsRoot(): string {
  return join(app.isPackaged ? process.resourcesPath : app.getAppPath(), "builtin-skills");
}

export function getBuiltinSkillDir(id: string): string {
  return join(getBuiltinSkillsRoot(), id);
}
