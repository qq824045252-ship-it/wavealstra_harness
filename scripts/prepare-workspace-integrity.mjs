#!/usr/bin/env node
/**
 * 在开发启动前把“会被执行”的可执行文件从 Low 完整性标签拉回 Medium。
 *
 * 本机有工具会给工作区根目录打上 Low 强制完整性标签（带 (OI)(CI)，会继承到整棵树），
 * 具体是哪个程序还没查清（2026-10-20 的另一份 ACL 备份里，别的仓库就有同样指纹）。
 * 而进程的完整性级别取自它自己的映像文件，于是树内的 Electron 与 vendor/craft-office 引擎
 * 会以 Low 运行，写入 %TEMP%、用户目录、任务工作目录一律 os error 5。这个步骤让复发变成
 * 自愈，不必再靠人记得跑脚本。Windows 之外什么都不做。
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const script = join(root, "scripts", "repair-workspace-integrity.ps1");
  const result = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-ExecutablesOnly"], {
    cwd: root,
    stdio: "inherit",
    timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    // 不阻塞启动：修不动时应用可能仍能跑（只是保存会失败），把完整修复命令摆出来。
    console.warn("[workspace-integrity] 可执行文件完整性级别未能自动修复，若保存文件报 os error 5，请运行 pnpm repair:workspace-integrity。");
  }
}
