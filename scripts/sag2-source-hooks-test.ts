import assert from "node:assert/strict";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { SagDotsBridge, SagSourceHooks, SAG_SNAPSHOT_TEXT_MAX_CHARS, residentSnapshotsOf } from "../src/main/memory/sag";

const db = new AppDatabase(":memory:");
const bridge = new SagDotsBridge(db, { embed: async () => new Float32Array(0) });
const warnings: string[] = [];
let clock = Date.UTC(2026, 11, 13, 10, 0, 0);
const hooks = new SagSourceHooks(() => bridge, (message) => { warnings.push(message); }, () => clock);
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const chunkStats = () => db.connection.prepare(
  "SELECT COUNT(1) AS n, MAX(updated_at) AS newest FROM sag_chunks WHERE deleted_at IS NULL",
).get() as { n: number; newest: number | null };

try {
  // 1. Notes: create indexes the whole body; an unchanged rewrite is a no-op;
  //    an appended body replaces the trailing chunks instead of adding orphans.
  hooks.note({ id: "note-1", title: "报价口径", content: "所有渠道代理商统一九折。", updatedAt: clock });
  assert.equal(chunkStats().n, 1, "a note write must create one SAG chunk");
  const afterCreate = chunkStats().newest!;
  clock += 1_000;
  hooks.note({ id: "note-1", title: "报价口径", content: "所有渠道代理商统一九折。", updatedAt: clock });
  assert.equal(chunkStats().newest, afterCreate, "an unchanged note rewrite must not rewrite chunks");
  clock += 1_000;
  hooks.note({ id: "note-1", title: "报价口径", content: "所有渠道代理商统一九折。\n\n华东区满 50 万额外返点 3%。", updatedAt: clock });
  assert.equal(chunkStats().n, 1, "appending to a short note keeps a single chunk");
  assert.ok(chunkStats().newest! > afterCreate, "an appended note must rewrite its chunk");

  // 2. Task delivery: the completion text becomes a task_outcome chunk.
  hooks.outcome({ taskId: "task-quote-9", title: "演示机交付", summary: "已交付演示机，序列号 SN-42。", completedAt: clock });
  const outcomes = bridge.store.listByScope("dots").filter(chunk => chunk.sourceKind === "task_outcome");
  assert.equal(outcomes.length, 1, "a finished delegation must reach SAG as a task outcome");
  assert.equal(outcomes[0]!.sourceId, "task-quote-9");
  assert.ok(outcomes[0]!.rawText.includes("SN-42"));

  // 2b. Deleting a note tombstones its chunks (no ghost recall).
  hooks.noteDeleted("note-1");
  assert.ok(!bridge.store.listByScope("dots").some(chunk => chunk.sourceKind === "dots_note"),
    "a deleted note must stop being recalled");

  // 3. Resident snapshots: stable refId dedupe, 16KB truncation, missing ids skipped.
  const longBody = "邮件正文".repeat(6_000);
  const mail = { messages: [
    { accountId: "acct-1", folderPath: "INBOX", uidValidity: "7", uid: "901", subject: "GX-300 交期",
      body: `${longBody}尾部标记` },
    { subject: "没有 uid 的邮件", body: "不应入库" },
  ] };
  const parsed = residentSnapshotsOf("imap", mail);
  assert.equal(parsed.length, 1, "a resident row without a stable uid is skipped");
  assert.equal(parsed[0]!.refId, "acct-1:INBOX:7:901", "IMAP refId must be stable across reads");
  hooks.resident("imap", mail);
  const firstSnapshot = bridge.store.listByScope("dots").find(chunk => chunk.sourceKind === "resident_snapshot")!;
  assert.ok(firstSnapshot.rawText.length <= SAG_SNAPSHOT_TEXT_MAX_CHARS + 1, "resident bodies are capped at 16KB");
  const firstUpdated = firstSnapshot.updatedAt;
  clock += 60_000;
  hooks.resident("imap", mail);
  const secondSnapshot = bridge.store.listByScope("dots").find(chunk => chunk.sourceKind === "resident_snapshot")!;
  assert.equal(secondSnapshot.id, firstSnapshot.id, "re-reading the same mail must update the same chunk");
  assert.equal(secondSnapshot.updatedAt, firstUpdated, "identical mail content must not rewrite chunks");

  const calendar = { events: [{ eventId: "evt-7", summary: "客户拜访", start: clock, description: "上午十点，带方案 v3。" }] };
  hooks.resident("calendar", calendar);
  assert.ok(bridge.store.listByScope("dots").some(chunk => chunk.sourceKind === "resident_snapshot" && chunk.sourceId === "calendar:evt-7"),
    "calendar events use their stable event id");

  // 3b. Google reads nest per account: refId must be `${account}:${id}`.
  const receivedAt = "2026-12-13T02:00:00.000Z";
  hooks.resident("gmail", { source: "gmail", accounts: [
    // 真实 DotsGoogleReads 形状：只有元数据，没有 body/snippet。
    { account: "me@example.com", status: "ok", items: [{ id: "msg-77", from: "王总", subject: "GX-300 付款", receivedAt }] },
    { account: "other@example.com", status: "unavailable", items: [] },
  ] });
  const gmailChunk = bridge.store.listByScope("dots").find(chunk => chunk.sourceKind === "resident_snapshot" && chunk.sourceId === "gmail:me@example.com:msg-77");
  assert.ok(gmailChunk, "metadata-only google mail rows are synthesized into snapshots");
  assert.ok(gmailChunk!.rawText.includes("GX-300 付款") && gmailChunk!.rawText.includes("王总"));
  assert.equal(gmailChunk!.createdAt, Date.parse(receivedAt), "ISO receivedAt must parse to epoch ms");
  const calendarMeta = { source: "calendar", accounts: [
    { account: "me@example.com", status: "ok", items: [{ id: "evt-9", title: "客户拜访", startsAt: "2026-12-14T02:00:00.000Z", endsAt: "2026-12-14T03:00:00.000Z", allDay: false }] },
  ] };
  hooks.resident("calendar", calendarMeta);
  const calendarChunk = bridge.store.listByScope("dots").find(chunk => chunk.sourceId === "calendar:me@example.com:evt-9");
  assert.ok(calendarChunk && calendarChunk.rawText.includes("客户拜访") && calendarChunk.rawText.includes("2026-12-14"),
    "calendar metadata rows keep title and time even without a description");

  // 4. Every producer is best-effort: a broken bridge never propagates into the caller.
  const broken = new SagSourceHooks(() => ({ ingestDotsNote() { throw new Error("db closed"); },
    ingestTaskOutcome() { throw new Error("db closed"); }, ingestResidentSnapshot() { throw new Error("db closed"); },
    syncWorkspaceDocs() { throw new Error("db closed"); } }) as unknown as SagDotsBridge, (message) => { warnings.push(message); }, () => clock);
  assert.doesNotThrow(() => broken.note({ id: "n", title: "t", content: "c" }));
  assert.doesNotThrow(() => broken.outcome({ taskId: "t", title: "t", summary: "s" }));
  assert.doesNotThrow(() => broken.resident("imap", mail));
  assert.ok(warnings.length >= 3, "a failed ingest only logs a warning");

  // 5. Working workspace sync is throttled per workspace.
  const syncs: string[] = [];
  const counter = { ingestDotsNote() {}, ingestTaskOutcome() {}, ingestResidentSnapshot() {},
    syncWorkspaceDocs(workspaceId: string) { syncs.push(workspaceId); } } as unknown as SagDotsBridge;
  const throttled = new SagSourceHooks(() => counter, () => undefined, () => clock);
  throttled.workspaceDocs("ws-1", "/work/alpha");
  await tick();
  throttled.workspaceDocs("ws-1", "/work/alpha");
  await tick();
  assert.deepEqual(syncs, ["ws-1"], "a second request inside the window must not rescan the workspace");
  clock += 11 * 60_000;
  throttled.workspaceDocs("ws-1", "/work/alpha");
  await tick();
  assert.deepEqual(syncs, ["ws-1", "ws-1"], "the workspace is rescanned after the throttle window");
  throttled.workspaceDocs(undefined, "/work/alpha");
  await tick();
  assert.equal(syncs.length, 2, "a conversation without a workspace is skipped");

  console.log("PASS: sag2-source-hooks-test (note/outcome/resident ingest, 16KB cap, stable dedupe, warn-only, workspace throttle)");
} finally {
  db.close();
}
