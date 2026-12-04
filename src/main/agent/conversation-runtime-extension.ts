import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { checkCurrentToolInput, DurableInputDeferredError } from "./durable/DurableToolInputScope";
import type { ConversationGoalService } from "./ConversationGoalService";
import type { ConversationInteractionService } from "./ConversationInteractionService";
import type { ConversationExecutionContext } from "./ConversationExecutionContext";
import { projectLegacyExecutionControlHistory } from "./LegacyExecutionControlHistory";
import type { ConversationInteractionAnswer, ConversationInteractionRequest } from "../../shared/conversation-interaction";
import type { ConversationGoalCreateRequest, ConversationGoalDto } from "../../shared/conversation-goal";
import type { ConversationGoalMutationResult } from "../../shared/conversation-runtime";
import { currentDurableInvocation } from "./durable/DurableExecutionContext";
import { readGoalObservations, type GoalObservationQuote } from "./durable/DurableGoalCompletion";
import { criterionNeedsEnvironment, isCriterionResolved, isRequiredCriterion, type WorkDto, type ExpectedVersionGuard } from "../../shared/bot-work";

export interface ConversationRuntimeBridge {
  resolveContext: () => ConversationExecutionContext | undefined;
  interaction: ConversationInteractionService;
  goal?: ConversationGoalService;
  readGoal?: (taskId: string, workId?: string) => Promise<{
    goal: ConversationGoalDto;
    versionGuard: ExpectedVersionGuard;
  } | undefined>;
  createGoal?: (request: ConversationGoalCreateRequest) => Promise<ConversationGoalMutationResult>;
  requestInteraction?: (context: ConversationExecutionContext, request: ConversationInteractionRequest,
    signal: AbortSignal, toolCallId: string) => Promise<ConversationInteractionAnswer>;
}

const goalStatus = Type.Union([
  Type.Literal("active"), Type.Literal("paused"), Type.Literal("blocked"),
  Type.Literal("achieved"), Type.Literal("cancelled"),
]);
const criterionStatus = Type.Union([
  Type.Literal("pending"), Type.Literal("met"), Type.Literal("not_met"), Type.Literal("waived"),
]);
const guardVersions = {
  expectedStateVersion: Type.Integer({ minimum: 1 }),
  expectedIntentRevision: Type.Integer({ minimum: 1 }),
  expectedOwnerEpoch: Type.Integer({ minimum: 1 }),
};

function result(text: string, details?: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], details: details ?? {} };
}
function failure(tool: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text" as const, text: `[${tool}] ${message}` }], isError: true as const, details: { error: message } };
}
function requireContext(bridge: ConversationRuntimeBridge): ConversationExecutionContext {
  const context = bridge.resolveContext();
  if (!context) throw new Error("当前没有可绑定的对话执行上下文");
  return context;
}

