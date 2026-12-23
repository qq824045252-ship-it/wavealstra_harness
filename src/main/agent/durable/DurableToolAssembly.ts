import { withShellTerminalGuidance } from "./DurableShellTerminal";
import { createDurableArtifactRegistrationTool, withDurableArtifactRegistration } from "./DurableArtifactRegistration";
import { statSync } from "node:fs";
import { type Context } from "@earendil-works/chord/context";
import { type EnvTarget, type ToolRegistration } from "@earendil-works/pi-durable";
import { CodingTools, createReadTool } from "@earendil-works/pi-durable/tools";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { getPiImageProcessor } from "../../platform/pi-images";
import { DurableExecutionEnv } from "./DurableExecutionEnv";
import { withMissingFileRecovery } from "./DurableMissingFile";
import { getAgentBashShellPath } from "../../agent-shell-settings";
import { getMyBuddyDir } from "../../paths";
import { officeCliPathEntries, prependOfficeCliPath } from "../../runtime/officeCliEnvironment";
import { createPlatformShellTools } from "../../platform/shell-tools";
import { resolveDurableExecutionCwd } from "./DurableSubagents";
/**
 * Durable leaves the platform shell tool opt-in：Windows 额外暴露 PowerShell 的原生 argv 执行
 * （两个 Tag 都生效），Linux/macOS 复用 CodingTools 自带的 bash。
 * 平台判定见 `platform/shell-tools.ts`（业务侧不再直接判断 process.platform）。
 */
export function codingTools(directory: string): ToolRegistration[] {
  // Pi 1.8：read 自己用 ImageProcessor 处理图片（流式解码、EXIF 摆正、BMP→PNG、按模型上限缩放），
  // 取代原先「先让 read 报 unsupported_image，再手写重读一遍文件 + Photon resizeImage」的补偿。
  const read = createReadTool({ images: getPiImageProcessor() });
  return [
    ...(CodingTools.tools ?? []).map(tool => {
      if (tool.name === "read") return withMissingFileRecovery(read);
      return withDurableArtifactRegistration(tool, directory);
    }),
    ...createPlatformShellTools().map(tool => withDurableArtifactRegistration(tool, directory)),
    createDurableArtifactRegistrationTool(directory),
  ].map(withShellTerminalGuidance);
}

export async function durableExecutionEnv(target: EnvTarget, context: Context, rootCwd: string,
  shellInactivityMs?: () => number): Promise<DurableExecutionEnv> {
  const cwd = await resolveDurableExecutionCwd(target, context, rootCwd);
  if (!statSync(cwd).isDirectory()) throw new Error("任务工作目录失效，请修复项目目录后继续");
  const shellEnv = prependOfficeCliPath(process.env, officeCliPathEntries());
  return new DurableExecutionEnv({ cwd, shellPath: getAgentBashShellPath(cwd, getMyBuddyDir()), shellEnv,
    ...(shellInactivityMs ? { shellInactivityMs } : {}) });
}

/** Shared image fitting extension: adapts every tool-produced image to the current model. */
export function createDurableImageFitExtension() {
  return createFitImagesExtension(getPiImageProcessor());
}
