/**
 * MyBuddy MCP Bridge：主进程内的 loopback MCP 服务（P2）。
 *
 * - 绑定 127.0.0.1:0，生成随机 Bearer token，以 0600 权限原子写入
 *   `~/.mybuddy/runtime/mcp-bridge.json`（{ port, token, pid, updatedAt }）；退出时清理。
 * - 按请求头 `x-mybuddy-task-id` 做任务级权限校验，拒绝不存在的任务/跨任务越权访问。
 * - 只暴露少量稳定元工具（不展开单个 Skill），保证 ACP 会话的 mcpServers 配置字节级不变。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type MyBuddySkillScope = "all" | "global" | "expert" | "builtin";

export interface MyBuddyBridgeTaskInfo {
  version: string;
  taskId: string;
  title?: string;
  spaceId?: string;
  spaceName?: string;
  cwd?: string;
  expert?: {
    id: string;
    name: string;
    instructions?: string;
    skills?: string[];
  };
  artifactRules?: string;
}

export interface MyBuddyBridgeSkill {
  name: string;
  description?: string;
  baseDir: string;
  scope?: string;
}

export interface MyBuddyMcpBridgeHost {
  getTaskInfo(taskId: string): MyBuddyBridgeTaskInfo | undefined;
  listSkills(taskId: string, scope: MyBuddySkillScope): MyBuddyBridgeSkill[];
  readSkill(taskId: string, name: string, file?: string): { name: string; path: string; content: string };
  searchLibrary(taskId: string, query: string, limit: number): Array<{
    itemId: string;
    title: string;
    kind?: string;
    excerpt?: string;
  }>;
  readLibrary(taskId: string, itemId: string): {
    itemId: string;
    title?: string;
    content: string;
    managedPath?: string;
  } | undefined;
  searchMemory(taskId: string, query: string, limit: number):
    | { allowed: boolean; error?: string; results?: unknown[] }
    | Promise<{ allowed: boolean; error?: string; results?: unknown[] }>;
  registerArtifact(taskId: string, input: { path: string; title?: string; summary?: string }): unknown;
  log?(message: string): void;
}

export interface MyBuddyMcpBridgeServerOptions {
  host: MyBuddyMcpBridgeHost;
  /** 默认 ~/.mybuddy/runtime/mcp-bridge.json（测试可注入临时目录）。 */
  discoveryPath?: string;
  /** 测试可注入自定义 token。 */
  token?: string;
}

export interface MyBuddyMcpBridgeDiscovery {
  port: number;
  token: string;
  pid: number;
  updatedAt: number;
}

export const MYBUDDY_MCP_TOOL_NAMES = [
  "mybuddy_info",
  "mybuddy_list_skills",
  "mybuddy_read_skill",
  "mybuddy_search_library",
  "mybuddy_read_library",
  "mybuddy_search_memory",
  "mybuddy_register_artifact",
] as const;

export function defaultMcpBridgeDiscoveryPath(homeDir = process.env.MYBUDDY_HOME?.trim() || homedir()): string {
  return join(homeDir, ".mybuddy", "runtime", "mcp-bridge.json");
}

