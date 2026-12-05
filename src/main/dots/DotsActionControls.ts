import { DotsIntentChanged } from "./DotsNativeIntent";
import { dotsDelegationScopeMatches } from "./DotsDelegations";
import { readDotsWorkerOutcome } from "./DotsWorkerOutcome";
import { dotsRetryQuestions } from "./DotsFollowUpInput";
import { DOTS_TASK_ID, type DotsAssistantReply, type DotsDelegation } from "../../shared/dots";
import type { TaskDto } from "../../shared/agent-ipc";
import type { ConversationInteractionDto } from "../../shared/conversation-interaction";
import { DotsActionHost, dotsRequestDigest, required, userAnswer, type DotsActionCore, type DotsActionInput } from "./DotsActionShared";

export class DotsActionControls extends DotsActionHost {
  constructor(core: DotsActionCore) { super(core); }

  public proactive(input: DotsActionInput, sourceId: string) {
    if (input.action === "pause_proactive" || input.action === "resume_proactive") {
      if (sourceId.startsWith("cron-") || sourceId.startsWith("goal-continuation:")) throw new Error("主动跟进策略需要用户明确交代");
      if (input.spaceId) this.space(input.spaceId);
      const scope = input.spaceId ?? "";
      const pause = input.action === "pause_proactive";
      const key = JSON.stringify([sourceId,input.action,scope]);
      const prior = this.db.connection.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=?").get(key) as {outcome:string} | undefined;
      if (prior) return JSON.parse(prior.outcome) as {scope:string;proactive:string;schedules:Array<{id:string;state:string}>};
      const saved = this.db.connection.prepare("SELECT timer_ids FROM dots_proactive_pauses WHERE scope=?").get(scope) as {timer_ids:string} | undefined;
      const ids: string[] = saved ? JSON.parse(saved.timer_ids) : pause ? this.agent.dotsScheduleIds(false, scope ? { spaceId: scope } : undefined) : [];
      const schedules = this.db.connection.transaction(() => {
        if (pause) this.db.connection.prepare("INSERT OR IGNORE INTO dots_proactive_pauses VALUES(?,?)").run(scope,JSON.stringify(ids));
        else this.db.connection.prepare("DELETE FROM dots_proactive_pauses WHERE scope=?").run(scope);
        const existing = new Set(this.agent.dotsScheduleIds());
        const rows = ids.filter(id => existing.has(id)).map(id => ({ id, state: this.agent.holdDotsSchedule(id, "proactive:" + scope, pause) }));
        const receipt = {scope:scope || "all",proactive:pause ? "paused" : "enabled", schedules:rows};
        this.db.connection.prepare("INSERT INTO dots_control_receipts VALUES(?,?,?)").run(key,DOTS_TASK_ID,JSON.stringify(receipt));
        return rows;
      })();
      if (!pause) this.watches.refresh();
      this.hooks.changed?.();
      return { scope:scope || "all", proactive:pause ? "paused" : "enabled", schedules };
    }
    return undefined as never;
  }

  public controlBatchAction(input: DotsActionInput, sourceId: string) {
    if (input.action === "stop_all" || input.action === "pause_all") {
      if (sourceId.startsWith("cron-") || sourceId.startsWith("goal-continuation:")) throw new Error("批量控制需要用户明确交代");
      return this.controlBatch(sourceId, input.action === "pause_all" ? "pause" : "stop", input.spaceId);
    }
    return undefined as never;
  }

  public watchAction(input: DotsActionInput, sourceId: string) {
    if (input.action === "watch_file" || input.action === "cancel_watch") {
      if (sourceId.startsWith("cron-") || sourceId.startsWith("goal-continuation:")) throw new Error("需要用户明确交代文件订阅");
      const task = this.task(input.targetTaskId, input.spaceId, input.action === "cancel_watch");
      if (input.action === "cancel_watch") {
        const result = this.watches.cancel(required(input.watchId, "订阅 ID"), task.id);
        return this.allowsSpace(task.spaceId) ? result : { state: "cancelled" };
      }
      const space = this.space(required(task.spaceId ?? undefined, "原任务工作空间"));
      return this.watches.create({ taskId: task.id, spaceId: space.id, file: required(input.path, "订阅文件相对路径"),
        instruction: required(input.text, "文件变化后的任务要求"), source: sourceId });
    }
    return undefined as never;
  }

