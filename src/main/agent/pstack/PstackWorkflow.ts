import { defineTool, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import { createPstackWorkflowHooks, textMessage } from "./PstackWorkflowHooks";
import { authoredFiles } from "./PstackAuthoredSkills";
import { Type } from "typebox";
import { dirname, relative, resolve, sep } from "node:path";
import { PSTACK_PLAYBOOKS, PSTACK_SKILLS, PSTACK_VERSION, normalizePstackSettings, resolvePstackRole, validatePstackPlan } from "../../../shared/pstack";
import { createPstackDelegate } from "./PstackDelegate";
import { codingTagSupportsRoute, readOnlyCodingTag } from "../../../shared/pstack/coding-tags";
import { isPstackObservation } from "./PstackObservationCommand";
import { contestStep, prepareContestAdvance } from "./PstackContest";
import { checkEvalExport, createEvalSave, exportEval, requestedEvalFiles } from "./PstackEvalExport";
import { checked, detached, evalStartConfigurationIssue, failure, live, liveRuntimeSettings, observation, owner, playbookFor, requiresIndependentSubagents, REVIEW, roleReceiptRequired, routeSettings, skillView, stageRole, state, success,
  transcript, update, view, WorkflowFiles, WorkflowState, type WorkflowOptions, type WorkflowRun } from "./PstackState";
import { baselineWorkspace, branchReviewBase, measureWorkspace, readPlanFile, reviewBaseline, reviewCommit, reviewScope, verificationCheckout } from "./PstackWorkspace";
import { checkWorkspaceStamp, latestCheck, passedCurrentCheck, pstackCheckReceipt, type PstackCheckReceipt } from "./PstackVerificationEvidence";
import { appendPstackDecision, auditPstackDecisions, createPstackDecisionAppend, decisionParameters, hasPstackDecisions } from "./PstackDecisionTrail";
import { decisionDigest } from "./PstackAttention";
import { createPstackWatchTool } from "./watch";
import { inspectOwnerAudit, inspectPrBody, inspectPublishedPr, isAutopilot } from "./PstackDelivery";
import { recordedOwnerAudits } from "./PstackOwnerMonitor";
import { createPstackOrchestrationTools, orchestrationProgress } from "./PstackOrchestration";
import { recordGoalNativeEvidence as recordPstackGoalEvidence } from "../durable/DurableGoalNativeEvidence";

const actions = ["status", "start", "advance", "review", "complete", "block", "resume", "skill", "invoke", "verify", "decision", "decision-audit", "audit", "pr-body", "export-eval"] as const;
const parameters = Type.Object({
  action: Type.Union(actions.map(value => Type.Literal(value))),
  playbook: Type.Optional(Type.String()), stage: Type.Optional(Type.String()), skill: Type.Optional(Type.String()),
  note: Type.Optional(Type.String({ maxLength: 4000, description: "For block, this note is shown directly to the user. Write concise Markdown with real paragraph breaks, the specific blocker, verified work and the next feasible step. Preserve paths and code in backticks." })), command: Type.Optional(Type.String({ maxLength: 1800 })),
  artifact: Type.Optional(Type.String({ description: "Workspace path to the multi-phase plan, or the actual PR body at opening-a-pr describe (default pr.md)." })),
  scheduleId: Type.Optional(Type.String({ minLength: 1, description: "At an autopilot audit, optionally attach the authorized current-task automation that uses the auditSchedule returned by status." })),
  pullRequest: Type.Optional(Type.String({ minLength: 1, maxLength: 1024, description: "The actual published PR URL for opening-a-pr open and confirm. Do not publish without authorization." })),
  baseRef: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "Review existing Git changes relative to this ref. The host freezes the commit." })),
  criteria: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1500 }), { description: "Private, frozen eval/arena rubric at the initial stage." })),
  ratingScale: Type.Optional(Type.Object({min:Type.Integer(),max:Type.Integer()},{description:"Override the configured integer scoring range for this comparison when freezing its criteria."})),
  artifactDirectory: Type.Optional(Type.String({minLength:1,description:"To save eval results, select a workspace directory, or '.' for the workspace root. The host exports rubric.json and Document-N.md exactly as seen by the judge."})),
  prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 12000, description: "The one ordinary user request delivered identically to every eval author." })),
  materials: Type.Optional(Type.Array(Type.Array(Type.Union([Type.String({ minLength: 1 }), Type.Object({path:Type.String({minLength:1}),name:Type.String({minLength:1})})])), { description: "At eval isolate, one shared list of workspace files or one list per author. Use a path string for only its filename, or {path,name} for a project-relative name. Each author sees only the selected documents." })),
  replace: Type.Optional(Type.Boolean({ description: "A later user input changed the objective. Start a fresh run and retain the earlier evidence in history." })),
  decision: Type.Optional(decisionParameters),
  shell: Type.Optional(Type.Union([Type.Literal("bash"), Type.Literal("powershell")])),
});

