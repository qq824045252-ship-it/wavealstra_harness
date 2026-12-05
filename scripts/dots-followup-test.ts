import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { DotsFollowup } from "../src/main/dots/DotsFollowup";
import type { AgentPromptRequest } from "../src/shared/agent-ipc";
import type { DotsDelegation } from "../src/shared/dots";

async function main() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE spaces (id TEXT PRIMARY KEY, path TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, space_id TEXT, cwd TEXT);
    CREATE TABLE dots_delegations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT UNIQUE NOT NULL,
      task_id TEXT NOT NULL,
      source_message_id TEXT NOT NULL,
      space_id TEXT,
      space_path TEXT,
      cwd TEXT,
      goal_id TEXT,
      status TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      files TEXT NOT NULL DEFAULT '[]',
      supersedes INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE dots_target_controls (task_id TEXT PRIMARY KEY);
    CREATE TABLE dots_dependency_waits (operation_id TEXT PRIMARY KEY);
    CREATE TABLE dots_verified_commits (operation_id TEXT PRIMARY KEY, sha TEXT);
    CREATE TABLE dots_reply_events (operation_id TEXT, task_id TEXT, status TEXT, settled INTEGER, snapshot TEXT);
    CREATE TABLE conversation_interactions (id TEXT, task_id TEXT, status TEXT, title TEXT);
    CREATE TABLE dots_reply_origins (source TEXT PRIMARY KEY, conversation INTEGER, entry INTEGER);
  `);
  db.prepare("INSERT INTO tasks (id, space_id, cwd) VALUES ('task-1', NULL, NULL)").run();
  db.prepare("INSERT INTO dots_delegations (operation_id, task_id, source_message_id, status, text) VALUES ('op-1', 'task-1', 'src-1', 'completed', '')").run();

  const sent: AgentPromptRequest[] = [];
  const followup = new DotsFollowup(db, {
    allowed: () => true,
    proactive: () => true,
    goal: () => undefined,
    link: () => {},
    version: async () => JSON.stringify([1, 1]),
    receipt: async () => 1,
    prerequisite: () => { throw new Error("unused"); },
    send: async req => { sent.push(req); return true; },
  });

  const req: AgentPromptRequest = {
    taskId: "task-1",
    userMessageId: "op-1",
    assistantMessageId: "ans-1",
    text: "修复这 3 个问题并生成 报表.xlsx（表头：金额、日期）",
  };
  followup.remember(req, "src-1", req.text);

  // Completed result mentioning future optimizations must deliver directly, NEVER bounce into auto-retry.
  const row: DotsDelegation = {
    id: "op-1",
    taskId: "task-1",
    sourceMessageId: "src-1",
    status: "completed",
    text: "已修复核心问题；剩余优化项后续可考虑再补齐。",
    artifacts: [],
  } as unknown as DotsDelegation;

  const decision = await followup.handle(row, req);
  assert.equal(decision.kind, "deliver");
  assert.equal(decision.text, "已修复核心问题；剩余优化项后续可考虑再补齐。");
  assert.equal(sent.length, 0, "must not auto-bounce completed work");

  // Transient 503 failure retries at most once; second failure stops and reports directly to user.
  db.prepare("UPDATE dots_delegations SET status='failed' WHERE operation_id='op-1'").run();
  const fail1 = await followup.handle({ ...row, status: "failed", text: "HTTP 503 Service Unavailable" }, req);
  assert.equal(fail1.kind, "continued");
  assert.equal(sent.length, 1);

  const retryId = sent[0].userMessageId;
  db.prepare("INSERT INTO dots_delegations (operation_id, task_id, source_message_id, status, text) VALUES (?, 'task-1', 'src-1', 'failed', 'HTTP 503 Service Unavailable')").run(retryId);
  const fail2 = await followup.handle({ ...row, id: retryId, status: "failed", text: "HTTP 503 Service Unavailable" });
  assert.equal(fail2.kind, "ask");
  assert.equal(sent.length, 1, "must cap transient retry at 1");

  db.close();
  console.log("dots-followup-test PASS (direct delivery + single transient retry)");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
