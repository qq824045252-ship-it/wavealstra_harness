import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { z } from "zod";
import { getFinalOutput } from "../../capabilities/subagent/shared";
import { preparePstackDispatch } from "../PstackDispatch";
import { auditParticipant, contestDispatch } from "./PstackContest";
import { arenaSubmission, arenaSurvivors } from "./PstackArenaSubmission";
import { resolvePstackRole } from "../../../shared/pstack";
import { checked, failure, live, liveRuntimeSettings, owner, playbookFor, routeSettings, skillView, stageRole, state, success, transcript, update, WorkflowFiles, type WorkflowOptions } from "./PstackState";
import { measureWorkspace, reviewBaseline, reviewScope } from "./PstackWorkspace";
import { auditPstackDecisions } from "./PstackDecisionTrail";
import { auditTranscript, decisionAuthorsMemo, decisionDigest, independentAttention } from "./PstackAttention";
import { isAutopilot, ownerReports } from "./PstackDelivery";
import { monitorOwnerDispatch } from "./PstackOwnerMonitor";
import { providerFailures, type ProviderDependency } from "./PstackProviderFailure";
import { recordBlockedUnit } from "./PstackOrchestration";
import { isUnitOwnerDispatch } from "./PstackOrchestrationBoard";

const dispatchParticipants = z.object({ results: z.array(z.object({
  subagentId: z.string(), nativeConversationId: z.number().optional(), agent: z.string().optional(),
  displayName: z.string().optional(), status: z.string(), exitCode: z.number(),
  resolvedModel: z.string().optional(), errorMessage: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  usage: z.object({
    input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number(),
    cost: z.number(), contextTokens: z.number(), turns: z.number(),
    reported: z.object({ inputTokens: z.number().nullable(), outputTokens: z.number().nullable(),
      cacheReadTokens: z.number().nullable(), cacheWriteTokens: z.number().nullable().optional(),
      cacheHitRate: z.number().nullable(), requests: z.number().optional() }).optional(),
  }).optional(),
  workspace: z.object({ cwd: z.string() }).optional(),
})) });
type DispatchFailureResult = {
  details?: unknown; structuredOutput?: unknown; output?: unknown;
  diagnostics?: readonly { message?: string }[];
};
/**
 * Pre-start rejections and model/role configuration errors live in
 * `details.results[].errorMessage`; tool-level failures may only appear in output or diagnostics.
 * Keep the original message text (no JSON escaping) so loop guards can match the real reason.
 */
export function dispatchFailureMessage(result: DispatchFailureResult): string {
  const itemFailures = (value: unknown) => {
    const parsed = dispatchParticipants.safeParse(value);
    if (!parsed.success) return [];
    return parsed.data.results.flatMap(item => {
      if (item.status === "completed" && item.exitCode === 0) return [];
      const reason = item.errorMessage?.trim() || `status ${item.status} (exit ${item.exitCode})`;
      return [`${item.agent ?? item.displayName ?? item.subagentId}: ${reason}`];
    });
  };
  const failures = itemFailures(result.details);
  if (failures.length) return "Subagent dispatch failed: " + failures.join("; ").slice(0, 4000);
  const structuredFailures = itemFailures(result.structuredOutput);
  if (structuredFailures.length) return "Subagent dispatch failed: " + structuredFailures.join("; ").slice(0, 4000);
  const output = typeof result.output === "string" ? result.output
    : Array.isArray(result.output) ? result.output.flatMap(part => {
      if (!part || typeof part !== "object") return [];
      const block = part as { type?: unknown; text?: unknown };
      return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
    }).join("\n") : "";
  const structured = typeof result.structuredOutput === "string" ? result.structuredOutput
    : result.structuredOutput === undefined ? "" : JSON.stringify(result.structuredOutput);
  const diagnostics = (result.diagnostics ?? []).map(item => item.message?.trim()).filter((message): message is string => !!message);
  const detail = [output.trim(), structured.trim(), diagnostics.join("; ")].filter(Boolean).join(" ");
  return "Subagent dispatch failed: " + (detail || "no failure details").slice(0, 4000);
}

const child = z.object({
  subagentId: z.string().min(1), nativeConversationId: z.number().int(), status: z.literal("completed"), exitCode: z.literal(0),
  rejected: z.literal(false).optional(), writeConflicts: z.array(z.string()).max(0).optional(),
  stopReason: z.string().optional(), model: z.string().optional(), resolvedModel: z.string().optional(), workspace: z.object({ cwd: z.string(), kind: z.string().optional(), baseCommit: z.string().optional() }).optional(),
  messages: z.array(z.object({ role: z.string(), model: z.string().optional(), provider: z.string().optional(),
    toolName: z.string().optional(), toolCallId: z.string().optional(), isError: z.boolean().optional(), details: z.unknown().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional(), name: z.string().optional(), id: z.string().optional(),
      arguments: z.record(z.string(), z.unknown()).optional() })) })),
});

