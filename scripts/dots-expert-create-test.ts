/**
 * Dots 创建专家 + 同轮委派附专家。
 *
 * 断言的是用户能看到的行为：Dots 能在对话里建专家，建完立刻可用，
 * 并且「建个专家来核对表格」这种用户没说出专家名的同一轮请求能真的派出去，
 * 而「名字对不上」的普通委派仍然被拦。
 *
 * 用真实 AgentService（隔离的 HOME + 真实写入 ~/.mybuddy/plugins/experts），
 * 不用假代理：否则「专家目录其实没落盘」会被测成通过。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DotsExecutionCatalog } from "../src/main/dots/DotsCapabilityRequirements";

const root = mkdtempSync(join(realpathSync.native(tmpdir()), "dots-expert-"));
process.env.USERPROFILE = root;
process.env.HOME = root;
mkdirSync(join(root, ".mybuddy", "plugins", "mcp"), { recursive: true });
const spaceDir = join(root, "client");
mkdirSync(spaceDir);
writeFileSync(join(spaceDir, "contract.txt"), "付款条件：尾款在最终验收后结清。");

const { dotsAvailableActions } = await import("../src/main/dots/DotsExtension");
const { DOTS_TASK_ID } = await import("../src/shared/dots");
const { AppDatabase } = await import("../src/main/db/AppDatabase");
const { DotsActions } = await import("../src/main/dots/DotsActions");
const { DotsDelegations } = await import("../src/main/dots/DotsDelegations");
const { dotsExecutionConfiguration } = await import("../src/main/dots/DotsCapabilityRequirements");
const { createAgentDurableFixture } = await import("./agent-durable-fixture");

const db = new AppDatabase(join(root, "app.db"));
new (await import("../src/main/artifact/ArtifactRepository")).ArtifactRepository(db.connection);
db.openDots();
const fixture = await createAgentDurableFixture(root, db, () => [{ type: "text", text: "已收到。" }]);
const agent = fixture.agent;
const journal = new DotsDelegations(db.connection, (...args) => agent.dotsSubmission(...args), () => {});
const actions = new DotsActions(db, agent, {
  link: (...args) => journal.link(...args), list: () => journal.list(), changed: () => journal.refresh(),
  failed: (...args) => journal.failed(...args),
});
agent.setDotsActions(actions);
const space = db.createSpace({ name: "专家空间", path: spaceDir });
const source = "dots-user-expert-1";
let passed = 0;
function check(label: string, condition: unknown): void {
  assert.ok(condition, label);
  passed += 1;
  console.log(`  ✓ ${label}`);
}

try {
  // ── 0) 工具 schema 必须真的暴露 experts / create_expert ────────────────────
  const available = dotsAvailableActions(undefined);
  check("dotsAvailableActions 同时暴露 experts 与 create_expert",
    available.includes("experts") && available.includes("create_expert"));

  // ── 1) 纯函数：同轮新建专家的信任放行，目录存在性仍然强制 ────────────────────
  const catalog: DotsExecutionCatalog = {
    defaultMode: "general",
    modes: [{ id: "general", label: "通用", presets: [], skills: [], mcp: [] }],
    experts: [{ id: "expert-contract", label: "合同审校" }],
    connectors: [],
  } as DotsExecutionCatalog;
  const intent = "建个专家来核对表格";
  const selection = { expertId: "expert-contract", authorizationQuote: intent };
  assert.throws(() => dotsExecutionConfiguration(selection, intent, catalog), /本轮原话没有明确授权选择专家/);
  const trusted = dotsExecutionConfiguration(selection, intent, catalog, { trustedExpertIds: new Set(["expert-contract"]) });
  check("同一轮新建的专家 id：跳过原话字面匹配后返回该专家", trusted.expertId === "expert-contract");
  assert.throws(() => dotsExecutionConfiguration({ ...selection, expertId: "expert-missing" }, intent, catalog,
    { trustedExpertIds: new Set(["expert-missing"]) }), /在所选工作空间不可用/, "信任不放宽目录存在性校验");
  check("信任列表不放宽目录存在性（不存在的专家仍报不可用）", true);

  // ── 2) experts / create_expert ───────────────────────────────────────────
  const initial = await actions.execute(DOTS_TASK_ID, source, { action: "experts" }, "看看有哪些专家") as
    { experts: Array<{ id: string; name: string }> };
  check("全新环境 experts 返回空列表", initial.experts.length === 0);

  const created = await actions.execute(DOTS_TASK_ID, source, {
    action: "create_expert",
    name: "合同审校",
    expertDescription: "检查采购合同的付款与违约条款。",
    expertInstructions: "只核对付款条件与违约条款，逐条列出问题与依据。",
  }, "帮我创建一个叫『合同审校』的专家，专门检查采购合同付款与违约条款") as
    { expert: { id: string; name: string; enabled: boolean; installed: boolean }; packagePath: string };
  check("create_expert 返回新专家 id 与包路径", Boolean(created.expert.id) && Boolean(created.packagePath));
  check("新专家默认启用且已安装", created.expert.enabled && created.expert.installed);
  check("专家真的落盘（AgentService 列表能查到）", agent.listExperts().some((expert) => expert.id === created.expert.id));

  const listed = await actions.execute(DOTS_TASK_ID, source, { action: "experts" }, "看看有哪些专家") as
    { experts: Array<{ id: string; name: string; enabled: boolean }> };
  check("新建后 experts 立即列出它", listed.experts.some((expert) => expert.id === created.expert.id));
  const catalogAfter = agent.listDotsExecutionConfigurations(space.id);
  check("新建后执行配置目录立即包含它（无需重开）", catalogAfter.experts.some((expert) => expert.id === created.expert.id));

  await assert.rejects(() => actions.execute(DOTS_TASK_ID, source, {
    action: "create_expert", name: "合同审校", expertDescription: "重复", expertInstructions: "重复",
  }, "再建一个同名专家"), /同名专家已存在/, "重名必须拒绝");
  check("重名专家被拒绝且不覆盖已有专家", agent.listExperts().filter((expert) => expert.name === "合同审校").length === 1);

  await assert.rejects(() => actions.execute(DOTS_TASK_ID, source, {
    action: "create_expert", name: "预算复核",
  }, "建一个预算复核专家"), /专家描述/, "缺必填字段必须明确报错");
  check("缺专家描述时明确报错，不创建半成品", !agent.listExperts().some((expert) => expert.name === "预算复核"));

  // ── 3) 委派：不存在的专家不产生空壳任务 ───────────────────────────────────
  const tasksBefore = db.listNonTrashedTasks().map((task) => task.id).sort();
  const quote = "建个专家来核对表格";
  const originalText = quote + "，只查付款条款。";
  await assert.rejects(() => actions.execute(DOTS_TASK_ID, source, {
    action: "delegate", spaceId: space.id, text: "核对合同付款条款", assignmentQuote: quote,
    executionConfiguration: { expertId: "expert-absent", authorizationQuote: quote },
  }, originalText), /在所选工作空间不可用/);
  check("附不存在的专家 → 明确报错", true);
  assert.deepEqual(db.listNonTrashedTasks().map((task) => task.id).sort(), tasksBefore, "失败路径不能留下空壳任务");
  check("失败路径不创建空壳任务", true);

  // ── 4) 用户没说出专家名：非信任路径（另一条消息）必须被拦 ────────────────────
  // 信任名单按消息来源索引：同一条消息里建过的专家才放行，换一条消息照样要原话对得上。
  const otherSource = "dots-user-expert-2";
  await assert.rejects(() => actions.execute(DOTS_TASK_ID, otherSource, {
    action: "delegate", spaceId: space.id, text: "核对合同付款条款", assignmentQuote: quote,
    executionConfiguration: { expertId: created.expert.id, authorizationQuote: quote },
  }, originalText), /本轮原话没有明确授权选择专家/);
  check("另一条消息里没建过它，学名对不上原话仍被拦", db.listNonTrashedTasks().every((task) => task.expertId !== created.expert.id));

  // ── 5) 同一轮先建后派：信任名单让这一轮真的派出去 ───────────────────────────
  const teammate = await actions.execute(DOTS_TASK_ID, source, {
    action: "create_expert",
    name: "Alpha Reviewer",
    expertDescription: "只做表格核对。",
    expertInstructions: "逐行核对表格数字与合计。",
  }, "先建一个专门核对表格的角色") as { expert: { id: string; name: string } };
  const delegated = await actions.execute(DOTS_TASK_ID, source, {
    action: "delegate", spaceId: space.id, text: "核对该表格的合计", assignmentQuote: quote,
    executionConfiguration: { expertId: teammate.expert.id, authorizationQuote: quote },
  }, originalText) as { id: string; expertId?: string; expertName?: string | null; receipt?: unknown };
  const task = db.getTask(delegated.id);
  check("同一轮先 create_expert 再 delegate → 任务持久化该 expertId", task?.expertId === teammate.expert.id);
  check("委派回执带上 expertId 与专家名", delegated.expertId === teammate.expert.id && delegated.expertName === "Alpha Reviewer");
  if (delegated.receipt) await agent.waitForSubmission(delegated.receipt as never);

  console.log(`\ndots-expert-create: ${passed} checks PASS`);
} finally {
  await actions.closeFileWatches();
  journal.close();
  await journal.drain();
  await fixture.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
