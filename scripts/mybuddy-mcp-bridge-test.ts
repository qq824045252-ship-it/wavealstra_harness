/**
 * P2 回归：MyBuddy MCP Bridge（loopback + 0600 discovery + 固定薄 stdio wrapper）
 * 与 ExternalAgentMcpBridge 转换 / $env 展开 / 权限拦截。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { MyBuddyMcpBridgeServer, type MyBuddyMcpBridgeHost } from "../src/main/mcp/MyBuddyMcpBridgeServer";
import { buildExternalMcpServers, convertMcpEntryToAcp } from "../src/main/external-agent/ExternalAgentMcpBridge";

let passed = 0;
function check(label: string, condition: unknown): void {
  assert.ok(condition, label);
  passed += 1;
  console.log(`  ✓ ${label}`);
}

const root = mkdtempSync(join(tmpdir(), "mybuddy-mcp-bridge-test-"));
const discoveryPath = join(root, ".mybuddy", "runtime", "mcp-bridge.json");
const wrapper = join(process.cwd(), "scripts", "mybuddy-mcp-bridge.cjs");

const tasks = new Set(["task-1"]);
let memoryAllowed = false;
const host: MyBuddyMcpBridgeHost = {
  getTaskInfo: (taskId) => tasks.has(taskId)
    ? { version: "0.2.0", taskId, title: "Bridge Test", spaceId: "sp-1", spaceName: "测试空间", cwd: "/tmp", expert: { id: "exp-1", name: "审校专家" } }
    : undefined,
  listSkills: () => [{ name: "mybuddy", description: "导航", baseDir: "/tmp/skills/mybuddy", scope: "builtin" }],
  readSkill: (_taskId, name) => ({ name, path: `/tmp/skills/${name}/SKILL.md`, content: `# ${name}` }),
  searchLibrary: (_taskId, query, limit) => Array.from({ length: Math.min(limit, 2) }, (_, index) => ({
    itemId: `item-${index + 1}`, title: `${query} 结果 ${index + 1}`, kind: "markdown", excerpt: "摘录",
  })),
  readLibrary: (_taskId, itemId) => itemId === "item-1" ? { itemId, title: "资料一", content: "正文" } : undefined,
  searchMemory: () => memoryAllowed
    ? { allowed: true, results: [{ id: "mem-1", content: "记忆" }] }
    : { allowed: false, error: "未开启「设置 → 记忆 → 外部访问」授权，拒绝外部 Agent 访问长期记忆" },
  registerArtifact: (taskId, input) => ({ artifactId: "art-1", taskId, title: input.title ?? input.path }),
  log: () => {},
};

function spawnWrapper(taskId: string, homeDir: string): {
  child: ChildProcessWithoutNullStreams;
  request: (id: number, method: string, params?: Record<string, unknown>) => Promise<any>;
} {
  const child = spawn(process.execPath, [wrapper, "--task-id", taskId], {
    env: { ...process.env, MYBUDDY_HOME: homeDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, (value: any) => void>();
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const message = JSON.parse(trimmed);
    if (typeof message.id === "number" && pending.has(message.id)) {
      pending.get(message.id)!(message);
      pending.delete(message.id);
    }
  });
  return {
    child,
    request: (id, method, params) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000);
      pending.set(id, (value) => { clearTimeout(timer); resolve(value); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    }),
  };
}

async function main(): Promise<void> {
  // ── 1) 启动 loopback 服务 + 0600 discovery 文件 ──────────────────────────────
  const server = new MyBuddyMcpBridgeServer({ host, discoveryPath });
  const first = await server.start();
  check("服务绑定 loopback 随机端口", first.port > 0);
  const stat = statSync(discoveryPath);
  if (process.platform !== "win32") {
    check("discovery 文件权限为 0600", (stat.mode & 0o777) === 0o600);
  }
  const discovery = JSON.parse(readFileSync(discoveryPath, "utf8"));
  check("discovery 文件含 port/token/pid/updatedAt",
    discovery.port === first.port && typeof discovery.token === "string" && discovery.pid === process.pid && typeof discovery.updatedAt === "number");

  // ── 2) 固定薄 stdio wrapper 走 MCP JSON-RPC ─────────────────────────────────
  const wrapperProcess = spawnWrapper("task-1", root);
  const init = await wrapperProcess.request(1, "initialize", { protocolVersion: "2025-06-18" });
  check("wrapper initialize 成功", init.result?.serverInfo?.name === "mybuddy");
  const listed = await wrapperProcess.request(2, "tools/list");
  const toolNames = listed.result.tools.map((tool: any) => tool.name);
  check("tools/list 只暴露稳定元工具（不展开单个 Skill）",
    toolNames.length === 7 && toolNames.includes("mybuddy_info") && toolNames.includes("mybuddy_read_skill")
      && toolNames.includes("mybuddy_search_library") && toolNames.includes("mybuddy_register_artifact"));
  const info = await wrapperProcess.request(3, "tools/call", { name: "mybuddy_info", arguments: {} });
  const infoPayload = JSON.parse(info.result.content[0].text);
  check("mybuddy_info 返回任务/空间/专家信息", infoPayload.taskId === "task-1" && infoPayload.expert?.name === "审校专家");
  const denied = await wrapperProcess.request(4, "tools/call", { name: "mybuddy_search_memory", arguments: { query: "记忆" } });
  check("未授权外部记忆访问 → 受控拒绝", denied.result.isError === true && /外部访问/.test(denied.result.content[0].text));

  // ── 3) 模拟主进程重启换 port/token：同一 wrapper 进程不断联 ──────────────────
  await server.stop();
  check("stop 后清理 discovery 文件", (() => { try { statSync(discoveryPath); return false; } catch { return true; } })());
  const restarted = new MyBuddyMcpBridgeServer({ host, discoveryPath });
  const second = await restarted.start();
  check("重启后 port/token 变化", second.port !== first.port && second.token !== first.token);
  memoryAllowed = true;
  const afterRestart = await wrapperProcess.request(5, "tools/call", { name: "mybuddy_list_skills", arguments: { scope: "all" } });
  const skillsPayload = JSON.parse(afterRestart.result.content[0].text);
  check("原 wrapper 进程无需变更配置即可继续调用（实时读取 discovery）",
    skillsPayload.skills?.[0]?.name === "mybuddy");
  const memoryAfter = await wrapperProcess.request(6, "tools/call", { name: "mybuddy_search_memory", arguments: { query: "记忆" } });
  check("授权后 mybuddy_search_memory 返回结果", JSON.parse(memoryAfter.result.content[0].text).results.length === 1);

  // ── 4) 跨任务越权拒绝 ───────────────────────────────────────────────────────
  const forbiddenWrapper = spawnWrapper("task-not-allowed", root);
  const forbidden = await forbiddenWrapper.request(1, "tools/call", { name: "mybuddy_info", arguments: {} });
  check("未知任务/跨任务访问被拒绝", Boolean(forbidden.error) || forbidden.result?.isError === true);
  forbiddenWrapper.child.kill();
  wrapperProcess.child.kill();
  await restarted.stop();

  // ── 5) ExternalAgentMcpBridge 转换 / $env 展开 / 跳过原因 ───────────────────
  const logs: string[] = [];
  const env = { MY_TOKEN: "secret-token", API_KEY: "k-123" } as unknown as NodeJS.ProcessEnv;
  const stdio = convertMcpEntryToAcp("local", {
    command: "npx", args: ["-y", "server", "${env:API_KEY}"],
    env: { TOKEN: "$env:MY_TOKEN" },
  }, env, (message) => logs.push(message));
  check("stdio：env 对象转数组并展开 $env/${env:}",
    stdio && "command" in stdio && stdio.command === "npx"
      && stdio.args[2] === "k-123"
      && stdio.env.some((item) => item.name === "TOKEN" && item.value === "secret-token"));
  const http = convertMcpEntryToAcp("remote", {
    type: "http", url: "https://example.test/mcp", headers: { "X-Key": "$env:API_KEY" }, bearerTokenEnv: "MY_TOKEN",
  }, env, (message) => logs.push(message));
  check("http：headers 转数组 + bearerTokenEnv → Authorization",
    http && "type" in http && http.type === "http"
      && http.headers.some((item) => item.name === "Authorization" && item.value === "Bearer secret-token")
      && http.headers.some((item) => item.name === "X-Key" && item.value === "k-123"));
  const missingEnv = convertMcpEntryToAcp("broken", {
    command: "server", env: { KEY: "$env:MISSING_VAR" },
  }, env, (message) => logs.push(message));
  check("环境变量缺失 → 跳过并记录原因", missingEnv === undefined && logs.some((line) => /缺少环境变量 MISSING_VAR/.test(line)));
  const oauthOnly = convertMcpEntryToAcp("oauth", { oauth: { provider: "x" } }, env, (message) => logs.push(message));
  check("oauth-only → 跳过并记录原因", oauthOnly === undefined && logs.some((line) => /OAuth/.test(line)));
  const built = buildExternalMcpServers({
    config: {
      mcpServers: {
        local: { command: "npx", args: ["server"] },
        hidden: { command: "secret", disabled: true },
        remote: { type: "sse", url: "https://example.test/sse", headers: {} },
      },
    },
    env,
    log: (message) => logs.push(message),
  });
  check("buildExternalMcpServers 输出已启用项", built.length === 2 && built.some((item) => item.name === "local") && built.some((item) => item.name === "remote"));

  console.log(`\nmybuddy-mcp-bridge: ${passed} checks PASS`);
}

try {
  await main();
} finally {
  rmSync(root, { recursive: true, force: true });
}