/** 单条校验命令只允许这些字符；shell 链、命令替换、注释与换行一律拒绝。 */
const checkSyntaxCharacters = /^[\p{L}\p{N}_@./:\\=,+ "'-]+$/u;
const checkShellMetacharacters = /[\r\n;|&<>`$(){}]/;
const checkDisguise = /(?:^|\s)(?:--help|-h|--version|-v(?:ersion)?|--list(?:Tests)?|--collect-only|--no-run|--passWithNoTests|--if-present|--dry-run)(?=\s|$)/i;
/** POSIX 前置环境变量赋值；值可以是无引号安全 token、单引号串或不含命令替换的双引号串。 */
const checkEnvironmentAssignment = /^([A-Za-z_][A-Za-z0-9_]*)=(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s"']+)\s+/;
const knownCheck = /^(?:(?:pnpm|yarn|npm|bun)\s+(?:(?:run|-s|--silent)\s+)*(?:test|check|typecheck|lint|verify|build)(?:\b|:)|(?:pnpm|yarn)\s+exec\s+(?:vitest|jest|tsc|eslint)\b|(?:node|bun)\s+--test\b|(?:python3?|py)\s+-m\s+(?:unittest|pytest|mypy)\b|uv\s+run\s+(?:pytest\b|python3?\s+-m\s+pytest\b)|(?:pytest|vitest|jest|tsc|eslint|ruff)\b|go\s+(?:test|vet)\b|cargo\s+(?:(?:test|check|clippy)\b|nextest\s+run\b)|dotnet\s+test\b|(?:mvn|mvnw|gradle|gradlew)\s+(?:test|check|verify)\b|ctest\b|make\s+(?:test|check|verify|build)(?=\s|$)|just\s+(?:test|check|verify|build)(?=\s|$)|zig\s+build\s+(?:test|check)(?=\s|$)|bazel(?:isk)?\s+test\b|deno\s+test\b|git\s+diff\s+--check\b)/i;
function checkSyntaxSafe(value: string) {
  return checkSyntaxCharacters.test(value) && !checkShellMetacharacters.test(value);
}
function stripCheckEnvironment(command: string) {
  let main = command.trim();
  for (;;) {
    const assignment = checkEnvironmentAssignment.exec(main);
    if (!assignment) break;
    main = main.slice(assignment[0].length).trimStart();
  }
  return main;
}
function parseCheckCommand(command: string) {
  if (/[\r\n]/.test(command)) return;
  const full = command.trim();
  if (!full || !checkSyntaxSafe(full)) return;
  const main = stripCheckEnvironment(full);
  if (!main || !checkSyntaxSafe(main)) return;
  if (/^(?:echo|printf|write-(?:output|host)|exit|true|rem|cmd|bash|powershell|pwsh)(?:\s|$)/i.test(main)) return;
  return { full, main };
}
/** A single ordinary check invocation. A shell expression that only prints a
 * result or masks the child process' exit cannot supply verification. */
export function isPstackCheck(command: string, custom: unknown = "") {
  const parsed = parseCheckCommand(command);
  if (!parsed) return false;
  const { full, main } = parsed;
  if (typeof custom === "string") {
    for (const raw of custom.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      // 完整的可信配置行精确匹配，行为与旧版一致。
      if (line === full || line === main) return true;
      // 安全前缀匹配：配置行本身和待校验命令都必须是安全单条命令；只允许追加参数。
      const trusted = parseCheckCommand(line);
      if (!trusted || (trusted.main !== main && !main.startsWith(trusted.main + " "))) continue;
      if (checkDisguise.test(trusted.main) || checkDisguise.test(main)) continue;
      return true;
    }
  }
  const script = /^(?:node|bun|python3?|py)\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/i.exec(main);
  if (script) {
    const path = script[1] ?? script[2] ?? script[3] ?? "";
    if (/^[\w./\\-]+\.(?:[cm]?js|py)$/i.test(path) && !path.startsWith("-") &&
      /(?:^|[./\\_-])(?:check|checks|test|tests|verify|validate)(?:[./\\_-]|$)/i.test(path)) return true;
  }
  return knownCheck.test(main) && !checkDisguise.test(main);
}
const checkReply = (receipt: PstackCheckReceipt) => ({
  ...success(receipt), details: { checkIdentity: receipt.checkIdentity }, isError: receipt.outcome !== "passed",
});

export function createPstackWorkflow(options: WorkflowOptions) {
  const workflow: ToolRegistration = defineTool({
    name: "pstack_workflow", replay: "safe", executionMode: "sequential",
    description: "The pstack native workflow for this session. Start it before editing the repository: status lists the enabled playbooks and the tag's preferred playbook; start opts this input into the chosen playbook or skill; resume opts into a paused run. skill displays instructions. invoke(skill) runs a supporting method. advance(stage,note) records a stage outcome. verify(shell,command) records a check against the workspace version. decision appends to the configured TSV. complete checks current evidence. block(note) records a real dependency. review is a read-only diff diagnostic for legacy read-only tags; it never starts a Thermos review and is not required for normal completion.",
    parameters,
    async execute(args, api, ctx) {
      try {
        checked(options, ctx); await owner(api, ctx);
        const { action, note } = args;
        const current = await state(api, ctx), run = current?.task === options.taskId ? current : null;
        const latestSettings = normalizePstackSettings(options.settings());
        // 进行中的运行冻结协议/评测参数，但热读角色模型与验收命令；空闲与 start(replace) 使用最新配置。
        const settings = run && run.phase !== "complete" && !(action === "start" && args.replace)
          ? liveRuntimeSettings(run, latestSettings) : latestSettings;
        const subagentDisabled = options.subagentEnabled?.() === false;
        const render = (current: WorkflowRun) => view(current, settings, { subagentDisabled });
        const preferred = settings.skills["poteto-mode"]?.parameters.preferredPlaybook;
        const tagId = options.tag?.id;
        // Thermos 深度质量评审已下线：即使配置里重新打开，也不出现在可选剧本/技能里。
        const allowedRoute = (id: string) => id !== "skill:" + REVIEW && codingTagSupportsRoute(tagId, id) && !!routeSettings(settings, id)?.enabled;
        const defaultRoute = typeof preferred === "string" && allowedRoute(preferred) ? preferred : "auto";
        if (readOnlyCodingTag(tagId) && (["verify", "decision", "export-eval", "audit", "pr-body"].includes(action) || args.artifactDirectory))
          throw new Error("当前标签只读。请使用 read、find、grep 或 review 核实证据。");
        if (run && run.phase !== "complete" && !codingTagSupportsRoute(tagId, run.playbook) &&
            !["status", "skill", "block"].includes(action) && !(action === "start" && args.replace))
          throw new Error("原有流程超出当前只读标签的范围。用 start(replace=true,note) 记录新目标并启动当前标签的流程。");
        if (action === "skill") return success(skillView(settings, args.skill ?? ""));
        if (action === "status") return success(run ? { ...render(run), pstackVersion: PSTACK_VERSION, preferredPlaybook: defaultRoute, ...(isAutopilot(run.playbook) && { ownerAuditHistory: await recordedOwnerAudits(api, ctx, run.run) }) } : {
          phase: "idle", pstackVersion: PSTACK_VERSION, preferredPlaybook: defaultRoute,
          playbooks: PSTACK_PLAYBOOKS.filter(s => allowedRoute(s.id)).map(({ id, description }) => ({ id, description })),
          skills: PSTACK_SKILLS.filter(s => allowedRoute("skill:" + s.id)).map(({ id }) => id),
        });
        const active = await live(api, ctx);
        if (!active?.first || !active.inputs.length) throw new Error("Workflow requires a current user input.");
        if ((action === "start" || action === "resume") && settings.skills["poteto-mode"]?.parameters.githubBinding === "required"
          && !options.githubAvailable?.()) {
          throw new Error("此流程要求 GitHub MCP。请启用 GitHub MCP 并允许本场景使用，或在 pstack 任务路由中改为按需绑定。");
        }
        const bindInputs = (next: WorkflowRun) => {
          for (const input of active.inputs) if (!next.inputs.includes(input)) next.inputs.push(input);
        };
        if (run?.operations.includes(api.taskId)) {
          const check = action === "verify" && run.checkReceipts?.find(receipt => receipt.checkIdentity.operationTaskId === api.taskId);
          return check ? checkReply(check) : success(render(run));
        }
        if (action === "start") {
          const requested = args.skill ? "skill:" + args.skill : args.playbook ??
            (run && run.phase !== "complete" && !args.replace ? run.playbook : defaultRoute);
          if (run && run.phase !== "complete" && !args.replace) {
            if (requested !== run.playbook) throw new Error("A workflow is already active. Finish it or resume its current stage.");
            if (run.phase === "running" && active.inputs.some(id => !run.inputs.includes(id)))
              return success(render(await update(options, run, api, ctx, bindInputs)));
            return success(render(run));
          }
          if (run?.inputs.some(id => active.inputs.includes(id as typeof active.inputs[number]))) throw new Error("This input already completed its workflow.");
          if (args.replace && !note?.trim()) throw new Error("Record the change in the user's requested objective in note.");
          if (!allowedRoute(requested)) throw new Error("Select an enabled playbook or skill from status for this tag.");
          const book = playbookFor({ playbook: requested, tagId });
          if (subagentDisabled && requiresIndependentSubagents(book.id))
            throw new Error(`此流程（${book.id}）需要独立子代理会话，但当前会话已关闭子代理。请先在设置 → 能力 → 子代理（或 ~/.mybuddy/capabilities.json 的 subagent.enabled）中启用子代理，再开始该流程。`);
          if (book.id === "eval") {
            const issue = evalStartConfigurationIssue(settings);
            if (issue) throw new Error(issue);
          }
          const base = await baselineWorkspace(options.cwd, ctx.abortSignal);
          let reviewBase: string | undefined;
          if (args.baseRef) reviewBase = await reviewCommit(base, args.baseRef, ctx.abortSignal);
          else if (["skill:interrogate", "skill:no-comments"].includes(book.id)) {
            const preferredBase = routeSettings(settings, book.id).parameters.baseRef;
            if (base.head) reviewBase = await branchReviewBase(base, typeof preferredBase === "string" ? preferredBase.trim() : "", ctx.abortSignal);
          }
          const started: WorkflowRun = { task: options.taskId, run: api.taskId, first: active.first, inputs: [...active.inputs],
            revision: 1, operations: [api.taskId], playbook: book.id, config: JSON.stringify(settings), phase: "running",
            ...(tagId && { tagId }),
            block: "", stage: 0, notes: [], verification: null, delegates: [],
            ...(reviewBase !== undefined && { reviewCommit: reviewBase }) };
          const result = await api.commit(async tx => {
            const doc = await tx.doc(WorkflowState, api.conversationId), files = await tx.doc(WorkflowFiles, api.conversationId);
            checked(options, ctx);
            if (doc.run?.run === started.run) return detached(doc.run);
            if ((doc.run?.run ?? null) !== (current?.run ?? null) || doc.run?.revision !== current?.revision) throw new Error("Another workflow started; read status.");
            doc.run = started; files.base = base;
            return started;
          }, ctx);
          return success(render(result));
        }
        if (!run) throw new Error("No workflow. Call start with an enabled playbook.");
        const save = (change: (next: WorkflowRun, tx: Tx) => void | Promise<void>) => update(options, run, api, ctx, (next, tx) => {
          bindInputs(next);
          return change(next, tx);
        });
        if (action === "export-eval") {
          const report=await exportEval(options,run,args.artifactDirectory ?? run.contests?.eval?.directory ?? ".",api,ctx);
          return success(render(await save(next=>{next.evalExport=report;})));
        }
        if (action === "resume") {
          if (run.phase !== "blocked") throw new Error("Only a blocked workflow can resume.");
          const dependency = run.dispatchDependency;
          if (dependency && !active.inputs.some(id => !dependency.inputs.includes(id)))
            throw new Error(run.block + "\n待服务恢复后可在新消息中继续。");
          if (run.blockKind === "architect-checkpoint" || (!run.blockKind && run.block.startsWith("架构确认点"))) {
            if (!active.inputs.some(id => !run.inputs.includes(id))) throw new Error("等待用户在新的输入中确认架构。");
            const inputs = (await transcript(api, ctx, active.first)).filter(e => e.kind === "pi.user" || e.kind === "mybuddy.user")
              .flatMap(e => (e.model ?? []).flatMap(m => m.role === "user" ? [textMessage(m.content)] : []));
            if (!inputs.some(text => /^(?:确认|同意|批准|可以实施|继续实施|go ahead|approve(?:d)?|yes)(?:[，,。.!！\s]|$)/i.test(text.trim())))
              throw new Error("架构方案仍需用户明确批准。可以回复“确认”后继续。");
          }
          return success(render(await save(next => { next.phase = "running"; next.block = ""; delete next.blockKind; delete next.dispatchDependency; })));
        }
        if (run.phase !== "running") throw new Error("Workflow is " + run.phase + ". Read status.");
        if (action === "pr-body") {
          if (run.playbook !== "opening-a-pr") throw new Error("PR briefings belong to opening-a-pr.");
          const body = await inspectPrBody(options.cwd, args.artifact ?? run.prBody?.path, Number(settings.playbooks[run.playbook].parameters.bodyLines));
          return success(render(await save(next => { next.prBody = body; })));
        }
        if (action === "decision" || action === "decision-audit") {
          if (!settings.skills["show-me-your-work"]?.enabled) throw new Error("Decision trail is disabled in this workflow.");
          if (action === "decision-audit") return success(await auditPstackDecisions(options, run, api, ctx));
          if (!args.decision) throw new Error("Supply decision fields phase, decision, why, evidence and result.");
          return success(await appendPstackDecision(options, run, args.decision, api, ctx));
        }
        if (action === "block") {
          if (!note?.trim()) throw new Error("Explain which decision or external dependency is needed.");
          return success(render(await save(next => { next.phase = "blocked"; next.block = note.trim(); next.blockKind = "user"; })));
        }
        const stage = playbookFor(run).stages[run.stage];
        const [, nestedSkill, nestedStep] = stage?.id.split("::") ?? [];
        const method = nestedSkill ?? (run.playbook.startsWith("skill:") ? run.playbook.slice(6) : undefined);
        const stepId = nestedStep ?? stage?.id;
        if (action === "invoke") {
          if (stage && run.playbook === "eval" && ["candidates", "judge"].includes(stage.id) && args.skill === "arena")
            throw new Error("This stage already executes Arena through pstack_delegate using the frozen blind assignment. Dispatch its assigned role directly.");
          if (!stage || nestedSkill || !args.skill || args.skill === method || !stage.skillIds.includes(args.skill) || !settings.skills[args.skill]?.enabled)
            throw new Error("Choose an enabled supporting skill listed on the current parent stage.");
          const selected = args.skill;
          if (run.invoked?.some(entry => entry.stage === stage.id && entry.skill === selected))
            throw new Error("This supporting method was already executed in this stage.");
          return success(render(await save(next => { next.invoked = [...next.invoked ?? [], { stage: stage.id, skill: selected }]; })));
        }
        if (action === "advance") {
          if (!stage || stage.id !== args.stage || !note?.trim()) throw new Error("Pass the current stage ID and its concrete outcome.");
          const prBody = run.playbook === "opening-a-pr" && stage.id === "describe"
            ? await inspectPrBody(options.cwd, args.artifact ?? run.prBody?.path, Number(settings.playbooks[run.playbook].parameters.bodyLines)) : undefined;
          if (run.playbook === "opening-a-pr" && ["open", "confirm"].includes(stage.id) && !run.prBody)
            throw new Error("Inspect the actual briefing with pr-body before validating publication.");
          const published = run.playbook === "opening-a-pr" && ["open", "confirm"].includes(stage.id) && run.prBody
            ? await inspectPublishedPr(options.cwd, args.pullRequest ?? run.publishedPr?.url, run.prBody, settings.playbooks[run.playbook].parameters.forge, ctx.abortSignal) : undefined;
          if (isAutopilot(run.playbook) && stage.id === "audit" && (!run.audit || api.now() >= run.audit.nextDue))
            throw new Error("Call pstack_workflow(action=audit) to inspect current owner reports and workspace changes. For an authorized recurring audit, pass the verified scheduleId.");
          const role = stageRole(settings, stage);
          const contest = await prepareContestAdvance(run, settings, options.cwd, stage.id, args);
          let exported: WorkflowRun["evalExport"];
          if (run.playbook === "eval" && stage.id === "audit") {
            const inputs=(await transcript(api,ctx,run.first)).filter(e=>e.kind==="pi.user" || e.kind==="mybuddy.user")
              .flatMap(e=>(e.model ?? []).flatMap(m=>m.role==="user"?[textMessage(m.content)]:[]));
            const directory=args.artifactDirectory ?? run.contests?.eval?.directory ?? (inputs.some(requestedEvalFiles) ? "." : undefined);
            if (directory!==undefined && !run.evalExport) exported=await exportEval(options,run,directory,api,ctx);
            else if (run.evalExport) await checkEvalExport(options.cwd,run.evalExport);
          }
          if (contest && stage.roleId && !role) throw new Error("This comparison requires the Arena method enabled on the workflow settings.");
          const roleReceipt = role && run.delegates.some(item => item.role === role && (item.stageId === stage.id || (!contest && item.stageId?.startsWith(stage.id + "::"))));
          // 普通剧本的单人角色允许主代理直接完成并 advance；强独立流程与多角色并发仍强制回执。
          if (role && !roleReceipt && roleReceiptRequired(settings, run.playbook, role)) {
            if (subagentDisabled) {
              const count = resolvePstackRole(settings, role).count;
              throw new Error(requiresIndependentSubagents(run.playbook)
                ? "This stage needs a completed pstack_delegate receipt for " + role + " (subagents are disabled for this session; enable them to dispatch)."
                : `This stage needs ${count} independent subagents for ${role}, but subagents are disabled for this session. Enable subagents or set roles["${role}"].count to 1.`);
            }
            throw new Error("This stage needs a completed pstack_delegate receipt for " + role);
          }
          if (run.playbook === "authoring-a-skill" && stage.id === "assess") {
            const history = await transcript(api, ctx, run.first);
            if (!history.some(e => e.kind === "pi.tool-result" && e.byTaskId !== undefined && e.model?.some(m =>
              m.role === "toolResult" && m.toolName === "skill_authoring_assess" && !m.isError)))
              throw new Error("Call skill_authoring_assess and follow the returned create, reuse, improve-existing, or no-skill decision before advancing.");
          }
          if (run.playbook === "worktree-cleanup" && stage.id === "inventory") {
            const entries = await transcript(api, ctx, run.first);
            if (!entries.some(e => e.byTaskId !== undefined && e.kind === "pi.tool-result" && e.model?.some(m => m.role === "toolResult" && m.toolName === "pstack_worktrees" && !m.isError)))
              throw new Error("Run the read-only pstack_worktrees inventory before advancing.");
          }
          if ((run.playbook === "babysit" || run.playbook === "shipping") && stage.id === "watch"
            && !(run.watch?.stage === run.stage && run.watch.allowed))
            throw new Error("Check the current PR or queue with pstack_watch_pr before advancing.");
          if (method === "tdd" && stepId === "red" && !run.red)
            throw new Error("Record a failing behavioral check with verify, then state why its failure is expected.");
          if (method === "tdd" && stepId === "green") {
            const green = latestCheck(run);
            if (!run.red || !green?.passed || run.red.command !== green.command || run.red.fingerprint === green.fingerprint)
              throw new Error("Rerun the original failed command against the changed workspace and obtain exit code zero.");
            const baseline = (await api.snapshot(WorkflowFiles, api.conversationId, ctx))?.base;
            if (!baseline) throw new Error("Missing workspace baseline.");
            const current = await measureWorkspace(baseline, settings.thermos.fileLines, ctx.abortSignal, await authoredFiles(api,ctx,run));
            if (!passedCurrentCheck(green, current, await verificationCheckout(baseline, ctx.abortSignal)))
              throw new Error("The successful check covers a different workspace version. Inspect the current workspace and verify a stable snapshot.");
          }
          const checkpoint = !readOnlyCodingTag(run.tagId) && settings.skills.architect?.enabled && settings.skills.architect.parameters.checkpoint === true
            && (method === "architect" ? stepId === "synthesize" : stage.skillIds.includes("architect") && stage.id === "design"
              && !run.invoked?.some(entry => entry.stage === stage.id && entry.skill === "architect"));
          return success(render(await save(async (next, tx) => {
            if (contest) next.contests = { ...next.contests, [contestStep(run.playbook, stage.id)!.key]: contest };
            if (exported) next.evalExport=exported;
            next.notes.push(note.trim()); next.stage++;
            if (prBody) next.prBody = prBody;
            if (published) {
              next.publishedPr = published;
              await recordPstackGoalEvidence(tx, api, { kind: "delivery", url: published.url, branch: published.headRef,
                sha: published.head, digest: published.body });
            }
            if (checkpoint) { next.phase = "blocked"; next.block = "架构确认点。请确认以下方案后再实施。\n" + note.trim(); next.blockKind = "architect-checkpoint"; }
          })));
        }
        const base = (await api.snapshot(WorkflowFiles, api.conversationId, ctx))?.base;
        if (!base) throw new Error("Missing workspace baseline.");
        const scoped = await authoredFiles(api,ctx,run);
        const delta = await measureWorkspace(base, settings.thermos.fileLines, ctx.abortSignal,scoped);
        if (action === "audit") {
          const timing = settings.playbooks[run.playbook]?.parameters;
          const receipt = await inspectOwnerAudit(api, ctx, run, delta, Number(timing?.auditMinutes), Number(timing?.firstReportMinutes), args.scheduleId);
          return success(render(await save(next => { next.audit = receipt; })));
        }
        if (action === "verify") {
          const command = args.command?.trim() ?? "";
          const shell = args.shell;
          const memoKey = "pstack-verification-input";
          const prior = await api.memo<{ command: string; shell: string; measurement: boolean; workspace: ReturnType<typeof checkWorkspaceStamp> }>(memoKey, ctx);
          const measurement = prior?.measurement ?? await isPstackObservation(run.playbook, command, options.cwd);
          if (!shell || (!prior && !measurement && !isPstackCheck(command, settings.skills["poteto-mode"]?.parameters.verificationCommands)))
            throw new Error("Run one check from the current task directory, e.g. node --test check.cjs. Omit cd and shell chains. "
              + "Additional project commands can be saved in ~/.mybuddy/pstack.json at skills[\"poteto-mode\"].parameters.verificationCommands, one complete trusted command per line; a configured command also admits appended arguments.");
          checked(options, ctx);
          // A restarted parent can recover the original shell result, so keep its original workspace observation.
          const intent = prior ?? await api.memo(memoKey, {
            command, shell, measurement, workspace: checkWorkspaceStamp(delta, await verificationCheckout(base, ctx.abortSignal)),
          }, ctx);
          if (intent.command !== command || intent.shell !== shell) throw new Error("The verification command differs from the durable tool call.");
          const result = await api.executeTool(shell, { command }, ctx, { key: "pstack-verification", progress: true });
          const after = await measureWorkspace(base, settings.thermos.fileLines, ctx.abortSignal,await authoredFiles(api,ctx,run));
          const receipt = pstackCheckReceipt({
            taskId: options.taskId, conversationId: Number(api.conversationId), workflowRun: run.run, operationTaskId: Number(api.taskId),
            shell, command, measurement: intent.measurement, before: intent.workspace,
            after: checkWorkspaceStamp(after, await verificationCheckout(base, ctx.abortSignal)), result,
          });
          const { passed, exitCode, fingerprint, checkIdentity, outcome, unchanged, toolTaskId, ...extra } = receipt;
          await save(async (next, tx) => {
            await recordPstackGoalEvidence(tx, api, { kind: "check", command, passed, exitCode, fingerprint, outcome, checkIdentity });
            next.checkReceipts ??= [];
            next.checkReceipts.push(receipt);
            next.verification = { command, passed, exitCode, toolTaskId, fingerprint, checkIdentity, outcome,
              ...("error" in extra && { error: extra.error }), ...("changedPaths" in extra && { changedPaths: extra.changedPaths }) };
            if (method === "tdd" && stepId === "red" && unchanged && !receipt.emptySuite && exitCode !== null && exitCode > 0 && exitCode < 126 &&
              (outcome === "assertion_failed" || outcome === "command_failed"))
              next.red = { command, toolTaskId, fingerprint, exitCode };
          });
          return checkReply(receipt);
        }
        const history = await transcript(api, ctx, run.first);
        const scope = reviewScope(base, run.reviewCommit);
        const reviewedDelta = scope === base ? delta : await measureWorkspace(scope, settings.thermos.fileLines, ctx.abortSignal,scoped);
        const checkoutSha = await verificationCheckout(base, ctx.abortSignal);
        if (action === "review") return success({ deprecated: true, hint: "review 是只读差异诊断（历史只读标签仍可使用）；它不会发起 Thermos 评审，优先使用 status 或 complete。", reviewBase: run.reviewCommit ?? "task start",
          ...(tagId === "code-review" && await reviewBaseline(scope, reviewedDelta.paths, ctx.abortSignal, scoped)),
          authoredSkills:scoped.map(f=>({file:f.path,sha256:f.current.digest})), ...reviewedDelta });
        const snapshotDone = run.watch?.allowed && ["STATUS", "ORIGIN_STATUS"].includes(run.watch.verdict) && !delta.paths.length &&
          (run.watch.mergedSnapshot || (run.playbook === "babysit" && settings.playbooks.babysit.parameters.mode === "check"));
        if (stage && !snapshotDone) throw new Error("Complete the current stage: " + stage.id);
        if (run.evalExport) await checkEvalExport(options.cwd,run.evalExport);
        if (run.playbook === "opening-a-pr") {
          const current = await inspectPrBody(base.cwd, run.prBody?.path, Number(settings.playbooks[run.playbook].parameters.bodyLines));
          if (current.digest !== run.prBody?.digest) throw new Error("The PR body changed after its review. Call pr-body(artifact) to inspect its current content before claiming publication.");
          await inspectPublishedPr(base.cwd, args.pullRequest ?? run.publishedPr?.url, current, settings.playbooks[run.playbook].parameters.forge, ctx.abortSignal);
        }
        if ((run.playbook === "investigation" || readOnlyCodingTag(run.tagId)) && delta.paths.length)
          throw new Error("The read-only investigation changed the workspace: " + delta.paths.join(", ") + ". Reconcile the changes before claiming completion.");
        if (run.playbook === "orchestrate") {
          const missing = await orchestrationProgress(api, ctx, run);
          if (missing) throw new Error(missing);
        }
        if (!delta.coverageComplete || !reviewedDelta.coverageComplete) {
          const problems = [...new Set([...delta.unknown, ...reviewedDelta.unknown])].slice(0, 3);
          const overLimit = problems.includes("file count exceeds inspection limit");
          throw new Error(["当前工作区的文件指纹检查未完成。", "",
            overLimit ? "文件数量超过检查上限。请在本次改动所属的具体项目目录重新验证。" : "请处理下列无法检查的路径，再重新验证。",
            ...problems.filter(problem => problem !== "file count exceeds inspection limit").map(problem => "- " + problem), "",
            "用户可以单独接受已验证的交付物；流程仍须取得完整指纹才能标记完成。"].join("\n"));
        }
        let planReceipt: WorkflowRun["plan"];
        if (run.playbook === "multi-phase-plan") {
          const planPath = settings.playbooks["multi-phase-plan"].parameters.planPath;
          const plan = await readPlanFile(base.cwd, args.artifact, typeof planPath === "string" ? planPath : undefined);
          const issues = validatePstackPlan(plan.text, settings);
          if (issues.length) throw new Error("Plan validation failed:\n" + issues.join("\n"));
          planReceipt = { path: plan.path, digest: plan.digest };
        }
        let auditedTrail = "";
        if (run.playbook === "skill:show-me-your-work" || await hasPstackDecisions(run, api, ctx)) {
          const audit = await auditPstackDecisions(options, run, api, ctx);
          if (!audit.rows.length || run.attention?.digest !== decisionDigest(audit.rows))
            throw new Error("Decision trail needs logged rows and fresh cross-model pstack_delegate(purpose=decisions,role=judgment) evidence.");
          auditedTrail = relative(base.cwd, resolve(base.cwd, audit.path)).split(sep).join("/");
        }
        const authored = scoped.filter(f=>f.current.digest!==f.before.digest);
        if (authored.length) {
          const { SkillAuthoringService } = await import("../../skills/SkillAuthoringService");
          const validator = new SkillAuthoringService();
          for (const f of authored) {
            const check=validator.validateSkillPackage(dirname(f.path));
            if (!check.valid) throw new Error("Installed skill validation failed for " + f.path + ": " + check.errors.join(", "));
          }
        }
        const verification = latestCheck(run);
        const verifiedCurrentWorkspace = passedCurrentCheck(verification, delta, checkoutSha);
        if (run.tagId === "add-tests" || delta.paths.some(path => path !== planReceipt?.path && path !== auditedTrail && !authored.some(f=>f.path===path)) || delta.unknown.length) {
          if (verification?.outcome === "workspace_changed" && verification.fingerprint === delta.fingerprint && verification.error)
            throw new Error(verification.error);
          if (!verifiedCurrentWorkspace)
            throw new Error("Current workspace needs a successful verification. Call verify with the project's focused check.");
        } else if (!planReceipt && !auditedTrail && !authored.length && !observation(history) && !verifiedCurrentWorkspace && !run.delegates.length && !run.watch?.allowed) {
          if (verification?.passed) throw new Error("The successful check covered a different workspace version. Verify a stable current snapshot before completing.");
          throw new Error("No successful workspace observation, verification or worker receipt in this workflow.");
        }
        if ((await measureWorkspace(base, settings.thermos.fileLines, ctx.abortSignal,await authoredFiles(api,ctx,run))).fingerprint !== delta.fingerprint ||
          checkoutSha !== await verificationCheckout(base, ctx.abortSignal))
          throw new Error("Workspace changed while evaluating the completion gate; inspect the latest version.");
        return success(render(await save(async (next, tx) => { next.phase = "complete";
          if (planReceipt) {
            next.plan = planReceipt;
            await recordPstackGoalEvidence(tx, api, { kind: "delivery", path: planReceipt.path, digest: planReceipt.digest });
          }
          if (stage && snapshotDone) { next.notes.push("PR snapshot: " + next.watch!.repository + " #" + next.watch!.prs.join(", #") + " at " + next.watch!.observedAt); next.stage = playbookFor(next).stages.length; }
        })));
      } catch (error) { ctx.abortSignal?.throwIfAborted(); return failure(error); }
    },
  });

  return { tools: [workflow, createPstackDelegate(options), createPstackDecisionAppend(options), createPstackWatchTool(options), createEvalSave(options),
    ...createPstackOrchestrationTools(options)], ...createPstackWorkflowHooks(options) };
}
