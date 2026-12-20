import { DOTS_TASK_ID, type DotsActivityItem } from "@shared/dots";
import { openDotsActivityTarget } from "@/lib/taskNavigation";

/** Dots 活动列表与底部追踪条共用的跳转逻辑。 */
export function openDotsActivityItem(item: DotsActivityItem, signal?: AbortSignal): Promise<void> {
  if (item.state === "waiting") {
    const { taskId, messageId, interactionId } = item.target;
    return openDotsActivityTarget(taskId, { messageId, interactionId }, signal);
  }
  if (item.state === "delivered") return openDotsActivityTarget(DOTS_TASK_ID, { messageId: item.deliveryKey }, signal);
  return openDotsActivityTarget(item.taskId, undefined, signal);
}
