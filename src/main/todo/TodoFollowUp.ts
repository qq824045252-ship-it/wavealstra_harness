import type { DotsTodoDto, DotsTodoRef, DotsTodoSettings } from "../../shared/todo-domain";
import { dotsTodoBodyText, dotsTodoExcerpt, dotsTodoSourceLabels, formatDotsTodoTitle } from "../../shared/todo-domain";
import type { DotsTodoCardData } from "../../shared/dots-resident-card";
import type { TodoInboxService } from "./TodoInboxService";

export interface TodoFollowUpNotice {
  key: string;
  text: string;
  todo: DotsTodoRef;
  card: DotsTodoCardData;
}

/**
 * Dots 的待办跟催。
 *
 * 三条规矩（写死在 `dotsTodoClaimable` 与 Core 同一口径里）：
 * 1. 只认领自己推送的 `reminder` / `digest`——手记和任务不归 Dots 催；
 * 2. 用户已读就永久停手；
 * 3. 次数与间隔按设置走，`off` 时一次都不补。
 *
 * 先记账再投递：投递是耐久队列，记账成功说明「这次催过了」，
 * 崩溃重启也不会把同一件事催第二遍。
 */
export class TodoFollowUp {
  private flight?: Promise<void>;

  constructor(
    private readonly todos: Pick<TodoInboxService, "claimableAsync" | "claimAsync">,
    private readonly settings: () => DotsTodoSettings,
    private readonly post: (notice: TodoFollowUpNotice) => void,
    private readonly now: () => number = Date.now,
    private readonly maxPerCycle = 3,
  ) {}

  runCycle(): Promise<void> {
    if (this.flight) return this.flight;
    this.flight = this.drain().catch((error) => {
      console.warn("[TodoFollowUp] 跟催本轮失败，稍后重试", error);
    }).finally(() => { this.flight = undefined; });
    return this.flight;
  }

  private async drain(): Promise<void> {
    const settings = this.settings();
    if (!settings.enabled || settings.followUp === "off") return;
    const at = this.now();
    const candidates: DotsTodoDto[] = await this.todos.claimableAsync(settings, at, this.maxPerCycle);
    for (const todo of candidates) {
      // 先记账：拿不到就说明用户刚读/刚处理，直接跳过，不打扰。
      const claimed = await this.todos.claimAsync(todo.id, at);
      if (claimed !== "saved") continue;
      this.post({
        key: `todo:followup:${todo.id}:${todo.followUpCount + 1}`,
        text: noticeText(todo),
        todo: {
          id: todo.id,
          title: formatDotsTodoTitle(todo),
          sourceKind: todo.sourceKind,
          ...(todo.dueAt != null ? { dueAt: todo.dueAt } : {}),
          ...(todo.mergedCount > 1 ? { mergedCount: todo.mergedCount } : {}),
          unread: true,
        },
        card: followUpCard(todo),
      });
    }
  }
}

function followUpCard(todo: DotsTodoDto): DotsTodoCardData {
  const title = formatDotsTodoTitle(todo);
  const body = dotsTodoBodyText(todo);
  return {
    kind: "todo",
    sourceKind: todo.sourceKind,
    sourceLabel: dotsTodoSourceLabels[todo.sourceKind],
    title,
    ...(body ? { body } : {}),
    ...(todo.dueAt != null ? { dueLabel: new Date(todo.dueAt).toLocaleDateString("zh-CN") } : {}),
    ...(todo.mergedCount > 1 ? { mergedCount: todo.mergedCount } : {}),
    hint: "打开「待办」可以直接处理；点开后这条就不再提醒了。",
  };
}

function noticeText(todo: DotsTodoDto): string {
  const title = formatDotsTodoTitle(todo);
  // DotsProactiveDelivery 会转义 Markdown，这里给纯文本，避免出现一串星号。
  const meta = [dotsTodoSourceLabels[todo.sourceKind],
    todo.mergedCount > 1 ? `合 ${todo.mergedCount} 条` : "",
    todo.dueAt != null ? `截止 ${new Date(todo.dueAt).toLocaleDateString("zh-CN")}` : ""]
    .filter(Boolean).join(" · ");
  // 只说「有件事没看」等于让用户再点一次才知道是什么；正文摘要决定这条要不要现在处理。
  const excerpt = dotsTodoExcerpt(todo, 90);
  // 空行分块：会话里的 Markdown 只认空行分段，单个换行会被折成空格。
  return [
    `你还有 1 件自己推送的待办没看：${meta ? `${title}（${meta}）` : title}`,
    excerpt ?? "",
    "打开「待办」可以直接处理；点开后这条就不再提醒了。",
  ].filter(line => line !== "").join("\n\n");
}
