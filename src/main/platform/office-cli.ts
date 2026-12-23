/**
 * OfficeCLI 平台差异：资产名、托管可执行名、浏览器/LibreOffice/字体候选路径。
 * 所有平台判断收敛在此；服务层只接收 PlatformId。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PlatformId } from "./index";

export function officeCliHostArch(): NodeJS.Architecture {
  return process.arch;
}

export function officeCliHostPlatform(): NodeJS.Platform {
  return process.platform;
}

/** Linux musl（Alpine）检测；其它平台返回 gnu。 */
export function officeCliLibc(platform: PlatformId): "gnu" | "musl" {
  if (platform !== "linux") return "gnu";
  try {
    return existsSync("/etc/alpine-release") ? "musl" : "gnu";
  } catch {
    return "gnu";
  }
}

/** 归一化支持的架构：x64 / arm64。 */
export function normalizeOfficeCliArch(arch: NodeJS.Architecture | string): "x64" | "arm64" {
  if (arch === "x64" || arch === "arm64") return arch;
  if (arch === "ia32") throw new Error("OfficeCLI 不支持 32 位架构");
  throw new Error(`OfficeCLI 不支持的架构：${arch}`);
}

/** 官方预编译资产名（与 iOfficeAI/OfficeCLI install.sh 对齐）。 */
export function officeCliAssetName(
  platform: PlatformId,
  arch: NodeJS.Architecture | string,
  libc: "gnu" | "musl" = "gnu",
): string {
  const normalizedArch = normalizeOfficeCliArch(arch);
  if (platform === "windows") return `officecli-win-${normalizedArch}.exe`;
  if (platform === "macos") return `officecli-mac-${normalizedArch}`;
  if (platform === "linux") {
    const suffix = libc === "musl" ? "-alpine" : "";
    return `officecli-linux${suffix}-${normalizedArch}`;
  }
  throw new Error(`OfficeCLI 不支持的平台：${platform}`);
}

/** 托管目录内可执行文件名（Windows 需要 .exe 才能在 PATH 命中）。 */
export function officeCliExecutableName(platform: PlatformId): string {
  return platform === "windows" ? "officecli.exe" : "officecli";
}

export function officeCliPathSeparator(platform: PlatformId): string {
  return platform === "windows" ? ";" : ":";
}

function pathDirs(env: NodeJS.ProcessEnv, platform: PlatformId): string[] {
  const raw = platform === "windows" ? env.PATH ?? env.Path ?? "" : env.PATH ?? "";
  return raw.split(officeCliPathSeparator(platform)).filter(Boolean);
}

export interface OfficeCliPlatformCandidates {
  browser: string[];
  soffice: string[];
  fontDirs: string[];
  knownCjkFontFiles: string[];
}

/**
 * Headless 浏览器、LibreOffice 与中文字体候选路径。
 * 浏览器只提供可执行文件路径（不伪造环境变量名），探测后把目录前置到 PATH。
 */
export function officeCliPlatformCandidates(
  platform: PlatformId,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): OfficeCliPlatformCandidates {
  const dirs = pathDirs(env, platform);
  const browser: string[] = [];
  const soffice: string[] = [];
  const fontDirs: string[] = [];
  const knownCjkFontFiles: string[] = [];

  if (platform === "windows") {
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || join(homeDir, "AppData", "Local");
    for (const dir of dirs) {
      for (const name of ["chrome.exe", "msedge.exe", "chromium.exe"]) browser.push(join(dir, name));
      for (const name of ["soffice.exe", "soffice.com"]) soffice.push(join(dir, name));
    }
    browser.push(
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
    soffice.push(
      join(programFiles, "LibreOffice", "program", "soffice.exe"),
      join(programFilesX86, "LibreOffice", "program", "soffice.exe"),
    );
    const fonts = join(env.SystemRoot || "C:\\Windows", "Fonts");
    fontDirs.push(fonts);
    knownCjkFontFiles.push(
      join(fonts, "msyh.ttc"),
      join(fonts, "msyhbd.ttc"),
      join(fonts, "simsun.ttc"),
      join(fonts, "simhei.ttf"),
      join(fonts, "Deng.ttf"),
    );
    return { browser, soffice, fontDirs, knownCjkFontFiles };
  }

  if (platform === "macos") {
    for (const dir of dirs) {
      for (const name of ["google-chrome", "chromium", "microsoft-edge", "soffice"]) {
        browser.push(join(dir, name));
      }
      soffice.push(join(dir, "soffice"), join(dir, "libreoffice"));
    }
    for (const app of ["Google Chrome.app/Contents/MacOS/Google Chrome", "Chromium.app/Contents/MacOS/Chromium", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]) {
      browser.push(`/Applications/${app}`, join(homeDir, "Applications", app));
    }
    soffice.push("/Applications/LibreOffice.app/Contents/MacOS/soffice");
    fontDirs.push("/System/Library/Fonts", "/Library/Fonts", join(homeDir, "Library", "Fonts"));
    knownCjkFontFiles.push(
      "/System/Library/Fonts/PingFang.ttc",
      "/System/Library/Fonts/Hiragino Sans GB.ttc",
      "/System/Library/Fonts/STHeiti Light.ttc",
    );
    return { browser, soffice, fontDirs, knownCjkFontFiles };
  }

  for (const dir of dirs) {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"]) {
      browser.push(join(dir, name));
    }
    for (const name of ["soffice", "libreoffice"]) soffice.push(join(dir, name));
  }
  browser.push(
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
    "/opt/google/chrome/chrome",
  );
  soffice.push(
    "/usr/bin/soffice",
    "/usr/bin/libreoffice",
    "/usr/lib/libreoffice/program/soffice",
    "/opt/libreoffice/program/soffice",
  );
  fontDirs.push(
    "/usr/share/fonts",
    "/usr/local/share/fonts",
    join(homeDir, ".fonts"),
    join(homeDir, ".local", "share", "fonts"),
  );
  return { browser, soffice, fontDirs, knownCjkFontFiles };
}
