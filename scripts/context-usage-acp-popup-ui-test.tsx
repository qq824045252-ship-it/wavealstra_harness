/**
 * context-usage-acp-popup-ui-test.tsx — ACP（外部 Agent）会话的「上下文用量」弹窗必须
 * 与普通任务一致：六类分类、缓存命中率、输入/缓存/输出明细、设置触发线都要有真实数值，
 * 不能因为一条外部 Agent 消息就退化成「—」。
 *
 * 夹具数值来自真实 app.db：
 * - 装配段：soul 32 / mode 1521 / modePreset 281 / skillCatalog 664 / memoryRules 309 / workspace 62
 * - 任务窗口 1,000,000；SourceHarness 自身 usage_update 上报 used 128,000（size 160,000）
 * - 本会话缓存读取 2,883,207 / 未缓存 110,587 / 输出 46,818
 * - compactionTriggerRatio 0.8 + compactionTriggerTokens 500,000 → 触发线 500K
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }),
});

const skipped: string[] = [];
/** 探测失败不应被静默吞掉：记录后仍按降级路径渲染，测试断言它们不出现。 */
const failures: string[] = [];

const assembly = {
  welcomeMode: "working",
  segments: [
    { id: "soul", source: "db", chars: 32, title: "soul", content: "" },
    { id: "mode", source: "seed", chars: 1521, title: "mode", content: "" },
    { id: "modePreset", source: "tag", chars: 281, title: "preset", content: "" },
    { id: "skillCatalog", source: "skill", chars: 664, title: "skills", content: "" },
    { id: "memoryRules", source: "runtime", chars: 309, title: "memory", content: "" },
    { id: "workspace", source: "runtime", chars: 62, title: "workspace", content: "" },
  ],
  skillFilter: {
    prefer: [], demote: [], hide: [], allow: [],
    visible: ["cad-export", "dxf-inspect", "python-run", "slack-send"],
    demoted: [], hidden: [],
  },
  toolPolicy: { mode: "soft", prefer: [], demote: [], deny: [] },
  mcpPolicy: { mode: "soft", allow: [], deny: [] },
  mcpFilter: { enabled: [], hidden: [], reasons: {}, policyMode: "soft" },
  artifactPolicy: { allow: [], deny: [] },
  totalChars: 2869,
  warnings: [],
  effectiveAt: "new_session_only",
  appendParts: [],
};

Object.assign(window as unknown as { api: unknown }, {
  api: {
    agent: {
      getAppSettings: async () => ({
        compactionEngine: "native",
        compactionTriggerRatio: 0.8,
        compactionTriggerTokens: 500_000,
      }),
      getCompactionStatus: async (taskId: string) => ({ taskId, status: "idle" }),
      inspectRuntimeContext: async (taskId: string) => ({
        taskId,
        generatedAt: Date.now(),
        basis: "current_configuration",
        effectiveAt: "next_resolution",
        mode: { id: "working", label: "工作" },
        instructions: assembly.segments,
        capabilities: [],
        warnings: [],
        assembly,
        assemblyHash: "hash",
        loadout: { skills: [], connectors: [], tools: [] },
        mcpContext: { chars: 4200, tools: 5, servers: 2 },
      }),
    },
    mcp: {
      status: async () => ({
        servers: [{ name: "magpie", status: "ready", disabled: false }, { name: "cad", status: "ready", disabled: false }],
        totalTools: 5,
      }),
    },
  },
});

/** 与真实任务一致的 ACP 回合：用户气泡 + 带 externalAgent 的助手气泡。 */
const acpTask = {
  id: "acp-task",
  title: "使用cad use帮我画一个信号分配器",
  status: "in_progress",
  updatedAt: Date.now(),
  messages: [
    { id: "u1", role: "user", createdAt: 1, blocks: [{ type: "text", text: "你来画吧" }] },
    {
      id: "a1", role: "assistant", createdAt: 2,
      blocks: [
        { type: "tool", toolCall: { id: "t1", tool: "bash", summary: "python gen.py", detail: "x".repeat(200), output: "y".repeat(1800), status: "success" } },
      ],
      finalBlocks: [{ type: "text", text: "已生成 DXF：" + "z".repeat(900) }],
      externalAgent: {
        id: "sourceharness", name: "SourceHarness", protocol: "acp", runId: "run-1",
        // SourceHarness 本轮 usage_update 上报的自身上下文占用（窗口 160k，仅供对比，覆盖弹窗窗口）
        contextUsedTokens: 128_000,
        contextWindowTokens: 160_000,
      },
    },
  ],
};

const skills = [
  { id: "cad-export", name: "cad-export", description: "导出 CAD 图纸", author: "", icon: "", installed: true, enabled: true, source: "manual" },
  { id: "dxf-inspect", name: "dxf-inspect", description: "检查 DXF 结构", author: "", icon: "", installed: true, enabled: true, source: "manual" },
  { id: "python-run", name: "python-run", description: "运行 Python 脚本", author: "", icon: "", installed: true, enabled: true, source: "manual" },
  { id: "slack-send", name: "slack-send", description: "发送 Slack 消息", author: "", icon: "", installed: true, enabled: true, source: "connector:slack" },
];

