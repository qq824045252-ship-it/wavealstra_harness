import { execFile } from "node:child_process";

export interface MatchedProcess {
  pid: number;
  name: string;
}

/** Parse `tasklist /fo csv /nh` (Windows) or `pgrep -fl` (POSIX) stdout for a matching process. */
export function parseProcessListOutput(
  stdout: string,
  match: string,
  platform: NodeJS.Platform = process.platform,
): MatchedProcess | undefined {
  const needle = match.toLowerCase();
  if (!needle) return undefined;
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.toLowerCase().includes(needle)) continue;
    if (platform === "win32") {
      const columns = line.split('","').map(value => value.replace(/^"|"$/gu, ""));
      const pid = Number(columns[1]);
      if (Number.isFinite(pid)) return { pid, name: columns[0] ?? match };
    } else {
      const pid = Number(/^(\d+)/u.exec(line)?.[1]);
      if (Number.isFinite(pid)) return { pid, name: line.slice(0, 120) };
    }
  }
  return undefined;
}

/** 按平台列进程：Windows 用 tasklist，其它平台用 pgrep。只读、不结束任何进程。 */
export const findProcess = (match: string): Promise<MatchedProcess | undefined> => new Promise(resolve => {
  const args = process.platform === "win32" ? ["/fo", "csv", "/nh"] : ["-fl"];
  const command = process.platform === "win32" ? "tasklist" : "pgrep";
  execFile(command, args, { timeout: 5_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    if (error) { resolve(undefined); return; }
    resolve(parseProcessListOutput(String(stdout), match, process.platform));
  });
});
