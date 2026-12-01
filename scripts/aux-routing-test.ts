/**
 * aux-routing-test —— 受 Core 托管时，辅助生成必须转发给宿主，而不是就地抛错。
 *
 * 这条断言盯的是一个真实事故：`isolated-client`（Core 托管的 Main）下
 * `durableModels` / `modelRuntime` 必为 undefined，增强、专家草稿、Dots 播报、
 * 选区改写全都在主进程直接抛「模型运行时尚未初始化」或「所选模型不在可用范围」，
 * 渲染层只显示一句「增强失败，请重试」。类型层看不出来（同一个类两用），
 * 实机也不容易复现，所以用假 Core 客户端把「是否转发」钉成行为断言。
 *
 * 不建真实 Core、不发模型请求：只验证主进程的转发决策与请求形状。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const root = mkdtempSync(join(tmpdir(), "aux-routing-"));
process.env.USERPROFILE = root;
process.env.HOME = root;

const { AppDatabase } = await import("../src/main/db/AppDatabase");
const { AgentService } = await import("../src/main/agent/AgentService");

interface Submitted {
  executionId: string;
  kind: string;
  taskId: string;
  payload: Record<string, unknown>;
}

/** 只实现 AgentService 用到的那一小块：submitExecution 立即回执 completed。 */
function fakeCore(calls: Submitted[], result: string) {
  return {
    isClosed: false,
    onCoreEvent: () => () => {},
    submitExecution: async (input: Submitted) => {
      calls.push(input);
      return { status: "ok", execution: { status: "completed", result } };
    },
  } as never;
}

const db = new AppDatabase(join(root, "app.db"));
const calls: Submitted[] = [];
const agent = await AgentService.open(db, undefined, {
  executionMode: "isolated-client",
  coreClient: () => fakeCore(calls, "OK"),
});

let passed = 0;
const ok = (check: () => void, label: string): void => {
  try { check(); } catch (error) { throw new Error(`断言失败：${label}`, { cause: error }); }
  passed += 1;
  console.log(`  ✓ ${label}`);
};

// —— 一次性文本生成（提示词增强 / 专家草稿 / Dots 播报共用） ——
const text = await (agent as unknown as {
  runAuxiliaryText: (input: Record<string, unknown>) => Promise<string>;
}).runAuxiliaryText({
  id: `enhance:${randomUUID()}`, kind: "prompt-enhance", cwd: root,
  instructions: "只输出 OK", prompt: "## 用户原始输入\n你好", thinking: "off",
});
ok(() => assert.equal(text, "OK"), "受 Core 托管时辅助生成返回宿主结果，而不是抛「尚未初始化」");
ok(() => assert.equal(calls.length, 1), "辅助生成只提交一次 pi_control");
ok(() => assert.equal(calls[0].kind, "pi_control"), "走 pi_control 通道（Rust 侧无需新 kind）");
ok(() => assert.equal(calls[0].payload.controlAction, "auxiliaryText"), "controlAction=auxiliaryText");
const request = calls[0].payload.request as Record<string, unknown>;
ok(() => assert.equal(request.kind, "prompt-enhance"), "kind 原样下发，宿主据此区分 authoring / dots-report");
ok(() => assert.equal(request.prompt, "## 用户原始输入\n你好"), "prompt 原样下发");
ok(() => assert.equal(request.instructions, "只输出 OK"), "instructions 原样下发");
ok(() => assert.equal(calls[0].taskId, "__auxiliary__"), "无父任务时用占位 taskId（Core 只要求非空）");

// —— 选区改写（HTML / Office AI 编辑） ——
calls.length = 0;
const edited = await agent.proposeHtmlEdit("magpie/opencode-go/deepseek-v4-flash", "<b>x</b>", "加粗", new AbortController().signal);
ok(() => assert.equal(edited, "OK"), "选区改写同样走宿主通道");
ok(() => assert.equal(calls[0].payload.controlAction, "proposeSelectedEdit"), "controlAction=proposeSelectedEdit");
const edit = calls[0].payload.request as Record<string, unknown>;
ok(() => assert.equal(edit.html, "<b>x</b>"), "html 原样下发");
ok(() => assert.equal(edit.officeSelection, undefined), "HTML 场景不带 officeSelection");

// —— 用户的真实入口：✨ 触发的 enhance:prompt ——
// 上一条只证明「文本生成会转发」；这里走完整链路（PromptEnhancementService 组装
// 环境 → generate → 转发），覆盖 ✨ 按钮实际调用的路径。
calls.length = 0;
const enhanced = await agent.enhancePrompt({ surface: "new-task", input: "帮我看看这个报错" });
ok(() => assert.equal(enhanced.text, "OK"), "enhancePrompt 在 Core 托管下返回宿主结果");
ok(() => assert.equal(calls[0].payload.controlAction, "auxiliaryText"), "增强走 auxiliaryText");
const enhanceRequest = calls[0].payload.request as Record<string, unknown>;
ok(() => assert.equal(enhanceRequest.kind, "prompt-enhance"), "增强的 kind 正确");
ok(() => assert.match(String(enhanceRequest.prompt), /帮我看看这个报错/), "用户原文进入 prompt");
ok(() => assert.match(String(enhanceRequest.instructions), /Prompt Enhance/), "系统指令带到宿主侧");

// —— 未迁移路径：必须给出「尚未迁移到 Core 执行通道」，而不是假装启动没完成 ——
// 对话分支是同一批漏网路径（三个方法都只碰 durableBots）。措辞统一后，
// 用户看到的是「这个能力还没迁移」，而不是「执行服务尚未初始化」这种误导。
const branchError = await agent.previewConversationBranch({} as never).then(
  () => undefined,
  (error: unknown) => error as Error,
);
ok(() => assert.ok(branchError), "对话分支预览在 Core 托管下必须失败");
ok(() => assert.match(branchError!.message, /尚未迁移到 Core 执行通道/),
  `未迁移路径的报错点明原因（拿到：${branchError?.message ?? "无错误"}）`);
ok(() => assert.doesNotMatch(branchError!.message, /尚未初始化/), "不再用「尚未初始化」掩盖未迁移");

// —— BTW：Core 托管下必须走 pi_control，而不是抛「宿主执行器缺失」 ——
calls.length = 0;
await agent.startBtw({ btwId: "btw-probe-1", parentTaskId: "task-1" } as never);
ok(() => assert.equal(calls[0]?.payload.controlAction, "btw"), "BTW 走 pi_control");
ok(() => assert.equal(calls[0]?.payload.op, "start"), "BTW 命令带 op");
ok(() => assert.equal(calls[0]?.payload.btwId, "btw-probe-1"), "BTW 命令带 btwId");
calls.length = 0;
await agent.btwAbort("btw-probe-1");
ok(() => assert.equal(calls[0]?.payload.op, "abort"), "BTW abort 同样走通道");

console.log(`aux-routing: passed=${passed}`);
await db.close();
process.exit(0);
