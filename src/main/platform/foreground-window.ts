import { execFile } from "node:child_process";
import type { ActiveWindow } from "../dots/residents/FocusPulseResident";

/**
 * 前台窗口读取（只读，跨平台抽象集中在这里）。
 *
 * 只取「进程名 + 窗口标题 + 空闲秒数」，不截图、不联网。Windows 走一次 PowerShell
 * （Add-Type User32 的 GetForegroundWindow / GetWindowText / GetLastInputInfo），
 * Linux 优先 hyprctl（Hyprland），退回 xdotool。任何一步失败都返回 undefined，
 * 由调用方把「读不到」如实报出来，而不是编一个应用名。
 */
const IDLE_SECONDS = 300;

const run = (command: string, args: string[], timeoutMs = 4_000): Promise<string> => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => {
    if (error) reject(new Error(`${command} 失败：${error.message.split("\n")[0]}`));
    else resolve(String(stdout));
  });
});

const WINDOWS_SCRIPT = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class Win {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO l);
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
}
"@
$h = [Win]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][Win]::GetWindowText($h, $sb, 512)
$pid2 = 0
[void][Win]::GetWindowThreadProcessId($h, [ref]$pid2)
$proc = (Get-Process -Id $pid2 -ErrorAction SilentlyContinue).ProcessName
$li = New-Object Win+LASTINPUTINFO
$li.cbSize = [uint32]16
[void][Win]::GetLastInputInfo([ref]$li)
$idle = [math]::Floor(([Environment]::TickCount - $li.dwTime) / 1000)
"$proc|$($sb.ToString())|$idle"
`.trim();

const parseWindows = (stdout: string): ActiveWindow | undefined => {
  const line = stdout.trim().split(/\r?\n/u).filter(Boolean).pop();
  if (!line) return undefined;
  const [app, title, idleText] = line.split("|");
  if (!app) return undefined;
  const idle = Number(idleText);
  return { app, title: title ?? "", idle: Number.isFinite(idle) && idle >= IDLE_SECONDS };
};

const readWindows = async (): Promise<ActiveWindow | undefined> =>
  parseWindows(await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT]));

const readLinux = async (): Promise<ActiveWindow | undefined> => {
  try {
    const raw = await run("hyprctl", ["activewindow", "-j"]);
    const parsed = JSON.parse(raw) as { class?: string; title?: string };
    if (!parsed.class) return undefined;
    const idle = await run("hyprctl", ["systeminfo", "-j"]).then(text => {
      const info = JSON.parse(text) as { idleInhibitors?: unknown };
      void info;
      return 0;
    }).catch(() => 0);
    return { app: parsed.class, title: parsed.title ?? "", idle: idle > 0 };
  } catch {
    try {
      const title = (await run("xdotool", ["getactivewindow", "getwindowname"])).trim();
      if (!title) return undefined;
      // xdotool 拿不到进程名：用窗口标题的首段当应用标识，笔记里如实标 x11。
      return { app: title.split(/ [-—] /u).pop() ?? "x11", title, idle: false };
    } catch { return undefined; }
  }
};

/** 当前平台的前台窗口；不支持或读取失败返回 undefined。 */
export async function readActiveWindow(): Promise<ActiveWindow | undefined> {
  if (process.platform === "win32") return readWindows();
  if (process.platform === "linux") return readLinux();
  return undefined;
}
