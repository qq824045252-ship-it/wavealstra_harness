import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { DotsTrackedMonitor } from "../src/main/dots/DotsTrackedMonitor";
import { DotsDelegations } from "../src/main/dots/DotsDelegations";
import { DotsReporting } from "../src/main/dots/DotsReporting";
import { extractLivePreview } from "../src/main/dots/DotsLivePreview";
import type { AgentUiPatch, ChatMessageDto } from "../src/shared/agent-ipc";
import type { DurableBotSnapshot } from "../src/shared/durable-bot";
import type { DotsAssistantReply, DotsLiveReport } from "../src/shared/dots";

async function run(): Promise<void> {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY, title TEXT NOT NULL, space_id TEXT, cwd TEXT, status TEXT, updated_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT);
    CREATE TABLE dots_tracked_tasks(task_id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL);
  `);
  db.prepare("INSERT INTO tasks(id,title,status,updated_at) VALUES(?,?,?,?)").run("t-1", "镇海炼化方案", "in_progress", 1_000);
  db.prepare("INSERT INTO tasks(id,title,status,updated_at) VALUES(?,?,?,?)").run("t-2", "长鸿高科方案", "completed", 1_000);
  db.prepare("INSERT INTO tasks(id,title,status,updated_at) VALUES(?,?,?,?)").run("t-delegated", "已有委派的任务", "in_progress", 1_000);
  db.prepare("INSERT INTO dots_tracked_tasks(task_id,created_at) VALUES('t-1', 1000),('t-2', 1000),('t-delegated', 1000)").run();

  const tracked = new Set(["t-1", "t-2", "t-delegated"]);
  const busy = new Set(["t-1"]);
  let allowsProgress = true;
  let clock = 10_000;
  let notifyCount = 0;
  let pendingOnce = true;
  const reports: DotsAssistantReply[] = [];

  // 验证 extractLivePreview 支持正文、思考与工具活动三层回退。
  assert.equal(extractLivePreview({ text: "正在撰写第三章", thinking: "先读模板", tools: [] }), "正在撰写第三章");
  assert.equal(extractLivePreview({ text: "", thinking: "先检查输入。小结：已完成参数比对。", tools: [] }), "已完成参数比对。");
  assert.equal(
    extractLivePreview({ text: "", thinking: "", tools: [{ id: "tc1", tool: "office_document_create", summary: "方案.docx", status: "running" }] }),
    "office_document_create · 方案.docx",
  );

  // 初始化 DotsDelegations，同时测试委派任务在纯思考流式输出时也有预览。
  const delegations = new DotsDelegations(db, async () => undefined, () => {}, () => 10_000);
  db.prepare(`INSERT INTO dots_delegations(operation_id,task_id,source_message_id,title,status,text,created_at,updated_at)
    VALUES('op-d1','t-delegated','src-1','已有委派的任务','running','',1000,1000)`).run();
  delegations.onPatch({
    type: "durable_delta",
    taskId: "t-delegated",
    delta: {
      epoch: "1",
      baseRevision: 0,
      revision: 1,
      state: {
        backend: "pi-durable",
        conversationId: "1",
        historyId: "h1",
        toolMode: "native",
        busy: true,
        queued: 0,
        status: "running",
        activityAt: 10_000,
        pendingInputs: [],
        compacting: false,
      },
      upserts: [{
        id: "durable-live-7",
        role: "assistant",
        text: "",
        thinking: "先核对数据。本步结论：已定位到 3 处缺失字段。",
        createdAt: 10_000,
        streaming: true,
        dotsWorkerOutput: { operationId: "op-d1", generationId: 7 },
      }],
      removed: [],
    },
  });
  assert.deepEqual(
    delegations.taskLiveOutput("op-d1"),
    { generationId: 7, text: "已定位到 3 处缺失字段。", active: true },
    "委派任务在思考阶段也应有流式预览",
  );

  const snapshots = new Map<string, DurableBotSnapshot>();
  const monitor = new DotsTrackedMonitor({
    db,
    isTracked: id => tracked.has(id),
    allowsResult: () => true,
    allowsReply: kind => kind !== "progress" || allowsProgress,
    isBusy: id => busy.has(id),
    taskTitle: id => (db.prepare("SELECT title FROM tasks WHERE id=?").get(id) as { title: string } | undefined)?.title,
    liveSnapshot: id => snapshots.get(id),
    sampleIntervalMs: () => 5_000,
    report: async (reply, current) => {
      if (!current()) return { status: "discarded" };
      if (reply.kind === "progress" && pendingOnce) {
        pendingOnce = false;
        return { status: "pending" };
      }
      reports.push(reply);
      return { status: "appended", reply, deliveredAt: clock };
    },
    notify: () => { notifyCount += 1; },
    now: () => clock,
  });

  const makeState = (isBusy: boolean, outcome?: "completed" | "failed" | "aborted") => ({
    backend: "pi-durable" as const,
    conversationId: "conv-1",
    historyId: "hist-1",
    toolMode: "native" as const,
    busy: isBusy,
    queued: 0,
    status: isBusy ? "running" as const : "idle" as const,
    outcome,
    activityAt: clock,
    pendingInputs: [],
    compacting: false,
  });

  const delta = (taskId: string, isBusy: boolean, upserts: ChatMessageDto[], outcome?: "completed" | "failed" | "aborted"): AgentUiPatch => ({
    type: "durable_delta",
    taskId,
    delta: { epoch: "1", baseRevision: 0, revision: 1, state: makeState(isBusy, outcome), upserts, removed: [] },
  });

  // 1. 已有委派的任务由 DotsDelegations 负责，DotsTrackedMonitor 绝不重复接管。
  monitor.onPatch(delta("t-delegated", true, [{
    id: "durable-live-9", role: "assistant", text: "不应重复预览", createdAt: clock, streaming: true,
  }]));
  assert.equal(monitor.liveOutput("t-delegated"), undefined, "委派任务不重复走 trackedMonitor");

  // 2. 运行中的追踪任务：流式文本立即进入 liveOutput（active: true）。
  monitor.onPatch(delta("t-1", true, [{
    id: "durable-live-1", role: "assistant", text: "正在对照镇海炼化模板整理技术指标…", createdAt: clock, streaming: true,
  }]));
  assert.deepEqual(monitor.liveOutput("t-1"), { text: "正在对照镇海炼化模板整理技术指标…", active: true });
  assert.equal(monitor.lastActivityAt("t-1"), 10_000);

  // 3. 阶段 toolUse 落盘：更新 liveOutput(active: false)，并按 summaryIntervalSeconds 延迟发出小结。
  clock = 11_000;
  monitor.onPatch(delta("t-1", true, [{
    id: "durable-101", entryId: "101", role: "assistant", text: "", thinking: "已读取镇海炼化模板的 4 个章节。",
    tools: [{ id: "tool-1", tool: "read", summary: "镇海炼化.docx", status: "success" }],
    createdAt: clock, streaming: false,
  }]));
  assert.deepEqual(monitor.liveOutput("t-1"), { text: "已读取镇海炼化模板的 4 个章节。", active: false });
  await monitor.drain();
  assert.equal(reports.length, 0, "未到小结间隔前不提前发送");

  // 推进时间超过 5s：第一次返回 pending，重试后成功送出「小结」。
  clock = 16_500;
  monitor.onPreferencesChanged();
  await monitor.drain();
  assert.equal(reports.length, 0, "Dots 忙返回 pending 后等待重试");
  monitor.onPreferencesChanged();
  await monitor.drain();
  assert.equal(reports.length, 1, "重试后成功发出第一条小结");
  assert.equal(reports[0].kind, "progress");
  assert.equal(reports[0].presentation, "report");
  assert.equal(reports[0].tracked, true);
  assert.equal(reports[0].title, "镇海炼化方案");
  assert.match(reports[0].text, /已读取镇海炼化模板/);

  // 4. 重复相同内容不重复推送。
  clock = 25_000;
  monitor.onPatch(delta("t-1", true, [{
    id: "durable-102", entryId: "102", role: "assistant", text: "", thinking: "已读取镇海炼化模板的 4 个章节。",
    createdAt: clock, streaming: false,
  }]));
  await monitor.drain();
  assert.equal(reports.length, 1, "相同指纹的小结不重复发送");

  // 5. 任务完成：清空 liveOutput，持久化完成总结，并发送「总结」。
  clock = 26_000;
  busy.delete("t-1");
  monitor.onPatch(delta("t-1", false, [{
    id: "durable-103", entryId: "103", role: "assistant", text: "已按镇海炼化模板完成 123 方案全文并输出交付文档。",
    finalAssistantReply: true, createdAt: clock, streaming: false,
  }], "completed"));
  await monitor.drain();
  assert.equal(monitor.liveOutput("t-1"), undefined, "任务完成后清空实时流式缓存");
  assert.equal(monitor.latestSummary("t-1"), "已按镇海炼化模板完成 123 方案全文并输出交付文档。");
  assert.equal(reports.length, 2, "任务完成后发出总结");
  assert.equal(reports[1].kind, "conclusion");
  assert.equal(reports[1].presentation, "report");
  assert.equal(reports[1].tracked, true);

  // 6. 追踪一个早已完成的任务不会倒补总结。
  monitor.onPatch(delta("t-2", false, [{
    id: "durable-201", entryId: "201", role: "assistant", text: "历史旧回复", finalAssistantReply: true, createdAt: 5_000, streaming: false,
  }], "completed"));
  await monitor.drain();
  assert.equal(reports.length, 2, "未在追踪期间运行过的已完成任务不补发总结");

  // 7. 半途交给 Dots 追踪的正在运行任务，立刻从 liveSnapshot 补齐流式输出。
  db.prepare("INSERT INTO tasks(id,title,status,updated_at) VALUES(?,?,?,?)").run("t-mid", "半途追踪的任务", "in_progress", clock);
  tracked.add("t-mid");
  busy.add("t-mid");
  snapshots.set("t-mid", {
    epoch: "1",
    revision: 5,
    ...makeState(true),
    messages: [
      { id: "u1", role: "user", text: "帮我写方案", createdAt: clock - 2_000 },
      { id: "durable-live-mid", role: "assistant", text: "正在编写设备选型表…", createdAt: clock - 500, streaming: true },
    ],
  });
  monitor.onTracked("t-mid");
  assert.deepEqual(monitor.liveOutput("t-mid"), { text: "正在编写设备选型表…", active: true });

  // 8. 暂停跟进模式时阻止 progress 小结，取消追踪后立即清理缓存。
  allowsProgress = false;
  clock = 40_000;
  monitor.onPatch(delta("t-mid", true, [{
    id: "durable-301", entryId: "301", role: "assistant", text: "已完成设备选型表。", createdAt: clock, streaming: false,
  }]));
  await monitor.drain();
  assert.equal(reports.length, 2, "暂停模式不发 progress 小结");
  tracked.delete("t-mid");
  monitor.onUntracked("t-mid");
  assert.equal(monitor.liveOutput("t-mid"), undefined, "取消追踪后立即清理流式缓存");

  // 9. 串联真实 DotsReporting：验证追踪任务的阶段小结能够流式推送草稿并落盘为 presentation="report"。
  const drafts: Array<DotsLiveReport | null> = [];
  const written: DotsAssistantReply[] = [];
  const reporting = new DotsReporting(
    db,
    () => false,
    async (prompt, _signal, onText) => {
      const input = JSON.parse(prompt) as { kind: string; assignment: string; evidence: string };
      assert.equal(input.assignment, "镇海炼化方案");
      onText("已整理模板结构");
      onText("已整理模板结构，正在补齐工艺参数。");
      return "已整理模板结构，正在补齐工艺参数。";
    },
    async reply => {
      written.push(reply);
      return { status: "appended", reply, deliveredAt: clock };
    },
    draft => drafts.push(draft),
  );
  const reportResult = await reporting.append(reports[0], () => true);
  assert.equal(reportResult.status, "appended");
  assert.ok(drafts.some(item => item?.kind === "progress" && item.text.includes("已整理模板结构")), "DotsReporting 应流式推送小结草稿");
  assert.equal(written.length, 1);
  assert.equal(written[0].presentation, "report");
  assert.equal(written[0].tracked, true);
  assert.equal(written[0].kind, "progress");
  assert.equal(written[0].text, "已整理模板结构，正在补齐工艺参数。");

  await new Promise(resolve => setTimeout(resolve, 120));
  assert.ok(notifyCount > 0, "状态与流式变化应触发变更广播");

  monitor.close();
  delegations.close();
  db.close();
  console.log("PASS DotsTrackedMonitor streams live output, emits periodic summaries and conclusions, and honors untrack/pause.");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
