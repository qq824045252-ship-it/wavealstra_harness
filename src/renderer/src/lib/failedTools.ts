/**
 * Wave 3 #4：把整段对话里的失败工具调用收集出来，供「失败 N 处」一键过滤。
 *
 * 只认 `status === "error" | "denied"`：`pending_approval` 是等你确认，不是失败。
 */
import type { ChatMessage } from "@/types";

export interface FailedToolEntry {
  /** 归属消息，用于跳转。 */
  messageId: string;
  toolCallId: string;
  tool: string;
  summary: string;
  /** 输出尾部（最多 400 字），面板里直接看得到原因。 */
  detail: string;
  denied: boolean;
}

const DETAIL_MAX = 400;

export function collectFailedTools(messages: readonly ChatMessage[]): FailedToolEntry[] {
  const failed: FailedToolEntry[] = [];
  for (const message of messages) {
    for (const block of [...message.blocks, ...(message.finalBlocks ?? [])]) {
      if (block.type !== "tool") continue;
      const call = block.toolCall;
      if (call.status !== "error" && call.status !== "denied") continue;
      const output = (call.output ?? call.detail ?? "").trim();
      failed.push({
        messageId: message.id,
        toolCallId: call.id,
        tool: call.tool,
        summary: call.summary,
        detail: output.length > DETAIL_MAX ? `${output.slice(0, DETAIL_MAX)}…` : output,
        denied: call.status === "denied",
      });
    }
  }
  return failed;
}

/** 「失败 3 处」这类标签文案。 */
export function failedToolsLabel(count: number): string | undefined {
  return count > 0 ? `失败 ${count} 处` : undefined;
}
