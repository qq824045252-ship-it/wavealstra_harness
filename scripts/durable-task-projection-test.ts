/**
 * Durable 任务投影契约：同一套断言同时跑宿主 SQLite（默认）和受监督 Rust Core（`--native`）。
 *
 * 锁住四件事：
 *   1. 快照的活动时间只许前进，非法的 at 永不参与排序；
 *   2. 工作区按 (task, message) 记住第一次观测到的 cwd，不随后续请求被改写；
 *   3. 「结果未知」绝不回退成宿主写入，「显式 needsHost」才允许回退；
 *   4. 重新打开投影得到同一状态（幂等），且原生回复不会回头重写宿主。
 *
 * 读取一律走 `readTask` / 投影返回值，不用 `db.connection` 直查：Core 模式没有宿主连接。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "mybuddy-durable-task-projection-test-"));
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;
const { AppDatabase } = await import("../src/main/db/AppDatabase");
const { DurableTaskProjection } = await import("../src/main/agent/durable/DurableTaskProjection");
const { locateRuntimeAudit } = await import("../src/main/platform/runtime-audit");
const { shutdownCoreWorker } = await import("../src/main/platform/core-client");
const native = process.argv.includes("--native");
const runtimeAuditExecutable = native ? locateRuntimeAudit(process.cwd()) : undefined;
if (native) assert.ok(runtimeAuditExecutable && existsSync(runtimeAuditExecutable));

const databasePath = join(sandbox, "app.db");
const db = runtimeAuditExecutable
  ? await AppDatabase.open(databasePath, { runtimeAuditExecutable, runtimeAuditSupervised: true })
  : new AppDatabase(databasePath);
// 回退写入的落点。宿主模式下就是同一个库；Core 模式下用内存夹具——Core 文件不允许第二个持有者，
// 而且只有真的给了它一个宿主副本，"未知结果不许写宿主"才是可观测的。
const host = native ? new AppDatabase(":memory:") : db;
const fixture = native ? undefined : db.connection;
const projection = new DurableTaskProjection(fixture, db.runtimeAuditReader);
const reopen = () => new DurableTaskProjection(fixture, db.runtimeAuditReader);
/** 目标任务行：和产品代码一样经数据库 API 读取，Core 模式下由领域读打通。 */
const projected = async (taskId: string) => {
  const task = await db.readTask(taskId);
  return task && { status: task.status, updatedAt: task.updatedAt };
};
/** 宿主副本里的任务行：回退写入是否发生，只能在这里看见。 */
const hostProjected = async (taskId: string) => {
  const task = await host.readTask(taskId);
  return task && { status: task.status, updatedAt: task.updatedAt };
};

