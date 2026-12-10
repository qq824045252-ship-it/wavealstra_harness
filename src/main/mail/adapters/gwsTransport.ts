import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { MailHttpResult } from "../MailOAuth";

/**
 * 本机 `gws`（Rust 版 Google Workspace CLI）桥接层。
 *
 * 它已经把 Gmail API 完整暴露出来，并且自己在系统钥匙串里维护授权，
 * 所以「本机已有 Google 授权」的用户不需要任何 Client ID、也不需要再开浏览器。
 * 这里只做一件事：把适配器发起的 REST 请求翻译成一条 gws 命令。
 */
export interface GwsCommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type GwsRunner = (args: string[]) => Promise<GwsCommandResult>;

export const GWS_TIMEOUT_MS = 60_000;
/** 单封邮件正文 + 附件可能很大，给足缓冲区；超限会明确报错而不是截断。 */
export const GWS_MAX_BUFFER = 128 * 1024 * 1024;
/** gws 每次调用都会拉起一个进程；并发太高会把同步拖成排队等进程。 */
export const GWS_MAX_CONCURRENT = 2;

function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async function limit<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiters.push(resolve));
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };
}

export function createGwsRunner(executable = "gws"): GwsRunner {
  const resolved = resolveExecutable(executable);
  const limit = createLimiter(GWS_MAX_CONCURRENT);
  return (args) => limit(() => new Promise<GwsCommandResult>((resolve) => {
    execFile(
      resolved,
      args,
      { encoding: "utf8", timeout: GWS_TIMEOUT_MS, maxBuffer: GWS_MAX_BUFFER, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error ? Number((error as NodeJS.ErrnoException).code ?? 1) || 1 : 0;
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code });
      },
    );
  }));
}

/**
 * npm 在 Windows 上装出来的是 `gws.cmd` / `gws.ps1`，`execFile('gws')` 直接调会失败。
 * 这里优先找真二进制（`gws.exe` 或 npm 包里的 `bin/gws.exe`），找不到再退回同名命令；
 * 不启动 shell，避免 JSON 参数被 cmd 二次解释。
 */
export function resolveExecutable(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    // 1) 真二进制：PATH 里直接有 gws.exe
    // 2) npm 全局布局：<prefix>/node_modules/@googleworkspace/cli/bin/gws.exe
    // 3) POSIX shim：PATH 里可直接执行的 gws
    const candidates = [
      `${name}.exe`,
      join("node_modules", "@googleworkspace", "cli", "bin", `${name}.exe`),
      name,
    ];
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  return name;
}

export interface GwsGmailRequest {
  /** Gmail REST 路径，例如 `/messages/abc`、`/messages/send`、`/labels`。 */
  path: string;
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  query?: Record<string, string | number | readonly string[] | undefined>;
  /** POST/PATCH 的 JSON 请求体（已序列化）。 */
  body?: string;
}

/** 路径 → gws 子命令；Gmail REST 与 gws 的资源命名一一对应。 */
export function gwsArgsForRequest(request: GwsGmailRequest): string[] {
  const [pathPart] = request.path.split("?");
  const segments = pathPart.split("/").filter(Boolean);
  const params: Record<string, unknown> = { userId: "me" };
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value === undefined) continue;
    params[key] = value;
  }

  // /messages/{id}/attachments/{attachmentId}
  if (segments[0] === "messages" && segments[2] === "attachments" && segments[3]) {
    params.messageId = decodeURIComponent(segments[1] ?? "");
    params.id = decodeURIComponent(segments[3]);
    return ["gmail", "users", "messages", "attachments", "get", "--params", JSON.stringify(params)];
  }
  // /messages/{id}/modify
  if (segments[0] === "messages" && segments[2] === "modify" && segments[1]) {
    params.id = decodeURIComponent(segments[1]);
    return withBody(["gmail", "users", "messages", "modify"], params, request.body);
  }
  // /messages/send
  if (segments[0] === "messages" && segments[1] === "send") {
    return withBody(["gmail", "users", "messages", "send"], params, request.body);
  }
  // /messages/{id}
  if (segments[0] === "messages" && segments[1]) {
    params.id = decodeURIComponent(segments[1]);
    return ["gmail", "users", "messages", "get", "--params", JSON.stringify(params)];
  }
  // /messages
  if (segments[0] === "messages") {
    return ["gmail", "users", "messages", "list", "--params", JSON.stringify(params)];
  }
  if (segments[0] === "labels") return ["gmail", "users", "labels", "list", "--params", JSON.stringify(params)];
  if (segments[0] === "history") return ["gmail", "users", "history", "list", "--params", JSON.stringify(params)];
  if (segments[0] === "profile") return ["gmail", "users", "getProfile", "--params", JSON.stringify(params)];
  if (segments[0] === "drafts") return ["gmail", "users", "drafts", "list", "--params", JSON.stringify(params)];
  throw new Error(`gws 通道不支持这个 Gmail 路径：${request.path}`);
}

function withBody(command: string[], params: Record<string, unknown>, body: string | undefined): string[] {
  if (!body) return [...command, "--params", JSON.stringify(params)];
  return [...command, "--params", JSON.stringify(params), "--json", body];
}

function gwsFailure(raw: string): string {
  if (/invalid_grant|expired|revoked|unauthenticated|401\b/i.test(raw)) {
    return "本机 gws 的 Google 授权已过期或被撤销：请在终端重新执行 gws 的登录命令后重试。";
  }
  if (/permission|scope|403\b/i.test(raw)) return "本机 gws 的授权范围不够（需要 Gmail 读写权限），请重新授权。";
  if (/ENOENT|not found|不是内部或外部命令/i.test(raw)) return "没有找到 gws 命令：请安装 gws 并确认它在 PATH 里。";
  const line = raw.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? "";
  return line ? `gws 调用失败：${line.slice(0, 200)}` : "gws 调用失败。";
}

/** 把适配器的 REST 请求跑成 gws 命令，返回与 HTTP 通道一致的结果形状。 */
export function createGwsRequester(runner: GwsRunner): (request: GwsGmailRequest) => Promise<MailHttpResult> {
  return async (request) => {
    const args = gwsArgsForRequest(request);
    const result = await runner(args);
    if (result.code !== 0) {
      return { ok: false, status: 400, json: null, text: gwsFailure(result.stderr || result.stdout) };
    }
    const text = result.stdout.trim();
    if (!text) return { ok: true, status: 200, json: null, text: "" };
    try {
      return { ok: true, status: 200, json: JSON.parse(text), text };
    } catch {
      return { ok: false, status: 500, json: null, text: "gws 没有返回有效的 JSON。" };
    }
  };
}

/** 读取本机已授权的 Google 账号；顺带就是「gws 是否可用」的探针。 */
export async function readGwsGoogleProfile(runner: GwsRunner = createGwsRunner()): Promise<{ email: string }> {
  const result = await runner(["gmail", "users", "getProfile", "--params", JSON.stringify({ userId: "me" })]);
  if (result.code !== 0) throw new Error(gwsFailure(result.stderr || result.stdout));
  try {
    const parsed = JSON.parse(result.stdout.trim()) as { emailAddress?: unknown };
    const email = typeof parsed.emailAddress === "string" ? parsed.emailAddress.trim().toLowerCase() : "";
    if (!email) throw new Error("gws 没有返回邮箱地址。");
    return { email };
  } catch (error) {
    if (error instanceof Error && error.message.includes("邮箱地址")) throw error;
    throw new Error("gws 返回的账号信息无法解析。");
  }
}
