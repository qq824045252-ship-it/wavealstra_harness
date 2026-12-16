import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { defineTool, GenerationTask, type TaskId } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { DurableBotRuntime, type DurableBotOptions } from "../src/main/agent/durable/DurableBotRuntime";
import { readGoalNativeEvidence } from "../src/main/agent/durable/DurableGoalNativeEvidence";
import { readGoalObservations } from "../src/main/agent/durable/DurableGoalCompletion";
import { withDurableExecution } from "../src/main/agent/durable/DurableExecutionContext";
import { normalizePstackSettings } from "../src/shared/pstack";
import { createPstackWorkflow, isPstackCheck } from "../src/main/agent/pstack/PstackWorkflow";
import { isPstackObservation } from "../src/main/agent/pstack/PstackObservationCommand";
import { evalStartConfigurationIssue, liveRuntimeSettings, requiresIndependentSubagents, view, WorkflowState, type WorkflowRun } from "../src/main/agent/pstack/PstackState";
import { formatPstackBlock, formatStoredPstackReply } from "../src/main/agent/pstack/PstackBlockReport";

const rawBlock = String.raw`目录 C:\new\repo。\n已完成：验证通过。\n解除条件：\n1) 选择仓库。\n2) 再次验证。`;
const formattedBlock = formatPstackBlock(rawBlock);
assert.match(formattedBlock, /^## 工作流暂停\n/);
assert.ok(formattedBlock.includes("### 已完成\n\n验证通过。"));
assert.ok(formattedBlock.includes("1) 选择仓库。\n2) 再次验证。"));
assert.ok(formattedBlock.includes(String.raw`C:\new\repo`));
assert.equal(formatStoredPstackReply("pstack 工作流尚待继续。当前阻碍：" + rawBlock), formattedBlock);
assert.equal(formatStoredPstackReply(rawBlock), rawBlock);
const codeSample = ["```js", String.raw`const s = "。\n已完成：";`, "```"].join("\n");
assert.ok(formatPstackBlock(codeSample).includes(codeSample));
import { testInFlightOwners } from "./pstack-owner-monitor-fixture";
import { baselineWorkspace, branchReviewBase, measureWorkspace, missingFile, readPlanFile, reviewBaseline, reviewCommit, reviewScope, skillFileState } from "../src/main/agent/pstack/PstackWorkspace";
import { dispatchFailureMessage } from "../src/main/agent/pstack/PstackDelegate";
import { preparePstackDispatch } from "../src/main/agent/PstackDispatch";
import { currentVerificationEvidence, verificationOutcome } from "../src/main/agent/pstack/PstackVerificationEvidence";
import { createDurableProjectVerification, PROJECT_VERIFY_TOOL, readCurrentProjectVerification } from "../src/main/agent/durable/DurableProjectVerification";
import { createDurableToolPolicy } from "../src/main/agent/durable/DurableToolPolicy";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { ExecutionAttemptRepository } from "../src/main/agent/ExecutionAttemptRepository";
import { ExecutionFailureRepository } from "../src/main/agent/ExecutionFailureRepository";
import { ConversationInteractionRepository } from "../src/main/agent/ConversationInteractionRepository";
import { ConversationInteractionService } from "../src/main/agent/ConversationInteractionService";
import { TaskFileAccessPolicy } from "../src/main/security/TaskFileAccessPolicy";

const exec = promisify(execFile), root = await mkdtemp(join(tmpdir(), "mybuddy-pstack-"));
const model: Model<"openai-completions"> = { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://fixture.invalid",
  reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
type Call = { name: string; id?: string; arguments: Record<string, string | string[] | boolean | Record<string, string>> };
const work = (action: string, fields: Record<string, string | boolean> = {}): Call => ({ name: "pstack_workflow", arguments: { action, ...fields } });
const queue: Call[] = [];
let serial = 0, replies = 0, enabled = true;
const models = { getModel: () => model, getAuth: async () => undefined, streamSimple() {
  const stream = createAssistantMessageEventStream(), call = queue.shift();
  const base: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(), content: [],
    stopReason: call ? "toolUse" : "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  base.content = call ? [{ type: "toolCall", id: "fixture-" + (++serial), ...call }] : [{ type: "text", text: "Fixture yielded." }];
  if (!call) replies++;
  queueMicrotask(() => { stream.push({ type: "done", reason: call ? "toolUse" : "stop", message: base }); stream.end(); });
  return stream;
} } as unknown as DurableBotOptions["models"];

async function testProjectVerification() {
  const cwd = join(root, "project-verification");
  await mkdir(cwd);
  const git = (...args: string[]) => exec("git", ["-C", cwd, ...args], { windowsHide: true });
  const commit = () => git("-c", "user.name=fixture", "-c", "user.email=fixture@invalid", "commit", "-qm", "fixture");
  const taskId = "project-verification";
  const countPath = join(root, `${taskId}-calls`);
  const appendCount = `require('node:fs').appendFileSync(${JSON.stringify(countPath)}, 'once\\n');`;
  const test = "test:project";
  await git("init", "-q", "-b", "main");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "fixture", scripts: {
    [test]: "node check.cjs", "test:masked": "node masked.cjs", "test:changes": "node changes.cjs",
  } }));
  await writeFile(join(cwd, "check.cjs"), `${appendCount}\nrequire('node:assert/strict').equal(require('node:fs').readFileSync('input.txt', 'utf8').trim(), 'ok');`);
  await writeFile(join(cwd, "masked.cjs"), `console.log('# tests 1\\n# fail 1');`);
  await writeFile(join(cwd, "changes.cjs"), `require('node:fs').writeFileSync('input.txt', 'changed');`);
  await writeFile(join(cwd, "input.txt"), "ok\n");
  await git("add", "."); await commit();
  const db = new AppDatabase(join(root, `${taskId}-app.db`));
  db.upsertTask({ id: taskId, title: "Project check", updatedAt: Date.now() });
  const policy = createDurableToolPolicy({ taskId, taskRoot: cwd, getPermissionMode: () => "auto",
    attempts: new ExecutionAttemptRepository(db.connection), failures: new ExecutionFailureRepository(db.connection),
    interactions: new ConversationInteractionService(new ConversationInteractionRepository(db.connection), () => {}),
    getPolicy: () => new TaskFileAccessPolicy({ taskId, taskRoot: cwd }) });
  const observe = defineTool({ name: "fixture_project_proof", description: "Read current proof", replay: "safe",
    parameters: Type.Object({}), async execute(_args, api, context) {
      const proof = await readCurrentProjectVerification(api, context, cwd, [test]);
      return { output: [{ type: "text", text: JSON.stringify(proof) }] };
    } });
  const open = () => DurableBotRuntime.open({ directory: join(root, `${taskId}-store`), cwd, models, model: { provider: model.provider, modelId: model.id },
    toolMode: "native", instructions: () => "Fixture", tools: [createDurableProjectVerification({ taskId, cwd }), observe],
    toolHooks: policy.hooks, onSnapshot: () => {} });
  let runtime = await open();
  let run = 0;
  async function invoke(script?: string, args?: string[]) {
    const name = script ? PROJECT_VERIFY_TOOL : observe.name;
    queue.push({ name, arguments: script ? { script, ...(args && { args }) } : {} });
    assert.equal((await (await runtime.submit("Check project", `check-${++run}`)).wait(ctx)).status, "done");
    const entries = await runtime.harness.commit(tx => tx.scanEntries({ conversationId: runtime.conversation.id, order: "ascending" }, 250), ctx);
    const latest = entries.items.flatMap(e => e.model ?? []).filter(m => m.role === "toolResult" && m.toolName === name).at(-1);
    assert(latest?.role === "toolResult" && latest.content[0]?.type === "text");
    return JSON.parse(latest.content[0].text);
  }
  try {
    const first = await invoke(test);
    assert.equal(first.outcome, "passed", JSON.stringify(first));
    assert.equal(first.reused, false);
    const again = await invoke(test);
    assert.equal(again.reused, true);
    assert.equal(again.toolTaskId, first.toolTaskId);
    assert.deepEqual((await invoke()).verified, [test]);
    await runtime.close();
    runtime = await open();
    assert.equal((await invoke(test)).reused, true);
    assert.equal((await invoke(test, ["--fixture=extra"])).reused, false);
    assert.equal(await readFile(countPath, "utf8"), "once\nonce\n");
    await writeFile(join(cwd, "input.txt"), "failure\n");
    assert.deepEqual((await invoke()).verified, []);
    assert.equal((await invoke(test)).outcome, "command_failed");
    assert.equal((await invoke(test)).outcome, "command_failed");
    assert.equal((await invoke("test:masked")).outcome, "assertion_failed");
    assert.equal((await invoke("test:changes")).outcome, "workspace_changed");
    await writeFile(join(cwd, "input.txt"), "ok\n");
    assert.equal((await invoke(test)).reused, true);
    await writeFile(join(cwd, "input.txt"), "ok \n");
    assert.equal((await invoke(test)).reused, false);
    await git("add", "."); await commit();
    assert.deepEqual((await invoke()).verified, []);
    assert.equal((await invoke(test)).reused, false);
    const settled = await invoke();
    assert.equal(settled.head, (await git("rev-parse", "HEAD")).stdout.trim());
    assert.equal(settled.clean, true);
    assert.deepEqual(settled.verified, [test]);
    assert.equal(await readFile(countPath, "utf8"), "once\n".repeat(6));
    console.log("PASS project verification reuses only current durable native proof and rejects failing, masked and changing checks");
  } finally { await runtime.close(); db.close(); }
}

