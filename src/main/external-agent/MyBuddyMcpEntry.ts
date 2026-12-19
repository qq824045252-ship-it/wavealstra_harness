/**
 * MyBuddy MCP 固定 stdio 入口（P2）。
 *
 * 挂载到 ACP `sessionRequest.mcpServers` 的条目必须跨重启字节级不变：
 * 只有 `command` / `args`（含固定 taskId）/ `env`，不含 port/token。
 * wrapper 每次请求实时读取 `~/.mybuddy/runtime/mcp-bridge.json` 获取当前端口与令牌。
 */
import type * as acp from "@agentclientprotocol/sdk";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function resolveMyBuddyMcpBridgeScript(appPath?: string): string {
  const candidates: string[] = [];
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) candidates.push(join(resourcesPath, "mybuddy-mcp-bridge.cjs"));
  if (appPath?.trim()) candidates.push(join(appPath, "scripts", "mybuddy-mcp-bridge.cjs"));
  candidates.push(join(process.cwd(), "scripts", "mybuddy-mcp-bridge.cjs"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1]!;
}

export function buildMyBuddyMcpServerEntry(
  taskId: string,
  bridgeScriptPath: string,
  nodeCommand: string = process.execPath,
): acp.McpServer {
  const isElectron = Boolean(process.versions.electron);
  return {
    name: "mybuddy",
    command: nodeCommand,
    args: [bridgeScriptPath, "--task-id", taskId],
    // Electron 二进制需要以 Node 模式运行 wrapper；普通 node 不需要额外 env。
    env: isElectron ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }] : [],
  } as acp.McpServer;
}