  isActiveWorkerOperation(taskId: string, operationId?: string): boolean {
    try {
      const task = this.task(taskId);
      const latest = this.latestOperation(taskId);
      operationId ??= latest ?? undefined;
      const control = this.control(taskId);
      if (!operationId || operationId !== latest || (control && control.operation_id !== operationId)) return false;
      this.assertContinuationScope(task, operationId);
      return Boolean(this.db.connection.prepare(`SELECT 1 FROM dots_delegations
        WHERE task_id=? AND operation_id=? AND goal_id IS NULL
          AND (status IN ('pending','running') OR (status='blocked' AND interaction_id IS NOT NULL))`).get(taskId, operationId));
    } catch { return false; }
  }

  public workerPrerequisite(taskId: string, operationId: string, prerequisiteId: string) {
    const task = this.task(taskId);
    this.assertContinuationScope(task, operationId);
    const source = this.db.connection.prepare(`SELECT p.task_id AS taskId,p.title,p.status,p.text,d.created_at AS createdAt,
      v.sha AS verifiedCommit,
      c.state AS control,
      EXISTS(SELECT 1 FROM dots_delegations newer WHERE newer.task_id=p.task_id AND newer.seq>p.seq
        AND newer.supersedes=1 AND newer.status<>'superseded') AS replaced
      FROM dots_delegations d JOIN dots_delegations p ON p.operation_id=? AND p.seq<d.seq AND p.task_id<>d.task_id
        AND p.source_message_id=d.source_message_id AND p.space_id IS d.space_id
        AND p.space_path IS d.space_path
      LEFT JOIN dots_target_controls c ON c.task_id=p.task_id
      LEFT JOIN dots_verified_commits v ON v.operation_id=p.operation_id
      WHERE d.operation_id=? AND d.task_id=?`).get(prerequisiteId, operationId, taskId) as
      { taskId: string; title: string; status: DotsDelegation["status"]; text: string; createdAt: number;
        control: "paused" | "stopped" | null; replaced: number; verifiedCommit: string | null } | undefined;
    if (!source) throw new DotsIntentChanged("依赖必须是同一交办和工作空间下较早创建的普通任务操作");
    this.assertContinuationScope(this.task(source.taskId, task.spaceId ?? undefined), prerequisiteId);
    return source;
  }

  validateWorkerDependency(taskId: string, operationId: string, prerequisiteOperationId: string) {
    if (!this.isActiveWorkerOperation(taskId, operationId)) throw new DotsIntentChanged("原交办已改向、暂停或结束");
    const upstream = this.workerPrerequisite(taskId, operationId, prerequisiteOperationId);
    if (operationId.startsWith("dots-input-auto-") && this.db.connection.prepare(`SELECT 1 FROM dots_dependency_waits w JOIN dots_delegations d ON d.operation_id=w.operation_id
      WHERE d.task_id=? AND w.prerequisite_id=? AND w.operation_id<>?`).get(taskId, prerequisiteOperationId, operationId))
      throw new DotsIntentChanged("此任务已经等待过同一个依赖，请使用已收到的依赖结果或回报具体阻塞");
    return { operationId: prerequisiteOperationId, title: upstream.title, deadlineAt: upstream.createdAt + 24 * 60 * 60 * 1000 };
  }

  public releaseTaskHolds(taskId: string, version: string) {
    this.watches.resumeTarget(taskId, version);
    for (const id of this.agent.dotsScheduleIds(false, { taskId }))
      this.agent.holdDotsSchedule(id, "task:" + taskId, false);
  }

