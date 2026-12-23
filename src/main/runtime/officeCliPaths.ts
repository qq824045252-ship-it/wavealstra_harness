/**
 * OfficeCLI 托管目录路径：~/.mybuddy/runtimes/officecli/
 * 与 getPythonRuntimeDir() 的 runtimes/ 布局保持一致。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getMyBuddyDir } from "../paths";

/** 纯路径拼装：不创建目录（供高频 PATH 注入、会话技能解析使用）。 */
export function officeCliRuntimeDirPath(myBuddyDir = getMyBuddyDir()): string {
  return join(myBuddyDir, "runtimes", "officecli");
}

export function officeCliBinDirPath(myBuddyDir = getMyBuddyDir()): string {
  return join(officeCliRuntimeDirPath(myBuddyDir), "bin");
}

export function officeCliSkillDirPath(myBuddyDir = getMyBuddyDir()): string {
  return join(officeCliRuntimeDirPath(myBuddyDir), "skill");
}

export function getOfficeCliRuntimeDir(myBuddyDir = getMyBuddyDir()): string {
  const dir = officeCliRuntimeDirPath(myBuddyDir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function getOfficeCliBinDir(myBuddyDir = getMyBuddyDir()): string {
  const dir = officeCliBinDirPath(myBuddyDir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function getOfficeCliSkillDir(myBuddyDir = getMyBuddyDir()): string {
  const dir = officeCliSkillDirPath(myBuddyDir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function getOfficeCliStatePath(myBuddyDir = getMyBuddyDir()): string {
  return join(officeCliRuntimeDirPath(myBuddyDir), "state.json");
}