export function createPstackDelegate(options: WorkflowOptions): ToolRegistration {
  return defineTool({
    name: "pstack_delegate", executionMode: "sequential", replay: "safe",
    description: "Dispatch the configured role for this stage. Supply one shared task or one task per worker. For a decision trail use purpose=decisions and role=judgment. The host records child IDs, actual models and findings. Thermos review is retired: purpose=thermos is rejected instead of silently degrading to a stage dispatch.",
    parameters: Type.Object({ role: Type.String(), tasks: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 200 }),
      purpose: Type.Optional(Type.Union([Type.Literal("stage"), Type.Literal("decisions")])) }),
    async execute({ role, tasks, purpose }, api, ctx) {
      let details: { participants: z.infer<typeof dispatchParticipants>["results"] } | undefined;
      try {
        checked(options, ctx); await owner(api, ctx);
        // Thermos 已从 schema 下线：旧会话或回放里残留的 purpose=thermos 仍明确拒绝，
        // 而不是静默降级成一次阶段派发。底层评审实现保留，但不经这个入口可达。
        const requestedPurpose: string | undefined = purpose;
        if (requestedPurpose === "thermos")
          throw new Error("Thermos 深度质量评审已停用：用 pstack_delegate(purpose=stage) 派发当前阶段角色。");
        const run = await state(api, ctx);
        if (!run || run.task !== options.taskId || run.phase !== "running") throw new Error("Start or resume the workflow first.");
        if (run.operations.includes(api.taskId)) return success("Dispatch already recorded. Read workflow status.");
        const settings = liveRuntimeSettings(run, options.settings()), stage = playbookFor(run).stages[run.stage];
        const decisions = purpose === "decisions";
        if (decisions && (role !== "judgment" || !settings.skills["show-me-your-work"]?.enabled)) throw new Error("Decision audit requires the enabled decision trail and the judgment role.");
        if (!decisions && (!stage || !Object.hasOwn(settings.roles, role))) throw new Error("No active stage or configured role.");
        if (!decisions && run.playbook === "eval" && (stage.id === "candidates" || stage.id === "judge")) {
          const recorded = run.delegates.find(r => r.stageId === stage.id && r.role === role);
          if (recorded) return success({ ...recorded, reused: true,
            next: "This blind comparison already has its sealed result. Use advance to record the outcome, including any author who did not consult the materials." });
        }
        const config = resolvePstackRole(settings, role);
        const base = (await api.snapshot(WorkflowFiles, api.conversationId, ctx))?.base;
        if (!base) throw new Error("Missing workspace baseline.");
        const scope = reviewScope(base, run.reviewCommit);
        const history = decisions ? await transcript(api, ctx, run.first) : [];
        const audit = decisions ? await auditPstackDecisions(options, run, api, ctx) : undefined;
        if (audit && !audit.rows.length) throw new Error("There are no recorded decision rows to audit.");
        const authors = audit ? [...new Set([...history.flatMap(e => (e.model ?? []).flatMap(m =>
          m.role === "assistant" && m.model && m.stopReason !== "error" && m.stopReason !== "aborted" ? [m.model] : [])),
          ...run.delegates.filter(d => ["feature","bug-fix","hillclimb","perf-issue","hardest","arena-runners","swarm-workers"].includes(d.role)).flatMap(d => d.models)])] : [];
        if (audit) await api.memo(decisionAuthorsMemo, authors, ctx);
        const panelDiff = run.tagId === "code-review" && role === "interrogate-reviewers"
          ? await reviewBaseline(scope, (await measureWorkspace(scope, settings.thermos.fileLines, ctx.abortSignal)).paths, ctx.abortSignal)
          : undefined;
        const contest = !decisions && stage ? contestDispatch(run, stage.id, role, tasks, options.cwd, settings) : undefined;
        const briefs = contest ? [] : tasks.map(task => audit ? [
          "Cross-check decision rows in " + audit.path + " against the following task-local execution transcript. Flag weak evidence, omitted verification and risky decisions. Each flag is a plain string naming the affected row or entry and explaining the problem. Return one JSON object, for example {\"flags\":[\"Row 2 lacks a verification receipt.\"]} or {\"flags\":[]} if there are no findings.",
          JSON.stringify(audit.rows), auditTranscript(history), task,
        ].join("\n") : [stage.instructions, ...(run.reviewCommit ? ["Compare the task changes from the recorded Git baseline " + run.reviewCommit + ", including the current working tree."] : []),
          ...(panelDiff ? ["Changed excerpts at the selected baseline: " + JSON.stringify(panelDiff)] : []),
          "Parameters: " + JSON.stringify(routeSettings(settings, run.playbook).parameters),
          "Stage methods: " + JSON.stringify(stage.skillIds.filter(id => settings.skills[id]?.enabled).map(id => skillView(settings, id))), task].join("\n"));
        let args = contest?.args ?? await preparePstackDispatch(settings, role, briefs, options.cwd);
        checked(options, ctx);
        const ownerDispatch = !decisions && isAutopilot(run.playbook) && role === "swarm-workers" &&
          (stage?.id === "owners" || await api.commit(tx => isUnitOwnerDispatch(tx, api, run, api.taskId), ctx))
          ? await api.memo("owner-dispatch-at", api.now(), ctx) : undefined;
        const pending = api.executeTool("subagent", args, ctx, { key: "pstack-dispatch", progress: true });
        const timing = settings.playbooks[run.playbook]?.parameters;
        const { result, latest } = ownerDispatch === undefined ? { result: await pending, latest: null }
          : await monitorOwnerDispatch(pending, api, ctx, ownerDispatch, Number(timing.firstReportMinutes), Number(timing.auditMinutes),
            { run: run.run, active: options.active, expectedOwners: config.count });
        checked(options, ctx);
        const participants = dispatchParticipants.safeParse(result.details);
        if (participants.success) details = { participants: participants.data.results };
        const failed = result.isError ? providerFailures(result.details) : [];
        const allAuthorsUnavailable = contest && failed.length === contest.count && failed.some(f => f.quota);
        const partial = contest && !contest.privatePrompt && result.details && !allAuthorsUnavailable ? arenaSurvivors(result.details, contest.count) : undefined;
        if (result.isError && !partial) {
          if (failed.length) {
            const messages = failed.map(f => f.model + " [" + f.child + "] " + f.error);
            const label = decisions ? "决策记录审计" : "阶段 " + stage?.id + " 的 " + role + " 派发";
            const reason = label + "尚未完成。\n" + messages.join("\n");
            if (failed.some(f => f.quota)) {
              const active = await live(api, ctx);
              const dependency: ProviderDependency = { toolTaskId: Number(result.taskId), delegateTaskId: Number(api.taskId), role,
                purpose: purpose ?? "stage", inputs: [...active?.inputs ?? run.inputs], failures: failed };
              await update(options, run, api, ctx, async (next, tx) => {
                const unit = await recordBlockedUnit(tx, api, next, reason);
                if (!unit && !decisions && !contest && (!stage || stageRole(settings,stage) !== role)) return;
                next.phase = "blocked"; next.block = reason; next.blockKind = "provider";
                next.dispatchDependency = dependency;
              });
            }
            return { ...success({ message: reason, failures: failed, toolTaskId: result.taskId }), details, isError: true };
          }
          throw new Error(dispatchFailureMessage(result));
        }
        const records = z.object({ results: z.array(child).min(1) }).parse(partial ?? result.details).results;
        const ids = records.map(c => c.subagentId), models = records.map(c => {
          const answer = c.messages.filter(message => message.role === "assistant").at(-1);
          return answer?.model ? [answer.provider, answer.model].filter(Boolean).join("/") : "";
        });
        if (records.length + (partial?.dropouts.length ?? 0) !== (contest?.count || Math.max(tasks.length, config.count)) || new Set(records.map(c => c.nativeConversationId)).size !== records.length
          || new Set(ids).size !== records.length || records.some(c => c.stopReason === "error" || c.stopReason === "aborted"))
          throw new Error("Configured workers did not all return independent completed receipts.");
        if (models.some(model => !model)) throw new Error("Worker receipt is missing the model that actually answered.");
        if (!contest && config.model === "diverse" && new Set(models).size < 2)
          throw new Error("Diverse dispatch requires two distinct observed models.");
        const prompt = contest?.privatePrompt;
        const observations = prompt && records.map(c => auditParticipant(c.nativeConversationId, c.messages, prompt));
        const answers = await Promise.all(records.map(async (c, index) => {
          const text = getFinalOutput(c.messages);
          const files = contest && !prompt && c.workspace ? await arenaSubmission(c.workspace, c.messages, ctx.abortSignal, c.nativeConversationId) : observations && observations[index].files;
          return files && Object.keys(files).length ? text + "\n\n" + JSON.stringify({ files }) : text;
        }));
        if (answers.some(answer => !answer.trim())) throw new Error("A worker did not return an answer.");
        contest?.check(models, answers);
        const receipt = { stage: run.stage, stageId: stage?.id ?? "", role, toolTaskId: Number(result.taskId), children: ids, models, answers: contest ? answers : answers.map(a => a.slice(0, 12_000)),
          ...(observations && { participants: observations.map(o => o.audit) }),
          ...(partial?.dropouts.length && { dropouts: partial.dropouts }),
          ...(latest && { ownerAudit: latest }), ...(ownerDispatch !== undefined && { ownerReports: ownerReports(result.details, ownerDispatch,
            await api.memo("owner-return-at", api.now(), ctx), Number(settings.playbooks[run.playbook].parameters.firstReportMinutes)).filter(report => ids.includes(report.owner)) }) };
        let attention: NonNullable<NonNullable<typeof run>["attention"]> | undefined;
        if (audit) {
          const checked = independentAttention(authors, models, answers);
          attention = { ...checked, digest: decisionDigest(audit.rows), toolTaskId: receipt.toolTaskId };
          if (attention.digest !== decisionDigest((await auditPstackDecisions(options, run, api, ctx)).rows))
            throw new Error("Decision rows changed during independent review; retry.");
        }
        await update(options, run, api, ctx, next => {
          if (attention) next.attention = attention;
          else next.delegates.push(receipt);
        });
        return { ...success({ ...receipt, ...(attention && { attention }) }), details };
      } catch (error) { ctx.abortSignal?.throwIfAborted(); return { ...failure(error), details }; }
    },
  });
}