try {
  await db.writeTaskRecord({ id: "task", title: "task", updatedAt: 100, welcomeMode: "general" });
  // 宿主库没有这张表（Core 建它），夹具补上。只有宿主夹具能装触发器；
  // Core 的拒绝在它自己的事务里，见下面的 rejecting 用例。
  host.connection.exec(`CREATE TABLE IF NOT EXISTS durable_bot_message_workspaces (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL, cwd TEXT NOT NULL, PRIMARY KEY(task_id, message_id));`);
  if (!native) {
    db.connection.exec(`CREATE TRIGGER reject_projection_origin BEFORE INSERT ON durable_bot_message_workspaces
    WHEN NEW.message_id = 'reject'
    BEGIN SELECT RAISE(ABORT, 'origin rejected'); END;`);
  }

  assert.deepEqual(await projection.writeSnapshot("task", "in_progress", 200, [
    { messageId: "message-1", cwd: "/workspace" },
  ]), { activityAt: 200, workspaces: [{ messageId: "message-1", cwd: "/workspace" }] });
  assert.deepEqual(await projected("task"), { status: "in_progress", updatedAt: 200 });
  await projection.writeSnapshot("task", "completed", 250, []);
  assert.equal((await projection.writeSnapshot("task", "in_progress", 150, [])).activityAt, 250);
  // Ordering guard: a projection older than the stored activity must not move the status back.
  assert.deepEqual(await projected("task"), { status: "completed", updatedAt: 250 },
    "a stale projection must not overwrite a newer status");

  for (const at of [0, NaN, Infinity, undefined, "500"]) {
    assert.equal((await projection.writeSnapshot("task", "in_progress", at, [])).activityAt, 250);
  }
  assert.equal((await projection.writeSnapshot("missing-task", "in_progress", 5_000, [])).activityAt, 5_000);
  assert.deepEqual(await projection.writeSnapshot("missing-task", "in_progress", 0, [
    { messageId: "missing", cwd: "/workspace" },
  ]), { activityAt: undefined, workspaces: [] });

  // A fractional activity time is stored and read back as written. Core 的任务行按整数
  // 活动时间读出，所以小数用例留在自己的行上，不把共享的那条变成读不回来的状态。
  await db.writeTaskRecord({ id: "fractional-task", title: "fractional", updatedAt: 800, welcomeMode: "general" });
  assert.equal((await projection.writeSnapshot("fractional-task", "in_progress", 900.5, [])).activityAt, 900.5);

  // A rejected projection must surface its message and leave no partial state behind.
  if (native) {
    // Core 在自己的事务里中止；到达调用方的是 reader 的 rejected 回复。
    const rejecting = new DurableTaskProjection(undefined, {
      writeDurableTaskProjection: async () => ({ status: "rejected", message: "origin rejected" }),
      supervised: true,
    } as unknown as NonNullable<typeof db.runtimeAuditReader>);
    await assert.rejects(rejecting.writeSnapshot("task", "completed", 1_000, [
      { messageId: "reject", cwd: "/destination" },
    ]), /origin rejected/);
    // 真实的 Core 拒绝（任务不存在）原样到达调用方。
    await assert.rejects(projection.bindBot("missing-task", "/store", "/cwd"), /任务已删除或在回收站中/);
  } else {
    await assert.rejects(projection.writeSnapshot("task", "completed", 1_000, [
      { messageId: "reject", cwd: "/destination" },
    ]), /origin rejected/);
  }
  assert.deepEqual(await projected("task"), { status: "in_progress", updatedAt: 250 });

  await projection.rememberWorkspaces("task", [
    { messageId: "message-1", cwd: "/destination" },
    { messageId: "message-2", cwd: "/destination" },
  ]);
  // 用投影回读工作区：两行都属于本任务，且第一条消息保留最初观测到的 cwd。
  assert.deepEqual(await projection.writeSnapshot("task", "in_progress", 250, [
    { messageId: "message-1", cwd: "/workspace" },
    { messageId: "message-2", cwd: "/workspace" },
  ]), {
    activityAt: 250,
    workspaces: [
      { messageId: "message-1", cwd: "/workspace" },
      { messageId: "message-2", cwd: "/destination" },
    ],
  });
  assert.deepEqual(await reopen().writeSnapshot("task", "completed", 1_000, [
    { messageId: "message-1", cwd: "/destination" },
  ]), {
    activityAt: 1_000,
    workspaces: [{ messageId: "message-1", cwd: "/workspace" }],
  });
  // An unanswered native write is "unknown", never a reason to write the host copy.
  await host.writeTaskRecord({ id: "unknown-task", title: "unknown", updatedAt: 100, welcomeMode: "general", status: "waiting" });
  const unknown = new DurableTaskProjection(host.connection, {
    writeDurableTaskProjection: async () => undefined,
  } as unknown as typeof db.runtimeAuditReader);
  await assert.rejects(unknown.writeSnapshot("unknown-task", "completed", 5_000, [
    { messageId: "message-unknown", cwd: "/workspace" },
  ]), (error: Error & { code?: string }) => error.code === "DURABLE_PROJECTION_UNKNOWN");
  assert.equal((await hostProjected("unknown-task"))?.status, "waiting", "an unknown result must not rewrite the host row");
  assert.equal((host.connection.prepare(
    "SELECT COUNT(*) AS n FROM durable_bot_message_workspaces WHERE message_id='message-unknown'").get() as { n: number }).n, 0);
  await assert.rejects(unknown.rememberWorkspaces("task", [
    { messageId: "message-unknown", cwd: "/elsewhere" },
  ]), /结果未知/);

  // An explicit needsHost still falls back, and an applied write never touches the host.
  await host.writeTaskRecord({ id: "fallback-task", title: "fallback", updatedAt: 100, welcomeMode: "general", status: "waiting" });
  const fallback = new DurableTaskProjection(host.connection, {
    writeDurableTaskProjection: async () => ({ status: "needsHost" }),
  } as unknown as typeof db.runtimeAuditReader);
  // An explicit needsHost is allowed to write the host copy, so this call is expected to land there.
  assert.deepEqual(await fallback.writeSnapshot("fallback-task", "completed", 4_000, []), { activityAt: 4_000, workspaces: [] });
  assert.equal((await hostProjected("fallback-task"))?.status, "completed");
  const applied = new DurableTaskProjection(fixture, {
    writeDurableTaskProjection: async () => ({ status: "applied", activityAt: 7_000, workspaces: [] }),
  } as unknown as typeof db.runtimeAuditReader);
  // Interleaved delivery: a newer snapshot that lands first wins, the late older one is ignored,
  // and a genuinely newer status still applies afterwards.
  assert.equal((await projection.writeSnapshot("task", "completed", 1_200, [])).activityAt, 1_200);
  assert.equal((await projection.writeSnapshot("task", "in_progress", 1_000, [])).activityAt, 1_200);
  assert.deepEqual(await projected("task"), { status: "completed", updatedAt: 1_200 },
    "an out-of-order retry must not reopen a completed task");
  assert.equal((await projection.writeSnapshot("task", "in_progress", 1_300, [])).activityAt, 1_300);
  assert.deepEqual(await projected("task"), { status: "in_progress", updatedAt: 1_300 },
    "a newer projection still updates the status");
  const beforeApplied = await projected("task");
  assert.deepEqual(await applied.writeSnapshot("task", "completed", 1_000, []), { activityAt: 7_000, workspaces: [] });
  assert.deepEqual(await projected("task"), beforeApplied, "a native reply must not be rewritten on the host");
  console.log(`PASS status, monotonic activity, rollback, unknown-result refusal and first-observed workspaces (${native ? "Rust" : "host"})`);
} finally {
  await db.runtimeAuditReader?.close();
  db.close();
  if (host !== db) host.close();
  if (native) await shutdownCoreWorker(sandbox, databasePath).catch(() => { /* the reader already stopped its worker */ });
  try { rmSync(sandbox, { recursive: true, force: true }); }
  catch { /* the supervised Core can still hold the directory for a moment */ }
}
