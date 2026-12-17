import type { ChatMessageDto } from "../../../../../shared/agent-ipc";
import type { ChatMessage } from "../../../types";
import { formatDuration } from "../format";

export function historyMessageToChatMessage(m: ChatMessageDto): ChatMessage {
  return {
    id: m.id,
    dotsDelivery: m.dotsDelivery,
    dotsProactive: m.dotsProactive,
    inputRequestId: m.inputRequestId,
    role: m.role,
    createdAt: m.createdAt,
    modelName: m.modelName,
    externalAgent: m.externalAgent,
    externalAgentUser: m.externalAgentUser,
    durationLabel: formatDuration(m.durationMs),
    entryId: m.entryId,
    finalAssistantReply: m.finalAssistantReply,
    attachments: m.attachments,
    selectionLabels: m.selectionLabels,
    blocks:
      m.role === "user"
        ? [{ type: "text" as const, text: m.text }]
        : [
            ...(m.thinking
              ? [{ type: "thinking" as const, text: m.thinking }]
              : []),
            ...(m.tools ?? []).map((tool) => ({
              type: "tool" as const,
              toolCall: { ...tool },
            })),
            ...(m.text ? [{ type: "text" as const, text: m.text }] : []),
          ],
    finalBlocks:
      m.role === "assistant" && m.text
        ? [{ type: "text" as const, text: m.text }]
        : undefined,
    artifactIds: m.artifactIds,
    streaming: false,
  };
}

/** Durable keeps intermediate blocks separate from the final reply. */
export function durableMessageToChatMessage(message: ChatMessageDto): ChatMessage {
  const row = historyMessageToChatMessage(message);
  return { ...row, presentationKey: message.presentationKey, generationStats: message.generationStats, streaming: message.streaming,
    blocks: message.role === "assistant" ? row.blocks.filter(block => block.type !== "text") : row.blocks };
}

/**
 * 按 createdAt 将单条非 Durable 消息插到末尾，绝不重排已有 Durable 消息之间的权威 journal 相对顺序。
 * 从尾部往回找最后一个不晚于 item 的消息：早期历史里个别时钟回拨/校时的异常时间戳
 * 不会把新消息挿到它前面，新消息仍落在正确的近期时间槽位。
 */
export function insertChronologically<T extends { createdAt: number }>(
  messages: T[],
  item: T,
): void {
  let index = messages.length;
  while (index > 0) {
    const previous = messages[index - 1];
    if (previous === undefined || previous.createdAt <= item.createdAt) break;
    index -= 1;
  }
  messages.splice(index, 0, item);
}

/**
 * ACP 回合不属于 Durable journal：插入时按「第一条晚于它的消息」定位时间槽位，
 * 同时保留 journal 中已有消息（包括时间戳乱序的 steer）的相对顺序。
 */
export function insertIntoJournalChronologically<T extends { createdAt: number }>(
  messages: T[],
  item: T,
): void {
  const index = messages.findIndex((message) => message.createdAt > item.createdAt);
  messages.splice(index === -1 ? messages.length : index, 0, item);
}