const TOOL_DEFINITIONS = [
  {
    name: "mybuddy_info",
    description: "返回 MyBuddy 版本、任务名、所属空间、cwd、绑定专家（含关联技能）与产物自动登记规则。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mybuddy_list_skills",
    description: "列出当前任务可用技能索引（name、description、baseDir）。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "global", "expert", "builtin"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mybuddy_read_skill",
    description: "读取指定技能目录下的 SKILL.md 或同目录附属文件（禁止路径逃逸）。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        file: { type: "string" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "mybuddy_search_library",
    description: "在当前任务可见范围内检索资料库（笔记/资料/随手记）。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "mybuddy_read_library",
    description: "按 itemId 读取资料库条目正文。",
    inputSchema: {
      type: "object",
      properties: { itemId: { type: "string" } },
      required: ["itemId"],
      additionalProperties: false,
    },
  },
  {
    name: "mybuddy_search_memory",
    description: "搜索长期记忆；受「设置 → 记忆 → 外部访问」开关硬拦截。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "mybuddy_register_artifact",
    description: "显式登记产物（支持工作区外已授权文件）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        title: { type: "string" },
        summary: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
] as const;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export class MyBuddyMcpBridgeServer {
  private server?: Server;
  private discoveryPath: string;
  private readonly host: MyBuddyMcpBridgeHost;
  private readonly token: string;
  private port?: number;
  private started = false;

  constructor(options: MyBuddyMcpBridgeServerOptions) {
    this.host = options.host;
    this.discoveryPath = options.discoveryPath ?? defaultMcpBridgeDiscoveryPath();
    this.token = options.token ?? randomBytes(32).toString("hex");
  }

  get discoveryFilePath(): string {
    return this.discoveryPath;
  }

  async start(): Promise<MyBuddyMcpBridgeDiscovery> {
    if (this.started && this.port) return this.discovery();
    const server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((error) => {
        this.host.log?.(`[MyBuddyMcpBridge] request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "internal_error" }));
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("MyBuddy MCP Bridge 未能绑定 loopback 端口");
    }
    this.server = server;
    this.port = address.port;
    this.started = true;
    const discovery = this.discovery();
    this.writeDiscoveryFile(discovery);
    return discovery;
  }

  private discovery(): MyBuddyMcpBridgeDiscovery {
    if (!this.port) throw new Error("MyBuddy MCP Bridge 尚未启动");
    return { port: this.port, token: this.token, pid: process.pid, updatedAt: Date.now() };
  }

  private writeDiscoveryFile(discovery: MyBuddyMcpBridgeDiscovery): void {
    const dir = dirname(this.discoveryPath);
    mkdirSync(dir, { recursive: true });
    const temp = `${this.discoveryPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(temp, JSON.stringify(discovery), { encoding: "utf8", mode: 0o600 });
    try { chmodSync(temp, 0o600); } catch { /* Windows best effort */ }
    renameSync(temp, this.discoveryPath);
    try { chmodSync(this.discoveryPath, 0o600); } catch { /* Windows best effort */ }
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.server) {
      const server = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    // 只删除属于自己的 discovery 文件：避免旧实例退出误删新实例的 mcp-bridge.json。
    try {
      const raw = JSON.parse(readFileSync(this.discoveryPath, "utf8")) as { pid?: unknown };
      if (raw?.pid === process.pid) unlinkSync(this.discoveryPath);
    } catch { /* already gone or unreadable */ }
    this.port = undefined;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || auth !== `Bearer ${this.token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const taskIdHeader = req.headers["x-mybuddy-task-id"];
    const taskId = typeof taskIdHeader === "string" ? taskIdHeader.trim() : Array.isArray(taskIdHeader) ? (taskIdHeader[0] ?? "").trim() : "";
    const taskInfo = taskId ? this.host.getTaskInfo(taskId) : undefined;
    if (!taskId || !taskInfo) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "task_forbidden" }));
      return;
    }
    const raw = await readRequestBody(req);
    let parsed: unknown;
    try {
      parsed = raw.trim() ? JSON.parse(raw) : undefined;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    if (parsed === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const responses = (await Promise.all(
      messages.map((message) => this.handleRpc(message as JsonRpcRequest, taskId, taskInfo)),
    )).filter((response): response is Record<string, unknown> => response !== undefined);
    if (!responses.length) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Array.isArray(parsed) ? responses : responses[0]));
  }

  private async handleRpc(
    message: JsonRpcRequest,
    taskId: string,
    taskInfo: MyBuddyBridgeTaskInfo,
  ): Promise<Record<string, unknown> | undefined> {
    const id = message.id;
    const method = typeof message.method === "string" ? message.method : "";
    const isNotification = id === undefined || id === null;
    const respond = (result: unknown): Record<string, unknown> => ({ jsonrpc: "2.0", id: id ?? null, result });
    const fail = (code: number, text: string, data?: unknown): Record<string, unknown> => ({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message: text, ...(data === undefined ? {} : { data }) },
    });
    if (!method) {
      return isNotification ? undefined : fail(-32600, "Invalid Request");
    }
    if (method.startsWith("notifications/")) return undefined;
    if (method === "initialize") {
      return respond({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mybuddy", version: "0.2.0" },
      });
    }
    if (method === "ping") return respond({});
    if (method === "tools/list") {
      return respond({ tools: TOOL_DEFINITIONS.map((tool) => ({ ...tool })) });
    }
    if (method === "tools/call") {
      const params = message.params ?? {};
      const name = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments))
        ? params.arguments as Record<string, unknown>
        : {};
      try {
        const result = await this.callTool(taskId, taskInfo, name, args);
        return respond({
          content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }],
        });
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return respond({
          content: [{ type: "text", text }],
          isError: true,
        });
      }
    }
    if (method === "resources/list") return respond({ resources: [] });
    if (method === "prompts/list") return respond({ prompts: [] });
    return isNotification ? undefined : fail(-32601, `Method not found: ${method}`);
  }

  private async callTool(
    taskId: string,
    taskInfo: MyBuddyBridgeTaskInfo,
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    switch (name) {
      case "mybuddy_info":
        return { ...taskInfo, tools: MYBUDDY_MCP_TOOL_NAMES };
      case "mybuddy_list_skills": {
        const scope = args.scope === "global" || args.scope === "expert" || args.scope === "builtin" ? args.scope : "all";
        return { skills: this.host.listSkills(taskId, scope) };
      }
      case "mybuddy_read_skill": {
        const skillName = typeof args.name === "string" ? args.name.trim() : "";
        if (!skillName) throw new Error("缺少技能名称 name");
        const file = typeof args.file === "string" && args.file.trim() ? args.file.trim() : undefined;
        return this.host.readSkill(taskId, skillName, file);
      }
      case "mybuddy_search_library": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) throw new Error("缺少检索词 query");
        const limit = clampLimit(args.limit);
        return { results: this.host.searchLibrary(taskId, query, limit) };
      }
      case "mybuddy_read_library": {
        const itemId = typeof args.itemId === "string" ? args.itemId.trim() : "";
        if (!itemId) throw new Error("缺少资料 ID itemId");
        const item = this.host.readLibrary(taskId, itemId);
        if (!item) throw new Error("找不到该资料条目或不在当前任务可见范围");
        return item;
      }
      case "mybuddy_search_memory": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) throw new Error("缺少检索词 query");
        const result = await this.host.searchMemory(taskId, query, clampLimit(args.limit));
        if (!result.allowed) throw new Error(result.error || "未开启外部记忆访问授权");
        return { results: result.results ?? [] };
      }
      case "mybuddy_register_artifact": {
        const filePath = typeof args.path === "string" ? args.path.trim() : "";
        if (!filePath) throw new Error("缺少产物路径 path");
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
        const summary = typeof args.summary === "string" && args.summary.trim() ? args.summary.trim() : undefined;
        return this.host.registerArtifact(taskId, { path: filePath, title, summary });
      }
      default:
        throw new Error(`未知工具：${name}`);
    }
  }
}

function clampLimit(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 10;
  return Math.min(50, Math.max(1, Math.floor(raw)));
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
