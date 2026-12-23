/**
 * OfficeCLI PATH 注入：托管 bin 目录恒前置；检测到 Headless 浏览器时把其目录一并前置。
 * 不伪造环境变量名，只修改 PATH（Windows 兼容 Path/PATH）。
 */
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { currentPlatformId, type PlatformId } from "../platform";
import { officeCliPathSeparator, officeCliPlatformCandidates } from "../platform/office-cli";
import { officeCliBinDirPath } from "./officeCliPaths";

export interface OfficeCliPathEnvironmentOptions {
  myBuddyDir?: string;
  platform?: PlatformId;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** 外部已探测的浏览器路径（例如异步 probe 缓存）；未提供时按候选路径同步探测。 */
  browserPath?: string;
}

/** 在候选列表中取第一个存在的浏览器可执行文件。 */
export function detectOfficeCliBrowserPath(
  platform: PlatformId,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string | undefined {
  const candidates = officeCliPlatformCandidates(platform, env, homeDir).browser;
  return candidates.find((candidate) => existsSync(candidate));
}

/** 需要前置到子进程 PATH 的目录（去重、保序）。 */
export function officeCliPathEntries(options: OfficeCliPathEnvironmentOptions = {}): string[] {
  const platform = options.platform ?? currentPlatformId;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const entries: string[] = [];
  const managedBin = officeCliBinDirPath(options.myBuddyDir);
  if (managedBin) entries.push(managedBin);
  const browserPath = options.browserPath ?? detectOfficeCliBrowserPath(platform, env, home);
  if (browserPath) {
    const dir = dirname(browserPath);
    if (dir && !entries.includes(dir)) entries.push(dir);
  }
  return entries;
}

/** 把 entries 前置到 env 的 PATH（去除已有重复项，保留其余环境变量）。 */
export function prependOfficeCliPath(
  env: NodeJS.ProcessEnv,
  entries: readonly string[],
  platform: PlatformId = currentPlatformId,
): NodeJS.ProcessEnv {
  const key = platform === "windows" && !env.PATH && env.Path ? "Path" : "PATH";
  const existingKey = platform === "windows" && key === "PATH" && !env.PATH && env.Path ? "Path" : key;
  const existing = String(env[existingKey] ?? "");
  const separator = officeCliPathSeparator(platform);
  const existingParts = existing.split(separator).filter(Boolean);
  const normalize = (value: string): string => (platform === "windows" ? value.toLowerCase() : value);
  const front: string[] = [];
  const frontKeys = new Set<string>();
  for (const entry of entries) {
    if (!entry) continue;
    const normalized = normalize(entry);
    if (frontKeys.has(normalized)) continue;
    frontKeys.add(normalized);
    front.push(entry);
  }
  // 托管目录必须真正排在最前：从原 PATH 中剔除重复项后再拼接。
  const rest = existingParts.filter((part) => !frontKeys.has(normalize(part)));
  return { ...env, [existingKey]: [...front, ...rest].join(separator) };
}

/** 对给定 env 应用 OfficeCLI PATH 前置（返回新对象，不修改原 env）。 */
export function withOfficeCliPath(
  env: NodeJS.ProcessEnv,
  options: OfficeCliPathEnvironmentOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? currentPlatformId;
  return prependOfficeCliPath(env, officeCliPathEntries({ ...options, platform, env }), platform);
}
