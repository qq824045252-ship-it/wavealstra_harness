import type { DotsActivityItem } from "@shared/dots";
import type { ChatMessage } from "@/types";

export type DotsTaskAccent = 0 | 1 | 2 | 3 | 4 | 5;

/** FNV-1a 32-bit：同一 operationId 在交付卡、底部追踪条与 DotsResult 中共用同一色标。 */
export function dotsTaskAccentIndex(operationId: string): DotsTaskAccent {
  let hash = 0x811c9dc5;
  for (let index = 0; index < operationId.length; index += 1) {
    hash ^= operationId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) % 6) as DotsTaskAccent;
}

export function dotsDeliveryGroupKey(message: ChatMessage): string | undefined {
  const delivery = message.dotsDelivery;
  if (!delivery) return undefined;
  if (delivery.operationId) return delivery.operationId;
  if (delivery.sourceMessageId) return delivery.sourceMessageId;
  return undefined;
}

function isProtectedDeliveryMessage(message: ChatMessage): boolean {
  const delivery = message.dotsDelivery;
  if (!delivery) return false;
  if (delivery.kind === "question") return true;
  if (delivery.artifacts.length > 0) return true;
  if ((message.interactions?.length ?? 0) > 0) return true;
  return Boolean(message.dotsTodo);
}

export interface DotsDeliveryGrouping {
  /** 被吸收进锚点行 / 总结交付卡的历史 progress，不在主时间流单独渲染。 */
  hiddenMessageIds: Set<string>;
  /** 锚点消息 id -> 被吸收的过程记录（按原始顺序）。 */
  historyByMessageId: Map<string, ChatMessage[]>;
}

/**
 * Dots 交付消息按 operationId 聚合：
 * - progress 只保留最新一条作为锚点，更早的可折叠 progress 收进过程记录；
 * - conclusion 吸收此前全部可折叠 progress；
 * - question、带产物的 progress、带交互/待办的消息永不隐藏。
 */
export function groupDotsDeliveries(messages: readonly ChatMessage[]): DotsDeliveryGrouping {
  const hiddenMessageIds = new Set<string>();
  const historyByMessageId = new Map<string, ChatMessage[]>();
  const groups = new Map<string, ChatMessage[]>();
  for (const message of messages) {
    const key = dotsDeliveryGroupKey(message);
    if (!key) continue;
    const entries = groups.get(key);
    if (entries) entries.push(message);
    else groups.set(key, [message]);
  }

  const appendHistory = (anchorId: string, entries: ChatMessage[]): void => {
    if (!entries.length) return;
    const existing = historyByMessageId.get(anchorId) ?? [];
    historyByMessageId.set(anchorId, [...existing, ...entries]);
  };

  for (const entries of groups.values()) {
    let pendingProgress: ChatMessage[] = [];
    const flushPendingToLatest = (): void => {
      if (!pendingProgress.length) return;
      const latest = pendingProgress[pendingProgress.length - 1]!;
      const earlier = pendingProgress.slice(0, -1);
      for (const message of earlier) hiddenMessageIds.add(message.id);
      appendHistory(latest.id, earlier);
      pendingProgress = [];
    };
    for (const message of entries) {
      const delivery = message.dotsDelivery;
      if (!delivery) continue;
      if (delivery.kind === "progress") {
        if (isProtectedDeliveryMessage(message)) {
          flushPendingToLatest();
          continue;
        }
        pendingProgress.push(message);
        continue;
      }
      if (delivery.kind === "conclusion") {
        if (pendingProgress.length) {
          for (const progress of pendingProgress) hiddenMessageIds.add(progress.id);
          appendHistory(message.id, pendingProgress);
          pendingProgress = [];
        }
      }
    }
    flushPendingToLatest();
  }

  return { hiddenMessageIds, historyByMessageId };
}

/** 交付卡 / 底部追踪条的空间名反查：先看实时 activity，再回退到任务所属空间。 */
export function resolveDotsTaskSpace(
  operationId: string,
  taskId: string | undefined,
  activity: readonly Pick<DotsActivityItem, "id" | "taskId" | "space">[],
  tasks: readonly { id: string; spaceId?: string }[],
  spaces: readonly { id: string; name: string }[],
): string | undefined {
  const item = activity.find(entry => entry.id === operationId || (taskId && entry.taskId === taskId));
  if (item?.space) return item.space;
  if (!taskId) return undefined;
  const task = tasks.find(entry => entry.id === taskId);
  if (!task?.spaceId) return undefined;
  return spaces.find(space => space.id === task.spaceId)?.name;
}