  public async resumeFinishedTurn(task: TaskDto, resumeId: string, previousId?: string, checkCurrent?: () => Promise<void>) {
    const saved = this.db.connection.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=? AND target_task_id=?")
      .pluck().get(resumeId, task.id) as string | undefined;
    if (saved) previousId = saved;
    if (!previousId) return;
    const control = this.control(task.id);
    if (!saved && control?.state !== "paused") return;
    const receipt = (await this.agent.findSubmission(task.id, previousId))?.receipt;
    if (saved) return { ...this.summary(task), resumed: true, receipt };
    const result = await this.agent.dotsSubmission(task.id, previousId);
    if (!receipt || result?.status !== "completed" || !readDotsWorkerOutcome(result.text)) return;
    const version = await this.agent.dotsInputVersion(task.id);
    if (JSON.parse(version)[1] !== receipt.submissionId)
      throw new DotsIntentChanged("原普通任务已收到更新的要求，不能重新派发先前已完成的交办");
    if (checkCurrent) await checkCurrent();
    this.db.connection.transaction(() => {
      if (this.db.connection.prepare("SELECT 1 FROM dots_control_receipts WHERE operation_id=? AND target_task_id=? AND outcome=?").get(resumeId, task.id, previousId)) return;
      if (this.followups.latestPlan(task.id)?.request.userMessageId !== previousId || this.control(task.id)?.operation_id !== control?.operation_id)
        throw new DotsIntentChanged("恢复期间事项已变化，请查询原任务");
      this.db.connection.prepare("DELETE FROM dots_target_controls WHERE task_id=?").run(task.id);
      this.releaseTaskHolds(task.id, version);
      this.db.connection.prepare("INSERT INTO dots_control_receipts VALUES(?,?,?)").run(resumeId, task.id, previousId);
    })();
    // The original completion event can now continue or deliver against its original plan.
    this.hooks.changed?.();
    return { ...this.summary(task), resumed: true, receipt };
  }

  isRetryApprovalQuestion(reply: DotsAssistantReply): boolean {
    if (reply.kind !== "question") return false;
    if (reply.retryApproval) return true;
    // Previously delivered failure questions have only the text and the outbox receipt.
    return /(?:^|\n\n)原任务(?:执行失败|没有接收本次执行)/u.test(reply.text)
      && Object.values(dotsRetryQuestions).some(question => reply.text.endsWith("\n\n" + question))
      && Boolean(this.db.connection.prepare(`SELECT 1 FROM dots_reply_events
        WHERE event_key=? AND operation_id=? AND task_id=? AND status='failed' AND settled=1
          AND json_extract(snapshot,'$.delivered')='question'`).get(reply.deliveryKey, reply.operationId, reply.taskId));
  }

  requiresResumeInstruction(input: DotsActionInput): boolean {
    if (input.action === "resume") return true;
    if (input.action !== "delegate" || !input.targetTaskId) return false;
    const task = this.task(input.targetTaskId, input.spaceId);
    const status = this.db.connection.prepare("SELECT status FROM dots_delegations WHERE task_id=? ORDER BY seq DESC LIMIT 1")
      .pluck().get(task.id);
    return task.status === "stopped" || status === "failed" || Boolean(this.control(task.id));
  }

  public continuationTarget(source: string, taskId: string, originalText?: string, quote?: string) {
    if (!this.db.connection.prepare("SELECT 1 FROM dots_continuation_targets WHERE source=? AND task_id=?").get(source, taskId))
      this.assertSeparateContinuation(source, originalText, quote, taskId);
    this.db.connection.prepare(`INSERT INTO dots_continuation_targets VALUES(?,?,?,?)
      ON CONFLICT(source,task_id) DO UPDATE SET assignment_quote=COALESCE(assignment_quote,excluded.assignment_quote)`)
      .run(source, taskId, this.latestOperation(taskId), quote ?? null);
    return this.db.connection.prepare("SELECT prior_operation_id FROM dots_continuation_targets WHERE source=? AND task_id=?")
      .pluck().get(source, taskId) as string | null;
  }

  public assertSeparateContinuation(source: string, originalText?: string, assignment?: string, targetTaskId?: string) {
    const selected = this.db.connection.prepare("SELECT assignment_quote FROM dots_continuation_targets WHERE source=? AND task_id IS NOT ?")
      .pluck().all(source, targetTaskId ?? null) as (string | null)[];
    if (selected.some(quote => !quote || !assignment || !originalText || !this.separateAssignments(originalText, quote, assignment)))
      throw new DotsIntentChanged("本轮已经选定原任务。另行交办时，需要引用本条消息里独立事项的原话");
  }

