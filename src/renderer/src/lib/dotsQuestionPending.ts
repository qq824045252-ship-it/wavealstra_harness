import type { ChatMessage } from "@/types";

/**
 * 只有提问之后还没出现用户消息，这次 Dots 重试确认才算真的在等回答。
 * 用户已经回过一句（哪怕只是手打的「允许」），就不能再在原地重复确认。
 */
export function pendingDotsRetryQuestions(messages: readonly ChatMessage[]): ReadonlySet<string> {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "user") {
      pending.clear();
      continue;
    }
    const delivery = message.dotsDelivery;
    if (delivery?.kind === "question" && delivery.retryApproval && !message.streaming) pending.add(message.id);
  }
  return pending;
}

/** 所有等待用户回复的 Dots 提问（包含普通确认与重试确认）：提问后未出现用户消息即为待回复。 */
export function pendingDotsQuestions(messages: readonly ChatMessage[]): ReadonlySet<string> {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "user") {
      pending.clear();
      continue;
    }
    if (message.dotsDelivery?.kind === "question" && !message.streaming) pending.add(message.id);
  }
  return pending;
}
