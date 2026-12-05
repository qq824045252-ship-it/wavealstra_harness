/**
 * W3 #4：失败工具收集与标签。失败的判定只看终态（error / denied），
 * pending_approval 是等你确认，不算失败。
 */
import { collectFailedTools, failedToolsLabel } from "../src/renderer/src/lib/failedTools";
import type { ChatMessage } from "../src/renderer/src/types";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const tool = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  type: "tool" as const,
  toolCall: { id, tool: "bash", summary: `cmd ${id}`, status, ...extra },
});
const message = (id: string, blocks: unknown[], finalBlocks?: unknown[]) => ({ id, blocks, finalBlocks } as unknown as ChatMessage);

const messages = [
  message("m1", [tool("a", "success"), tool("b", "error", { output: "ENOENT: no such file" })]),
  message("m2", [tool("c", "pending_approval"), tool("d", "denied")]),
  message("m3", [tool("e", "running")], [tool("f", "error", { detail: "timeout" })]),
];

const failed = collectFailedTools(messages);
check("只收 error 与 denied", failed.map(item => item.toolCallId).join(",") === "b,d,f");
check("成功、运行中、待确认都不算失败", !failed.some(item => ["a", "c", "e"].includes(item.toolCallId)));
check("带出归属消息 id", failed[0]!.messageId === "m1");
check("error 取 output", failed[0]!.detail === "ENOENT: no such file");
check("error 无 output 时取 detail", failed[2]!.detail === "timeout");
check("denied 标记出来", failed[1]!.denied && !failed[0]!.denied);
check("输出过长被截断", collectFailedTools([message("m4", [tool("g", "error", { output: "字".repeat(900) })])])[0]!.detail.length === 401);

check("零失败不显示标签", failedToolsLabel(0) === undefined);
check("有失败显示计数", failedToolsLabel(3) === "失败 3 处");
check("空对话不报错", collectFailedTools([]).length === 0);

console.log(`\nwave3-failed-tools: ${passed} checks PASS`);