  public assertContinuationScope(task: TaskDto, operationId: string) {
    const scope = this.db.connection.prepare(`SELECT (${dotsDelegationScopeMatches}) AS matches,
      (t.space_id IS d.space_id AND d.cwd IS NULL AND d.space_path IS NULL AND s.path IS NULL) AS private_workspace
      FROM dots_delegations d JOIN tasks t ON t.id=d.task_id LEFT JOIN spaces s ON s.id=t.space_id
      WHERE d.operation_id=? AND d.task_id=?`).get(operationId, task.id) as {matches: number; private_workspace: number} | undefined;
    if (scope?.matches || (scope?.private_workspace && task.cwd && this.agent.matchesDotsInitialPrivateWorkspace(task.id, task.cwd))) return;
    throw new DotsIntentChanged("原交办的工作空间已变化，请核对执行目录后重新交办");
  }

  public recordAnswer(task: TaskDto, sourceId: string, operationId: string, question: ConversationInteractionDto,
    answer: ReturnType<typeof userAnswer>) {
    const key = dotsRequestDigest(sourceId, JSON.stringify(["answer", task.id, operationId, question.id]));
    const inputKey = dotsRequestDigest(sourceId, JSON.stringify(["dots-answer-input", task.id, sourceId]));
    this.db.connection.transaction(() => {
      if (this.control(task.id)) throw new Error("原任务已暂停或问题已经结束");
      if (!this.db.connection.prepare("SELECT 1 FROM dots_control_receipts WHERE operation_id=? AND outcome='answered'").get(key)) {
        const reply = this.agent.respondConversationInteraction(question.id, answer);
        if (!reply.ok) throw new Error(reply.message);
        this.db.connection.prepare("INSERT INTO dots_control_receipts VALUES(?,?,'answered')").run(key, task.id);
      }
      this.db.connection.prepare("INSERT OR IGNORE INTO dots_control_receipts VALUES(?,?,'answered')").run(inputKey, task.id);
    })();
    this.hooks.changed?.();
    return { ...this.summary(task), operationId, interactionId: question.id, answered: true };
  }

  public async controlTask(task: TaskDto, action: "pause" | "stop", identity: string, expected?: string | null) {
      const outcome = (control: string) => this.allowsResult(task.id)
        ? { ...this.summary(task), control, resumedBy: "resume" }
        : { id: task.id, control };
      const existing = this.db.connection.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=?").get(identity) as { outcome: string } | undefined;
      if (existing) return outcome(existing.outcome);
      if (!this.allowsResult(task.id) && expected === undefined) {
        const last = (this.hooks.list?.() ?? []).filter(row => row.taskId === task.id).at(-1);
        const hasFollowups = this.watches.list(task.id).length || this.agent.dotsScheduleIds(false,{taskId:task.id}).length;
        if (!last && !hasFollowups) throw new Error("没有可控制的既有 Dots 事项");
        expected = null;
        if (last && ["pending","running","blocked"].includes(last.status)) {
          const receipt = (await this.agent.findSubmission(task.id,last.id))?.receipt;
          const version = await this.agent.dotsInputVersion(task.id);
          if (receipt && JSON.parse(version)[1] === receipt.submissionId) expected = version;
        }
      }
      this.db.connection.transaction(() => {
        this.watches.controlTarget(task.id, action);
        for (const id of this.agent.dotsScheduleIds(false, {taskId: task.id})) {
          if (action === "stop") this.agent.controlDotsSchedule(id, "stop");
          else this.agent.holdDotsSchedule(id, "task:" + task.id, true);
        }
        this.db.connection.prepare("INSERT INTO dots_control_receipts(operation_id,target_task_id,outcome) VALUES(?,?,?)").run(identity, task.id, "stop_outcome_unknown");
        this.db.connection.prepare(`INSERT INTO dots_target_controls(task_id,state,operation_id) VALUES(?,?,?)
          ON CONFLICT(task_id) DO UPDATE SET state=excluded.state,operation_id=excluded.operation_id`).run(task.id, action === "pause" ? "paused" : "stopped", identity);
      })();
      const control = expected === null ? "future_work_only" : await this.agent.stopDotsTarget(task.id, expected);
      this.db.connection.prepare("UPDATE dots_control_receipts SET outcome=? WHERE operation_id=?").run(control, identity);
      this.hooks.changed?.();
      return outcome(control);
  }

