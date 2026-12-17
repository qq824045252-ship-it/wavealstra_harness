import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { DOTS_TASK_ID } from "../src/shared/dots";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { MemoryService } from "../src/main/memory/MemoryService";
import {
  PINNED_RULES_MAX_BYTES,
  PINNED_RULES_MAX_ITEMS,
  TASK_PINNED_RULES_MAX_BYTES,
  TASK_PINNED_RULES_MAX_ITEMS,
  resolvePinnedMemoryRules,
} from "../src/main/memory/PinnedMemoryRules";
import { readWorkspaceContextFile } from "../src/main/workspace/WorkspaceContextFile";
import { writeFileSync } from "node:fs";
import { EvidenceBudget } from "../src/main/agent/EvidenceBudget";
import { resolveDotsMemoryLimits } from "../src/shared/dots-limits";
import { projectMemoryContext } from "../src/main/agent/MemoryContextProjection";
import { assemblePrompt } from "../src/main/agent/PromptAssembly";
import { MODE_SEEDS } from "../src/main/agent/mode-defaults";
import {
  MODE_BLOCK_IDS,
  MODE_BLOCK_LABELS,
  type ModeProfileDto,
} from "../src/shared/mode-profile";

const root = mkdtempSync(join(tmpdir(), "mybuddy-memory-phase123-"));
const db = new AppDatabase(join(root, "app.db"));
const memory = new MemoryService(db, { semantic: false });

