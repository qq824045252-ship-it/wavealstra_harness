import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { BotRegistry } from "../src/main/agent/work/BotRegistry";
import { BotWorkContextService } from "../src/main/agent/work/BotWorkContextService";
import { WorkService, DESKTOP_USER_GRANTS } from "../src/main/agent/work/WorkService";
import { MemoryService, type MemoryExtractionInput } from "../src/main/memory/MemoryService";
import { WorkMemoryCapture } from "../src/main/memory/WorkMemoryCapture";
import { createMemoryExtension } from "../src/main/memory/memory-extension";
import { projectMemoryContext, renderWorkPreferenceState, WORK_PREFERENCE_SOURCE_LIMIT, WORK_PREFERENCE_POLICY_BUDGET } from "../src/main/agent/MemoryContextProjection";
import { ExpertService } from "../src/main/experts/ExpertService";
import { TaskExpertBindingService } from "../src/main/experts/TaskExpertBindingService";
import { DEFAULT_BOT_ID, LOCAL_USER_ID, type WorkActor, type WorkControlResult } from "../src/shared/bot-work";

const actor: WorkActor = { kind: "user", userId: LOCAL_USER_ID, entry: "desktop", grants: DESKTOP_USER_GRANTS };
const workResult = (result: WorkControlResult) => {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.work;
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mybuddy-work-memory-review-"));
  const db = new AppDatabase(join(root, "app.db"));
  const bots = new BotRegistry(db.connection);
  bots.ensureDefaultBot(LOCAL_USER_ID);
  bots.registerBot({ botId: "other-bot", userId: LOCAL_USER_ID, displayName: "Other" });
  for (const id of ["shared-project", "unrelated-project"]) {
    db.connection.prepare("INSERT INTO projects(id,name,created_at,updated_at,archived,resource_budget_chars) VALUES (?,?,?,?,0,128000)")
      .run(id, id, Date.now(), Date.now());
  }
  const work = new WorkService(db.connection, { bots });
  const current = workResult(work.createWork(actor, { operationId: "create", title: "Review", ownerBotId: DEFAULT_BOT_ID,
    inputSnapshotId: "input-review", projectId: "shared-project", authorization: { allowedScopes: ["workspace:read", "workspace:write"] } }));
  // The durable Work binding, not mutable UI task metadata, owns execution context.
  db.upsertTask({ id: "worker", title: "worker", welcomeMode: "general", projectId: "unrelated-project", updatedAt: Date.now() });
  workResult(work.dispatchExecution(actor, { operationId: "dispatch", workId: current.workId, botId: DEFAULT_BOT_ID,
    taskId: "worker", durableStoreKey: "worker-store", conversationId: "worker-execution", workspaceBinding: root }));
  db.upsertTask({ id: "foreground", title: "foreground", welcomeMode: "general", projectId: "shared-project", updatedAt: Date.now() });
  new BotWorkContextService(db.connection, bots, work).bind(LOCAL_USER_ID, "desktop", "foreground", DEFAULT_BOT_ID);
  db.upsertTask({ id: "ordinary", title: "ordinary", projectId: "shared-project", updatedAt: Date.now() });
  const memory = new MemoryService(db, { semantic: false });
  const own = memory.create({ kind: "preference", title: "own bot private", content: "private evidence", scopeType: "bot", scopeId: DEFAULT_BOT_ID, sourceType: "user" });
  const other = memory.create({ kind: "preference", title: "other bot private", content: "other private evidence", scopeType: "bot", scopeId: "other-bot", sourceType: "user" });
  const global = memory.create({ kind: "preference", title: "personal global", content: "personal preference", scopeType: "global", sourceType: "user" });
  const shared = memory.create({ kind: "fact", title: "project specification", content: "confirmed project evidence", scopeType: "project", scopeId: "shared-project", sourceType: "user" });
  return { root, db, bots, work, memory, own, other, global, shared, close: () => { db.close(); rmSync(root, { recursive: true, force: true }); } };
}
type Fixture = ReturnType<typeof fixture>;
type Tool = { name: string; execute: (id: string, params: never) => Promise<{ isError?: boolean; details?: unknown }> };
async function toolsFor(memory: MemoryService, taskId: string) {
  const tools = new Map<string, Tool>();
  await createMemoryExtension({ taskId, service: memory })({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI);
  return (name: string, params: object) => tools.get(name)!.execute("review", params as never);
}
async function extract(f: Fixture, operationHint: string, title: string, content: string, scopeType = "project") {
  const userText = `记住这项修订：${content}`;
  return f.memory.extractAndStore({ taskId: "worker", userText, assistantText: "", isEnabled: () => true,
    model: { maxTokens: 4096 } as MemoryExtractionInput["model"],
    modelRuntime: { completeSimple: async () => ({ content: [{ type: "text", text: JSON.stringify({ candidates: [{
      kind: "fact", title, content, replaces: title, scopeType, operationHint,
      explicit: true, confidence: 1, importance: 1, userEvidence: userText,
    }] }) }], stopReason: "stop" }) } as unknown as MemoryExtractionInput["modelRuntime"],
  });
}

const cases: Array<[string, (f: Fixture) => Promise<void> | void]> = [
  ["personal Work keeps stable Bot preferences across unrelated queries", f => {
    f.memory.update({id: f.own.id, title: "答复格式", content: "默认使用简短中文列表"});
    const prompt = projectMemoryContext(f.memory, {taskId: "worker", query: "统计季度库存数量", trackRecall: false});
    assert(prompt.items.some(item => item.id === f.own.id), "stable Bot preference must not disappear on unrelated Work query");
    assert(!prompt.items.some(item => item.id === f.other.id || item.id === f.global.id));
    assert.equal(prompt.items.filter(item => item.id === f.own.id).length, 1);
    for (const filter of [{kinds:["fact" as const]}, {scopeTypes:["project" as const]}])
      assert(!projectMemoryContext(f.memory,{taskId:"worker",query:"统计季度库存数量",trackRecall:false,...filter}).items.some(x=>x.id===f.own.id));
    f.memory.update({id: f.own.id, content: "默认使用简短西班牙语列表"});
    const next = projectMemoryContext(f.memory, {taskId: "worker", query: "整理会议议程", trackRecall: false});
    assert.match(next.text, /西班牙语/); assert.doesNotMatch(next.text, /简短中文/);
    f.memory.forget(f.own.id);
    assert(!projectMemoryContext(f.memory, {taskId: "worker", query: "核对行程安排", trackRecall: false}).items.some(item => item.id === f.own.id));
    assert(!projectMemoryContext(f.memory, {taskId: "ordinary", query: "统计季度库存数量", trackRecall: false}).items.some(item => item.scopeType === "bot"));
  }],
  ["current Work preference state does not promote historical formats or generic constraints", async f => {
    f.memory.update({id: f.own.id, content: "每次结果末尾写松露标记"});
    const workId = (await f.memory.inferAgentScopeAsync("worker")).scopeId!;
    f.db.connection.prepare("UPDATE works SET progress_summary=? WHERE work_id=?").run("历史结果：库存 3 件。松露标记", workId);
    const snapshot = new WorkMemoryCapture(f.db, f.memory).capture(workId)!;
    const originalFacts = f.memory.get(snapshot)!.content;
    const project = () => projectMemoryContext(f.memory, {taskId:"worker",query:"核对库存",trackRecall:false});
    const initial = project();
    assert.deepEqual(initial.currentPreferences, {status:"current",sources:[{id:f.own.id,revision:f.memory.history(f.own.id)[0].revision}]});
    f.memory.update({id:f.own.id,content:"每次结果末尾写琉璃标记"});
    const updated = project();
    assert(updated.currentPreferences!.sources[0].revision > initial.currentPreferences!.sources[0].revision);
    assert.match(updated.text, /琉璃标记/);
    f.memory.forget(f.own.id);
    const afterForget = project();
    assert.deepEqual(afterForget.currentPreferences, {status:"empty",sources:[]});
    assert.match(afterForget.text, /库存 3 件。松露标记/, "raw historical Work facts stay intact");
    assert(!afterForget.currentPreferences!.sources.some(source => source.id === snapshot));
    assert.doesNotMatch(JSON.stringify(afterForget.currentPreferences), /松露|琉璃/);
    const constraint = f.memory.create({kind:"constraint",title:"跟随最新偏好",content:"委托目标不写死旧偏好，按每轮最新有效长期回复偏好输出",
      scopeType:"bot",scopeId:DEFAULT_BOT_ID,sourceType:"user"});
    const generic = project();
    assert.deepEqual(generic.currentPreferences!.sources.map(source => source.id), [constraint.id]);
    const policy = renderWorkPreferenceState(generic.currentPreferences!);
    assert.match(policy, /一般约束本身不要求任何特定格式/);
    assert.match(policy, /不要猜测、改名或编造替代项/);
    assert.match(policy, /不要询问用户补齐/);
    assert.match(policy, /历史事实，不是当前格式授权/);
    assert.equal(f.memory.get(snapshot)!.content, originalFacts);
    assert.equal(projectMemoryContext(f.memory,{taskId:"ordinary",trackRecall:false}).currentPreferences, undefined);
  }],
  ["current Work preference state stays bounded and distinguishes omitted from empty", f => {
    for (let i=0;i<WORK_PREFERENCE_SOURCE_LIMIT+2;i++) f.memory.create({kind:"preference",title:`可用偏好 ${i}`,content:`当前明确格式规则 ${i}`,
      scopeType:"bot",scopeId:DEFAULT_BOT_ID,sourceType:"user"});
    const full=projectMemoryContext(f.memory,{taskId:"worker",query:"核对行程",trackRecall:false});
    assert.equal(full.currentPreferences!.status,"partial");
    assert.equal(full.currentPreferences!.sources.length,WORK_PREFERENCE_SOURCE_LIMIT);
    assert(Buffer.byteLength(renderWorkPreferenceState(full.currentPreferences!),"utf8") <= WORK_PREFERENCE_POLICY_BUDGET);
    const small=projectMemoryContext(f.memory,{taskId:"worker",query:"核对行程",trackRecall:false,budgetChars:80});
    assert.equal(small.currentPreferences!.status,"partial");
    assert.deepEqual(small.currentPreferences!.sources,[]);
    const filtered=projectMemoryContext(f.memory,{taskId:"worker",query:"核对行程",trackRecall:false,kinds:["fact"]});
    assert.equal(filtered.currentPreferences!.status,"partial");
    assert.deepEqual(filtered.currentPreferences!.sources,[]);
    assert(filtered.items.every(item=>item.kind==="fact"),"preference baseline cannot override explicit kind filters");
  }],
  ["current Work preference state retains team and explicit public boundaries", async f => {
    const workId=(await f.memory.inferAgentScopeAsync("worker")).scopeId!;
    f.db.connection.prepare("INSERT INTO work_team_templates(template_id,user_id,operation_id,request_hash,name,plan_json,created_at) VALUES('pref-team',?,'pref-team-op','hash','Pref Team','{}',1)").run(LOCAL_USER_ID);
    f.db.connection.prepare("INSERT INTO work_teams(work_id,user_id,operation_id,request_hash,plan_json,intent_revision,input_snapshot_id,created_at) VALUES(?,?,?,'test','{}',1,'test',?)")
      .run(workId,LOCAL_USER_ID,"team-test",Date.now());
    f.db.connection.prepare("INSERT INTO work_team_ownership(work_id,team_id,team_name) VALUES(?,'pref-team','Pref Team')").run(workId);
    const project=()=>projectMemoryContext(f.memory,{taskId:"worker",botId:DEFAULT_BOT_ID,teamId:"foreign-team",query:"统计库存",trackRecall:false});
    assert.deepEqual(project().currentPreferences,{status:"empty",sources:[]});
    const team=f.memory.create({kind:"preference",title:"团队格式",content:"团队使用普通列表",scopeType:"team",scopeId:"pref-team",sourceType:"user"});
    const shared=f.memory.create({kind:"preference",title:"公共格式",content:"公共偏好使用公制",scopeType:"global",sourceType:"user",metadata:{publicShared:true}});
    const actual=project();
    assert.deepEqual(new Set(actual.currentPreferences!.sources.map(source=>source.id)),new Set([team.id,shared.id]));
    assert(!actual.items.some(item=>[f.own.id,f.other.id,f.global.id].includes(item.id)));
  }],
  ["stable baseline does not widen team privacy or pull unrelated facts", f => {
    f.memory.update({id: f.own.id, title: "答复格式", content: "默认使用简短中文列表"});
    const fact=f.memory.create({kind:"fact",title:"私有历史",content:"山谷梅花",scopeType:"bot",scopeId:DEFAULT_BOT_ID,sourceType:"user"});
    assert(!projectMemoryContext(f.memory,{taskId:"worker",query:"统计季度库存数量",trackRecall:false}).items.some(x=>x.id===fact.id));
    const work=f.db.connection.prepare("SELECT work_id FROM work_execution_bindings WHERE task_id='worker'").get() as {work_id:string};
    f.db.connection.prepare("INSERT INTO work_teams(work_id,user_id,operation_id,request_hash,plan_json,intent_revision,input_snapshot_id,created_at) VALUES (?,?,?,'test','{}',1,'test',?)")
      .run(work.work_id,LOCAL_USER_ID,"team-test",Date.now());
    assert(!projectMemoryContext(f.memory,{taskId:"worker",query:"统计季度库存数量",trackRecall:false}).items.some(x=>x.id===f.own.id));
  }],
  ["scope hints cannot override execution identity or resurrect legacy team owner memory", async f => {
    const workId = (await f.memory.inferAgentScopeAsync("worker")).scopeId!;
    const chain = await f.memory.resolveScopeChainAsync({ taskId: "worker", conversationId: "untrusted-conversation", botId: "other-bot", projectId: "unrelated-project", teamId: "other-team" });
    assert(!chain.some(scope => scope.scopeId === "other-bot" || scope.scopeId === "unrelated-project" || scope.scopeId === "other-team"));
    const ordinary = await f.memory.resolveScopeChainAsync({ taskId: "ordinary", projectId: "unrelated-project", workspaceId: "foreign-space" });
    assert(ordinary.some(scope => scope.scopeType === "project" && scope.scopeId === "shared-project"));
    assert(!ordinary.some(scope => scope.scopeId === "unrelated-project" || scope.scopeId === "foreign-space"));
    f.db.connection.prepare("INSERT INTO work_teams(work_id,user_id,operation_id,request_hash,plan_json,intent_revision,input_snapshot_id,created_at) VALUES (?,?,?,'test','{}',1,'test',?)")
      .run(workId, LOCAL_USER_ID, "legacy-team", Date.now());
    assert(!(await f.memory.resolveScopeChainAsync({ workId })).some(scope => scope.scopeType === "bot"), "legacy team without ownership must not inherit owner private scope");
    assert(!f.memory.canAccess(f.own.id, { workId }));
  }],
  ["worker reads authorized facts but cannot update or rebind them", async f => {
    const tool = await toolsFor(f.memory, "worker");
    for (const record of [f.own, f.shared]) {
      assert(!((await tool("memory_get", { id: record.id })).isError), "authorized fact remains readable");
      const history = f.memory.history(record.id);
      assert.equal((await tool("memory_update", { id: record.id, content: "unconfirmed worker guess" })).isError, true,
        `worker must not rewrite ${record.scopes[0].scopeType} evidence`);
      assert.equal(f.memory.get(record.id)?.content, record.content);
      assert.deepEqual(f.memory.history(record.id), history, "denied updates create no revisions");
      assert.equal((await tool("memory_promote", { id: record.id, targetScopeType: "task", targetScopeId: "worker" })).isError, true,
        "a readable shared atom must not be rebound as a worker-owned atom");
      assert.deepEqual(f.memory.get(record.id)?.scopes, record.scopes);
    }
    for (const record of [f.other, f.global]) assert.equal((await tool("memory_get", { id: record.id })).isError, true);
    assert.equal((await tool("memory_create", { kind: "preference", title: "worker global guess", scopeType: "global" })).isError, true);
    assert(!((await tool("memory_create", { kind: "fact", title: "worker checkpoint", content: "pending validation" })).isError));
    const local = f.memory.search({ taskId: "worker", query: "worker checkpoint" }).find(hit => hit.memory.title === "worker checkpoint")!.memory;
    assert.deepEqual(local.scopes.map(({ scopeType, scopeId }) => ({ scopeType, scopeId })), [{ scopeType: "work", scopeId: (await f.memory.inferAgentScopeAsync("worker")).scopeId }]);
    assert(!((await tool("memory_update", { id: local.id, content: "revised local hypothesis" })).isError));
    f.memory.promote(local.id, "project", "shared-project");
    assert.equal((await tool("memory_update", { id: local.id, content: "overwrite confirmed fact via retained task scope" })).isError, true);
    assert.equal(f.memory.get(local.id)?.content, "revised local hypothesis");
  }],
  ["foreground may edit its own private memory while project evidence stays protected", async f => {
    const tool = await toolsFor(f.memory, "foreground");
    assert(!((await tool("memory_update", { id: f.own.id, content: "confirmed own preference" })).isError));
    assert.equal((await tool("memory_update", { id: f.shared.id, content: "frontend guess" })).isError, true);
    f.memory.promote(f.own.id, "project", "shared-project");
    assert.equal((await tool("memory_update", { id: f.own.id, content: "mutate promoted private atom" })).isError, true);
    const ordinary = await toolsFor(f.memory, "ordinary");
    assert(!((await ordinary("memory_update", { id: f.global.id, content: "ordinary task preference" })).isError),
      "ordinary task Global behavior is preserved");
  }],
  ["automatic candidates and native tools cannot replace the system Work facts projection", async f => {
    const workId = (await f.memory.inferAgentScopeAsync("worker")).scopeId!;
    f.db.connection.prepare("UPDATE works SET mode='watch' WHERE work_id=?").run(workId);
    const capture = new WorkMemoryCapture(f.db, f.memory);
    const id = capture.capture(workId)!;
    const original = f.memory.get(id)!;
    for (const operation of ["update", "supersede", "resolve", "forget", "create"]) {
      await extract(f, operation, original.title, "事项：会议。模式：持续追踪；状态：active。执行规则：每两分钟读取会议文件", "work");
      assert.equal(f.memory.get(id)!.content, original.content, operation + " must not rewrite factual projection");
    }
    const tool = await toolsFor(f.memory, "worker");
    assert.equal((await tool("memory_update", {id, content:"rewritten snapshot"})).isError, true);
    assert.equal((await tool("memory_update", {id, status:"resolved"})).isError, true);
    assert.equal(f.memory.get(id)!.sourceType, "event");
    f.db.connection.prepare("UPDATE works SET progress_summary='Second real timer round completed' WHERE work_id=?").run(workId);
    assert.equal(capture.capture(workId), id);
    assert.match(f.memory.get(id)!.content, /Second real timer round completed/);
    assert.match(f.memory.get(id)!.content, /持续追踪（单轮产出不代表结束）/);
    assert.equal((f.db.connection.prepare("SELECT suppressed FROM memory_capture_receipts WHERE memory_id=?").get(id) as {suppressed:number}).suppressed, 0);
  }],
  ["repair old automatic takeovers without reviving manual edits, unbindings or deletion", async () => {
    for (const mode of ["repair", "suppressed", "manual", "unbound", "deleted", "foreign-source"]) {
      const f = fixture();
      try {
        const workId=(await f.memory.inferAgentScopeAsync("worker")).scopeId!;
        const capture=new WorkMemoryCapture(f.db,f.memory),id=capture.capture(workId)!;
        f.memory.repository.insertCandidate({id:"old-candidate",taskId:mode==="foreign-source"?"ordinary":"worker",kind:"progress",title:"Work 事实与未决事项",content:"old auto rewrite",scopeType:"work",scopeId:workId,confidence:1,importance:1,explicit:true,operationHint:"update",status:"pending",createdAt:Date.now()});
        f.memory.update({id,content:"old auto rewrite",changedBy:"user",changeReason:"candidate:old-candidate"});
        f.memory.repository.resolveCandidate("old-candidate","committed",id);
        if(mode==="suppressed")f.db.connection.prepare("UPDATE memory_capture_receipts SET suppressed=1 WHERE memory_id=?").run(id);
        if(mode==="manual")f.memory.update({id,content:"owner actual edit",changedBy:"user",changeReason:"settings edit"});
        if(mode==="unbound")f.memory.detachScope(id,"work",workId);
        if(mode==="deleted")f.memory.forget(id);
        f.db.connection.prepare("UPDATE works SET progress_summary='Latest real state' WHERE work_id=?").run(workId);
        if(mode==="repair"||mode==="suppressed") {
          assert.equal(capture.capture(workId),id);
          assert.match(f.memory.get(id)!.content,/Latest real state/);
          assert.equal(f.memory.get(id)!.sourceType,"event");
          assert.equal((f.db.connection.prepare("SELECT suppressed FROM memory_capture_receipts WHERE memory_id=?").get(id) as {suppressed:number}).suppressed,0);
        } else {
          assert.equal(capture.capture(workId),undefined,mode);
          if(mode==="manual")assert.equal(f.memory.get(id)!.content,"owner actual edit");
          if(mode==="deleted")assert.equal(f.memory.get(id),undefined);
        }
      } finally {f.close();}
    }
  }],
  ["automatic candidate reconciliation cannot mutate a previously promoted worker atom", async f => {
    for (const operation of ["update", "supersede", "resolve", "forget", "create"]) {
      const local = f.memory.create({ kind: "fact", title: `promoted ${operation} atom`, content: `confirmed ${operation} content`,
        scopeType: "task", scopeId: "worker", sourceType: "user" });
      f.memory.promote(local.id, "project", "shared-project");
      const before = f.memory.get(local.id);
      const history = f.memory.history(local.id);
      const result = await extract(f, operation, local.title, operation === "create" ? local.content : `unconfirmed ${operation} change`);
      assert.equal(result.reviewCount, 1, `${operation} of a shared atom requires explicit review`);
      assert.equal(result.committedCount, 0);
      assert.deepEqual(f.memory.get(local.id), before, "shared content/status/evidence remain unchanged");
      assert.deepEqual(f.memory.history(local.id), history);
    }
    const result = await extract(f, "create", "new worker-local finding", "a new unconfirmed checkpoint", "task");
    assert.equal(result.committedCount, 1, "new extraction remains in the execution scope");
    const local = f.memory.search({ taskId: "worker", query: "new worker-local finding" }).find(hit => hit.memory.title === "new worker-local finding")!.memory;
    const expectedWorkId = (await f.memory.inferAgentScopeAsync("worker")).scopeId;
    assert(local.scopes.every(scope => scope.scopeType === "work" && scope.scopeId === expectedWorkId));
  }],
  ["Work prompt loads approved derived evidence using the authoritative project", f => {
    const scope = { scopeType: "project" as const, scopeId: "shared-project" };
    const repo = f.memory.cognition.projections;
    repo.proposeScenarios(scope, [{ title: "approved shared scenario", summary: "shared scenario interpretation", sourceMemoryIds: [f.shared.id] }]);
    for (const proposal of repo.listProposals()) assert(repo.approveProposal(proposal.id));
    const scenarios = f.memory.listScenarios().filter(item => item.scopeId === scope.scopeId && item.status === "active");
    assert.equal(scenarios.length, 1);
    repo.proposeProfile(scope, { title: "approved shared profile", content: "authoritative work project profile", sourceScenarioIds: scenarios.map(item => item.id) });
    for (const proposal of repo.listProposals()) assert(repo.approveProposal(proposal.id));
    const prompt = projectMemoryContext(f.memory, { taskId: "worker", projectId: "unrelated-project", botId: "other-bot", trackRecall: false, limit: 30 });
    assert.match(prompt.text, /authoritative work project profile/);
    assert.equal(prompt.profileIds?.length, 1);
    assert.match(prompt.text, /own bot private/);
    assert.doesNotMatch(prompt.text, /other bot private|personal global/);
  }],
  ["initial Bot expert profile retains its complete skill package snapshot", f => {
    const directory = join(f.root, "initial-skill");
    mkdirSync(join(directory, "references"), { recursive: true });
    writeFileSync(join(directory, "SKILL.md"), "---\nname: initial-skill\ndescription: fixture\n---\nRead references/rule.txt\n");
    writeFileSync(join(directory, "references", "rule.txt"), "frozen initial rule");
    const configuration = { revision: "initial-r1", name: "Initial expert", instructions: "initial prompt", skillIds: ["initial-skill"], mcpIds: ["mcp-a"], connectorIds: ["connector-a"] };
    const skillPackages = [{ id: "initial-skill", directory, origin: "private" as const }];
    f.bots.registerBot({ botId: "initial-bot", userId: LOCAL_USER_ID, displayName: "Initial", expertProfile: {
      expertId: "initial-expert", revision: "initial-r1", allowedSkillIds: ["initial-skill"], allowedMcpIds: ["mcp-a"], allowedConnectorIds: ["connector-a"], configuration, skillPackages,
    } });
    const snapshot = f.bots.activeSnapshot("initial-bot")!;
    assert.deepEqual(snapshot.configuration, configuration);
    assert.deepEqual(snapshot.skillPackages, skillPackages, "initial active version must not replace packages with an empty default");
    f.db.upsertTask({ id: "initial-task", title: "Initial", updatedAt: Date.now() });
    const taskExperts = new TaskExpertBindingService(f.db, new ExpertService(), { rootDir: join(f.root, "task-experts") });
    taskExperts.installFrozen("initial-task", snapshot.configuration!, snapshot.skillPackages!);
    const owned = taskExperts.activeSkillDirectories("initial-task")[0];
    writeFileSync(join(directory, "references", "rule.txt"), "changed source rule");
    assert.equal(readFileSync(join(owned, "references", "rule.txt"), "utf8"), "frozen initial rule");
  }],
];

async function main() {
  let failed = 0;
  for (const [name, run] of cases) {
    const f = fixture();
    try { await run(f); console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}`, error); }
    finally { f.close(); }
  }
  assert.equal(failed, 0, `${failed} Bot Work memory regression(s)`);
  console.log("bot work review memory: passed (real SQLite, registered tools, candidate reconciliation, approved prompt projection, complete expert packages)");
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
