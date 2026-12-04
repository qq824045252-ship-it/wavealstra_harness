import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DOTS_TASK_ID, type DotsAssistantReply, type DotsTaskOutput } from "../src/shared/dots";
import { resolveDotsPreferences } from "../src/shared/dots-settings";
import { AppDatabase, CURRENT_DATABASE_SCHEMA_VERSION } from "../src/main/db/AppDatabase";
import { deliverCoreDotsReplies } from "../src/main/dots/CoreDotsReplyDriver";
import { DotsActivity } from "../src/main/dots/DotsActivity";
import { DotsDelegations } from "../src/main/dots/DotsDelegations";
import { initializeCoreDatabase, shutdownCoreWorker } from "../src/main/platform/core-client";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";

const root = mkdtempSync(join(tmpdir(), "mybuddy-core-dots-loop-"));
const exe = resolve(process.argv[2] ?? locateRuntimeAudit(process.cwd()) ?? "");
const dbPath = join(root, "app.db");

await initializeCoreDatabase(exe, root, dbPath, CURRENT_DATABASE_SCHEMA_VERSION);
const db = await AppDatabase.open(dbPath, {
  runtimeAuditExecutable: exe,
  runtimeAuditSupervised: true,
  readonly: true,
});

try {
  const core = db.runtimeAuditReader!;
  const nowBase = Date.now();
  const spaceId = "sp-google";
  const taskId = "task-mail-1";
  const opId = "op-mail-1";
  const sourceId = "dots-msg-1";

  await db.writeWorkspaceUpsert({ id: spaceId, name: "GoogleWorkSpace", path: root });
  await db.writeTaskRecord({ id: DOTS_TASK_ID, title: "MyBuddy Dots", updatedAt: nowBase });
  await db.writeTaskRecord({ id: taskId, title: "查询最新未读邮件", spaceId, cwd: root, updatedAt: nowBase });

  let inspectState: ConstructorParameters<typeof DotsDelegations>[1] extends (t: string, o: string) => Promise<infer R> ? R : never;
  const liveEvents: Array<{ operationId: string; output: (DotsTaskOutput & { generationId: number }) | null }> = [];
  let replyReadyCount = 0;

  // Simulate PiNodeHost's DotsDelegations (Core mode, readonly, no fixtureConnection)
  const hostDelegations = new DotsDelegations(
    undefined,
    async () => inspectState,
    () => undefined,
    () => 15_000,
    core,
  );
  // Simulate Electron Main's DotsDelegations (isolated-client: reconcile disabled, receives liveOutput)
  const mainDelegations = new DotsDelegations(
    undefined,
    async () => undefined,
    () => undefined,
    () => 15_000,
    core,
  );
  mainDelegations.setCoreReconcileEnabled(false);

  hostDelegations.setLiveOutputListener((operationId, output) => {
    liveEvents.push({ operationId, output });
    mainDelegations.setExternalLiveOutput(operationId, output);
  });
  hostDelegations.setCoreReplyReadyListener(() => {
    replyReadyCount += 1;
  });

  const activity = new DotsActivity(
    undefined,
    () => false,
    id => mainDelegations.taskLiveOutput(id),
    core,
  );

  // 1. Link delegation and remember origin
  await hostDelegations.rememberOrigin(sourceId, { conversationId: 1, entryId: 10 });
  await hostDelegations.link(taskId, opId, sourceId, false, {
    taskId,
    spaceId,
    userMessageId: opId,
    assistantMessageId: "asst-mail-1",
    text: "查 hi@mawealstra.com 最新未读邮件",
  });

  // Stage 1: details phase while pending
  const stage1 = await activity.readList(null);
  assert.equal(stage1.length, 1);
  assert.equal(stage1[0].state, "running");
  assert.equal(stage1[0].presentation?.phase, "details");

  // 2. Worker running with live observation -> Stage 2 (streaming) + Core sample observation
  inspectState = {
    status: "running",
    text: "",
    artifacts: [],
    observation: {
      id: "obs-1",
      generationId: 1,
      preview: "正在连接 Gmail 并拉取未读邮件…",
      text: "已完成鉴权，正在拉取最近 12 封未读邮件。",
    },
  };
  hostDelegations.refresh(taskId);
  await hostDelegations.drain();

  assert.equal(liveEvents.length, 1);
  assert.equal(liveEvents[0].operationId, opId);
  assert.equal(liveEvents[0].output?.text, "正在连接 Gmail 并拉取未读邮件…");
  assert.ok(replyReadyCount >= 1);

  const stage2 = await activity.readList(null);
  assert.equal(stage2[0].state, "running");
  assert.equal(stage2[0].presentation?.phase, "streaming");
  assert.equal(stage2[0].presentation?.text, "正在连接 Gmail 并拉取未读邮件…");

  // Sample event should be queued in Core pending replies
  const pendingSample = await core.readDotsPendingReplies();
  assert.equal(pendingSample?.rows.length, 1);
  assert.equal(pendingSample?.rows[0].status, "sample");
  assert.equal(pendingSample?.rows[0].prepared, false);

  // Before summaryIntervalSeconds (15s), sample must wait
  const appended: Array<{ reply: DotsAssistantReply; eventKey: string }> = [];
  const prefs = resolveDotsPreferences({ summaryIntervalSeconds: 15, followupMode: "continue" });
  const beforeInterval = await deliverCoreDotsReplies({
    core,
    readTask: id => db.readTask(id, { includeExpertBinding: false }),
    preferences: () => prefs,
    followup: async () => { throw new Error("sample should not call followup"); },
    allowsReply: () => true,
    append: async (reply, _current, eventKey) => {
      appended.push({ reply, eventKey });
      return { status: "pending" };
    },
    alive: () => true,
    now: () => Date.now() + 5_000,
  });
  assert.equal(appended.length, 0, "sample must not prepare before summaryIntervalSeconds");
  assert.equal(beforeInterval.changed, false);

  // After summaryIntervalSeconds (15s), sample prepares progress report & calls append
  await deliverCoreDotsReplies({
    core,
    readTask: id => db.readTask(id, { includeExpertBinding: false }),
    preferences: () => prefs,
    followup: async () => { throw new Error("sample should not call followup"); },
    allowsReply: () => true,
    append: async (reply, _current, eventKey) => {
      appended.push({ reply, eventKey });
      return { status: "pending" };
    },
    alive: () => true,
    now: () => Date.now() + 20_000,
  });
  assert.equal(appended.length, 1, "sample must prepare & deliver after summaryIntervalSeconds");
  assert.equal(appended[0].reply.kind, "progress");
  assert.equal(appended[0].reply.presentation, "report");
  assert.equal(appended[0].reply.sourceMessageId, sourceId);
  assert.deepEqual(appended[0].reply.origin, { conversationId: 1, entryId: 10 });

  // 3. Worker completes -> clears streaming live output, inserts unprepared completed event
  inspectState = {
    status: "completed",
    text: JSON.stringify({
      dotsState: "complete",
      result: "已检查收件箱",
      delivery: { text: "共找到 3 封重要未读邮件：发票确认、周报提醒和合同签署。" },
    }),
    artifacts: [],
  };
  hostDelegations.refresh(taskId);
  await hostDelegations.drain();

  assert.equal(liveEvents.at(-1)?.output, null, "non-running status must clear liveOutput");
  assert.equal(mainDelegations.taskLiveOutput(opId), undefined);

  // Before followup prepares conclusion: stuck in following / 正在核对交付结果。
  const beforeFollowup = await activity.readList(null);
  assert.equal(beforeFollowup[0].state, "running");
  assert.equal(beforeFollowup[0].phase, "following");
  assert.equal(beforeFollowup[0].summary, "正在核对交付结果。");

  // Run CoreDotsReplyDriver -> runs followup, prepares conclusion in Core, and invokes append
  let followupCalls = 0;
  const deliveredConclusions: DotsAssistantReply[] = [];
  const afterFollowup = await deliverCoreDotsReplies({
    core,
    readTask: id => db.readTask(id, { includeExpertBinding: false }),
    preferences: () => prefs,
    followup: async (job, request) => {
      followupCalls += 1;
      assert.equal(job.id, opId);
      assert.equal(request?.userMessageId, opId);
      return { kind: "deliver", text: "共找到 3 封重要未读邮件：发票确认、周报提醒和合同签署。", artifacts: [] };
    },
    allowsReply: () => true,
    append: async (reply) => {
      if (reply.kind === "conclusion") deliveredConclusions.push(reply);
      return { status: "pending" };
    },
    alive: () => true,
  });
  assert.equal(followupCalls, 1);
  assert.equal(deliveredConclusions.length, 1);
  assert.equal(deliveredConclusions[0].kind, "conclusion");
  assert.equal(deliveredConclusions[0].text, "共找到 3 封重要未读邮件：发票确认、周报提醒和合同签署。");
  assert.equal(afterFollowup.changed, true);

  // Stage 3: DotsActivity immediately transitions to summary phase (ready_text)
  const stage3 = await activity.readList(null);
  assert.equal(stage3[0].presentation?.phase, "summary");
  assert.equal(stage3[0].presentation?.text, "共找到 3 封重要未读邮件：发票确认、周报提醒和合同签署。");

  // 4. Verify quiet/continued followup settles unprepared event cleanly instead of getting stuck
  const taskId2 = "task-quiet-2";
  const opId2 = "op-quiet-2";
  await db.writeTaskRecord({ id: taskId2, title: "静默续办测试", spaceId, cwd: root, updatedAt: nowBase + 10 });
  await hostDelegations.link(taskId2, opId2, sourceId, false);
  inspectState = { status: "completed", text: "ok", artifacts: [] };
  hostDelegations.refresh(taskId2);
  await hostDelegations.drain();

  await deliverCoreDotsReplies({
    core,
    readTask: id => db.readTask(id, { includeExpertBinding: false }),
    preferences: () => prefs,
    followup: async () => ({ kind: "quiet" }),
    allowsReply: () => true,
    append: async () => ({ status: "pending" }),
    alive: () => true,
  });
  const pendingAfterQuiet = await core.readDotsPendingReplies();
  assert.equal(
    pendingAfterQuiet?.rows.some(r => r.taskId === taskId2),
    false,
    "quiet followup must settle unprepared reply event in Core",
  );

  hostDelegations.close();
  mainDelegations.close();
  console.log("PASS Core Dots reply loop: details -> streaming -> periodic sample -> followup -> summary & quiet settle");
} finally {
  await db.runtimeAuditReader?.close().catch(() => undefined);
  db.close();
  await shutdownCoreWorker(root, dbPath);
  rmSync(root, { recursive: true, force: true });
}
