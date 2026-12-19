#!/usr/bin/env node
/**
 * MyBuddy MCP Bridge 的固定薄 stdio wrapper（P2）。
 *
 * - 极轻无状态转发器：通过 stdio 讲 MCP JSON-RPC（每行一条 JSON 消息），
 *   每条请求实时读取 `~/.mybuddy/runtime/mcp-bridge.json` 获取当前 port/token，
 *   转发至 `127.0.0.1:<port>/mcp`。因此主进程重启换 port/token 后，
 *   已挂载的 mcpServers 配置无需变更即可继续工作。
 * - 只依赖 Node 标准库，不引入任何第三方包。
 */
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

function parseArgs(argv) {
  const args = { taskId: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const current = argv[i];
    if (current === "--task-id" && i + 1 < argv.length) {
      args.taskId = argv[i + 1];
      i += 1;
    } else if (current.startsWith("--task-id=")) {
      args.taskId = current.slice("--task-id=".length);
    }
  }
  return args;
}

const { taskId } = parseArgs(process.argv.slice(2));

function discoveryPath() {
  const home = (process.env.MYBUDDY_HOME || "").trim() || os.homedir();
  return path.join(home, ".mybuddy", "runtime", "mcp-bridge.json");
}

function readDiscovery() {
  const raw = fs.readFileSync(discoveryPath(), "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed.port !== "number" || typeof parsed.token !== "string") {
    throw new Error("mcp-bridge discovery 文件无效");
  }
  return parsed;
}

const requestTimeoutMs = Number(process.env.MYBUDDY_MCP_BRIDGE_TIMEOUT_MS) > 0
  ? Number(process.env.MYBUDDY_MCP_BRIDGE_TIMEOUT_MS)
  : 60_000;

function postToBridge(bodyText, discovery) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: discovery.port,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(bodyText),
          authorization: `Bearer ${discovery.token}`,
          "x-mybuddy-task-id": taskId,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    // 慢调用超时后释放串行转发链，避免后续 ping/工具请求全部阻塞。
    req.setTimeout(requestTimeoutMs, () => {
      req.destroy(new Error(`MyBuddy MCP Bridge request timed out after ${requestTimeoutMs}ms`));
    });
    req.end(bodyText);
  });
}

function writeLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function forward(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    writeLine({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const hasId = message && message.id !== undefined && message.id !== null;
  try {
    const discovery = readDiscovery();
    const response = await postToBridge(line, discovery);
    if (response.status === 202 || !response.body.trim()) return;
    if (response.status !== 200) {
      if (hasId) {
        writeLine({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: `MyBuddy MCP Bridge HTTP ${response.status}` },
        });
      }
      return;
    }
    const parsed = JSON.parse(response.body);
    if (Array.isArray(parsed)) {
      for (const item of parsed) writeLine(item);
    } else if (parsed !== undefined) {
      writeLine(parsed);
    }
  } catch (error) {
    if (!hasId) return;
    writeLine({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(() => forward(trimmed)).catch(() => {});
});
rl.on("close", () => {
  chain.finally(() => process.exit(0));
});
