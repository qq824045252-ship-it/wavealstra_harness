/**
 * Pi 1.8 MCP 配置投影测试（toNativeMcpConfig）：
 * - `protocol: "auto" | "2026-07-28"` 校验通过并进入 Pi 的服务器配置，非法版本报错；
 * - `oauth.clientRegistration: "auto"`（Pi 1.8 官方 OAuth 默认）通过并被透传；
 * - `command` 内嵌参数而 `args` 为空时给出可在首个见面就修好的提示（cross-spawn 7.1.2 不再拆参数）。
 *
 * 这些是升级 1.8.0 后不修就会在真正连接时静默失败的三种配置。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toNativeMcpConfig } from "../src/main/mcp/NativeMcpConfig";
import type { McpFilterResult } from "../src/main/mcp/McpModeFilter";
import type { McpServerEntry } from "../src/main/mcp/McpConfigService";

let passed = 0;
let failed = 0;
function assert(condition: boolean, label: string): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label}`);
  }
}

const root = mkdtempSync(join(tmpdir(), "native-mcp-1-8-"));
const realFile = join(root, "server-executable");
writeFileSync(realFile, "", "utf8");

function project(servers: Record<string, McpServerEntry>): ReturnType<typeof toNativeMcpConfig> {
  const filtered: McpFilterResult = {
    config: { mcpServers: servers },
    enabled: Object.keys(servers),
    hidden: [],
    reasons: {},
    capabilities: [],
  };
  return toNativeMcpConfig(filtered);
}
function serverOf(result: ReturnType<typeof toNativeMcpConfig>, name: string) {
  return result.servers.find((entry) => entry.name === name)?.config;
}
function errorOf(result: ReturnType<typeof toNativeMcpConfig>, name: string): string | undefined {
  return result.errors.find((message) => message.startsWith(`MCP ${name}: `));
}

console.log("== 1) protocol ==");
for (const protocol of ["auto", "2026-07-28"] as const) {
  const result = project({ [protocol]: { command: realFile, protocol } });
  assert(!result.errors.length, `protocol=${protocol} → 无错误`);
  assert(serverOf(result, protocol)?.protocol === protocol, `protocol=${protocol} → 透传到 Pi 服务器配置`);
}
{
  const result = project({ legacy: { command: realFile, protocol: "2025-01-01" as never } });
  assert(Boolean(errorOf(result, "legacy")?.includes("invalid MCP protocol version")), "非法 protocol 版本 → invalid MCP protocol version");
  assert(!serverOf(result, "legacy"), "非法 protocol 版本 → 该服务器不被投影");
}
{
  const result = project({ http: { url: "https://example.com/mcp", protocol: "2026-07-28" } });
  assert(serverOf(result, "http")?.protocol === "2026-07-28", "HTTP 服务器同样透传 protocol");
}
{
  const result = project({ plain: { command: realFile } });
  assert(serverOf(result, "plain")?.protocol === undefined, "未配置 protocol → 不写入（Pi 默认 auto）");
}

console.log("== 2) oauth.clientRegistration ==");
for (const clientRegistration of ["auto", "dcr", "cimd"] as const) {
  const result = project({ [clientRegistration]: { url: "https://example.com/mcp", oauth: { clientRegistration } } });
  const config = serverOf(result, clientRegistration) as { oauth?: { clientRegistration?: string } } | undefined;
  assert(!result.errors.length, `clientRegistration=${clientRegistration} → 无错误`);
  assert(config?.oauth?.clientRegistration === clientRegistration, `clientRegistration=${clientRegistration} → 透传`);
}
{
  const result = project({ bogus: { url: "https://example.com/mcp", oauth: { clientRegistration: "static" } } });
  assert(Boolean(errorOf(result, "bogus")?.includes("invalid OAuth clientRegistration")), "非法 clientRegistration → 报错");
}

console.log("== 3) stdio command 内嵌参数（cross-spawn 7.1.2） ==");
{
  const result = project({ nested: { command: "npx -y foo" } });
  const message = errorOf(result, "nested") ?? "";
  assert(message.includes("args is empty") && message.includes("no longer splits"), `内嵌参数 + 空 args → 明确拆分提示（${message}）`);
}
{
  const result = project({ split: { command: "npx", args: ["-y", "foo"] } });
  assert(!result.errors.length, "参数写在 args[] → 通过");
}
{
  // A single existing executable path may legitimately contain spaces (C:\Program Files\...).
  const spaced = join(root, "with space executable");
  writeFileSync(spaced, "", "utf8");
  const result = project({ spaced: { command: spaced } });
  assert(!result.errors.length, "存在的文件路径含空格 → 不误报");
}

rmSync(root, { recursive: true, force: true });
console.log(`\n结果: passed=${passed} failed=${failed}`);
process.exit(failed > 0 ? 1 : 0);
