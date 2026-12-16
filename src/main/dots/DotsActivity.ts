import type Database from "better-sqlite3";
import { DOTS_TASK_ID, dotsActivityDismissible, type DotsActivityItem, type DotsDelegation, type DotsTaskOutput } from "../../shared/dots";
import { dotsDeliveryText, readDotsWorkerOutcome } from "./DotsWorkerOutcome";

type ActivityRow = {
  operation_id: string; task_id: string; title: string; space: string | null;
  status: DotsDelegation["status"]; text: string; file_count: number; updated_at: number;
  interaction_id: string | null; question_message_id: string | null; question_title: string | null;
  question_description: string | null; last_activity_at: number | null;
  delivery_key: string | null; delivered: "question" | "conclusion" | "progress" | null;
  summary: string | null; delivered_at: number | null; delivered_file_count: number | null;
  assignment: string | null; ready_text: string | null; source_conclusion: string | null;
  following: number; control: "paused" | "stopped" | null;
  goal_lifecycle: string | null; goal_conclusion: string | null;
  dependency_id: string | null; dependency_title: string | null; dependency_deadline: number | null;
};

type TaskRow = {
  id: string; title: string; space: string | null; status: string | null; updated_at: number;
  interaction_id: string | null; question_message_id: string | null;
  question_title: string | null; question_description: string | null;
};

/** 「所有任务」的收录条件：用户交给 Dots 追踪、Dots 读得到、以及此刻是否在跑。 */
export type DotsActivityPeers = {
  /** 用户是否把这个任务明确交给 Dots 追踪。 */
  tracked(taskId: string): boolean;
  tracks(taskId: string): boolean;
  busy(taskId: string): boolean;
  /** 追踪中的普通任务实时流式预览（运行中用）。 */
  liveOutput?(taskId: string): DotsTaskOutput | undefined;
  /** 追踪中的普通任务最近活动时间（运行中用）。 */
  lastActivityAt?(taskId: string): number | undefined;
  /** 追踪中的普通任务最近一次完成总结（完成后展示）。 */
  latestSummary?(taskId: string): string | undefined;
};

/** 列表条目的稳定身份：委派按 operationId，普通任务按 taskId，互不撞车。 */
type ActivityEntry = DotsActivityItem & { activityKey: string };
const delegationKey = (operationId: string): string => `delegation:${operationId}`;
const taskKey = (taskId: string): string => `task:${taskId}`;

export class DotsActivity {
  constructor(private readonly db: Database.Database, private readonly visible: (taskId: string) => boolean,
    private readonly liveOutput: (operationId: string) => DotsTaskOutput | undefined = () => undefined,
    private readonly peers?: DotsActivityPeers) {
    db.exec("CREATE INDEX IF NOT EXISTS dots_delegations_task_seq ON dots_delegations(task_id,seq DESC)");
    // 只记住「用户看过、可以收起」的完成条目；任务与交付本身都不删。
    db.exec(`CREATE TABLE IF NOT EXISTS dots_activity_dismissals(
      item_key TEXT PRIMARY KEY, dismissed_at INTEGER NOT NULL)`);
  }