async function main(): Promise<void> {
  const { useAppStore } = await import("../src/renderer/src/store/appStore");
  const { default: ContextUsageControl } = await import("../src/renderer/src/components/chat/ContextUsageControl");
  const { createRoot } = await import("react-dom/client");

  useAppStore.setState({
    activeTaskId: acpTask.id,
    tasks: [acpTask] as never,
    skills: skills as never,
    models: [{ id: "magpie/openkodo/deepseek-v4.1-flash-1017", name: "DeepSeek", contextWindow: 1_000_000, enabled: true }] as never,
    activeModelId: "magpie/openkodo/deepseek-v4.1-flash-1017",
    // 主进程通过 context_usage 补丁下发（MyBuddy 侧的估算口径 + 本会话 token 明细）
    contextUsedTokens: 241_000,
    contextEstimated: true,
    contextWindowTokens: 1_000_000,
    contextCacheHitRate: 0.94,
    contextInputTokens: 110_587,
    contextCacheReadTokens: 2_883_207,
    contextOutputTokens: 46_818,
  });

  const root = createRoot(document.getElementById("root")!);
  const flush = async (): Promise<void> => { for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); }); };

  await act(async () => { root.render(<ContextUsageControl executing={false} />); });
  await flush();
  const ring = document.querySelector(".context-usage-ring-btn") as HTMLButtonElement | null;
  assert(ring, "上下文用量圆环必须存在");
  await act(async () => { ring!.click(); });
  await flush();

  const popup = document.querySelector(".context-usage-popup");
  assert(popup, "点击圆环必须打开用量弹窗");
  const text = (): string => popup!.textContent ?? "";
  const rows = new Map<string, string>();
  for (const item of document.querySelectorAll(".context-usage-popup-item")) {
    const label = item.querySelector(".context-usage-popup-label")?.textContent?.trim() ?? "";
    const val = item.querySelector(".context-usage-popup-val")?.textContent?.trim() ?? "";
    rows.set(label, val);
  }
  assert.equal(rows.size, 6, `弹窗必须有六类分类：${JSON.stringify([...rows])}`);

  // 1) 六类都必须有数值：ACP 消息不能让装配/MCP 投影退化成「—」
  for (const label of ["系统提示词", "工具及子智能体", "对话消息", "技能", "MCP", "连接器"]) {
    const value = rows.get(label);
    assert(value && value !== "—", `分类「${label}」必须是真实数值，实际「${value}」（全部：${JSON.stringify([...rows])}）`);
  }
  assert(text().includes("缓存命中率"), "必须显示缓存命中率");
  assert(text().includes("94%"), `ACP 会话的缓存命中率必须来自真实 token 明细：${text()}`);
  assert(/已使用 .*\//.test(text()), `必须显示已使用/窗口：${text()}`);

  // 2) 触发线来自设置，与普通任务同一口径（0.8 × 窗口 与 500K 取小者 = 500K）
  assert(text().includes("设置触发线：0.500M"), `设置触发线必须是 0.500M，实际：${text().slice(0, 400)}`);

  // 3) 输入/缓存读取/输出明细不得因为 ACP 消息缺 usage 而消失
  assert(text().includes("输入"), `必须显示输入侧 token：${text()}`);
  assert(text().includes("缓存读取"), `必须显示缓存读取 token：${text()}`);
  assert(text().includes("输出"), `必须显示输出 token：${text()}`);
  assert(text().includes("2.883M"), `缓存读取必须是本会话真实值 2.883M：${text()}`);

  // 4) ACP 回合的用量取外部 Agent 上报的本轮上下文占用，窗口仍是任务窗口
  assert(text().includes("12.8%"), `ACP 上报 used=128,000 / 窗口 1,000,000 应为 12.8%：${text().slice(0, 300)}`);
  assert(text().includes("1.000M"), `窗口必须保持任务窗口 1.000M：${text().slice(0, 300)}`);
  assert(!text().includes("160K"), "外部 Agent 自身窗口不得覆盖任务窗口");
  assert(!text().includes("约 12.8%"), "外部 Agent 上报的是实测用量，不得标注「约」");

  // 5) 未执行时可立即整理
  assert(text().includes("立即整理上下文"), `空闲时必须显示「立即整理上下文」：${text()}`);
  assert.equal(failures.length, 0, `探测不得失败：${failures.join(" / ")}`);

  await act(async () => { root.unmount(); });
  if (skipped.length) console.log(`skipped: ${skipped.join(" / ")}`);
  console.log("PASS context usage popup ACP parity: six categories, trigger line, token detail, ACP-reported used");
}

void main().catch(error => { console.error(error); process.exit(1); });