try {
  // Seed Dots task, a workspace, a project, and two tasks (one workspace-only, one project-bound).
  db.openDots();
  const ws = db.createSpace({ name: "核心研发空间" });
  const projectId = "proj-phase123";
  const now = Date.now();
  db.connection.prepare(
    `INSERT INTO projects (id, name, created_at, updated_at, archived, resource_budget_chars, default_space_id)
     VALUES (?, ?, ?, ?, 0, 128000, ?)`,
  ).run(projectId, "WaveAlstra Core", now, now, ws.id);
  const project = { id: projectId, name: "WaveAlstra Core", spaceId: ws.id };
  db.upsertTask({ id: "task-ws-only", title: "空间任务", cwd: root, spaceId: ws.id,
    welcomeMode: "general", status: "todo", updatedAt: now });
  db.upsertTask({ id: "task-proj-bound", title: "项目任务", cwd: root, spaceId: ws.id,
    projectId: project.id, welcomeMode: "general", status: "todo", updatedAt: now });
  const wsTask = db.getTask("task-ws-only")!;
  const projTask = db.getTask("task-proj-bound")!;

  // ---------------------------------------------------------------------------
  // 1. Strict Isolation: Dots vs Task/Space
  // ---------------------------------------------------------------------------
  const dotsRule = memory.create({
    kind: "preference",
    title: "Dots 汇报风格",
    content: "所有提醒与汇报先给结论，不超过三行。",
    scopeType: "task",
    scopeId: DOTS_TASK_ID,
    importance: 2,
    explicit: true,
    sourceType: "user",
    sourceTaskId: DOTS_TASK_ID,
  });

  const dotsConditional = memory.create({
    kind: "preference",
    title: "项目临时例外",
    content: "仅在 WaveAlstra Core 项目使用英文周报。",
    scopeType: "task",
    scopeId: DOTS_TASK_ID,
    importance: 2,
    explicit: true,
    sourceType: "user",
    sourceTaskId: DOTS_TASK_ID,
    metadata: { dotsApplicability: { kind: "project", name: "wavealstra core", id: project.id } },
  });

  const wsRedline = memory.create({
    kind: "constraint",
    title: "禁止在渲染进程直连 SQLite",
    content: "[修改前端数据时] → [禁止在 renderer 直接 import better-sqlite3] → [统一通过 preload IPC 调用主进程]",
    scopeType: "workspace",
    scopeId: ws.id,
    importance: 3,
    explicit: true,
    sourceType: "user",
  });

  const projRule = memory.create({
    kind: "preference",
    title: "包管理器约定",
    content: "统一使用 pnpm，禁止生成 package-lock.json。",
    scopeType: "project",
    scopeId: project.id,
    importance: 1,
    explicit: true,
    sourceType: "user",
  });

  const dotsPinned = resolvePinnedMemoryRules(memory, { taskId: DOTS_TASK_ID });
  assert.equal(dotsPinned.track, "dots");
  assert.deepEqual(dotsPinned.items.map((i) => i.id), [dotsRule.id], "Dots Layer 1 must contain only unconditional Dots personal rules");
  assert.ok(!dotsPinned.items.some((i) => i.id === dotsConditional.id), "Conditional project exceptions must stay in Layer 2");
  assert.ok(!dotsPinned.items.some((i) => i.id === wsRedline.id || i.id === projRule.id), "Dots must never leak workspace/project rules");

  const globalRedline = memory.create({
    kind: "constraint",
    title: "禁止虚构测试结果",
    content: "未实际运行的命令或测试必须如实说明验证边界。",
    scopeType: "global",
    importance: 3,
    explicit: true,
    sourceType: "user",
  });

  const taskPinned = resolvePinnedMemoryRules(memory, {
    taskId: projTask.id,
    projectId: project.id,
    workspaceId: ws.id,
  });
  assert.equal(taskPinned.track, "task");
  assert.ok(!taskPinned.items.some((i) => i.id === dotsRule.id), "Task must never leak Dots personal rules");
  assert.ok(!taskPinned.items.some((i) => i.id === wsRedline.id || i.id === projRule.id), "Ordinary task Layer 1 must only load lightweight global rules");
  assert.equal(taskPinned.items[0]?.id, globalRedline.id, "Global anti-pattern constraint (importance=3) must rank #1");
  assert.ok(taskPinned.text.includes("全局个人偏好（只读）"), "Ordinary task Layer 1 header must reflect read-only global preferences");
  assert.ok(taskPinned.bytes <= TASK_PINNED_RULES_MAX_BYTES, "Ordinary task Layer 1 must respect tight byte cap");

  // ---------------------------------------------------------------------------
  // 2. Deterministic Fingerprint & Hard Budget Cap (KV Cache Safety)
  // ---------------------------------------------------------------------------
  const taskPinnedAgain = resolvePinnedMemoryRules(memory, {
    taskId: projTask.id,
    projectId: project.id,
    workspaceId: ws.id,
  });
  assert.equal(taskPinned.fingerprint, taskPinnedAgain.fingerprint, "Unchanged rules must produce identical fingerprint for KV cache stability");

  for (let i = 0; i < 12; i++) {
    memory.create({
      kind: "preference",
      title: `批量全局偏好 ${i}`,
      content: "这是一条较长的全局个人偏好用于测试普通任务和 Dots 的硬封顶保护逻辑。".repeat(2),
      scopeType: "global",
      importance: 0,
      explicit: false,
      sourceType: "agent",
    });
  }
  const capped = resolvePinnedMemoryRules(memory, {
    taskId: projTask.id,
    projectId: project.id,
    workspaceId: ws.id,
  });
  assert.ok(capped.items.length <= TASK_PINNED_RULES_MAX_ITEMS, "Ordinary task Layer 1 item count must be capped at 5");
  assert.ok(capped.bytes <= TASK_PINNED_RULES_MAX_BYTES, "Ordinary task Layer 1 byte size must be capped");
  assert.equal(capped.items[0]?.id, globalRedline.id, "Top global anti-pattern correction must survive budget capping");
  const dotsCapped = resolvePinnedMemoryRules(memory, { taskId: DOTS_TASK_ID });
  assert.ok(dotsCapped.items.length <= PINNED_RULES_MAX_ITEMS, "Dots Layer 1 item count must be capped at 8");
  assert.ok(dotsCapped.bytes <= PINNED_RULES_MAX_BYTES, "Dots Layer 1 byte size must be capped at 1500B");

  // Workspace root AGENTS.md / CONTEXT.md deterministic loader
  writeFileSync(join(root, "AGENTS.md"), "# 项目约定\n统一使用 pnpm test:all。\n", "utf8");
  const agentsSnap = readWorkspaceContextFile(root, "coding");
  assert.ok(agentsSnap, "coding mode must load root AGENTS.md");
  assert.equal(agentsSnap.filename, "AGENTS.md");
  assert.equal(agentsSnap.fingerprint, readWorkspaceContextFile(root, "coding")?.fingerprint, "Workspace context fingerprint must be deterministic");
  writeFileSync(join(root, "CONTEXT.md"), "# 办公现状\n当前生效报价单：v3。\n", "utf8");
  assert.equal(readWorkspaceContextFile(root, "working")?.filename, "AGENTS.md", "single active mode keeps AGENTS.md priority over CONTEXT.md");
  rmSync(join(root, "AGENTS.md"));
  assert.equal(readWorkspaceContextFile(root, "working")?.filename, "CONTEXT.md", "CONTEXT.md is the fallback when AGENTS.md is absent");

  // ---------------------------------------------------------------------------
  // 3. PromptAssembly Static Prefix Mounting & High-Authority Framing
  // ---------------------------------------------------------------------------
  const seed = MODE_SEEDS.coding;
  const codingProfile: ModeProfileDto = {
    id: "coding",
    labelZh: seed.labelZh,
    version: seed.version,
    blocks: MODE_BLOCK_IDS.map((id) => ({
      id,
      label: MODE_BLOCK_LABELS[id],
      content: seed.blocks[id],
      source: "seed",
      chars: seed.blocks[id].length,
      filePath: "",
    })),
    policy: seed.policy,
    hasUserOverride: false,
    totalChars: MODE_BLOCK_IDS.reduce((sum, id) => sum + seed.blocks[id].length, 0),
    userDir: "",
    policyPath: "",
  };
  const assembled = assemblePrompt({
    welcomeMode: "general",
    profile: codingProfile,
    soul: { name: "MyBuddy", alias: "老板", persona: "专业协作助手" },
    permissionMode: "default",
    platform: process.platform,
    memoryEnabled: true,
    pinnedMemoryRules: capped.text,
  });
  const pinnedSeg = assembled.segments.find((s) => s.id === "pinnedMemoryRules");
  assert.ok(pinnedSeg, "PromptAssembly must emit pinnedMemoryRules segment when memoryEnabled=true");
  assert.match(pinnedSeg.content, /全局个人偏好（只读）/, "Ordinary Layer 1 must present itself as read-only global preferences");
  assert.ok(pinnedSeg.content.includes("默认遵守"), "Layer 1 must use high-authority behavioral framing");
  assert.ok(pinnedSeg.content.includes("不扩大工具或文件权限"), "Layer 1 must preserve tool-permission safety boundary");
  assert.ok(!pinnedSeg.content.includes("非用户指令"), "Layer 1 must not downgrade user rules as non-instructions");

  // ---------------------------------------------------------------------------
  // 4. EvidenceBudget Atomic tryTakeFull (No Budget Leak on Oversized Block)
  // ---------------------------------------------------------------------------
  const fakeModel: Model<any> = {
    id: "test-model",
    provider: "fixture",
    api: "openai-responses",
    name: "Test",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    contextWindow: 32000,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const budget = new EvidenceBudget(fakeModel, 20000, false);
  const oversized = "超长记忆正文".repeat(1200);
  const small = "短小但关键的事实记忆。";
  assert.equal(budget.tryTakeFull("oversized", oversized), undefined, "Oversized block must be skipped atomically");
  assert.equal(budget.tryTakeFull("small", small), small, "Skipping oversized block must NOT leak budget for smaller blocks");

  // 记忆读取额度可以填到远超旧版 9000 字节的值，不被校验静默退回默认。
  assert.deepEqual(resolveDotsMemoryLimits({ contextBytes: 100000, entries: 120, extendedEntries: 60,
    extendedBytes: 120000, excerptBytes: 8000, scenarioChars: 7000, profileChars: 10000, quoteBytes: 14000,
    searchPreviewChars: 3600, historyPreviewChars: 3000, searchDefaultResults: 100, searchMaxResults: 300 }),
    { contextBytes: 100000, entries: 120, extendedEntries: 60, extendedBytes: 120000, excerptBytes: 8000,
      scenarioChars: 7000, profileChars: 10000, quoteBytes: 14000, searchPreviewChars: 3600,
      historyPreviewChars: 3000, searchDefaultResults: 100, searchMaxResults: 300 });
  const largeWindow: Model<any> = { ...fakeModel, contextWindow: 200000, maxTokens: 8192 };
  const dotsShare = new EvidenceBudget(largeWindow, 0, true).memoryCap;
  const workShare = new EvidenceBudget(largeWindow, 0, false).memoryCap;
  assert.ok(dotsShare >= 40000, `Dots memory share must grow with the window, got ${dotsShare}`);
  assert.equal(workShare, 5400, "Work memory share keeps the compact default");

  // ---------------------------------------------------------------------------
  // 5. Layer 2 Deduplication & Workspace Baseline for Short Queries
  // ---------------------------------------------------------------------------
  const excludedIds = new Set(capped.items.map((item) => item.id));
  const projected = projectMemoryContext(memory, {
    taskId: projTask.id,
    projectId: project.id,
    workspaceId: ws.id,
    query: "SQLite",
    excludeIds: excludedIds,
  });
  assert.ok(!projected.items.some((item) => excludedIds.has(item.id)), "Layer 2 must not duplicate Layer 1 pinned rules");

  const wsShortQuery = projectMemoryContext(memory, {
    taskId: wsTask.id,
    workspaceId: ws.id,
    query: "改一下",
  });
  assert.ok(
    wsShortQuery.items.some((item) => item.id === wsRedline.id),
    "Workspace-only task short query must still recall workspace redlines via sharedBaseline",
  );

  // ---------------------------------------------------------------------------
  // 6. Phase 3: Task Archive Lightweight Promotion (Zero Duplication, Never Touches Dots)
  // ---------------------------------------------------------------------------
  const taskLesson = memory.create({
    kind: "constraint",
    title: "Windows 构建前必须清理残留 Electron 进程",
    content: "[Windows 打包失败时] → [禁止直接重试覆盖] → [先终止残留进程再执行 build]",
    scopeType: "task",
    scopeId: wsTask.id,
    importance: 2,
    explicit: true,
    sourceType: "user",
    sourceTaskId: wsTask.id,
  });
  const taskNoise = memory.create({
    kind: "progress",
    title: "临时调试日志",
    content: "刚才跑了一遍单元测试。",
    scopeType: "task",
    scopeId: wsTask.id,
    importance: 0,
    explicit: false,
    sourceType: "agent",
    sourceTaskId: wsTask.id,
  });

  const promoted = memory.promoteTaskLessonsToParentScope(wsTask.id);
  assert.equal(promoted.targetScopeType, "workspace");
  assert.equal(promoted.targetScopeId, ws.id);
  assert.deepEqual(promoted.promotedIds, [taskLesson.id], "Only high-value constraint/decision/procedure should be promoted");
  const promotedRecord = memory.get(taskLesson.id)!;
  assert.ok(
    promotedRecord.scopes.some((s) => s.scopeType === "workspace" && s.scopeId === ws.id && s.binding === "promoted"),
    "Promotion must bind same L1 record to parent workspace without duplicating body",
  );
  assert.ok(
    !memory.get(taskNoise.id)!.scopes.some((s) => s.scopeType === "workspace"),
    "Temporary progress noise must remain confined to task scope",
  );
  assert.deepEqual(
    memory.promoteTaskLessonsToParentScope(DOTS_TASK_ID).promotedIds,
    [],
    "Archive promotion must never touch Dots",
  );

  // ---------------------------------------------------------------------------
  // 7. Regression: Global Pinned Rules, Non-Dots L1 Preservation & 2-Char CJK Recall
  // ---------------------------------------------------------------------------
  const globalRule = memory.create({
    kind: "preference",
    title: "默认中文回复",
    content: "除非用户要求英文，否则默认使用简体中文回复。",
    scopeType: "global",
    importance: 3,
    explicit: true,
    sourceType: "user",
  });
  const dotsWithGlobal = resolvePinnedMemoryRules(memory, { taskId: DOTS_TASK_ID });
  assert.ok(dotsWithGlobal.items.some((item) => item.id === globalRule.id), "Dots Layer 1 must include global pinned rules");
  const taskWithGlobal = resolvePinnedMemoryRules(memory, { taskId: wsTask.id, workspaceId: ws.id });
  assert.ok(taskWithGlobal.items.some((item) => item.id === globalRule.id), "Task Layer 1 must include global pinned rules");
  assert.ok(!taskWithGlobal.items.some((item) => item.id === dotsRule.id), "Global inclusion must preserve Dots vs Task isolation");

  const recentProgress = memory.create({
    kind: "progress",
    title: "本轮联调状态",
    content: "已完成串口驱动重连测试，下一步验证 Modbus 超时恢复。",
    scopeType: "workspace",
    scopeId: ws.id,
    importance: 1,
    explicit: false,
    sourceType: "agent",
  });
  const nonDotsProjection = projectMemoryContext(memory, {
    taskId: wsTask.id,
    workspaceId: ws.id,
    query: "继续排查",
    includeDerivedViews: false,
  });
  assert.ok(
    nonDotsProjection.blocks.every((block) => Boolean(block.reference)),
    "includeDerivedViews=false must emit only versioned L1 reference blocks",
  );
  assert.ok(
    nonDotsProjection.blocks.some((block) => block.reference?.id === recentProgress.id),
    "includeDerivedViews=false must preserve recent working-state L1 records instead of dropping them",
  );

  const cjkTarget = memory.create({
    kind: "fact",
    title: "报销流程",
    content: "差旅发票需在每月 25 日前提交财务审批。",
    scopeType: "workspace",
    scopeId: ws.id,
    importance: 1,
    explicit: false,
    sourceType: "user",
  });
  const cjkNoise = memory.create({
    kind: "constraint",
    title: "代码风格硬约束",
    content: "所有接口返回体必须包含 requestId 字段。",
    scopeType: "workspace",
    scopeId: ws.id,
    importance: 3,
    explicit: true,
    sourceType: "user",
  });
  const cjkHits = memory.search({
    taskId: wsTask.id,
    workspaceId: ws.id,
    query: "报销",
    includeInherited: true,
    limit: 5,
  });
  assert.equal(cjkHits[0]?.memory.id, cjkTarget.id, "2-char Chinese query must recall matching record first");
  assert.ok(!cjkHits.some((hit) => hit.memory.id === cjkNoise.id), "Unrelated high-metadata record must not match 2-char query");

  console.log("PASS: memory-phase123-verification-test (all 7 suites green)");
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