  list(): DotsActivityItem[] {
    if (!this.db.open) return [];
    const dismissed = this.dismissals();
    const hidden = (entry: ActivityEntry): boolean => {
      const at = dismissed.get(entry.activityKey);
      return at !== undefined && entry.updatedAt <= at;
    };
    return this.entries()
      .filter(entry => !hidden(entry))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ activityKey: _key, ...item }) => item as DotsActivityItem);
  }

  /**
   * 清空已完成：只收起已交付/已完成，失败与已停止仍留在列表里等处理。
   * 用「收集时间」当分界，任务之后又有新活动（updatedAt 变大）会自动回到列表。
   */
  clearCompleted(now = Date.now()): number {
    if (!this.db.open) return 0;
    const targets = this.entries().filter(entry => entry.state === "delivered" || entry.state === "completed");
    if (!targets.length) return 0;
    this.db.transaction(() => {
      for (const entry of targets) this.remember(entry, now);
    })();
    return targets.length;
  }

  /** 单独收起：只接受已有最终结果的条目，进行中或等你处理的不能被藏起来。 */
  dismiss(id: string, now = Date.now()): boolean {
    if (!this.db.open) return false;
    const entry = this.entries().find(item => item.id === id);
    if (!entry || !dotsActivityDismissible(entry.state)) return false;
    this.remember(entry, now);
    return true;
  }

  private remember(entry: ActivityEntry, at: number): void {
    this.db.prepare(`INSERT INTO dots_activity_dismissals(item_key,dismissed_at) VALUES(?,?)
      ON CONFLICT(item_key) DO UPDATE SET dismissed_at=excluded.dismissed_at`).run(entry.activityKey, at);
  }

  private dismissals(): Map<string, number> {
    const rows = this.db.prepare("SELECT item_key,dismissed_at FROM dots_activity_dismissals")
      .all() as Array<{ item_key: string; dismissed_at: number }>;
    return new Map(rows.map(row => [row.item_key, row.dismissed_at]));
  }

  private entries(): ActivityEntry[] {
    return [...this.delegations(), ...this.assigned()];
  }

  private delegations(): ActivityEntry[] {
    const rows = this.db.prepare(`SELECT d.operation_id,d.task_id,t.title,s.name AS space,d.status,d.text,d.updated_at,
      json_array_length(d.files) AS file_count,d.interaction_id,i.assistant_message_id AS question_message_id,
      i.title AS question_title,i.description AS question_description,a.at AS last_activity_at,
      COALESCE(json_extract(e.snapshot,'$.deliveryKey'),e.event_key) AS delivery_key,
      json_extract(e.snapshot,'$.delivered') AS delivered,json_extract(e.snapshot,'$.summary') AS summary,
      json_extract(e.snapshot,'$.deliveredAt') AS delivered_at,json_extract(e.snapshot,'$.fileCount') AS delivered_file_count,
      json_extract(e.snapshot,'$.sourceConclusion') AS source_conclusion,
      (SELECT COALESCE(json_extract(p.plan,'$.goal'),json_extract(p.plan,'$.assignment'))
        FROM dots_followup_plans p WHERE p.operation_id=d.operation_id) AS assignment,
      (SELECT json_extract(r.reply,'$.text') FROM dots_reply_events r
        WHERE r.operation_id=d.operation_id AND r.settled=0 AND r.reply IS NOT NULL
        AND json_extract(r.reply,'$.kind')='conclusion' ORDER BY r.rowid DESC LIMIT 1) AS ready_text,
      EXISTS(SELECT 1 FROM dots_reply_events p WHERE p.operation_id=d.operation_id AND p.status=d.status AND p.settled=0) AS following,
      c.state AS control,w.lifecycle AS goal_lifecycle,w.closure_conclusion AS goal_conclusion,
      dw.prerequisite_id AS dependency_id,dw.title AS dependency_title,dw.deadline_at AS dependency_deadline
      FROM tasks t JOIN dots_delegations d ON d.seq=COALESCE(
        (SELECT waiting.seq FROM dots_delegations waiting JOIN conversation_interactions pending
          ON pending.id=waiting.interaction_id AND pending.task_id=t.id AND pending.status='pending'
          WHERE waiting.task_id=t.id AND waiting.status='blocked' ORDER BY waiting.seq DESC LIMIT 1),
        (SELECT latest.seq FROM dots_delegations latest WHERE latest.task_id=t.id ORDER BY latest.seq DESC LIMIT 1))
      LEFT JOIN spaces s ON s.id=t.space_id
      LEFT JOIN dots_target_controls c ON c.task_id=d.task_id LEFT JOIN works w ON w.work_id=d.goal_id
      LEFT JOIN conversation_interactions i ON i.id=d.interaction_id AND i.task_id=d.task_id AND i.status='pending'
      LEFT JOIN dots_tool_observations a ON a.operation_id=d.operation_id
      LEFT JOIN dots_dependency_waits dw ON dw.operation_id=d.operation_id AND d.status='blocked'
      LEFT JOIN dots_reply_events e ON e.rowid=(SELECT r.rowid FROM dots_reply_events r
        WHERE r.operation_id=d.operation_id AND r.status=d.status AND r.interaction_id IS d.interaction_id
          AND r.settled=1 AND json_valid(r.snapshot)
          AND (json_extract(r.snapshot,'$.delivered') IN ('question','conclusion') OR
            (r.status IN ('completed','failed') AND json_extract(r.snapshot,'$.delivered')='progress'))
          ORDER BY r.rowid DESC LIMIT 1)
      WHERE t.archived=0
      ORDER BY COALESCE(delivered_at, d.updated_at) DESC,d.seq DESC`).all() as ActivityRow[];

    return rows.flatMap<ActivityEntry>(row => {
      if (!this.visible(row.task_id)) return [];
      const outcome = readDotsWorkerOutcome(row.text);
      const summary = row.summary ?? (row.status === "completed" && outcome?.dotsState !== "progress"
        ? row.following ? "正在核对交付结果。" : "本次交办尚未确认完成。"
        : activitySummary(outcome?.result ?? row.text));
      const task = { id: row.operation_id, taskId: row.task_id, title: row.title, space: row.space ?? "独立任务",
        summary, updatedAt: row.delivered_at ?? row.updated_at, activityKey: delegationKey(row.operation_id) };
      if (row.delivered === "conclusion" && row.delivery_key) {
        const text = row.source_conclusion ?? (outcome?.dotsState === "complete" ? dotsDeliveryText(outcome) : row.summary ?? row.text);
        return [{ ...task, state: "delivered", deliveryKey: row.delivery_key, fileCount: row.delivered_file_count ?? row.file_count,
          presentation: { phase: "summary", text } }];
      }
      if (row.control === "stopped" || row.goal_conclusion === "cancelled") return [{ ...task, state: "stopped" }];
      if (row.control === "paused" || row.goal_lifecycle === "paused") return [{ ...task, state: "paused" }];
      if (row.goal_conclusion === "ended_unsuccessfully") return [{ ...task, state: "failed" }];
      if (row.interaction_id && row.question_message_id) {
        const question = [row.question_title, row.question_description].filter(Boolean).join("\n");
        return [{ ...task, state: "waiting", summary: activitySummary(question),
          target: { taskId: row.task_id, messageId: row.question_message_id, interactionId: row.interaction_id } }];
      }
      if (!row.interaction_id && row.delivered === "question" && row.delivery_key) {
        return [{ ...task, state: "waiting", target: { taskId: DOTS_TASK_ID, messageId: row.delivery_key } }];
      }
      if (row.following && row.dependency_id && row.dependency_title && row.dependency_deadline !== null) {
        return [{ ...task, state: "dependency", dependencyWait: { operationId: row.dependency_id, title: row.dependency_title,
          deadlineAt: row.dependency_deadline }, summary: activitySummary([`等待「${row.dependency_title}」交付`, task.summary].filter(Boolean).join("。")) }];
      }
      if (row.status === "failed" || row.status === "superseded") return [{ ...task, state: row.status }];
      if (row.status === "blocked" && !row.interaction_id) return [{ ...task, state: "blocked" }];
      if (row.status === "completed" && !row.following) return [{ ...task, state: "undelivered" }];
      if (row.status === "completed" && row.ready_text !== null)
        return [{ ...task, state: "running", phase: "following", presentation: { phase: "summary", text: activitySummary(row.ready_text) } }];
      const live = row.status === "running" ? this.liveOutput(row.operation_id) : undefined;
      return [{ ...task, state: "running", phase: row.status === "pending" ? "queued" : row.status === "running" ? "working" : "following",
        ...(row.status !== "completed" && { presentation: live
          ? { phase: "streaming" as const, text: live.text, active: live.active }
          : { phase: "details" as const, text: row.assignment ?? row.title } }),
        lastActivityAt: row.last_activity_at ?? undefined }];
    });
  }

  /**
   * 用户明确交给 Dots 追踪、但没有 Dots 委派的普通任务。
   * 状态只取任务自身的事实（待回复、正在跑、停止、失败、完成、待开始），不编造交付回执。
   */
  private assigned(): ActivityEntry[] {
    const peers = this.peers;
    if (!peers) return [];
    const rows = this.db.prepare(`SELECT t.id,t.title,s.name AS space,t.status,t.updated_at,
      i.id AS interaction_id,i.assistant_message_id AS question_message_id,
      i.title AS question_title,i.description AS question_description
      FROM tasks t LEFT JOIN spaces s ON s.id=t.space_id
      LEFT JOIN conversation_interactions i ON i.id=(SELECT i2.id FROM conversation_interactions i2
        WHERE i2.task_id=t.id AND i2.status='pending' ORDER BY i2.created_at,i2.id LIMIT 1)
      WHERE t.archived=0 AND t.id<>?
        AND EXISTS(SELECT 1 FROM dots_tracked_tasks k WHERE k.task_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM dots_delegations d WHERE d.task_id=t.id)
      ORDER BY t.updated_at DESC`).all(DOTS_TASK_ID) as TaskRow[];

    return rows.flatMap<ActivityEntry>(row => {
      if (!peers.tracked(row.id) || !this.visible(row.id) || !peers.tracks(row.id)) return [];
      const task = { id: row.id, taskId: row.id, title: row.title, space: row.space ?? "独立任务",
        summary: "", updatedAt: row.updated_at, activityKey: taskKey(row.id) };
      if (row.interaction_id && row.question_message_id) {
        const question = [row.question_title, row.question_description].filter(Boolean).join("\n");
        return [{ ...task, state: "waiting", summary: activitySummary(question),
          target: { taskId: row.id, messageId: row.question_message_id, interactionId: row.interaction_id } }];
      }
      if (peers.busy(row.id) || row.status === "in_progress") {
        const live = peers.liveOutput?.(row.id);
        const lastActivityAt = peers.lastActivityAt?.(row.id);
        return [{
          ...task,
          state: "running",
          phase: "working",
          ...(live ? { presentation: { phase: "streaming" as const, text: live.text, active: live.active } } : {}),
          ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
        }];
      }
      if (row.status === "failed") return [{ ...task, state: "failed" }];
      if (row.status === "stopped") return [{ ...task, state: "stopped" }];
      if (row.status === "completed") {
        const reportSummary = peers.latestSummary?.(row.id);
        return [{
          ...task,
          state: "completed",
          ...(reportSummary ? { presentation: { phase: "summary" as const, text: activitySummary(reportSummary) } } : {}),
        }];
      }
      return [{ ...task, state: "planned" }];
    });
  }

}

export function activitySummary(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 560 ? trimmed.slice(0, 559).trimEnd() + "…" : trimmed;
}