async function requestInteraction(bridge: ConversationRuntimeBridge, context: ConversationExecutionContext,
  request: ConversationInteractionRequest, signal: AbortSignal, toolCallId: string): Promise<ConversationInteractionAnswer> {
  if (bridge.requestInteraction) return bridge.requestInteraction(context, request, signal, toolCallId);
  const onAbort = () => {
    void bridge.interaction.cancelExecutionAsync(context, "当前执行已中止").catch(error => {
      console.warn("[interaction] 中止回答失败", error);
    });
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try { return await bridge.interaction.request(context, request); }
  finally { signal?.removeEventListener("abort", onAbort); }
}

export function createConversationRuntimeExtension(bridge: ConversationRuntimeBridge): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    // Keep only the last explicitly observed snapshot per conversation. Refreshing
    // bookkeeping versions must never overwrite another actor's progress or intent.
    const observed = new Map<string, WorkDto>();
    const remember = (taskId: string, work: WorkDto | undefined) => {
      if (observed.size >= 128 && !observed.has(taskId)) observed.delete(observed.keys().next().value!);
      if (work) observed.set(taskId, structuredClone(work)); else observed.delete(taskId);
    };
    const legacyGoal = () => {
      if (!bridge.goal) throw new Error("当前 Goal 操作需要 Core 写入接口");
      return bridge.goal;
    };
    pi.on("context", (event) => {
      const messages = projectLegacyExecutionControlHistory(event.messages);
      return messages === event.messages ? undefined : { messages };
    });
    pi.registerTool({
      name: "request_user_input",
      label: "等待用户回答",
      description: "当继续执行确实需要用户确认、选择或文本输入时，必须真实调用本工具以显示专用内联 UI，并暂停直到用户回答；禁止在正文中输出 <request_user_input> 或 JSON 来模拟工具调用。",
      promptSnippet: "request_user_input(title, kind, ...) — 必须真实调用工具并等待用户回答；严禁输出 <request_user_input> 文本/JSON",
      parameters: Type.Object({
        title: Type.String({ minLength: 1, maxLength: 240 }),
        description: Type.Optional(Type.String({ maxLength: 1200 })),
        kind: Type.Union([
          Type.Literal("confirm"), Type.Literal("single_select"), Type.Literal("multi_select"),
          Type.Literal("short_text"), Type.Literal("long_text"),
        ]),
        options: Type.Optional(Type.Array(Type.Object({
          id: Type.String({ minLength: 1, maxLength: 100 }),
          label: Type.String({ minLength: 1, maxLength: 160 }),
          description: Type.Optional(Type.String({ maxLength: 500 })),
          recommended: Type.Optional(Type.Boolean()),
          disabled: Type.Optional(Type.Boolean()),
        }, { additionalProperties: false }), { maxItems: 20 })),
        minSelections: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
        maxSelections: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
        allowCustom: Type.Optional(Type.Boolean()),
        customPlaceholder: Type.Optional(Type.String({ maxLength: 160 })),
      }, { additionalProperties: false }),
      execute: async (id, params: ConversationInteractionRequest, signal: AbortSignal) => {
        try {
          const context = requireContext(bridge);
          if (signal?.aborted) throw new Error("当前执行已中止");
          const answer = await requestInteraction(bridge, context, params, signal, id);
          return result(`用户已回答：${JSON.stringify(answer)}`, { answer });
        } catch (error) {
          return failure("request_user_input", error);
        }
      },
    });

    pi.registerTool({
      name: "conversation_goal_get",
      label: "对话 Goal · 查看",
      description: "读取当前 Task 的长期 Goal；它不是 Project Goal。",
      parameters: Type.Object({ workId: Type.Optional(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
      execute: async (_id, params: { workId?: string }) => {
        try {
          const taskId = requireContext(bridge).taskId;
          if (bridge.readGoal) {
            const snapshot = await bridge.readGoal(taskId, params.workId);
            if (!snapshot) return result("当前对话没有进行中的 Work。");
            const { goal, versionGuard } = snapshot;
            return result(
              `当前 Work：${goal.title}（${goal.status}，r${versionGuard.expectedIntentRevision} / v${versionGuard.expectedStateVersion} / epoch ${versionGuard.expectedOwnerEpoch}）`,
              { goal, versionGuard },
            );
          }
          const goals = legacyGoal();
          const goal = goals.getLive(taskId, params.workId);
          const work = goal ? goals.workService.getWork(goal.id) : undefined;
          remember(taskId, work);
          const operation = currentDurableInvocation()?.sourceUserMessageId;
          const policy = work && operation ? await goals.resolveDotsCompletion(taskId, operation, work) : undefined;
          const completion = policy && !policy.stale ? policy.userAcceptance ? "user_confirmation" : "dots_evidence" : undefined;
          const goalDetails = work && completion ? "\n" + JSON.stringify({ completion,
            criteria: work.criteria.map(({ id, text, status }) => ({ id, text, status })),
            expectedStateVersion: work.stateVersion, expectedIntentRevision: work.intentRevision, expectedOwnerEpoch: work.ownerEpoch }) : "";
          return result(
            goal
              ? `当前 Work：${goal.title}（${goal.status}，r${work?.intentRevision ?? 1} / v${work?.stateVersion ?? 1} / epoch ${work?.ownerEpoch ?? 1}）` + goalDetails
              : "当前对话没有进行中的 Work。",
            {
              goal,
              ...(completion ? { completion } : {}),
              versionGuard: work
                ? { expectedStateVersion: work.stateVersion, expectedIntentRevision: work.intentRevision, expectedOwnerEpoch: work.ownerEpoch }
                : undefined,
            },
          );
        } catch (error) { return failure("conversation_goal_get", error); }
      },
    });

    pi.registerTool({
      name: "conversation_goal_create",
      label: "对话 Goal · 创建",
      description: "仅在用户明确要求建立长期 Goal 时，为当前 Task 创建 Goal。",
      parameters: Type.Object({
        title: Type.String({ minLength: 1, maxLength: 240 }),
        description: Type.Optional(Type.String({ maxLength: 2000 })),
        criteria: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 12 })),
      }, { additionalProperties: false }),
      execute: async (_id, params: { title: string; description?: string; criteria?: string[] }) => {
        try {
          const context = requireContext(bridge);
          const request: ConversationGoalCreateRequest = {
            taskId: context.taskId,
            title: params.title,
            description: params.description,
            criteria: params.criteria?.map((text) => ({ text })),
            createdBy: "agent_explicit_request",
          };
          let created: ConversationGoalMutationResult;
          if (bridge.createGoal) created = await bridge.createGoal(request);
          else {
            const goals = legacyGoal();
            created = goals.create(request, { actor: goals.modelActor(context.taskId) });
          }
          if (!created.ok) throw new Error(created.message);
          return result(`已创建对话 Goal「${created.goal.title}」。`, { goal: created.goal });
        } catch (error) { return failure("conversation_goal_create", error); }
      },
    });

    pi.registerTool({
      name: "conversation_goal_update",
      label: "对话 Work · 更新进展",
      description: "更新当前 Work 的进展或状态。必须携带 conversation_goal_get 返回的版本守卫；模型不能直接写入验收事实（met/waived）。",
      parameters: Type.Object({
        ...guardVersions,
        workId: Type.Optional(Type.String({ minLength: 1 })),
        progressSummary: Type.Optional(Type.String({ maxLength: 2000 })),
        status: Type.Optional(goalStatus),
        criterionUpdates: Type.Optional(Type.Array(Type.Object({
          id: Type.String({ minLength: 1, maxLength: 100 }),
          status: Type.Optional(criterionStatus),
          evidence: Type.Optional(Type.String({ maxLength: 1000 })),
        }, { additionalProperties: false }), { maxItems: 12 })),
      }, { additionalProperties: false }),
      execute: async (_id, params: any) => {
        try {
          const context = requireContext(bridge);
          const goals = legacyGoal();
          const goal = goals.getLive(context.taskId, params.workId);
          if (!goal) throw new Error("当前对话没有进行中的 Work");
          if (params.status === "achieved") throw new Error("完成 Work 必须使用 conversation_goal_propose_complete 并由用户确认");
          const guard: ExpectedVersionGuard = {
            expectedStateVersion: params.expectedStateVersion,
            expectedIntentRevision: params.expectedIntentRevision,
            expectedOwnerEpoch: params.expectedOwnerEpoch,
          };
          const latest = goals.workService.getWork(goal.id);
          if (canRefreshProgressGuard(observed.get(context.taskId), latest, params)) guard.expectedStateVersion = latest!.stateVersion;
          const updated = goals.update(
            { goalId: goal.id, ...params },
            { actor: goals.modelActor(context.taskId), versionGuard: guard },
          );
          if (!updated.ok) {
            const current = goals.workService.getWork(goal.id);
            remember(context.taskId, current);
            return { ...failure("conversation_goal_update", new Error(updated.message)), details: {
              error: updated.message, goal: goals.getLive(context.taskId, params.workId),
              versionGuard: current ? { expectedStateVersion: current.stateVersion,
                expectedIntentRevision: current.intentRevision, expectedOwnerEpoch: current.ownerEpoch } : undefined,
              instruction: "请基于返回的最新目标与进展重新评估；不要盲目重放原更新。",
            } };
          }
          remember(context.taskId, goals.workService.getWork(goal.id));
          return result(`已更新 Work「${updated.goal.title}」。`, { goal: updated.goal });
        } catch (error) { return failure("conversation_goal_update", error); }
      },
    });

    pi.registerTool({
      name: "conversation_goal_propose_complete",
      label: "对话 Work · 提议完成",
      description: "成果已准备好时单独调用，提议结束当前有限 Work。携带 conversation_goal_get 的版本守卫。Dots 最终只将 deliveryText 原样回给用户；它必须使用用户约定的格式，summary 与 observations 记录内部核对依据。Dots 原交办按实际成果逐项核对后结项，用户明确约定亲自验收时会等待确认。用 observations 引用原生文字成果或成功工具输出的原文，并标明各自满足的 criterionId。普通对话由用户确认验收条件。",
      parameters: Type.Object({
        ...guardVersions,
        workId: Type.Optional(Type.String({ minLength: 1 })),
        summary: Type.String({ minLength: 1, maxLength: 1600 }),
        deliveryText: Type.Optional(Type.String({ description: "原样交给用户的最终文字。默认给结论，用户要求完整报告或指定格式时照办。只交登记过的文件时可留空。" })),
        evidence: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 12 })),
        observations: Type.Optional(Type.Array(Type.Object({
          criterionId: Type.Optional(Type.String({ maxLength: 100 })),
          toolCallId: Type.Optional(Type.String({ maxLength: 200 })),
          quote: Type.String({ minLength: 1, maxLength: 500 }),
        }, { additionalProperties: false }), { minItems: 1, maxItems: 12 })),
      }, { additionalProperties: false }),
      execute: async (id, params: { workId?: string; summary: string; deliveryText?: string; evidence?: string[]; observations?: GoalObservationQuote[]; expectedStateVersion: number; expectedIntentRevision: number; expectedOwnerEpoch: number }, signal: AbortSignal) => {
        try {
          const context = requireContext(bridge);
          const goals = legacyGoal();
          const goal = goals.getLive(context.taskId, params.workId);
          if (!goal) throw new Error("当前对话没有进行中的 Work");
          if (signal?.aborted) throw new Error("当前执行已中止");
          // Watch executors report observations, not lifetime control. Waiting for
          // confirmation here prevents the terminal receipt the owner needs to
          // evaluate the user's stop condition, so return without an interaction.
          const work = goals.workService.getWork(goal.id);
          if (work?.mode === "watch") {
            await bridge.interaction.cancelDurableAsync(context, id, "持续委托由前台核对结束，不再等待旧版完成确认");
            return result("这是持续委托的一轮观察，不需要用户确认完成。请直接交付本轮实际观察、停止条件及对应证据后结束本轮回复；前台会依据原委托核对并自动处理持续委托的结束。不要调用 automation_exec 取消订阅，Work 的调度不是普通 automation。此回执没有宣布目标达成，也没有停止后续检查。", {
              confirmed: false, handledBy: "watch_supervision", observationRequired: true,
            });
          }
          const guard: ExpectedVersionGuard = {
            expectedStateVersion: params.expectedStateVersion, expectedIntentRevision: params.expectedIntentRevision,
            expectedOwnerEpoch: params.expectedOwnerEpoch,
          };
          if (!work || work.stateVersion !== guard.expectedStateVersion || work.intentRevision !== guard.expectedIntentRevision ||
            work.ownerEpoch !== guard.expectedOwnerEpoch) throw new Error("原目标版本已变化，请读取最新目标后重新核对");
          const operation = currentDurableInvocation()?.sourceUserMessageId;
          const policy = operation ? await goals.resolveDotsCompletion(context.taskId, operation, work) : undefined;
          if (policy?.stale) throw new Error("原交办已调整，请按最新要求重新核对");
          if (policy && operation) {
            const delivery = params.deliveryText ?? "";
            let proof = await readGoalObservations(policy.evidenceOrigin, operation, params.observations ?? [], policy.lineage, delivery);
            if (!delivery.trim() && !proof.artifacts.length) throw new Error("请填写最终交付正文或登记本次交付文件");
            const confirmed = policy.userAcceptance && await requestInteraction(bridge, context, {
              kind: "confirm", title: `确认完成 Work「${goal.title}」？`,
              description: [...new Set([delivery, params.summary, ...proof.observations.map(item => item.detail)])].filter(Boolean).join("\n"),
            }, signal, id) === true;
            if (signal?.aborted) throw new Error("当前执行已中止");
            if (policy.userAcceptance && !confirmed) return result("用户暂未确认完成 Work，事项保持原状态。", { confirmed: false });
            if (confirmed) proof = await readGoalObservations(policy.evidenceOrigin, operation, params.observations ?? [], policy.lineage, delivery);
            await checkCurrentToolInput();
            signal?.throwIfAborted();
            const updated = goals.completeFromDots(context.taskId, operation, goal.id, guard, params.summary, { ...proof, text: delivery }, confirmed);
            if (!updated.ok) throw new Error(updated.message);
            return result(`Work「${updated.goal.title}」已验收，应用会回传本次已登记的交付。请直接结束本轮，最后回复仅保留原任务的执行记录。`,
              { confirmed, goal: updated.goal });
          }
          const missingCheck = work.criteria.find(criterion => isRequiredCriterion(criterion) &&
            !isCriterionResolved(criterion) && criterionNeedsEnvironment(criterion));
          if (missingCheck) throw new Error(`验收条件「${missingCheck.text}」需要当前环境的实测记录，请先补充实测依据`);
          const answer = await requestInteraction(bridge, context, {
            kind: "confirm",
            title: `确认完成 Work「${goal.title}」？`,
            description: [work.criteria.some(isRequiredCriterion) && "选择确认表示你已核对目标面板中的全部验收条件，并确认均已满足。",
              params.summary, ...(params.evidence ?? [])].filter(Boolean).join("\n"),
          }, signal, id);
          if (signal?.aborted) throw new Error("当前执行已中止");
          if (answer !== true) return result("用户暂未确认完成 Work，事项保持原状态。", { confirmed: false });
          await checkCurrentToolInput();
          signal?.throwIfAborted();
          const updated = goals.completeFromConfirmation(context, goal.id, guard, params.summary);
          if (!updated.ok) throw new Error(updated.message);
          return result(`Work「${updated.goal.title}」已由用户确认结束。`, { confirmed: true, goal: updated.goal });
        } catch (error) {
          if (error instanceof DurableInputDeferredError) throw error;
          return failure("conversation_goal_propose_complete", error);
        }
      },
    });
  };
}

/** Only a progress-only report can be rebased over unrelated runtime bookkeeping. */
export function canRefreshProgressGuard(before: WorkDto | undefined, now: WorkDto | undefined, params: Record<string, any>): boolean {
  if (!before || !now || before.workId !== now.workId || now.lifecycle !== "active"
    || before.lifecycle !== now.lifecycle || before.stateVersion !== params.expectedStateVersion
    || before.intentRevision !== params.expectedIntentRevision || now.intentRevision !== before.intentRevision
    || before.ownerEpoch !== params.expectedOwnerEpoch || now.ownerEpoch !== before.ownerEpoch
    || before.inputSnapshotId !== now.inputSnapshotId || before.progressSummary !== now.progressSummary
    || JSON.stringify(before.criteria) !== JSON.stringify(now.criteria)
    || params.status !== undefined && params.status !== "active" || typeof params.progressSummary !== "string") return false;
  return Object.keys(params).every(key => ["workId", "status", "progressSummary", "criterionUpdates", "expectedStateVersion", "expectedIntentRevision", "expectedOwnerEpoch"].includes(key))
    && (!params.criterionUpdates || params.criterionUpdates.every((update: any) => update.status === undefined && update.text === undefined));
}
