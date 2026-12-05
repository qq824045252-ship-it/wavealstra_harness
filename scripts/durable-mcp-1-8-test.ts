/**
 * Pi 1.8 DurableMcp 契约测试：协议透传、无状态重启、输入 schema 归一化与输出截断。
 *
 * 用真实子进程 stdio 服务器（scripts/stateless-mcp-fixture.mjs）跑真实 McpClient + StdioTransport，
 * 因此断言的是「连接真的被重建了」，而不是一个 mock 的调用次数。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { LoadedMcpConfig, McpOAuthCredentialStore, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { McpInitializeRejectedError } from "@earendil-works/pi-mcp";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { DurableMcp } from "../src/main/agent/durable/DurableMcp";

const root = mkdtempSync(join(tmpdir(), "pi18-durable-mcp-"));
const fixture = join(process.cwd(), "scripts", "stateless-mcp-fixture.mjs");

interface AuditEvent { event: "start" | "method"; method?: string; pid?: number }

function events(path: string): AuditEvent[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditEvent);
  } catch { return []; }
}

function config(server: { name: string; protocol?: "auto" | "2026-07-28"; mode?: "legacy" | "reject-all" }, audit: string): LoadedMcpConfig {
  return {
    servers: [{
      name: server.name,
      source: "test:pi18",
      scope: "global",
      config: {
        type: "stdio",
        command: process.execPath,
        args: [fixture, audit, ...(server.mode ? [server.mode] : [])],
        ...(server.protocol ? { protocol: server.protocol } : {}),
      },
    }],
    errors: [],
    autoEnableCodemode: false,
  } as LoadedMcpConfig;
}

/** Meta-tools ignore their api argument; the stdio path needs only the Chord context. */
function execute(tool: ToolRegistration | undefined, args: Record<string, unknown>) {
  assert.ok(tool, "持久化 MCP 元工具存在");
  return tool.execute(args as never, {} as never, ctx as never);
}

function textOf(result: { output?: readonly { type: string; text?: string }[] }): string {
  return (result.output ?? []).flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

// ── 1) 未固定协议：initialize 被拒 → 自动以无状态协议重启一次并成功 ─────────────────
{
  const audit = join(root, "retry.jsonl");
  const host = await DurableMcp.open(config({ name: "stateless" }, audit), {} as McpOAuthCredentialStore, {} as ModelRuntime, process.cwd());
  try {
    await host.hasRequiredCapability("stateless", undefined, ctx as never);
    const log = events(audit);
    const starts = log.filter((entry) => entry.event === "start").length;
    const methods = log.filter((entry) => entry.event === "method").map((entry) => entry.method);
    assert.equal(starts, 2, "拒绝 initialize 的 stdio 服务器应被重启一次（两个进程）");
    assert.equal(methods.filter((method) => method === "initialize").length, 1, "只有第一次尝试会发 initialize");
    assert.equal(methods.filter((method) => method === "server/discover").length, 2, "第一次在旧进程上 discover 失败，第二次在新进程上成功");
    assert.deepEqual(host.errors, [], "无状态重启成功后不留错误报告");

    const listed = JSON.parse(textOf(await execute(host.tools.find((tool) => tool.name === "mcp_list_tools"), { server: "stateless" })));
    assert.deepEqual(listed.tools.map((tool: { name: string }) => tool.name), ["flood"], "重启后的连接能列出工具");

    // 40 KB 输出必须被压到 MCP 的 20 KB 口径内（带截断说明），而不是整段进模型上下文。
    const called = textOf(await execute(host.tools.find((tool) => tool.name === "mcp_call_tool"),
      { server: "stateless", tool: "flood", arguments: {} }));
    assert.match(called, /^Warning: truncated output \(original token count: \d+\)/, "超出上限的输出带 Pi 的截断说明");
    assert.match(called, /chars truncated/, "中间被剪掉，保留首尾");
    assert.ok(Buffer.byteLength(called, "utf8") < 20 * 1024 + 512, `截断后体积受控（${Buffer.byteLength(called, "utf8")} 字节）`);
  } finally { await host.close(); }
  console.log("  ✓ 未固定协议：initialize 被拒 → 无状态重启一次，输出按 20 KB 截断");
}

// ── 2) 固定无状态协议：不握手、不重启，直接 server/discover ───────────────────────
{
  const audit = join(root, "pinned.jsonl");
  const host = await DurableMcp.open(config({ name: "pinned", protocol: "2026-07-28" }, audit), {} as McpOAuthCredentialStore, {} as ModelRuntime, process.cwd());
  try {
    await host.hasRequiredCapability("pinned", "flood", ctx as never);
    const methods = events(audit).filter((entry) => entry.event === "method").map((entry) => entry.method);
    assert.equal(events(audit).filter((entry) => entry.event === "start").length, 1, "固定协议不重启");
    assert.equal(methods.filter((method) => method === "initialize").length, 0, "固定无状态协议不发 initialize");
    assert.ok(methods.includes("server/discover"), "直接 server/discover");
  } finally { await host.close(); }
  console.log("  ✓ 固定 2026-07-28：不握手直接 discover");
}

// ── 3) 协议参与连接身份：同端点、不同协议 → 不同身份摘要（旧回执失效） ─────────────
{
  const audit = join(root, "identity.jsonl");
  const stateless = await DurableMcp.open(config({ name: "server", protocol: "2026-07-28" }, audit), {} as McpOAuthCredentialStore, {} as ModelRuntime, process.cwd());
  const legacy = await DurableMcp.open(config({ name: "server", protocol: "auto", mode: "legacy" }, audit), {} as McpOAuthCredentialStore, {} as ModelRuntime, process.cwd());
  try {
    await stateless.hasRequiredCapability("server", "flood", ctx as never);
    await legacy.hasRequiredCapability("server", "flood", ctx as never);
    const statelessIdentity = (stateless as unknown as { servers: Map<string, { identity?: string }> }).servers.get("server")?.identity;
    const legacyIdentity = (legacy as unknown as { servers: Map<string, { identity?: string }> }).servers.get("server")?.identity;
    assert.ok(statelessIdentity && legacyIdentity, "两个连接都写入了身份摘要");
    assert.notEqual(statelessIdentity, legacyIdentity, "协议参与身份摘要，切换协议使旧回执失效");
  } finally { await stateless.close(); await legacy.close(); }
  console.log("  ✓ 协议进入 connectionIdentity");
}

// ── 4) 两次都失败：只重启一次，并抛出首次 initialize 拒绝（Pi 1.8 的 reported = rejected ?? error） ──
{
  const audit = join(root, "both-fail.jsonl");
  const host = await DurableMcp.open(config({ name: "broken", mode: "reject-all" }, audit), {} as McpOAuthCredentialStore, {} as ModelRuntime, process.cwd());
  try {
    await assert.rejects(
      host.hasRequiredCapability("broken", undefined, ctx as never),
      (error: unknown) => {
        assert.ok(error instanceof McpInitializeRejectedError, `两次都失败时抛首次 initialize 拒绝（实得 ${(error as Error)?.name}）`);
        return true;
      },
    );
    assert.equal(events(audit).filter((entry) => entry.event === "start").length, 2, "仍然只重启一次，不无限重试");
    assert.ok(host.errors.some((message) => message.startsWith("broken: ")), "错误被记录到服务器状态");
  } finally { await host.close(); }
  console.log("  ✓ 两次都失败：抛出首次拒绝错误，只重启一次");
}

rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
console.log("durable-mcp-1-8-test: PASS");
