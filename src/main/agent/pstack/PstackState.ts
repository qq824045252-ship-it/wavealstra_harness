import { defineDoc, LiveDoc, type Cursor, type EntryId, type EntryRecord, type HookApi, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { PSTACK_PLAYBOOKS, PSTACK_SKILLS, normalizePstackSettings, resolvePstackRole, type PstackPlaybook, type PstackStage, type PstackSettings } from "../../../shared/pstack";
import type { WorkspaceBaseline } from "./PstackWorkspace";
import { readOnlyCodingTag, type CodingTag } from "../../../shared/pstack/coding-tags";
import { auditSchedule, isAutopilot, type inspectPublishedPr, type OwnerReport } from "./PstackDelivery";
import type { BuildHistory } from "./watch/builds";
import type { OwnerAuditTick } from "./PstackOwnerMonitor";
import type { ProviderDependency } from "./PstackProviderFailure";
import type { Contest, ContestAudit } from "./PstackContest";
import type { EvalExport } from "./PstackEvalExport";
import type { PstackCheckReceipt, VerificationOutcome } from "./PstackVerificationEvidence";
import { nativeExecutionSucceeded } from "../../../shared/native-execution-receipt";

export type Api = Parameters<ToolRegistration["execute"]>[1];
export type WorkflowOptions = { taskId: string; cwd: string; tag?: CodingTag | null; active: () => boolean; settings: () => PstackSettings;
  githubAvailable?: () => boolean; subagentEnabled?: () => boolean; worktreeActivity?: () => import("./PstackWorktreeAudit").WorktreeTask[] };
export const REVIEW = "thermo-nuclear-code-quality-review";
export type DelegateReceipt = { role: string; stage: number; stageId: string; toolTaskId: number; children: string[]; models: string[]; answers: string[]; ownerReports?: OwnerReport[]; ownerAudit?: OwnerAuditTick; participants?: ContestAudit[] };
export type WorkflowRun = {
  task: string; run: number; first: EntryId; inputs: number[]; revision: number; playbook: string; config: string;
  tagId?: string;
  phase: "running" | "blocked" | "complete"; stage: number; block: string; notes: string[]; operations: number[];
  blockKind?: "user" | "provider" | "architect-checkpoint";
  verification: { command: string; fingerprint: string; toolTaskId: number; passed: boolean; exitCode?: number | null;
    outcome?: VerificationOutcome["outcome"]; error?: string; changedPaths?: string[]; checkIdentity?: PstackCheckReceipt["checkIdentity"] } | null;
  checkReceipts?: PstackCheckReceipt[];
  red?: { command: string; fingerprint: string; toolTaskId: number; exitCode: number };
  reviewCommit?: string;
  dispatchDependency?: ProviderDependency;
  delegates: DelegateReceipt[];
  contests?: Record<string, Contest>;
  evalExport?: EvalExport;
  invoked?: { stage: string; skill: string }[];
  attention?: { digest: string; models: string[]; flags: string[]; toolTaskId: number };
  plan?: { path: string; digest: string };
  prBody?: { path: string; digest: string; lines: number; target: number };
  publishedPr?: Awaited<ReturnType<typeof inspectPublishedPr>>;
  audit?: { observedAt: number; nextDue: number; fingerprint: string; changed: boolean | null; paths: string[]; overdueOwners: string[];
    schedule: { id: string; nextRunAt: number; toolTaskId: number } | null };
  watch?: { stage: number; toolTaskId: number; repository: string; prs: number[]; verdict: string; observedAt: string; allowed: boolean; mergedSnapshot?: boolean };
  builds?: BuildHistory[];
};
/** Document drafts are ephemeral Pi overlays. Only detach JSON while their transaction is live. */
export function detached(run: WorkflowRun): WorkflowRun { return JSON.parse(JSON.stringify(run)) as WorkflowRun; }
export const WorkflowState = defineDoc({ kind: "mybuddy.pstack-run", version: 1, scope: "conversation", history: "rewindable", fork: "initial",
  checkpointWhen: () => true, initial: (): { run: WorkflowRun | null } => ({ run: null }) });
export const WorkflowFiles = defineDoc({ kind: "mybuddy.pstack-baseline", version: 1, scope: "conversation", history: "rewindable", fork: "initial",
  checkpointWhen: () => true, initial: (): { base: WorkspaceBaseline | null } => ({ base: null }) });
export const runSettings = (run: Pick<WorkflowRun, "config">) => normalizePstackSettings(JSON.parse(run.config));
/** 进行中的运行仍热读 pstack.json 的运行设置；其余协议、评测与路径参数保持 start 时冻结。 */
const liveSkillParameters: Record<string, readonly string[]> = {
  "setup-pstack": ["budget", "excludeModels"],
  "poteto-mode": ["verificationCommands", "githubBinding"],
};
function copyEntries(entries: PstackSettings["skills"]): PstackSettings["skills"] {
  return Object.fromEntries(Object.entries(entries).map(([id, entry]) => [id, { enabled: entry.enabled, parameters: { ...entry.parameters } }]));
}
function copyRoles(roles: PstackSettings["roles"]): PstackSettings["roles"] {
  return Object.fromEntries(Object.entries(roles).map(([id, role]) => [id, { ...role }]));
}
function copyThermos(thermos: PstackSettings["thermos"]): PstackSettings["thermos"] {
  return { ...thermos, criteria: { ...thermos.criteria } };
}
/**
 * 合并一次运行的冻结快照与最新 pstack.json。冻结项来自 run.config：playbooks、所有技能的 enabled、
 * thermos 与评测/审阅/路径参数；热读项来自 latest：roles、setup-pstack 的 budget/excludeModels、
 * poteto-mode 的 verificationCommands/githubBinding。不修改两个入参。
 */
export function liveRuntimeSettings(run: Pick<WorkflowRun, "config">, latest: PstackSettings): PstackSettings {
  const frozen = runSettings(run);
  const current = normalizePstackSettings(latest);
  const skills = copyEntries(frozen.skills);
  for (const [id, keys] of Object.entries(liveSkillParameters)) {
    const source = current.skills[id], target = skills[id];
    if (!source || !target) continue;
    for (const key of keys) if (Object.hasOwn(source.parameters, key)) target.parameters[key] = source.parameters[key];
  }
  return { skills, playbooks: copyEntries(frozen.playbooks), roles: copyRoles(current.roles), thermos: copyThermos(frozen.thermos) };
}
/** 强依赖独立子会话（角色或独立 owners/评审不能由主代理代替）的剧本；关闭子代理时拒绝启动。 */
export const subagentRequiredRoutes: ReadonlySet<string> = new Set([
  "eval", "skill:arena", "skill:interrogate", "skill:show-me-your-work",
  "autopilot-full", "autopilot-stack", "shipping", "orchestrate",
]);
export const requiresIndependentSubagents = (playbook: string) => subagentRequiredRoutes.has(playbook);
/**
 * 阶段角色回执是否仍为硬门禁。普通剧本的单人角色允许主代理直接完成并 advance（默认仍推荐
 * pstack_delegate）；强依赖独立子会话的剧本与多角色并发阶段继续强制回执。
 */
export const roleReceiptRequired = (settings: PstackSettings, playbook: string, role: string | undefined) =>
  !!role && (requiresIndependentSubagents(playbook) || resolvePstackRole(settings, role).count > 1);
/** 子代理关闭时，只有可选单人阶段角色会跳过回执；多角色与强流程仍明确拒绝。 */
export const roleReceiptSkipped = (settings: PstackSettings, playbook: string, role: string | undefined, subagentDisabled: boolean) =>
  !!role && subagentDisabled && !roleReceiptRequired(settings, playbook, role);
/** eval 启动前的受控评估配置检查；返回可执行的修正指引，配置满足时返回 undefined。 */
export function evalStartConfigurationIssue(settings: PstackSettings): string | undefined {
  const role = settings.roles["arena-runners"];
  if (!role) return "eval（受控评估）缺少 roles[\"arena-runners\"] 配置。";
  const issues: string[] = [];
  if (role.count < 2) issues.push(`roles["arena-runners"].count 当前为 ${role.count}，至少需要 2 名独立候选`);
  const singleModel = ["default", "auto", "inherit-parent"].includes(role.model) || /^[^\s/]+\/[^\s]+$/.test(role.model);
  if (singleModel) issues.push(`roles["arena-runners"].model 当前为 "${role.model}"，只能产生同一模型；请改为 "diverse" 或其他多模型角色别名`);
  if (!issues.length) return undefined;
  return [
    "eval（受控评估）需要至少两名独立模型候选，当前配置无法启动：" + issues.join("；") + "。",
    "请编辑 ~/.mybuddy/pstack.json，把 roles[\"arena-runners\"] 配置为 {\"model\":\"diverse\",\"count\":2}（count 至少为 2）；",
    "并在 ~/.mybuddy/subagent.json 的 roles.diverse 中提供至少两个可用模型，例如 {\"roles\":{\"diverse\":[\"provider/model-a\",\"provider/model-b\"]}}。",
  ].join("\n");
}
function route(id: string): PstackPlaybook {
  if (id.startsWith("skill:")) {
    const skill = PSTACK_SKILLS.find(s => "skill:" + s.id === id);
    if (!skill) throw new Error("Unavailable skill: " + id);
    return { ...skill, id, stages: skill.stages ?? [
      { id: "apply", label: skill.label, instructions: skill.instructions, skillIds: [skill.id] },
    ] };
  }
  const book = PSTACK_PLAYBOOKS.find(item => item.id === id);
  if (!book) throw new Error("This playbook is unavailable: " + id);
  return book;
}
export function playbookFor(run: Pick<WorkflowRun, "playbook" | "invoked" | "tagId">): PstackPlaybook {
  let book = route(run.playbook);
  if (book.id === "skill:architect" && readOnlyCodingTag(run.tagId))
    book = { ...book, stages: book.stages.filter(stage => ["ground", "sketch", "synthesize"].includes(stage.id)) };
  if (!run.invoked?.length) return book;
  return { ...book, stages: book.stages.flatMap(stage => [
    ...run.invoked!.filter(entry => entry.stage === stage.id).flatMap(entry => route("skill:" + entry.skill).stages.map(substage =>
      ({ ...substage, id: [stage.id, entry.skill, substage.id].join("::"), skillIds: [...new Set([entry.skill, ...substage.skillIds])] }))),
    stage,
  ]) };
}
export function stageRole(settings: PstackSettings, stage: PstackStage) {
  if (!stage.roleId) return;
  const owners = PSTACK_SKILLS.filter(s => stage.skillIds.includes(s.id) && s.roleIds.includes(stage.roleId!));
  return !owners.length || owners.some(s => settings.skills[s.id]?.enabled) ? stage.roleId : undefined;
}
export const routeSettings = (settings: PstackSettings, id: string) =>
  id.startsWith("skill:") ? settings.skills[id.slice("skill:".length)] : settings.playbooks[id];

export async function state(api: Api | HookApi, ctx: Context) {
  return (await api.snapshot(WorkflowState, api.conversationId, ctx))?.run ?? null;
}
export async function live(api: Api | HookApi, ctx: Context) { return (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run; }
export const success = (value: unknown) => ({ output: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
export const failure = (error: unknown) => ({ ...success((error as Error).message || String(error)), isError: true });
export function checked(options: WorkflowOptions, ctx: Context) {
  ctx.abortSignal?.throwIfAborted();
  if (!options.active()) throw new Error("Pstack is disabled for this task.");
}
export async function owner(api: Api, ctx: Context) {
  if (!await api.commit(async tx => {
    const conversation = await tx.conversation(api.conversationId);
    return conversation && !conversation.owner;
  }, ctx)) throw new Error("Pstack orchestration is available only in the owning conversation.");
}
export async function update(options: WorkflowOptions, previous: WorkflowRun, api: Api, ctx: Context, mutate: (run: WorkflowRun, tx: Tx) => void | Promise<void>) {
  return api.commit(async tx => {
    const doc = await tx.doc(WorkflowState, api.conversationId);
    checked(options, ctx);
    const run = doc.run;
    if (!run || run.task !== options.taskId || run.run !== previous.run) throw new Error("Workflow identity changed; read status.");
    if (run.operations.includes(api.taskId)) return detached(run);
    if (run.revision !== previous.revision) throw new Error("Workflow changed during execution; read status and retry.");
    await mutate(run, tx);
    run.operations.push(api.taskId);
    run.revision++;
    return detached(run);
  }, ctx);
}
export async function transcript(api: Api | HookApi, ctx: Context, first: EntryId): Promise<EntryRecord[]> {
  const rows: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const query = { minEntryId: first, order: "ascending" as const };
    const page = "entries" in api ? await api.entries(query, 100, cursor, ctx)
      : await api.commit(tx => tx.scanEntries({ conversationId: api.conversationId, ...query }, 100, cursor), ctx);
    rows.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return rows;
}

export function observation(entries: EntryRecord[]) {
  return entries.flatMap(entry => entry.kind === "pi.tool-result" && entry.byTaskId !== undefined
    ? (entry.model ?? []).flatMap(message => message.role === "toolResult"
      && /^(?:read|grep|find|ls|workspace_search|project_materials_search|browser_exec|computer_use)$/.test(message.toolName)
      && nativeExecutionSucceeded(message, { conversationId: entry.conversationId, toolTaskId: entry.byTaskId,
        toolName: message.toolName, callId: message.toolCallId })
      ? [{ entry: entry.id, tool: message.toolName }] : []) : []).at(-1);
}
function parameterGuidance(definition: Pick<PstackPlaybook, "parameters">) {
  return definition.parameters.length ? {
    parameterGuidance: Object.fromEntries(definition.parameters.map(p => [p.id, p.label + "。" + p.description])),
  } : {};
}

export function skillView(settings: PstackSettings, id: string) {
  const definition = PSTACK_SKILLS.find(item => item.id === id);
  if (!definition || !settings.skills[id]?.enabled) throw new Error("Unavailable skill: " + id);
  return { ...definition, parameters: settings.skills[id].parameters, ...parameterGuidance(definition),
    roles: Object.fromEntries(definition.roleIds.map(role => [role, resolvePstackRole(settings, role)])) };
}
export type ViewOptions = { subagentDisabled?: boolean };
/** 状态视图接受最新运行设置；未提供时沿用运行冻结配置。 */
export function view(run: WorkflowRun, latest?: PstackSettings, viewOptions: ViewOptions = {}) {
  const settings = latest ? normalizePstackSettings(latest) : runSettings(run), book = playbookFor(run), stage = book.stages[run.stage];
  const role = stage && stageRole(settings, stage);
  const roleOptional = !!role && !roleReceiptRequired(settings, run.playbook, role);
  const roleSkipped = roleReceiptSkipped(settings, run.playbook, role, viewOptions.subagentDisabled === true);
  return { playbook: book.id, run: run.run, phase: run.phase, revision: run.revision, block: run.block || undefined, blockKind: run.blockKind,
    ...(isAutopilot(book.id) && { audit: run.audit, auditSchedule: auditSchedule(run, Number(settings.playbooks[book.id].parameters.auditMinutes)) }),
    ...(run.prBody && { prBody: run.prBody }), ...(run.evalExport && {evalExport:run.evalExport}),
    ...(run.publishedPr && { publishedPr: run.publishedPr }),
    parameters: routeSettings(settings, book.id).parameters, ...parameterGuidance(book), steps: book.stages.map(s => s.id), completed: run.notes,
    current: stage && { ...stage, roleId: role, skills: stage.skillIds.filter(id => settings.skills[id]?.enabled).map(id => skillView(settings, id)),
      role: role ? resolvePstackRole(settings, role) : undefined,
      ...(role && { roleReceipt: roleOptional ? "optional" as const : "required" as const }),
      ...(roleSkipped && { roleSkippedReason: "subagent_disabled" as const }) }, verification: run.verification, red: run.red,
    dispatchDependency: run.dispatchDependency, reviewBase: run.reviewCommit ?? "task start", watch: run.watch, plan: run.plan, attention: run.attention,
    delegates: run.delegates.map(({ answers: _answers, ...receipt }) => receipt) };
}