try {
  await testProjectVerification();
  const repo = join(root, "repo"), cwd = join(root, "plain");
  await mkdir(repo); await mkdir(cwd);
  await writeFile(join(root, "plan.md"), "the configured plan");
  assert.equal((await readPlanFile(root, undefined, "plan.md")).text, "the configured plan");
  await assert.rejects(readPlanFile(root, "another.md", "plan.md"), /saved planPath/);
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args], { windowsHide: true });
  await git("init", "-q", "-b", "main");
  await writeFile(join(repo, "tracked.ts"), "a\nb\n");
  await writeFile(join(repo, "clean.ts"), "one\ntwo\n");
  await git("add", "."); await git("-c", "user.name=fixture", "-c", "user.email=fixture@invalid", "commit", "-qm", "fixture");
  const liveBatch = join(root, "live-batch"), nativeDir = join(liveBatch, "native"), originalDir = join(liveBatch, "original");
  await mkdir(nativeDir, { recursive: true }); await mkdir(originalDir);
  const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));
  const liveMeta = { route: "bug-fix", cwd: repo, root, sourceHash: "source", request: "current request", modelId: "fixture/current", start: "2026-01-01T00:00:00Z" };
  const nativeMeta = { ...liveMeta, arm: "native", attemptId: "native-new" };
  const record = { conversation: 1, entry: 1, role: "assistant", stop: "stop", calls: [] };
  const terminal = { end: "2026-01-01T00:00:05Z", records: [record] };
  const originalMeta = { ...liveMeta, arm: "original" };
  const nativeEvidence = { ...nativeMeta, ...terminal, workflow: { phase: "complete" } };
  await writeJson(join(liveBatch, "original-catalog.json"), [{ playbook: liveMeta.route, sha256: liveMeta.sourceHash }]);
  await writeJson(join(nativeDir, "run.json"), nativeMeta);
  await writeJson(join(originalDir, "run.json"), originalMeta);
  await writeJson(join(originalDir, "evidence.json"), { ...originalMeta, ...terminal });
  const liveReport = () => exec(process.execPath, ["scripts/pstack-live-pairs.mjs", liveBatch]);
  for (const stale of [{ request: "old request", modelId: "fixture/old" }, { attemptId: "native-old" }, { end: "2025-12-31T23:59:59Z" }]) {
    await writeJson(join(nativeDir, "evidence.json"), { ...nativeEvidence, ...stale });
    assert.match((await liveReport()).stdout, /no settled same-input pair/);
    const pairs = JSON.parse(await readFile(join(liveBatch, "paired-inputs.json"), "utf8"));
    assert.equal(pairs[0].attempts.find((attempt: { arm: string }) => attempt.arm === "native").status, "evidence-mismatch");
    const observed = await exec(process.execPath, ["scripts/pstack-live-observe.mjs", liveBatch]);
    assert.match(observed.stdout, /native bug-fix evidence-mismatch/);
  }
  await writeFile(join(nativeDir, "evidence.json"), "{\"incomplete\":");
  assert.match((await liveReport()).stdout, /no settled same-input pair/);
  await writeJson(join(liveBatch, "observations.json"), [{ status: "complete", directory: nativeDir }]);
  await exec(process.execPath, ["scripts/pstack-live-artifacts.mjs", liveBatch]);
  const staleArtifacts = JSON.parse(await readFile(join(liveBatch, "artifact-checks.json"), "utf8"));
  assert.equal(staleArtifacts[0].status, "evidence-mismatch");
  await writeJson(join(nativeDir, "evidence.json"), nativeEvidence);
  assert.match((await liveReport()).stdout, /native ↔ original/);
  console.log("PASS Pstack live reports reject evidence for another request, model or attempt and accept a matching pair");
  const divergence = await baselineWorkspace(repo);
  const tree = (await git("rev-parse","HEAD^{tree}")).stdout.trim();
  const fixtureCommit = async (name: string) => (await git("-c","user.name=fixture","-c","user.email=fixture@invalid",
    "commit-tree", tree, "-p", divergence.head, "-m", name)).stdout.trim();
  await git("update-ref","refs/heads/review-base",await fixtureCommit("base moved"));
  const topic = {...divergence,head:await fixtureCommit("topic changed")};
  assert.equal(await branchReviewBase(topic,"review-base"), divergence.head);
  assert.equal(await branchReviewBase(topic,""), divergence.head);
  await assert.rejects(branchReviewBase(topic,"missing-review-ref"));
  await writeFile(join(repo, "tracked.ts"), "prior change\nb\n");
  await writeFile(join(repo, "prior.ts"), "unrelated\n");
  const baseline = await baselineWorkspace(repo);
  assert.deepEqual((await measureWorkspace(baseline, 3)).paths, []);
  const priorReview = reviewScope(baseline, await reviewCommit(baseline, "HEAD"));
  const longRepo = join(root,"long-file");
  await mkdir(longRepo);
  const lines = Array.from({length:1250},(_,i) => "line-" + i);
  await writeFile(join(longRepo,"module.txt"),lines.join("\n"));
  const longBase = await baselineWorkspace(longRepo);
  lines[0] = "updated-first"; lines[1249] = "updated-last";
  await writeFile(join(longRepo,"module.txt"),lines.join("\n"));
  const farEdits = await measureWorkspace(longBase,1000);
  assert.equal(farEdits.changedLines,4, "Two distant replacements should count as two additions and two deletions.");
  assert.equal(farEdits.coverageComplete,true);
  const existing = await measureWorkspace(priorReview, 3);
  assert.deepEqual(existing.paths, ["prior.ts", "tracked.ts"], "existing work selected for review is separate from task-authored changes");
  assert.match((await reviewBaseline(priorReview, existing.paths)).originals["tracked.ts"], /Before:\na\nAfter:\nprior change/);
  await writeFile(join(repo, "tracked.ts"), "new change\nb\n");
  await writeFile(join(repo, "clean.ts"), "one\ntwo\nif (x) use();\n");
  await writeFile(join(repo, "added.ts"), "added\n");
  const delta = await measureWorkspace(baseline, 2);
  assert.deepEqual(delta.paths, ["added.ts", "clean.ts", "tracked.ts"]);
  assert.deepEqual(delta.unknown, []);
  assert.equal(delta.changedLines, 4); assert.equal(delta.largestCrossing, 3); assert.equal(delta.addedBranches, 1);
  assert.match((await reviewBaseline(baseline, delta.paths)).originals["tracked.ts"], /prior change/);
  const signals = join(root, "signals");
  await mkdir(signals);
  await writeFile(join(signals, "photo.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 40]));
  const signalBase = await baselineWorkspace(signals);
  await writeFile(join(signals, "photo.png"), Buffer.alloc(526_000, 0));
  const imageDelta = await measureWorkspace(signalBase, 10);
  assert.deepEqual(imageDelta.paths, ["photo.png"]); assert.deepEqual(imageDelta.unknown, []); assert.equal(imageDelta.changedLines, 0);
  await writeFile(join(signals, "large.txt"), "a".repeat(526_000));
  assert((await measureWorkspace(signalBase, 10)).unknown.some(row => row.startsWith("large.txt")));
  await writeFile(join(signals, "rules.ts"), "function first(a) { if (a) return 1; }\nfunction second(b) { if (b) return 2; }\nfunction third(c) { if (c) return 3; }\n");
  assert.equal((await measureWorkspace(signalBase, 10)).addedBranches, 3);
  const externalRoot = join(root,"installed"), packageId="group-roles", skillDir=join(externalRoot,packageId);
  await mkdir(skillDir,{recursive:true});
  const file=join(skillDir,"SKILL.md"), project=await baselineWorkspace(cwd);
  await writeFile(file,"rule\n".repeat(200));
  const firstSkill=await skillFileState(externalRoot,packageId,true);
  assert.equal((await measureWorkspace(project,200,undefined,[{path:file,before:missingFile,current:firstSkill}])).changedLines,200);
  await writeFile(file,"rule\n".repeat(201));
  const nextSkill=await skillFileState(externalRoot,packageId,true);
  const created=await measureWorkspace(project,200,undefined,[{path:file,before:missingFile,current:nextSkill}]);
  const improved=await measureWorkspace(project,200,undefined,[{path:file,before:firstSkill,current:nextSkill}]);
  assert.deepEqual(created.paths,[file]);assert.equal(created.changedLines,201); assert.equal(improved.changedLines,1);assert.equal(improved.largestCrossing,201);
  assert.deepEqual((await measureWorkspace(project,200)).paths,[]);
  console.log("PASS explicit and negated bilingual intent, structured review findings, exact criteria, SHA-verified binary and scattered branch thresholds");
  for (const fake of ["echo passed", "exit 0", "pnpm test || true", "pnpm test --help", "node --test --test-name-pattern=never; true"])
    assert.equal(isPstackCheck(fake), false, fake);
  assert.equal(isPstackCheck("check-factory sample", "check-factory sample"), true);
  assert.equal(isPstackCheck("node check.cjs"), true);
  assert.equal(isPstackCheck("node scripts/verify-pixels.cjs"), true);
  await writeFile(join(cwd, "compare.cjs"), "console.log('A: 1, B: 2')");
  assert.equal(await isPstackObservation("prototype", "node compare.cjs", cwd), true);
  assert.equal(await isPstackObservation("feature", "node compare.cjs", cwd), false);
  for (const cmd of ["node ../compare.cjs", "node compare.cjs && echo ok", "node compare.cjs --help", "node missing.cjs"])
    assert.equal(await isPstackObservation("trace-forensics", cmd, cwd), false, cmd);
  assert.equal(isPstackCheck("node -e \"console.log('test')\""), false);
  for (const command of [
    "LIBCLANG_PATH=/opt/clang cargo test",
    "BINDGEN_EXTRA_CLANG_ARGS=\"-isystem /a\" cargo test",
    "TOOLCHAIN='stable x' pnpm test",
    "FOO=1 BAR=2 node check.cjs",
    "make test", "just check", "uv run pytest", "uv run python -m pytest", "zig build test",
    "bazel test //...", "bazelisk test //...", "cargo nextest run", "deno test",
    "pnpm exec vitest run", "yarn exec jest", "pnpm exec tsc --noEmit", "pnpm exec eslint src",
  ]) assert.equal(isPstackCheck(command), true, command);
  for (const command of ["nsh test", "nsh test --filter foo", "scripts/check.sh --full --verbose"])
    assert.equal(isPstackCheck(command, "nsh test\nscripts/check.sh --full"), true, command);
  for (const [command, custom] of [
    ["FOO=$(id) cargo test", ""], ["FOO=`id` cargo test", ""],
    ["FOO='a;b' cargo test", ""], ["FOO=\"a;b\" cargo test", ""], ["FOO=1 echo ok", ""],
    ["nsh test && echo ok", "nsh test"], ["nsh test --help", "nsh test"],
    ["nsh test --collect-only", "nsh test"], ["nsh test --version", "nsh test"],
    ["LIBCLANG_PATH=a cargo test --dry-run", ""], ["nsh testing", "nsh test"],
    ["make test --help", ""], ["pnpm exec vitest --dry-run", ""],
  ] as const) assert.equal(isPstackCheck(command, custom), false, command);
  console.log("PASS env-prefixed and standard build/test commands, safe custom prefix matching and command-substitution rejection matrix");

  const frozenSettings = normalizePstackSettings({
    roles: { "how-explorer": { model: "fixture/old", count: 1, effort: "default", isolation: "shared" } },
    playbooks: { eval: { parameters: { rubricCount: 3 } } },
    skills: {
      "setup-pstack": { parameters: { budget: "small", excludeModels: "fixture/old" } },
      "poteto-mode": { parameters: { verificationCommands: "nsh old", githubBinding: "on-demand" } },
      "show-me-your-work": { parameters: { logPath: "old.tsv" } },
    },
    thermos: { fileLines: 777 },
  });
  const latestSettings = normalizePstackSettings({
    roles: { "how-explorer": { model: "fixture/live", count: 1, effort: "high", isolation: "shared" } },
    playbooks: { eval: { parameters: { rubricCount: 6 } } },
    skills: {
      "setup-pstack": { parameters: { budget: "large", excludeModels: "fixture/new" } },
      "poteto-mode": { parameters: { verificationCommands: "nsh test", githubBinding: "required" } },
      "show-me-your-work": { parameters: { logPath: "new.tsv" } },
      tdd: { enabled: false },
    },
    thermos: { fileLines: 12 },
  });
  const runtimeSettings = liveRuntimeSettings({ config: JSON.stringify(frozenSettings) }, latestSettings);
  assert.deepEqual(runtimeSettings.roles["how-explorer"], { model: "fixture/live", count: 1, effort: "high", isolation: "shared" });
  assert.equal(runtimeSettings.skills["setup-pstack"].parameters.budget, "large");
  assert.equal(runtimeSettings.skills["setup-pstack"].parameters.excludeModels, "fixture/new");
  assert.equal(runtimeSettings.skills["poteto-mode"].parameters.verificationCommands, "nsh test");
  assert.equal(runtimeSettings.skills["poteto-mode"].parameters.githubBinding, "required");
  assert.equal(runtimeSettings.playbooks.eval.parameters.rubricCount, 3, "evaluation protocol stays frozen");
  assert.equal(runtimeSettings.skills.tdd.enabled, true, "skill enablement stays frozen");
  assert.equal(runtimeSettings.skills["show-me-your-work"].parameters.logPath, "old.tsv", "other skill parameters stay frozen");
  assert.equal(runtimeSettings.thermos.fileLines, 777, "thermos settings stay frozen");
  const viewRun = { task: "fixture", run: 1, first: 1 as WorkflowRun["first"], inputs: [1], revision: 1, playbook: "bug-fix",
    config: JSON.stringify(frozenSettings), phase: "running", stage: 1, block: "", notes: [], operations: [], verification: null,
    delegates: [] } as WorkflowRun;
  const liveView = view(viewRun, runtimeSettings, { subagentDisabled: true });
  assert.equal(liveView.current?.role?.model, "fixture/live");
  assert.equal(liveView.current?.roleReceipt, "optional");
  assert.equal(liveView.current?.roleSkippedReason, "subagent_disabled");
  const requiredView = view({ ...viewRun, playbook: "eval", stage: 3 }, runtimeSettings);
  assert.equal(requiredView.current?.roleReceipt, "required");
  runtimeSettings.roles["how-explorer"].model = "fixture/mutated";
  runtimeSettings.thermos.criteria.types = false;
  assert.equal(latestSettings.roles["how-explorer"].model, "fixture/live");
  assert.equal(frozenSettings.thermos.fileLines, 777);
  assert.equal(evalStartConfigurationIssue(normalizePstackSettings({ roles: { "arena-runners": { model: "fixture/one", count: 1 } } }))?.includes("roles[\"arena-runners\"].count"), true);
  assert.equal(evalStartConfigurationIssue(normalizePstackSettings({ roles: { "arena-runners": { model: "default", count: 2 } } }))?.includes("diverse"), true);
  assert.equal(evalStartConfigurationIssue(normalizePstackSettings({ roles: { "arena-runners": { model: "diverse", count: 2 } } })), undefined);
  assert.equal(evalStartConfigurationIssue(normalizePstackSettings({ roles: { "arena-runners": { model: "my-models", count: 2 } } })), undefined);
  for (const route of ["eval", "skill:arena", "skill:interrogate", "skill:show-me-your-work", "autopilot-full", "autopilot-stack", "shipping", "orchestrate"])
    assert.equal(requiresIndependentSubagents(route), true, route);
  for (const route of ["feature", "bug-fix", "skill:tdd", "skill:how", "skill:no-comments"])
    assert.equal(requiresIndependentSubagents(route), false, route);
  assert.match(dispatchFailureMessage({ details: { results: [{ subagentId: "s1", agent: "pstack-feature", status: "error", exitCode: 1,
    errorMessage: 'Subagent model role "fast" is configured with no candidate models' }] } }),
    /Subagent dispatch failed: pstack-feature: Subagent model role "fast" is configured with no candidate models/);
  assert.match(dispatchFailureMessage({ structuredOutput: "Subagent model must be an explicit provider/id reference: foo" }),
    /Subagent model must be an explicit provider\/id reference/);
  assert.match(dispatchFailureMessage({ diagnostics: [{ message: "Subagent reasoning cannot be honored losslessly" }] }),
    /Subagent reasoning cannot be honored losslessly/);
  // preparePstackDispatch：budget 派生的 effort 是 prefer 语义（标记回退）；显式角色 effort 保持严格。
  const dispatchSettings = (role: { effort?: string; model?: string }, budget: string) => normalizePstackSettings({
    roles: { "how-explorer": { model: "default", count: 1, effort: "default", isolation: "shared", ...role } },
    skills: { "setup-pstack": { parameters: { budget } } },
  });
  const budgetDispatch = preparePstackDispatch(dispatchSettings({}, "small"), "how-explorer", ["task"], root);
  assert.deepEqual(budgetDispatch.reasoning, { effort: "medium" });
  assert.equal(budgetDispatch.reasoningFallback, true);
  const explicitDispatch = preparePstackDispatch(dispatchSettings({ effort: "xhigh" }, "small"), "how-explorer", ["task"], root);
  assert.deepEqual(explicitDispatch.reasoning, { effort: "xhigh" });
  assert.equal(explicitDispatch.reasoningFallback, undefined);
  const defaultDispatch = preparePstackDispatch(dispatchSettings({}, "default"), "how-explorer", ["task"], root);
  assert.equal(defaultDispatch.reasoning, undefined);
  assert.equal(defaultDispatch.reasoningFallback, undefined);
  const autoDispatch = preparePstackDispatch(dispatchSettings({ model: "auto" }, "small"), "how-explorer", ["task"], root);
  assert.equal(autoDispatch.model, "auto");
  assert.equal(autoDispatch.reasoning, undefined);
  assert.equal(autoDispatch.reasoningFallback, undefined);
  console.log("PASS live runtime settings keep protocol frozen while hot-reading roles, budget and verification commands; eval and dispatch guidance");
  console.log("PASS task-relative Git diff, pre-existing tracked and untracked work, native review baseline, check command admission");

  const incomplete = join(root, "incomplete-workspace");
  await mkdir(incomplete);
  const expectedFile = join(incomplete, "entry");
  await writeFile(expectedFile, "tracked");
  const incompleteBase = await baselineWorkspace(incomplete);
  await rm(expectedFile);
  await mkdir(expectedFile);
  const uncertainBefore = await measureWorkspace(incompleteBase, 1000);
  const uncertainAfter = await measureWorkspace(incompleteBase, 1000);
  assert.equal(uncertainBefore.fingerprint, uncertainAfter.fingerprint);
  assert.equal(uncertainBefore.coverageComplete, false);
  const unverified = verificationOutcome(uncertainBefore, uncertainAfter, 0, false, false, false);
  assert.equal(unverified.outcome, "workspace_unverified");
  assert.match("error" in unverified ? unverified.error : "", /entry: non-regular file/);

  const settings = normalizePstackSettings({});
  const host = createPstackWorkflow({ taskId: "pstack-fixture", cwd, settings: () => settings, active: () => enabled });
  const acceptedChecks: Array<Awaited<ReturnType<typeof readGoalObservations>>["observations"][number]["checkIdentity"]> = [];
  const rejectedChecks: string[] = [];
  const observe = defineTool({ name: "fixture_observe_goal_check", description: "Resolve this Goal's quoted check", replay: "safe",
    parameters: Type.Object({ operation: Type.String(), quote: Type.String(), toolCallId: Type.String() }),
    async execute({ operation, quote, toolCallId }, native, context) {
      const proof = await withDurableExecution({
        native, context, cwd, runId: operation, presentationConversationId: native.conversationId,
        execution: { taskId: "pstack-fixture", assistantMessageId: "fixture-accept", executionId: "fixture-accept" },
      }, () => readGoalObservations("git-check", operation, [{ quote, toolCallId }], [], "Verified checkout.")).catch((error: Error) => {
        rejectedChecks.push(error.message);
        throw error;
      });
      acceptedChecks.push(proof.observations[0].checkIdentity);
      return { output: [{ type: "text", text: "Recorded the current check." }] };
    },
  });
  const open = () => DurableBotRuntime.open({ directory: join(root, "store"), cwd, models, model: { provider: model.provider, modelId: model.id },
    toolMode: "native", instructions: () => "Fixture", tools: [...host.tools, observe], foregroundHooks: host, onSnapshot: () => {} });
  let runtime = await open();
  const status = () => runtime.harness.snapshot(WorkflowState, runtime.conversation.id, ctx);
  async function turn(input: string, id: string, calls: Call[]) {
    queue.push(...calls);
    const metadata = id.startsWith("git-") ? { text: input, displayText: input, attachments: [] } : undefined;
    const result = await (await runtime.submit(input, id, "followUp", metadata)).wait(ctx);
    await runtime.conversation.waitForIdle(ctx);
    assert.equal(queue.length, 0, JSON.stringify(result));
    return result;
  }
  const skill = "principle-prove-it-works";
  try {
    const greeting = await turn("你好！", "git-greeting", []);
    assert.equal(greeting.status, "done", JSON.stringify(greeting));
    const greetingHistory = await runtime.harness.commit(tx => tx.scanEntries({ conversationId: runtime.conversation.id, order: "ascending" }, 100), ctx);
    const greetingAnswers = greetingHistory.items.flatMap(entry => (entry.model ?? []).flatMap(message =>
      message.role === "assistant" ? message.content.flatMap(part => part.type === "text" ? [part.text] : []) : []));
    assert.deepEqual(greetingAnswers, ["Fixture yielded."]);
    const explanation = await turn("详细讲讲 compare.cjs 为什么会有两项输出，我只想理解代码。", "git-explain", [
      { name: "read", arguments: { path: "compare.cjs" } },
    ]);
    assert.equal(explanation.status, "done", JSON.stringify(explanation));
    const explanationHistory = await runtime.harness.commit(tx => tx.scanEntries({ conversationId: runtime.conversation.id,
      minEntryId: explanation.entry, order: "ascending" }, 100), ctx);
    const explanationMessages = explanationHistory.items.flatMap(entry => entry.model ?? []);
    assert(explanationMessages.some(message => message.role === "toolResult" && !message.isError && message.toolName === "read" &&
      message.content.some(part => part.type === "text" && part.text.includes("console.log('A: 1, B: 2')"))));
    assert.equal((await status())?.run ?? null, null, "explaining source does not start an implementation workflow");
    const first = await turn("把空值情况也兼容一下", "run-1", [
      work("start", { skill }),
      work("advance", { stage: "apply", note: "Inspect project behavior" }), work("complete"), work("block", { note: "Awaiting fixture input" }),
      { name: "write", arguments: { path: "after-block", content: "blocked" } },
    ]);
    assert.equal(first.status, "done", JSON.stringify(first));
    const initialHistory = await runtime.harness.commit(tx => tx.scanEntries({ conversationId: runtime.conversation.id, order: "ascending" }, 100), ctx);
    const initialResults = initialHistory.items.flatMap(e => e.model?.flatMap(m => m.role === "toolResult" ? [JSON.stringify(m.content).slice(0, 320)] : []) ?? []);
    assert.equal((await status())?.run?.phase, "blocked", JSON.stringify(initialResults));
    await assert.rejects(readFile(join(cwd, "after-block")), { code: "ENOENT" });
    const revision = (await status())!.run!.revision;
    await runtime.close(); runtime = await open();
    assert.equal((await status())?.run?.revision, revision, "same run survives production durable reopen");
    const thanks = await runtime.submit("做得挺好的，谢谢", "acknowledge-block");
    assert.equal(await runtime.reply(thanks), "Fixture yielded.", "a new acknowledgement gets its own reply");
    assert.equal((await status())?.run?.phase, "blocked", "acknowledgement does not clear the gate");
    const testFile = "const test=require('node:test'); test('works',()=>{});\n";
    const changingTest = "require('node:test')('passes while workspace changes',()=>require('node:fs').writeFileSync('overlap.txt','updated'));\n";
    const finished = await turn("继续", "run-2", [work("resume"),
      { name: "write", arguments: { path: "check.cjs", content: testFile } },
      work("complete"), work("verify", { shell: "bash", command: "echo passed" }), work("verify", { shell: "bash", command: "node --test" }),
      { name: "write", arguments: { path: "overlap.txt", content: "original" } },
      { name: "write", arguments: { path: "changing-check.cjs", content: changingTest } },
      work("verify", { shell: "bash", command: "node --test changing-check.cjs" }), work("status"), work("complete"),
      work("verify", { shell: "bash", command: "node --test check.cjs" }),
      { name: "write", arguments: { path: "check.cjs", content: testFile + "// changed since test\n" } }, work("complete"),
      work("verify", { shell: "bash", command: "node --test check.cjs" }), work("complete")]);
    assert.equal(finished.status, "done", JSON.stringify(finished));
    await runtime.close(); runtime = await open();
    const completed = (await status())!.run!;
    assert.equal(completed.phase, "complete"); assert.equal(completed.verification?.passed, true);
    const history = await runtime.harness.commit(tx => tx.scanEntries({ conversationId: runtime.conversation.id, order: "ascending" }, 180), ctx);
    const errors = history.items.flatMap(e => (e.model ?? []).flatMap(m => m.role === "toolResult" && m.isError ? m.content.flatMap(c => c.type === "text" ? [c.text] : []) : []));
    const confirmed = currentVerificationEvidence(completed, completed.verification!.fingerprint, history.items);
    assert.deepEqual(confirmed.map(r => [r.command, r.toolTaskId, r.exitCode]), [["node --test check.cjs", completed.verification!.toolTaskId, 0]]);
    assert(confirmed[0].output.includes("works"));
    const identity = confirmed[0].checkIdentity!;
    assert.deepEqual(identity, completed.verification?.checkIdentity);
    assert.equal(identity.beforeFingerprint, identity.afterFingerprint);
    assert.notEqual(identity.operationTaskId, identity.toolTaskId);
    const generations = await runtime.harness.commit(async tx => {
      const owners = new Map<number, { conversationId: string; generationTaskId: number }>();
      for (const { checkIdentity: check } of completed.checkReceipts!) {
        const child = await tx.task(check.toolTaskId as TaskId);
        assert.equal(child?.owner, check.operationTaskId);
        let task = await tx.task(check.operationTaskId as TaskId);
        while (task && task.kind !== GenerationTask.definition.name)
          task = task.owner === undefined ? undefined : await tx.task(task.owner);
        assert(task, "Pstack operation descends from the generation receiving its evidence");
        owners.set(task.id, { conversationId: String(task.conversationId), generationTaskId: Number(task.id) });
      }
      return [...owners.values()];
    }, ctx);
    const nativeChecks = (await readGoalNativeEvidence(join(root, "store"), generations)).flatMap(row =>
      row.evidence.kind === "check" ? [{ operation: row.toolTaskId, check: row.evidence }] : []);
    assert.deepEqual(nativeChecks.map(({ check }) => check.checkIdentity), completed.checkReceipts!.map(receipt => receipt.checkIdentity));
    assert.deepEqual(nativeChecks.at(-1), { operation: identity.operationTaskId, check: {
      kind: "check", command: "node --test check.cjs", passed: true, exitCode: 0,
      fingerprint: identity.afterFingerprint, outcome: "passed", checkIdentity: identity,
    } });
    const persistedResult = history.items.find(entry => entry.byTaskId === identity.operationTaskId)?.model
      ?.find(message => message.role === "toolResult" && message.toolName === "pstack_workflow");
    assert(persistedResult?.role === "toolResult" && persistedResult.content[0]?.type === "text");
    assert.deepEqual(JSON.parse(persistedResult.content[0].text), completed.checkReceipts!.at(-1));
    assert.deepEqual(currentVerificationEvidence(completed, identity.afterFingerprint, []),
      confirmed.map(({ entry: _entry, ...check }) => check), "review uses the committed receipt even without tool-result text");
    assert.deepEqual(currentVerificationEvidence(completed, "changed-since-check", history.items), []);
    assert(errors.some(e => /No successful workspace observation/.test(e)), JSON.stringify(errors));
    assert.equal(errors.filter(e => /Current workspace needs/.test(e)).length, 2, JSON.stringify(errors));
    assert(errors.some(e => /single test\/check|run one check/i.test(e)), JSON.stringify(errors));
    assert(errors.some(e => e.includes("executed zero tests")), JSON.stringify(errors));
    const stale = errors.find(e => e.includes('"outcome": "workspace_changed"'));
    assert(stale, JSON.stringify(errors));
    const staleReceipt = JSON.parse(stale);
    assert.deepEqual({ passed: staleReceipt.passed, exitCode: staleReceipt.exitCode, unchanged: staleReceipt.unchanged, paths: staleReceipt.changedPaths },
      { passed: false, exitCode: 0, unchanged: false, paths: ["overlap.txt"] });
    const statusReply = history.items.flatMap(e => (e.model ?? []).flatMap(m => m.role === "toolResult" && !m.isError ? m.content.flatMap(c => c.type === "text" ? [c.text] : []) : []))
      .find(e => e.includes('"verification"') && e.includes('"outcome": "workspace_changed"'));
    assert(statusReply?.includes('"exitCode": 0'), JSON.stringify(statusReply));
    assert(errors.some(e => e.includes("exited successfully") && e.includes("overlap.txt") && !e.startsWith("{")));
    console.log("PASS explicit workflow block, absent evidence, durable reopen, real nested shell exit, stale verification, completion");
    const readTurn = await turn("Only inspect check.cjs. Do not change project files.", "run-3", [work("start", { skill }), { name: "read", arguments: { path: "check.cjs" } },
      { name: "pstack_workflow", arguments: { action: "decision", decision: { phase: "apply", decision: "Answer", why: "Read only", evidence: "check.cjs", result: "Inspected" } } },
      work("advance", { stage: "apply", note: "Read the actual test" }), work("complete")]);
    assert.equal(readTurn.status, "done", JSON.stringify(readTurn)); assert.notEqual((await status())!.run!.run, completed.run);
    const actual = await runtime.harness.commit(tx => tx.scanEntries({ conversationId: runtime.conversation.id, order: "ascending" }, 250), ctx);
    assert(!actual.items.some(e => e.model?.some(m => m.role === "assistant" && m.content.some(p => p.type === "text" && p.text.includes("Thermos")))),
      "Thermos 结论不再拼进回复");
    assert(actual.items.some(e => e.model?.some(m => m.role === "toolResult" && m.isError && m.content.some(p => p.type === "text" && p.text.includes("cannot append a workspace decision log")))));
    const advance = (stage: string) => work("advance", { stage, note: "Observed outcome: " + stage });
    const verification = work("verify", { shell: "bash", command: "node --test behavior.cjs" });
    const desktopFixtureRoot = join(root, "desktop-check");
    await mkdir(desktopFixtureRoot);
    await writeFile(join(desktopFixtureRoot, "fixture-layout.txt"), "fixed\n");
    const desktopFixture = resolve("scripts/desktop-verification-case-fixture.cjs");
    const desktopCheck = `process.chdir(${JSON.stringify(desktopFixtureRoot)}); process.argv[2]='cleanup'; require(${JSON.stringify(desktopFixture)});`;
    const setup = await turn("通过行为测试修复当前错误。", "tdd-setup", [work("start", { skill: "tdd" }), advance("repro"),
      { name: "write", arguments: { path: "desktop-check.cjs", content: desktopCheck } },
      work("verify", { shell: "bash", command: "node desktop-check.cjs" }), work("block", { note: "Inspect launcher cleanup failure" })]);
    assert.equal(setup.status, "done");
    const setupRun = (await status())!.run!;
    assert.equal(setupRun.verification?.exitCode, 1);
    assert.equal(setupRun.red, undefined, "an assertion pass followed by a cleanup failure is not a TDD red receipt");
    assert.equal(setupRun.verification?.outcome, "infrastructure_failed");
    const desktopReport = setupRun.verification?.checkIdentity?.desktopReport;
    assert(desktopReport, "the nested desktop result retains the finalized report identity");
    assert.deepEqual(desktopReport.caseIds, ["cleanup"]);
    assert.equal(desktopReport.reportSha256, createHash("sha256").update(await readFile(desktopReport.reportPath)).digest("hex"));
    const tddRun = await turn("继续测试。", "tdd", [work("resume"), advance("red"),
      { name: "write", arguments: { path: "value.cjs", content: "module.exports=0;\n" } },
      { name: "write", arguments: { path: "behavior.cjs", content: "require('node:test')('expected value',()=>require('node:assert/strict').equal(require('./value.cjs'),1));\n" } },
      verification, advance("red"), advance("implement"), advance("green"),
      { name: "write", arguments: { path: "value.cjs", content: "module.exports=1;\n" } },
      verification,
      { name: "write", arguments: { path: "value.cjs", content: "module.exports=0;\n" } },
      advance("green"),
      { name: "write", arguments: { path: "value.cjs", content: "module.exports=1;\n" } },
      advance("green"), advance("regression"), work("complete")]);
    assert.equal(tddRun.status, "done", JSON.stringify(tddRun));
    const tdd = (await status())!.run!;
    assert.equal(tdd.phase, "complete"); assert.equal(tdd.red?.exitCode, 1);
    assert.equal(tdd.red?.command, tdd.verification?.command);
    assert.notEqual(tdd.verification?.fingerprint, tdd.red?.fingerprint);
    const tddHistory = await runtime.harness.commit(tx => tx.scanEntries({ conversationId: runtime.conversation.id, minEntryId: tdd.first, order: "ascending" }, 120), ctx);
    assert(tddHistory.items.some(e => (e.model ?? []).some(message => message.role === "toolResult" && message.isError &&
      message.content.some(part => part.type === "text" && part.text.includes("successful check covers a different workspace version")))),
      "the green step must reject success evidence for the previous file content");
    console.log("PASS actual failing TDD assertion, missing red/green gates, repaired product returns green on same command");
    const before = replies;
    const unfinished = await turn("你好，空值也算进去", "run-4", [work("start", { skill })]);
    assert.notEqual(unfinished.status, "done", "An explicitly started workflow cannot settle before completion");
    assert.equal(replies - before, 3, "two native continuations, independent of message language");
    const pendingRun = (await status())!.run!.run;
    assert.equal((await turn("Before continuing, explain compare.cjs.", "side-question", [
      { name: "read", arguments: { path: "compare.cjs" } },
    ])).status, "done", "a running workflow does not take over an unrelated input");
    assert.equal((await status())?.run?.run, pendingRun);
    const nested = await turn("Investigate a new change", "nested-route", [work("start", { playbook: "feature", replace: true, note: "Switch to the new feature." }), work("invoke", { skill: "how" }),
      work("advance", { stage: "trace", note: "Attempt to skip nested stages" }), work("advance", { stage: "trace::how::scope", note: "Bound the investigation" }),
      work("block", { note: "Need a second investigator" })]);
    assert.equal(nested.status, "done"); assert.equal((await status())!.run!.stage, 1);
    assert.deepEqual((await status())!.run!.invoked, [{ stage: "trace", skill: "how" }]);
    const readOnly = await turn("只调查标签是怎样去重的，在聊天中解释。", "readonly-investigation", [
      work("start", { playbook: "investigation", replace: true, note: "The user selected a new read-only investigation." }),
      { name: "write", arguments: { path: "unsolicited-report.md", content: "report" } },
      work("block", { note: "Awaiting the input sample." }),
    ]);
    assert.equal(readOnly.status, "done");
    await assert.rejects(readFile(join(cwd, "unsolicited-report.md")), { code: "ENOENT" });
    await turn("继续，检查本地文件。", "merge-gate", [work("resume"), { name: "bash", arguments: { command: "git merge fixture" } },
      work("review"), work("block", { note: "Approval needed to proceed with integration." })]);
    const latest = (await status())!.run!.first;
    const mergeHistory = await runtime.harness.commit(tx => tx.scanEntries({ conversationId: runtime.conversation.id, minEntryId: latest, order: "ascending" }, 140), ctx);
    const mergeMessages = mergeHistory.items.flatMap(e => (e.model ?? []).flatMap(m => m.role === "toolResult" ? m.content.flatMap(p => p.type === "text" ? [p.text] : []) : []));
    assert(!mergeMessages.some(s => /pre-merge review|before merging this workspace/.test(s)),
      "merge 不再触发 Thermos 前置评审");
    const originalCheck = await readFile(join(cwd, "check.cjs"), "utf8");
    await turn("Test the temporary revision and restore the original check.", "restored-snapshot", [
      work("start", { skill, replace: true, note: "Verify a temporary revision before restoring the baseline." }),
      { name: "write", arguments: { path: "check.cjs", content: originalCheck + "// temporary revision\n" } },
      work("verify", { shell: "bash", command: "node --test check.cjs" }),
      { name: "write", arguments: { path: "check.cjs", content: originalCheck } },
      advance("apply"), work("complete"), work("block", { note: "A check of the restored snapshot is still required." }),
    ]);
    assert.equal((await status())!.run!.verification?.passed, true, "the old revision passed its test");
    assert.equal((await status())!.run!.phase, "blocked", "restoring the baseline invalidates the previous success");
    const checkout = (...args: string[]) => exec("git", ["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@invalid", ...args], { windowsHide: true });
    await checkout("init", "-q", "-b", "main");
    await checkout("add", "check.cjs");
    await checkout("commit", "-qm", "initial test revision");
    const gitCheck = (id: string): Call => ({ ...work("verify", { shell: "bash", command: "node --test check.cjs" }), id });
    const quoteCheckout = (operation: string, sha: string, toolCallId: string): Call =>
      ({ name: observe.name, arguments: { operation, quote: `"checkoutSha": "${sha}"`, toolCallId } });
    const originalSha = (await checkout("rev-parse", "HEAD")).stdout.trim();
    await turn("Verify the exact checkout revision.", "git-check", [
      work("start", { skill, replace: true, note: "Verify the initial checkout." }), advance("apply"), gitCheck("verify-old"),
      quoteCheckout("git-check", originalSha, "verify-old"),
      work("block", { note: "Wait for checkout change." }),
    ]);
    const checkAtOldHead = (await status())!.run!.verification!;
    assert.equal(checkAtOldHead.checkIdentity?.checkoutSha, originalSha);
    assert.deepEqual(acceptedChecks, [checkAtOldHead.checkIdentity], JSON.stringify(rejectedChecks));
    await checkout("commit", "--allow-empty", "-qm", "same file bytes, new checkout revision");
    await turn("Continue on the current checkout.", "git-stale", [
      work("resume"), quoteCheckout("git-stale", originalSha, "verify-old"), work("complete"),
      work("block", { note: "Run a fresh check on the new commit." }),
    ]);
    assert.equal((await status())!.run!.phase, "blocked", "a passing check at a different same-tree commit cannot authorize completion");
    assert.equal(acceptedChecks.length, 1, "a prior passing tool result cannot satisfy current Goal acceptance");
    assert.deepEqual(rejectedChecks, ["引用的 Pstack 校验不适用于当前工作区版本，请重新校验并引用最新结果"]);
    const freshSha = (await checkout("rev-parse", "HEAD")).stdout.trim();
    await turn("Verify the new checkout.", "git-fresh", [
      work("resume"), gitCheck("verify-new"), quoteCheckout("git-fresh", freshSha, "verify-new"), work("complete"),
    ]);
    const newHead = (await status())!.run!;
    assert.equal(newHead.phase, "complete");
    assert.equal(newHead.verification?.fingerprint, checkAtOldHead.fingerprint);
    assert.equal(newHead.verification?.checkIdentity?.checkoutSha, (await checkout("rev-parse", "HEAD")).stdout.trim());
    assert.notEqual(newHead.verification?.checkIdentity?.checkoutSha, checkAtOldHead.checkIdentity?.checkoutSha);
    assert.deepEqual(acceptedChecks, [checkAtOldHead.checkIdentity, newHead.verification?.checkIdentity]);
    assert.deepEqual(currentVerificationEvidence(newHead, newHead.verification!.fingerprint, [], newHead.verification!.checkIdentity!.checkoutSha)
      .map(check => check.checkIdentity?.toolTaskId), [newHead.verification?.toolTaskId]);
    console.log("PASS same-tree checkout change invalidates the previous receipt through native workflow completion and review");
    enabled = false;
    assert.equal((await turn("Question", "run-5", [])).status, "done");
    console.log("PASS actual read receipt, independent next workflow, bounded native onYield and disabled task");
  } finally { await runtime.close(); }
  {
    const gateCwd = join(root, "gate-cwd");
    await mkdir(gateCwd);
    await writeFile(join(gateCwd, "check.cjs"), "require('node:test')('gate',()=>{});\n");
    let subagentsEnabled = false, gateSettings = normalizePstackSettings({});
    const gateHost = createPstackWorkflow({ taskId: "pstack-gates", cwd: gateCwd, settings: () => gateSettings,
      active: () => true, subagentEnabled: () => subagentsEnabled });
    const gateRuntime = await DurableBotRuntime.open({ directory: join(root, "gate-store"), cwd: gateCwd, models,
      model: { provider: model.provider, modelId: model.id }, toolMode: "native", instructions: () => "Fixture",
      tools: gateHost.tools, foregroundHooks: gateHost, onSnapshot: () => {} });
    try {
      const gateTurn = async (input: string, id: string, calls: Call[]) => {
        queue.push(...calls);
        const result = await (await gateRuntime.submit(input, id)).wait(ctx);
        await gateRuntime.conversation.waitForIdle(ctx);
        assert.equal(result.status, "done", JSON.stringify(result));
        assert.equal(queue.length, 0, JSON.stringify(result));
      };
      const gateOutputs = async () => {
        const entries = await gateRuntime.harness.commit(tx => tx.scanEntries({ conversationId: gateRuntime.conversation.id, order: "ascending" }, 300), ctx);
        return entries.items.flatMap(entry => (entry.model ?? []).flatMap(message => message.role === "toolResult" && message.toolName === "pstack_workflow"
          ? message.content.flatMap(part => part.type === "text" ? [part.text] : []) : []));
      };
      const gateRun = async () => (await gateRuntime.harness.snapshot(WorkflowState, gateRuntime.conversation.id, ctx))?.run ?? null;
      await gateTurn("Fix the defect without subagents.", "gate-1", [
        work("start", { playbook: "bug-fix" }),
        work("advance", { stage: "reproduce", note: "Reproduced the failing behavior." }),
        work("status"),
        work("advance", { stage: "diagnose", note: "Root cause verified in the actual path." }),
        work("block", { note: "Pause after skipping the single-role receipt." }),
      ]);
      let outputs = await gateOutputs();
      assert(outputs.some(text => text.includes('"roleSkippedReason": "subagent_disabled"')), outputs.join("\n").slice(-3000));
      assert(!outputs.some(text => text.includes("needs a completed pstack_delegate receipt")), outputs.join("\n").slice(-3000));
      assert.equal((await gateRun())?.stage, 2);
      gateSettings = normalizePstackSettings({
        roles: { "bug-fix": { model: "fixture/live", count: 1, effort: "high", isolation: "shared" } },
        skills: { "poteto-mode": { parameters: { verificationCommands: "node check.cjs" } } },
      });
      await gateTurn("Continue with the updated configuration.", "gate-2", [
        work("resume"), work("status"), work("verify", { shell: "bash", command: "node check.cjs --filter foo" }),
        work("block", { note: "Pause after the live verification." }),
      ]);
      outputs = await gateOutputs();
      assert(outputs.some(text => text.includes('"model": "fixture/live"')), outputs.join("\n").slice(-3000));
      assert(outputs.some(text => text.includes('"command": "node check.cjs --filter foo"') && text.includes('"passed": true')), outputs.join("\n").slice(-3000));
      assert(!outputs.some(text => text.includes("Run one check from the current task directory")), outputs.join("\n").slice(-3000));
      gateSettings = normalizePstackSettings({
        roles: { "bug-fix": { model: "fixture/live", count: 2, effort: "high", isolation: "shared" } },
      });
      await gateTurn("Continue with a two-worker stage.", "gate-3", [
        work("resume"), work("status"), work("advance", { stage: "fix", note: "Attempt to skip two workers." }),
        work("block", { note: "Pause with two workers required." }),
      ]);
      outputs = await gateOutputs();
      assert(outputs.some(text => text.includes("needs 2 independent subagents for bug-fix") && text.includes("subagents are disabled")), outputs.join("\n").slice(-3000));
      const multiRoleStatus = outputs.filter(text => text.includes('"pstackVersion"') && text.includes('"count": 2'));
      assert(multiRoleStatus.length > 0 && multiRoleStatus.every(text => !text.includes('"roleSkippedReason"')), multiRoleStatus.join("\n").slice(-3000));
      await gateTurn("Try eval without subagents.", "gate-4", [
        work("start", { playbook: "eval", replace: true, note: "Switch to a controlled evaluation." }),
        work("start", { skill: "show-me-your-work", replace: true, note: "Switch to the decision trail." }),
        work("status"),
      ]);
      outputs = await gateOutputs();
      assert(outputs.some(text => text.includes("需要独立子代理会话")), outputs.join("\n").slice(-3000));
      assert(outputs.some(text => text.includes("skill:show-me-your-work") && text.includes("需要独立子代理会话")), outputs.join("\n").slice(-3000));
      assert.equal((await gateRun())?.playbook, "bug-fix", "rejected eval start must not replace the run");
      // 子代理开启时，普通剧本的单人阶段仍允许主代理直接完成并 advance；强流程与多角色仍强制回执。
      subagentsEnabled = true;
      gateSettings = normalizePstackSettings({});
      await gateTurn("Skip a single-role stage with subagents enabled.", "gate-enabled-single", [
        work("start", { playbook: "bug-fix", replace: true, note: "Switch to a bug fix with optional single-role delegation." }),
        work("advance", { stage: "reproduce", note: "Reproduced the failing behavior." }),
        work("status"),
        work("advance", { stage: "diagnose", note: "Root cause verified without a delegate receipt." }),
        work("block", { note: "Pause after optional single-role advance." }),
      ]);
      outputs = await gateOutputs();
      assert(outputs.some(text => text.includes('"roleReceipt": "optional"')), outputs.join("\n").slice(-3000));
      assert(!outputs.some(text => text.includes("needs a completed pstack_delegate receipt")), outputs.join("\n").slice(-3000));
      assert.equal((await gateRun())?.stage, 2);
      gateSettings = normalizePstackSettings({ roles: { "arena-runners": { model: "fixture/one", count: 1 } } });
      await gateTurn("Try eval with a single candidate.", "gate-5", [
        work("start", { playbook: "eval", replace: true, note: "Switch to a controlled evaluation." }), work("status"),
      ]);
      outputs = await gateOutputs();
      assert(outputs.some(text => text.includes("roles[\"arena-runners\"].count") && text.includes("diverse")), outputs.join("\n").slice(-3000));
      assert.equal((await gateRun())?.playbook, "bug-fix", "invalid eval settings must not replace the run");
      gateSettings = normalizePstackSettings({ roles: { "arena-runners": { model: "diverse", count: 2 } } });
      await gateTurn("Start a valid eval workflow.", "gate-6", [
        work("start", { playbook: "eval", replace: true, note: "Switch to a controlled evaluation." }),
        work("block", { note: "Pause after the valid eval start." }),
      ]);
      const evalRun = await gateRun();
      assert.equal(evalRun?.playbook, "eval");
      assert.equal(evalRun?.phase, "blocked");
      console.log("PASS subagent-disabled single-role gate bypass, multi-role refusal, live role/verification hot reload and eval start validation");
    } finally { await gateRuntime.close(); }
  }
  enabled = true;
  const codeMode = await DurableBotRuntime.open({ directory: join(root, "codemode-explanation"), cwd, models,
    model: { provider: model.provider, modelId: model.id }, toolMode: "codemode", instructions: () => "Fixture",
    tools: host.tools, foregroundHooks: host, onSnapshot: () => {} });
  try {
    queue.push({ name: "codemode", arguments: { code: 'text(await tools.read({path:"compare.cjs"}));' } });
    const input = await codeMode.submit("Explain the existing compare.cjs script.", "codemode-explain");
    assert.equal(await codeMode.reply(input), "Fixture yielded.");
    const history = await codeMode.harness.commit(tx => tx.scanEntries({ conversationId: codeMode.conversation.id, order: "ascending" }, 100), ctx);
    const output = history.items.flatMap(entry => entry.model ?? []).flatMap(message => message.role === "toolResult" && message.toolName === "codemode"
      ? message.content.flatMap(part => part.type === "text" ? [part.text] : []) : []).join("\n");
    assert.match(output, /A: 1, B: 2/);
    assert.equal((await codeMode.harness.snapshot(WorkflowState, codeMode.conversation.id, ctx))?.run ?? null, null);
  } finally { await codeMode.close(); }
  const originalEnv = { HOME:process.env.HOME, USERPROFILE:process.env.USERPROFILE, PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR };
  try {
    const home=join(root,"author-profile"), workspace=join(home,"work");
    await mkdir(workspace,{recursive:true});
    process.env.HOME=process.env.USERPROFILE=home;process.env.PI_CODING_AGENT_DIR=join(home,".mybuddy");
    const {getSkillsDir}=await import("../src/main/paths");
    const installs=getSkillsDir();assert.equal(installs,join(home,".mybuddy","plugins","skills"));
    for(const id of ["owned","unrelated"]) {
      await mkdir(join(installs,id));await writeFile(join(installs,id,"SKILL.md"),"unchanged\n".repeat(200));
    }
    const selected=join(installs,"owned","SKILL.md"),other=join(installs,"unrelated","SKILL.md");
    const cfg=normalizePstackSettings({});cfg.thermos.fileLines=200;
    const app=createPstackWorkflow({taskId:"assess-improve",cwd:workspace,settings:()=>cfg,active:()=>true});
    const assess=defineTool({name:"skill_authoring_assess",description:"Fixture: select the existing skill for improvement",replay:"safe",parameters:Type.Object({}),
      execute:async()=>({output:[{type:"text",text:"Assessed installed skill."}],details:{decision:"improve-existing",targetSkillId:"owned"}})});
    const openAuth=()=>DurableBotRuntime.open({directory:join(home,"store"),cwd:workspace,models,model:{provider:model.provider,modelId:model.id},toolMode:"native",
      instructions:()=>"Fixture",tools:[...app.tools,assess],foregroundHooks:app,onSnapshot:()=>{}});
    let auth=await openAuth();
    try {
      queue.push(work("start",{skill:"principle-prove-it-works"}),{name:"skill_authoring_assess",arguments:{}},work("block",{note:"Wait for the next edit."}));
      await(await auth.submit("Improve the selected installed skill.", "initial")).wait(ctx); await auth.close();
      await writeFile(selected,"unchanged\n".repeat(200)+"one new rule\n");
      await writeFile(other,"unrelated\n".repeat(450));
      auth=await openAuth();
      queue.push(work("resume"),work("review"),work("block",{note:"Ready for independent review."}));
      await(await auth.submit("Continue. An unrelated path is " + other, "continuation")).wait(ctx);
      const entries=await auth.harness.commit(tx=>tx.scanEntries({conversationId:auth.conversation.id,order:"ascending"},160),ctx);
      const results=entries.items.flatMap(e=>e.model?.flatMap(m=>m.role==="toolResult" && m.toolName==="pstack_workflow"?m.content.flatMap(p=>p.type==="text"?[p.text]:[]):[])??[]);
      const evidence=results.map(t=>{try{return JSON.parse(t)}catch{return null}}).find(x=>x?.authoredSkills);
      assert(evidence,JSON.stringify(results).slice(-2000));assert.deepEqual(evidence.paths,[selected]);assert.equal(evidence.changedLines,1);
      assert.equal(evidence.largestCrossing,201);
      console.log("PASS assessed installed skill uses its pre-edit fingerprint after durable reopen; unrelated files stay out of review");
    } finally {await auth.close();}
  } finally { for (const [key,value] of Object.entries(originalEnv)) if(value===undefined) delete process.env[key]; else process.env[key]=value; }
} finally { await rm(root, { recursive: true, force: true }); }
await testInFlightOwners();
