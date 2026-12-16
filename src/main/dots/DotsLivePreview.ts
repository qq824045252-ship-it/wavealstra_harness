import type { ChatMessageDto } from "../../shared/agent-ipc";
import { thinkingConclusion } from "../../shared/thinking-conclusion";

function summarizeLatestTool(tools: ChatMessageDto["tools"]): string {
  if (!tools?.length) return "";
  const active = [...tools].reverse().find(tool => tool.status === "running") ?? tools.at(-1);
  if (!active) return "";
  const summary = active.summary?.replace(/\s+/gu, " ").trim();
  if (summary) {
    const clipped = summary.length > 160 ? summary.slice(0, 159).trimEnd() + "…" : summary;
    return `${active.tool} · ${clipped}`;
  }
  return active.status === "running" ? `正在调用 ${active.tool}` : `已调用 ${active.tool}`;
}

/**
 * 从运行中或刚落盘的 assistant 消息提取「所有任务」的实时预览文本。
 * 优先正文；思考模型尚未输出正文或正在调用工具时，退回思考结论或最新工具活动。
 */
export function extractLivePreview(row: Pick<ChatMessageDto, "text" | "thinking" | "tools">): string {
  const prose = row.text.trim();
  if (prose) return prose;
  const thought = row.thinking?.trim();
  if (thought) {
    const conclusion = thinkingConclusion(thought);
    if (conclusion) return conclusion;
    const compact = thought.replace(/\s+/gu, " ").trim();
    if (compact) return compact.length > 240 ? compact.slice(-240).trimStart() : compact;
  }
  return summarizeLatestTool(row.tools);
}

/**
 * 从已落盘的阶段 assistant 消息提取 Dots「小结」所需的客观证据与预览。
 */
export function extractStepObservation(row: Pick<ChatMessageDto, "text" | "thinking" | "tools">): {
  text: string;
  preview: string;
} | undefined {
  const prose = row.text.trim();
  const thinking = row.thinking ?? "";
  const publicText = /^[{[<\x60]/u.test(prose) ? "" : prose;
  const caption = thinkingConclusion(thinking, publicText) || publicText.slice(0, 240) || summarizeLatestTool(row.tools);
  if (!caption) return undefined;
  return { text: caption, preview: publicText || caption };
}
