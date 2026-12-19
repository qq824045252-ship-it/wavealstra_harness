/**
 * 外部 MCP 转换器（P2）：把 MyBuddy 已安装/生效的 MCP 配置转成 ACP SDK 的 McpServer[]。
 *
 * - 仅读取 McpConfigService 的生效配置，并经 McpModeFilter 按场景过滤。
 * - stdio：env 对象 → Array<{ name, value }>；展开 $env:VAR / ${env:VAR}。
 * - http / sse：headers 对象 → Array<{ name, value }>；bearerTokenEnv → Authorization: Bearer ...。
 * - 跳过 oauth-only 或环境变量缺失项，并通过诊断日志记录原因（不静默吞掉）。
 * - 保缓存：调用方只在 session/new 时固化这份集合；设置变更不强杀已活跃会话。
 */
import type * as acp from "@agentclientprotocol/sdk";
import type { McpConfig, McpServerEntry } from "../mcp/McpConfigService";
import { filterMcpConfigForMode } from "../mcp/McpModeFilter";
import type { ModeMcpPolicy, WelcomeMode } from "../../shared/mode-profile";

export interface ExternalMcpBridgeOptions {
  /** 生效 MCP 配置（通常来自 McpConfigService.loadMcpConfig()）。 */
  config: McpConfig;
  welcomeMode?: WelcomeMode;
  mcpPolicy?: ModeMcpPolicy | null;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

const ENV_REF = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)/g;

class MissingEnvError extends Error {
  constructor(readonly variable: string) {
    super(`缺少环境变量 ${variable}`);
  }
}

function expandEnvString(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(ENV_REF, (_match, braced: string | undefined, plain: string | undefined) => {
    const name = braced ?? plain ?? "";
    const resolved = env[name];
    if (resolved === undefined || resolved === "") throw new MissingEnvError(name);
    return resolved;
  });
}

function expandRecord(record: Record<string, string> | undefined, env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(record ?? {})) {
    result[key] = typeof value === "string" ? expandEnvString(value, env) : String(value);
  }
  return result;
}

function isSseEntry(entry: McpServerEntry): boolean {
  const raw = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  return raw === "sse";
}

function isHttpEntry(entry: McpServerEntry): boolean {
  const raw = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  return raw === "http" || raw === "streamable-http" || raw === "streamablehttp";
}

/**
 * 把单条 MCP 配置转换成 ACP McpServer；返回 undefined 表示该项被跳过（已写诊断日志）。
 */
export function convertMcpEntryToAcp(
  name: string,
  entry: McpServerEntry,
  env: NodeJS.ProcessEnv = process.env,
  log: (message: string) => void = () => {},
): acp.McpServer | undefined {
  if (!entry || typeof entry !== "object") {
    log(`[ExternalAgentMcpBridge] 跳过 MCP「${name}」：配置不是对象`);
    return undefined;
  }
  if (entry.disabled === true || (entry as { enabled?: unknown }).enabled === false) {
    log(`[ExternalAgentMcpBridge] 跳过 MCP「${name}」：已停用`);
    return undefined;
  }
  const hasUrl = typeof entry.url === "string" && entry.url.trim().length > 0;
  const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0;
  if (entry.oauth !== undefined && !hasUrl && !hasCommand) {
    log(`[ExternalAgentMcpBridge] 跳过 MCP「${name}」：仅支持 OAuth 登录，ACP 无法直接挂载`);
    return undefined;
  }
  if (!hasUrl && !hasCommand) {
    log(`[ExternalAgentMcpBridge] 跳过 MCP「${name}」：缺少 command 或 url`);
    return undefined;
  }
  try {
    if (hasUrl && (isHttpEntry(entry) || isSseEntry(entry) || !hasCommand)) {
      const url = expandEnvString(entry.url!.trim(), env);
      const headers = expandRecord(entry.headers, env);
      if (entry.bearerTokenEnv) {
        const variable = String(entry.bearerTokenEnv).trim();
        const token = env[variable];
        if (!token) throw new MissingEnvError(variable);
        headers.Authorization = `Bearer ${token}`;
      } else if (entry.bearerToken) {
        headers.Authorization = `Bearer ${expandEnvString(String(entry.bearerToken), env)}`;
      }
      const headerList = Object.entries(headers).map(([key, value]) => ({ name: key, value }));
      if (isSseEntry(entry)) {
        return { type: "sse", name, url, headers: headerList } as acp.McpServer;
      }
      return { type: "http", name, url, headers: headerList } as acp.McpServer;
    }
    const command = expandEnvString(entry.command!.trim(), env);
    const args = (entry.args ?? []).map((arg) => expandEnvString(String(arg), env));
    const envRecord = expandRecord(entry.env, env);
    const envList = Object.entries(envRecord).map(([key, value]) => ({ name: key, value }));
    return { name, command, args, env: envList } as acp.McpServer;
  } catch (error) {
    if (error instanceof MissingEnvError) {
      log(`[ExternalAgentMcpBridge] 跳过 MCP「${name}」：${error.message}`);
      return undefined;
    }
    log(`[ExternalAgentMcpBridge] 跳过 MCP「${name}」：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** 把生效 MCP 配置（经场景过滤）转换成 ACP McpServer 列表。 */
export function buildExternalMcpServers(options: ExternalMcpBridgeOptions): acp.McpServer[] {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  let config = options.config ?? { mcpServers: {} };
  if (options.welcomeMode) {
    const filtered = filterMcpConfigForMode(config, options.welcomeMode, options.mcpPolicy);
    for (const [name, reason] of Object.entries(filtered.reasons)) {
      log(`[ExternalAgentMcpBridge] 场景策略隐藏 MCP「${name}」：${reason}`);
    }
    config = filtered.config;
  }
  const servers: acp.McpServer[] = [];
  for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
    const converted = convertMcpEntryToAcp(name, entry, env, log);
    if (converted) servers.push(converted);
  }
  return servers;
}
