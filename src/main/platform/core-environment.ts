/**
 * Core 进程树的环境继承（platform/core-environment）。
 *
 * Rust Core 以 detached 方式启动，只能拿到显式传入的那一份环境；Pi Host 和工具 shell
 * （bash / powershell）都是它的后代进程。只传少数几个变量会让这些工具拿到"半套"环境：
 *
 *  - Windows 上 `ProgramFiles` 缺失时，Pi 的 bash 解析会跳过
 *    `%ProgramFiles%\Git\bin\bash.exe`，退到 `where bash.exe` 的第一个命中
 *    `C:\Windows\System32\bash.exe`（WSL），于是 `/c/...` 不存在、Windows 可执行文件
 *    "Permission denied"；
 *  - PATH 不完整时，装好的 node / SDK 在 PowerShell 与 bash 里都不可见
 *    （`Get-Command node` 为空，但 `C:\Program Files\nodejs\node.exe` 确实存在）。
 *
 * 所以这里从应用自身环境出发继承，只剔除会被子进程运行时当成代码注入/预加载的变量，
 * 并在 Windows 上补齐启动器可能省掉的系统目录变量。
 */
import { programFilesDefault } from "./runtime";

/** 会改变 Node/Electron 运行时行为的注入变量：不进入 Core 进程树。 */
export const CORE_ENVIRONMENT_INJECTION_VARIABLES = [
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ASAR",
] as const;

/** Windows 工具 shell 依赖的系统目录变量；启动器可能不传，按系统默认值补齐。 */
function fillWindowsSystemDirectories(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  if (platform !== "win32") return;
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.windir || "C:\\Windows";
  const systemDrive = /^[a-z]:/i.test(env.SystemDrive ?? "") ? env.SystemDrive! : systemRoot.slice(0, 2) || "C:";
  env.SystemRoot = systemRoot;
  env.SystemDrive = systemDrive;
  env.ProgramFiles ??= programFilesDefault("win32");
  env["ProgramFiles(x86)"] ??= `${systemDrive}\\Program Files (x86)`;
  env.ProgramData ??= `${systemDrive}\\ProgramData`;
  env.COMSPEC ??= `${systemRoot}\\System32\\cmd.exe`;
  env.PATHEXT ??= ".COM;.EXE;.BAT;.CMD";
  // 完全没有 PATH 时工具 shell 连系统命令都启动不了：退到 Windows 给服务的默认搜索路径。
  if (!Object.keys(env).some(key => key.toLowerCase() === "path")) {
    env.PATH = [
      `${systemRoot}\\System32`,
      systemRoot,
      `${systemRoot}\\System32\\Wbem`,
      `${systemRoot}\\System32\\WindowsPowerShell\\v1.0`,
    ].join(";");
  }
}

/**
 * 交给 detached Core（以及它启动的 Pi Host / 工具 shell）的环境。
 *
 * `extra` 里的变量覆盖继承值；`base` 与 `platform` 只供测试注入。
 */
export function coreChildEnvironment(
  extra: NodeJS.ProcessEnv = {},
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of CORE_ENVIRONMENT_INJECTION_VARIABLES) delete env[name];
  fillWindowsSystemDirectories(env, platform);
  return { ...env, ...extra };
}
