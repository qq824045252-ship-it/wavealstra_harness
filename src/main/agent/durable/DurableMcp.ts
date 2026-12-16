import { Type } from "typebox";
import { createHash } from "node:crypto";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { awaitWithContext } from "@earendil-works/chord/context";
import { createMcpAuthProvider, type ModelRuntime, type McpServerConfig, type LoadedMcpConfig, type McpOAuthCredentialStore } from "@earendil-works/pi-coding-agent";
import { McpClient, McpInitializeRejectedError, McpTimeoutError, STATELESS_PROTOCOL_VERSION, StdioTransport, StreamableHttpTransport,
  limitMcpContent, normalizeMcpInputSchema, toMcpModelContent, type AuthProvider, type McpProtocolMode, type Tool } from "@earendil-works/pi-mcp";
import { defineTool, type ToolRegistration, type JsonObject } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { Context } from "@earendil-works/chord/context";
import { classifyMcpToolCall } from "../../security/McpSideEffectPolicy";

function expand(value: string): string {
  return value.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const result = process.env[name];
    if (result === undefined) throw new Error("MCP environment variable is missing: " + name);
    return result;
  });
}
function strings(input?: Record<string, string>): Record<string, string> | undefined {
  return input && Object.fromEntries(Object.entries(input).map(([key, value]) => [key, expand(value)]));
}
const namespace = (name: string) => name.replace(/[^a-zA-Z0-9_]/g, "_");
export const durableMcpToolName = (server: string, name: string) => "mcp__" + namespace(server) + "__" + namespace(name);
const toolName = durableMcpToolName;
function visible(server: McpServerConfig, name: string): boolean {
  const overrides = server.toolExposure ?? {};
  const pattern = Object.keys(overrides).find(key => new RegExp("^" + key.split("*").map(part => part.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&")).join(".*") + "$").test(name));
  return (overrides[name] ?? (pattern ? overrides[pattern] : undefined) ?? server.exposure) !== "hidden";
}

/**
 * 元工具定义实际进入模型上下文的字符数：每个工具的 name + description + JSON.stringify(parameters)。
 * parameters 是 TypeBox schema，序列化后就是下发给 provider 的形状，因此可以用它做可复现的字符口径
 * （只是下界：不含 provider 请求体的包装/转义开销，也不含 tokenizer 的边界效应）。
 * 纯函数：不读环境、不连接任何服务器，便于在测试里直接断言。
 */
export function mcpToolDefinitionChars(tools: readonly ToolRegistration[]): number {
  let chars = 0;
  for (const tool of tools) {
    const name = typeof tool.name === "string" ? tool.name : "";
    const description = typeof tool.description === "string" ? tool.description : "";
    chars += name.length + description.length + JSON.stringify(tool.parameters ?? {}).length;
  }
  return chars;
}

interface Server {
  config: McpServerConfig;
  client?: McpClient;
  connecting?: Promise<McpClient>;
  listing?: Promise<Tool[]>;
  error?: string;
  connectMs?: number;
  listToolsMs?: number;
  identity?: string;
  /** Protocol that actually opened the connection (`auto` may have negotiated the stateless revision). */
  protocol?: McpProtocolMode;
}

/**
 * A stdio server that only speaks the stateless revision rejects `initialize` (and may exit). Pi 1.8 answers
 * with `McpInitializeRejectedError`; a new process started on `server/discover` may still work. A discover
 * timeout means the server is silent, not stateless, so it is not retried.
 */
function statelessRetry(error: unknown): boolean {
  return error instanceof McpInitializeRejectedError && !(error.discoverError instanceof McpTimeoutError);
}

/** Task-scoped native Pi transports. Discovery and invocation are ordinary Durable ToolTasks. */
export class DurableMcp {
  readonly tools: ToolRegistration[] = [];
  readonly errors: string[] = [];
  private readonly servers = new Map<string, Server>();
  private readonly credentialsSettled: Array<() => Promise<void>> = [];
  private credentials!: McpOAuthCredentialStore;
  private models!: ModelRuntime;
  private cwd!: string;
  private closed = false;

  static async open(config: LoadedMcpConfig, credentials: McpOAuthCredentialStore, models: ModelRuntime, cwd: string): Promise<DurableMcp> {
    const host = new DurableMcp();
    host.credentials = credentials; host.models = models; host.cwd = cwd;
    host.errors.push(...config.errors);
    for (const entry of config.servers) if (entry.config.enabled !== false) host.servers.set(entry.name, { config: entry.config });
    // Declare discovery from local configuration. A greeting never connects an unrelated server.
    const listing = [...host.servers].map(([name, server]) => name + (server.config.description ? ": " + server.config.description : "")).join("\n");
    host.tools.push(defineTool({ name: "mcp_list_tools", description: "Discover tools and input schemas on ONE configured MCP server before calling it. Connections are prepared on demand.\nConfigured servers:\n" + listing,
      parameters: Type.Object({ server: Type.String() }), replay: "safe",
      execute: async ({ server }, _api, context) => {
        const tools = await awaitWithContext(host.catalog(server), context);
        const client = host.servers.get(server)!.client!;
        return { output: [{ type: "text", text: JSON.stringify({ server, instructions: client.instructions,
          tools, callWith: "mcp_call_tool", resources: Boolean(client.serverCapabilities?.resources) }) }] };
      } }));
    host.tools.push(defineTool({ name: "mcp_call_tool", description: "Call an MCP tool discovered with mcp_list_tools. Use the exact server, tool name and arguments matching its input schema. Works in native mode and Code Mode.",
      parameters: Type.Object({ server: Type.String(), tool: Type.String(), arguments: Type.Record(Type.String(), Type.Unknown()) }), replay: "unsafe",
      execute: async (args, _api, context) => host.call(args.server, args.tool, args.arguments, context) }));
    host.tools.push(defineTool({ name: "mcp_list_resources", description: "List resources and templates on ONE configured MCP server; connects only that server.",
      parameters: Type.Object({ server: Type.String() }), replay: "safe",
      execute: async ({ server }, _api, context) => {
        const client = await awaitWithContext(host.client(server), context);
        return { output: [{ type: "text", text: JSON.stringify({ resources: await client.listResources({ signal: context.abortSignal }), templates: await client.listResourceTemplates({ signal: context.abortSignal }) }) }] };
      } }));
    host.tools.push(defineTool({ name: "mcp_read_resource", description: "Read a resource on ONE configured MCP server.",
      parameters: Type.Object({ server: Type.String(), uri: Type.String() }), replay: "safe",
      execute: async ({ server, uri }, _api, context) => {
        const client = await awaitWithContext(host.client(server), context);
        return { output: [{ type: "text", text: JSON.stringify(await client.readResource(uri, { signal: context.abortSignal })) }] };
      } }));
    host.tools.push(defineTool({ name: "mcp_status", description: "Inspect configured MCP connections, discovery timings and errors without connecting unused servers.", parameters: Type.Object({}), replay: "safe",
      execute: async () => ({ output: [{ type: "text", text: JSON.stringify({ servers: [...host.servers].map(([name, server]) => ({ name,
        state: server.error ? "failed" : server.client?.connectionState ?? "idle", instructions: server.client?.instructions,
        connectMs: server.connectMs, listToolsMs: server.listToolsMs, error: server.error })), errors: host.errors }) }] }) }));
    return host;
  }

  /**
   * 只读上下文成本事实：模型本轮看到的 MCP 元工具定义字符数 / 元工具个数 / 已配置服务器个数。
   * 不连接服务器、不触发 discovery、不改任何状态，供 `inspectRuntimeContext` 的弹窗投影使用。
   */
  contextFacts(): { chars: number; tools: number; servers: number } {
    return { chars: mcpToolDefinitionChars(this.tools), tools: this.tools.length, servers: this.servers.size };
  }

  /** Resolve stored native tool names locally before Durable resumes old native/Code Mode work. */
  restoreTools(names: readonly string[]): ToolRegistration[] {
    const restored: ToolRegistration[] = [];
    for (const name of new Set(names)) {
      const server = [...this.servers.keys()].sort((a, b) => b.length - a.length).find(server => name.startsWith("mcp__" + namespace(server) + "__"));
      if (!server) continue;
      const resource = name.slice(("mcp__" + namespace(server) + "__").length);
      if (resource === "list_resources" || resource === "read_resource") {
        const tool = this.tools.find(tool => tool.name === (resource === "list_resources" ? "mcp_list_resources" : "mcp_read_resource"))!;
        restored.push({ ...tool, name, parameters: resource === "list_resources" ? Type.Object({}) : Type.Object({ uri: Type.String() }),
          execute: (args, api, context) => tool.execute({ ...args as Record<string, unknown>, server }, api, context) });
      } else restored.push({ name, description: "Previously configured tool on " + server + "; its current schema is checked on invocation.",
        parameters: Type.Record(Type.String(), Type.Unknown()), replay: "unsafe",
        execute: (args, _api, context) => this.call(server, name, args as Record<string, unknown>, context) });
    }
    return restored;
  }

  private server(name: string): Server {
    if (this.closed) throw new Error("MCP host is closed");
    const server = this.servers.get(name);
    if (!server) throw new Error("MCP server is not enabled: " + name);
    if (server.config.exposure === "hidden" && !Object.values(server.config.toolExposure ?? {}).some(value => value !== "hidden")) throw new Error("MCP server is hidden: " + name);
    return server;
  }

  private client(name: string): Promise<McpClient> {
    const state = this.server(name);
    if (state.connecting) return state.connecting;
    let connecting: Promise<McpClient>;
    connecting = this.connect(name, state).catch((error) => {
      if (state.connecting === connecting) state.connecting = undefined;
      throw error;
    });
    state.connecting = connecting;
    return connecting;
  }

  private async connect(name: string, state: Server): Promise<McpClient> {
    try {
      return await this.open(name, state, state.protocol ?? state.config.protocol ?? "auto");
    } catch (error) {
      // Only an unpinned stdio server is retried, and only once: the retry speaks the stateless revision.
      if (state.config.protocol || !("command" in state.config) || !statelessRetry(error)) throw error;
      try {
        return await this.open(name, state, STATELESS_PROTOCOL_VERSION, 5_000);
      } catch {
        // Pi reports the initialize rejection, not the retry's failure: that one is what the server
        // actually said, and the retry's error would overwrite the diagnosis with a secondary symptom.
        this.failure(name, state, error);
        throw error;
      }
    }
  }

  /** One connection attempt with an explicit protocol; the stateless retry is {@link connect}'s. */
  private async open(name: string, state: Server, protocol: McpProtocolMode, connectTimeoutMs?: number): Promise<McpClient> {
    const started = performance.now();
    const client = new McpClient({ name: "mybuddy-durable", version: "1.0.0", protocol,
      requestTimeoutMs: (state.config.timeout ?? 30) * 1000,
      ...(connectTimeoutMs === undefined ? {} : { connectTimeoutMs }) });
    state.client = client;
    try {
      const server = state.config;
      let transport: StdioTransport | StreamableHttpTransport;
      let connectionIdentity: unknown;
      if ("command" in server) {
        const address = { command: expand(server.command), args: server.args?.map(expand), env: strings(server.env), cwd: server.cwd ? expand(server.cwd) : this.cwd };
        connectionIdentity = { ...address, protocol };
        transport = new StdioTransport(address);
      } else {
        const address = { url: expand(server.url), headers: strings(server.headers) };
        connectionIdentity = [address, server.auth, server.oauth, protocol];
        transport = new StreamableHttpTransport({ ...address, authProvider: await this.auth(name, server, this.credentials, this.models) });
      }
      // Persist only the digest; endpoint, environment, account or negotiated protocol changes invalidate old receipts.
      state.identity = createHash("sha256").update(JSON.stringify(connectionIdentity)).digest("hex");
      if (this.closed) throw new Error("MCP host is closed");
      await client.connect(transport);
      state.protocol = protocol;
      state.connectMs = Math.round(performance.now() - started);
      state.error = undefined;
      this.clearFailure(name);
      return client;
    } catch (error) {
      if (state.client === client) state.client = undefined;
      this.failure(name, state, error);
      await client.close().catch(() => {});
      throw error;
    }
  }

  private catalog(name: string): Promise<Tool[]> {
    const state = this.server(name);
    if (state.listing) return state.listing;
    state.listing = (async () => {
      try {
        const client = await this.client(name);
        const started = performance.now();
        const tools = await client.listTools();
        state.listToolsMs = Math.round(performance.now() - started);
        state.error = undefined;
        this.clearFailure(name);
        return tools.filter(tool => visible(state.config, tool.name));
      } catch (error) {
        state.listing = undefined;
        this.failure(name, state, error);
        throw error;
      }
    })();
    return state.listing;
  }

  /** Connect only the server named in the requirement and verify its visible tool when specified. */
  async hasRequiredCapability(server: string, tool: string | undefined, context: Context): Promise<boolean> {
    if (tool) return (await awaitWithContext(this.catalog(server), context)).some(candidate => candidate.name === tool);
    await awaitWithContext(this.client(server), context);
    return true;
  }

  private clearFailure(name: string): void {
    const prefix = name + ": ";
    const idx = this.errors.findIndex(err => err.startsWith(prefix) || err === name);
    if (idx >= 0) this.errors.splice(idx, 1);
  }

  private failure(name: string, server: Server, error: unknown): void {
    server.error = error instanceof Error ? error.message : String(error);
    const msg = name + ": " + server.error;
    if (!this.errors.includes(msg)) this.errors.push(msg);
  }

  private async call(server: string, name: string, args: Record<string, unknown>, context: Parameters<ToolRegistration["execute"]>[2]) {
    const tools = await awaitWithContext(this.catalog(server), context);
    const matches = tools.filter(tool => tool.name === name || toolName(server, tool.name) === name);
    if (matches.length > 1) throw new Error("MCP tool name is ambiguous: " + server + "/" + name);
    const tool = matches[0];
    if (!tool) throw new Error("MCP tool is unavailable or hidden: " + server + "/" + name);
    // Pi 1.8 owns the schema shape: servers may omit `type`/`properties`, which providers reject.
    const validated = validateToolArguments({ name: tool.name, description: tool.description ?? "", parameters: Type.Unsafe(normalizeMcpInputSchema(tool.inputSchema)) },
      { type: "toolCall", id: "mcp", name: tool.name, arguments: args as JsonObject });
    const result = await this.servers.get(server)!.client!.callTool(tool.name, validated, { signal: context.abortSignal });
    // Same model-facing projection and 20 KB output limit as Pi's native MCP path: unpacked embedded resources,
    // binary resources saved where the model can read them, and resource links naming mcp_read_resource.
    const { content } = await limitMcpContent(await toMcpModelContent(server, result, { readResourceTool: "mcp_read_resource" }));
    return { output: content, isError: result.isError === true };
  }

  private async auth(name: string, server: Extract<McpServerConfig, { url: string }>, credentials: McpOAuthCredentialStore, models: ModelRuntime): Promise<AuthProvider | undefined> {
    if (server.auth) return { token: async () => (await models.getAuth(server.auth!.provider))?.auth.apiKey };
    if (Object.keys(server.headers ?? {}).some(key => key.toLowerCase() === "authorization")) return undefined;
    const store = credentials.forServer(name, server.url);
    const provider = createMcpAuthProvider({
      serverUrl: server.url, store,
      settings: () => ({ ...server.oauth, clientName: server.oauth?.clientName ?? "MyBuddy",
        clientSecret: server.oauth?.clientSecret ? expand(server.oauth.clientSecret) : undefined,
        authServerMetadataUrl: server.oauth?.authServerMetadataUrl ? new URL(server.oauth.authServerMetadataUrl) : undefined,
      }),
      // Sign-in remains in plugin management; native refresh never opens a browser.
      onChallenge: () => {},
    });
    this.credentialsSettled.push(() => provider.settled());
    return provider;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.servers.values()].map(server => server.client?.close()));
    await Promise.allSettled([...this.servers.values()].flatMap(server => [server.connecting, server.listing].filter(Boolean)));
    await Promise.allSettled(this.credentialsSettled.map(wait => wait()));
  }
}
