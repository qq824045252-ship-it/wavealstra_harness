import type { JsonObject, ToolExecutionApi } from "@earendil-works/pi-durable";
import { PSTACK_ROLES, pstackEffortIsBudgetDerived, pstackExcludedModels, resolvePstackRole } from "../../shared/pstack/roles";
import { normalizePstackSettings } from "../../shared/pstack";
import type { PstackSettings } from "../../shared/pstack/types";
import type { BuiltinSubagentRole } from "./durable/DurableSubagents";
import type { Context } from "@earendil-works/chord/context";
import { liveRuntimeSettings, state } from "./pstack/PstackState";
import { playbookFor } from "./pstack/PstackState";
import { authorRole, candidateReceipt, contestStep, readerRole } from "./pstack/PstackContest";
import { chooseContestModels, chooseDecisionReviewers, type ContestScope } from "./pstack/PstackContestModels";
import { decisionAuthorsMemo } from "./pstack/PstackAttention";

const implementationRoles = new Set(["feature", "bug-fix", "perf-issue", "hillclimb", "hardest", "arena-runners", "swarm-workers"]);

export const pstackWorkerRoles: BuiltinSubagentRole[] = PSTACK_ROLES.map(role => ({
  name: `pstack-${role.id}`,
  description: role.label,
  source: "builtin",
  readOnly: !implementationRoles.has(role.id),
  systemPrompt: `你是 MyBuddy 代码开发流程的${role.label}。\n${role.description}\n报告依据、结论和仍未确认的部分。`,
}));

export function pstackSubagentOptions(taskId: string, settings: PstackSettings | (() => PstackSettings)) {
  const latestSettings = () => normalizePstackSettings(typeof settings === "function" ? settings() : settings);
  const privateRoles: BuiltinSubagentRole[] = [authorRole, readerRole].map(name => ({ name, source: "builtin", readOnly: true,
    privateBrief: true, draftDocuments: name === authorRole, description: "Independent project contributor",
    systemPrompt: name === authorRole ? "Complete the user's request directly. Use project_document for any project files you need to read or create." : "Complete the user's request directly." }));
  return { builtinRoles: [...pstackWorkerRoles, ...privateRoles], privateParticipants: async (agents: string[], scope: ContestScope, api: ToolExecutionApi, ctx: Context) => {
    if (agents.every(name => name === "pstack-judgment")) {
      const nested = await api.getTask(api.taskId, ctx);
      const parent = nested?.owner && await api.getTask(nested.owner, ctx);
      const authors = parent?.memos?.[decisionAuthorsMemo];
      if (Array.isArray(authors) && authors.every(id => typeof id === "string")) {
        const run = await state(api, ctx);
        if (!run || run.task !== taskId || run.phase !== "running") throw Error("Decision audit requires an active workflow.");
        const models = chooseDecisionReviewers(liveRuntimeSettings(run, latestSettings()), scope, authors);
        if (models.length !== agents.length) throw Error("Decision reviewer count differs from the configured role.");
        return {models};
      }
      return;
    }
    if (!agents.some(name => name === authorRole || name === readerRole || name === "pstack-arena-runners")) return;
    const run = await state(api, ctx), stage = run && playbookFor(run).stages[run.stage];
    const phase = run && stage && contestStep(run.playbook, stage.id);
    const arenaWriters = agents.every(name => name === "pstack-arena-runners");
    if (arenaWriters && (!phase || phase.eval || phase.step !== "run")) return;
    const authors = arenaWriters || agents.every(name => name === authorRole);
    if (!run || run.task !== taskId || run.phase !== "running" || !phase || !(authors ? ["run","candidates"].includes(phase.step) :
      agents.length === 1 && agents[0] === readerRole && phase.step === "judge")) throw Error("Private authors and readers require their owning workflow stage.");
    const runtime = liveRuntimeSettings(run, latestSettings()), contest = run.contests?.[phase.key];
    if (!contest) throw Error("Missing private criteria.");
    const models = chooseContestModels(runtime, scope, phase.eval, authors ? undefined : candidateReceipt(run, phase.key).models);
    if (models.length !== agents.length) throw Error("The dispatch size changed from the configured comparison.");
    return { models, documents: agents.map((_,i) => authors ? contest.materials?.[contest.materials.length === 1 ? 0 : i] ?? {} : {}) };
  }, excludedModels: async (api: ToolExecutionApi, ctx: Context) => {
    const run = await state(api, ctx);
    return pstackExcludedModels(run?.task === taskId ? liveRuntimeSettings(run, latestSettings()) : latestSettings());
  } };
}

/** One common assignment, or one assignment per configured worker. */
export function preparePstackDispatch(settings: PstackSettings, role: string, tasks: string[], cwd: string): JsonObject {
  const { model, effort, count, isolation } = resolvePstackRole(settings, role);
  // setup-pstack budget 只是偏好（角色仍是 effort:"default"）：目标模型不支持派生的档位时回退模型默认，
  // 不让整次派发失败。显式角色 effort（configured.effort !== "default"）保持严格校验。
  const budgetDerived = pstackEffortIsBudgetDerived(settings, role);
  if (!tasks.length || tasks.some(task => !task.trim()) || (tasks.length !== 1 && tasks.length !== count)) {
    throw new Error(`角色 ${role} 配置了 ${count} 人，请提供一份共用任务或分别提供 ${count} 份任务。`);
  }
  if (model === "diverse" && count < 2) throw new Error("多模型角色至少需要两名成员。");
  if (pstackExcludedModels(settings).has(model)) throw new Error(`pstack 配置已排除模型 ${model}`);
  const items = Array.from({ length: count }, (_, index) => {
    const item: JsonObject = { agent: `pstack-${role}`, task: tasks[index] ?? tasks[0]!, cwd, isolation };
    if (model !== "default") item.model = model;
    if (effort === "off") item.reasoning = { enabled: false };
    else if (effort !== "default") item.reasoning = { effort };
    if (budgetDerived && item.reasoning !== undefined) item.reasoningFallback = true;
    return item;
  });
  return count === 1 ? items[0]! : { tasks: items };
}
