import type Database from "better-sqlite3";
import { isDotsAutomaticInput, type DotsReplyOrigin } from "../../shared/dots";

export type DotsDestination = { sourceMessageId: string; origin?: DotsReplyOrigin };

export function dotsOriginalDestination(db: Database.Database, sourceMessageId: string): DotsDestination {
  if (sourceMessageId.startsWith("cron-") && isDotsAutomaticInput(sourceMessageId)) {
    const runId = sourceMessageId.slice("cron-".length, -"-input".length);
    const timer = db.prepare(`SELECT o.source,o.conversation,o.entry FROM cron_runs r
      JOIN dots_schedule_origins o ON o.job_id=r.job_id WHERE r.id=?`).get(runId) as
      { source: string; conversation: number; entry: number } | undefined;
    if (timer) return { sourceMessageId: timer.source, origin: { conversationId: timer.conversation, entryId: timer.entry } };
  }
  const origin = db.prepare("SELECT conversation AS conversationId,entry AS entryId FROM dots_reply_origins WHERE source=?")
    .get(sourceMessageId) as DotsReplyOrigin | undefined;
  return { sourceMessageId, origin };
}