  public async controlBatch(source: string, action: "pause" | "stop", spaceId?: string) {
    if (spaceId) this.space(spaceId, true);
    const id = JSON.stringify([source, action, spaceId]);
    type Selection = { tasks: Array<{ taskId: string; expected: string | null }>; schedules: string[] };
    const saved = this.db.connection.prepare("SELECT selection FROM dots_control_batches WHERE id=?").get(id) as {selection:string} | undefined;
    let selection: Selection;
    if (saved) selection = JSON.parse(saved.selection);
    else {
      const unsettled = new Set(this.db.connection.prepare("SELECT DISTINCT operation_id FROM dots_reply_events WHERE settled=0")
        .pluck().all() as string[]);
      const linked = new Map((this.hooks.list?.() ?? []).filter(row =>
        ["pending","running","blocked"].includes(row.status) || unsettled.has(row.id)).map(row => [row.taskId,row.id]));
      const subscriptions = this.watches.list().filter(row => ["watching","sending","paused"].includes(row.state));
      const paused = this.db.connection.prepare("SELECT task_id FROM dots_target_controls WHERE state='paused'").all() as {task_id:string}[];
      const schedules = this.agent.dotsScheduleIds(false, spaceId ? { spaceId } : undefined);
      const scheduleOwners = new Set(schedules.map(schedule => this.agent.dotsScheduleOwnerTask(schedule)).filter(id => id !== undefined));
      const targets = new Set([...linked.keys(), ...subscriptions.map(row => row.taskId), ...paused.map(row => row.task_id), ...scheduleOwners]);
      const tasks: Selection["tasks"] = [];
      for (const taskId of targets) {
        const task = this.db.getTask(taskId);
        if (!task || !this.ordinary(task) || task.externalAgentPin || (spaceId && task.spaceId !== spaceId) ||
          this.db.isTaskEffectiveArchived(taskId) || this.db.getTaskExecutionWorkspaceState(taskId)?.state === "trashed") continue;
        const link = linked.get(taskId);
        const hasFollowups = scheduleOwners.has(taskId) || subscriptions.some(row => row.taskId === taskId);
        let expected: string | null = null;
        if (link) {
          const accepted = await this.agent.findSubmission(taskId, link);
          if (accepted?.receipt && (["placed","queued"].includes(accepted.receipt.status) || unsettled.has(link))) {
            const version = await this.agent.dotsInputVersion(taskId);
            if (JSON.parse(version)[1] === accepted.receipt.submissionId) expected = version;
            else if (!hasFollowups) continue;
          } else if (accepted?.receipt && !hasFollowups) continue;
        }
        tasks.push({taskId, expected});
      }
      selection = { tasks, schedules };
      this.db.connection.prepare("INSERT OR IGNORE INTO dots_control_batches VALUES(?,?)").run(id, JSON.stringify(selection));
      selection = JSON.parse((this.db.connection.prepare("SELECT selection FROM dots_control_batches WHERE id=?").get(id) as {selection:string}).selection);
    }
    const schedules = selection.schedules.map(scheduleId => {
      try {
        const status = this.db.connection.transaction(() => {
          const key = JSON.stringify([id,"schedule",scheduleId]);
          const prior = this.db.connection.prepare("SELECT outcome FROM dots_control_receipts WHERE operation_id=?").get(key) as {outcome:string} | undefined;
          if (prior) return prior.outcome;
          const owner = action === "pause" && this.agent.dotsScheduleOwnerTask(scheduleId);
          const target = owner && selection.tasks.find(t => t.taskId === owner);
          const result = target ? this.agent.holdDotsSchedule(scheduleId, "task:" + target.taskId, true) : this.agent.controlDotsSchedule(scheduleId,action);
          this.db.connection.prepare("INSERT INTO dots_control_receipts VALUES(?,?,?)").run(key,DOTS_TASK_ID,result);
          return result;
        })();
        return {id:scheduleId, status};
      }
      catch (error) { return {id:scheduleId,error:String(error)}; }
    });
    const tasks = await Promise.all(selection.tasks.map(async ({taskId,expected}) => {
      try { return await this.controlTask(this.task(taskId,spaceId,true),action,JSON.stringify([id,taskId]),expected); }
      catch (error) { return { id: taskId, error: String(error) }; }
    }));
    return { tasks, schedules };
  }
}
