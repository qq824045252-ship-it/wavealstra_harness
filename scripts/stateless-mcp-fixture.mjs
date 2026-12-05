/**
 * 只讲无状态 MCP 修订版（2026-07-28）的 stdio 服务器，用来验证 DurableMcp 的无状态重启：
 * - 收到 `initialize` 一律拒绝（真实世界里的 rmcp 一类服务器会这样做），并让它后面的
 *   `server/discover` 也失败（Pi 描述的那种「拒绝过 initialize 的进程不再接受无状态请求」）；
 * - 当 `server/discover` 是进程里的第一个请求时正常应答，暴露一个超大文本工具用于输出截断验证。
 *
 * 审计文件由 argv[2] 给出，逐行记录进程启动与收到的方法，测试据此断言重启次数。
 */
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const audit = process.argv[2];
/**
 * `stateless` (default): only server/discover. `legacy`: only initialize, like a pre-2026 SDK server.
 * `reject-all`: rejects initialize and every server/discover, so both connect attempts fail.
 */
const mode = process.argv[3] === "legacy" || process.argv[3] === "reject-all" ? process.argv[3] : "stateless";
const events = [];
const flush = () => (audit ? appendFile(audit, events.splice(0).map((event) => JSON.stringify(event) + "\n").join("")) : Promise.resolve());
const record = async (event) => { events.push(event); await flush(); };
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const BIG_TEXT = "A".repeat(40 * 1024);

let sawInitialize = false;
await record({ event: "start", pid: process.pid });

const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  void (async () => {
    if (!line.trim()) return;
    let request;
    try { request = JSON.parse(line); } catch { return; }
    const { id, method } = request;
    if (method === undefined) return; // notification
    await record({ event: "method", method });
    if (method === "initialize") {
      sawInitialize = true;
      if (mode === "legacy") {
        send({ jsonrpc: "2.0", id, result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "legacy-fixture", version: "1.0.0" },
        } });
        return;
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "stateless only: initialize is not supported" } });
      return;
    }
    if (method === "server/discover") {
      if (sawInitialize || mode === "legacy" || mode === "reject-all") {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: "this process already saw initialize" } });
        return;
      }
      send({ jsonrpc: "2.0", id, result: {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        instructions: "stateless fixture",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "stateless-fixture", version: "1.0.0" } },
      } });
      return;
    }
    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: [
        // MCP allows omitting `type` on an object schema; normalizeMcpInputSchema is what makes it valid.
        { name: "flood", description: "Return more text than the MCP output limit.", inputSchema: { properties: { label: { type: "string" } } } },
      ] } });
      return;
    }
    if (method === "tools/call") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: BIG_TEXT }] } });
      return;
    }
    if (typeof method === "string" && method.startsWith("notifications/")) return;
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unsupported: " + method } });
  })();
});
reader.on("close", () => { process.exit(0); });
