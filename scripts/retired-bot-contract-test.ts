import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { GoalStore } from "../src/main/agent/GoalStore";
import { ConversationGoalService } from "../src/main/agent/ConversationGoalService";
import { BotWorkIpc } from "../src/shared/bot-work-ipc";
import { createActiveContextState } from "../src/renderer/src/store/app/slices/activeContext";
import type { BotWorkApi } from "../src/shared/bot-work-ipc";

assert.equal(existsSync(join(process.cwd(), "src/main/agent/work")), false, "retired Work implementation is gone");
assert.equal(existsSync(join(process.cwd(), "src/main/workgraph")), false, "retired WorkGraph implementation is gone");
// The retired Bot/Work IPC contract is empty; no channel can return from the grave.
assert.deepEqual(BotWorkIpc, {});
type RetiredApiKeys = keyof BotWorkApi;
const noRetiredApi: [RetiredApiKeys] extends [never] ? true : never = true;
assert.equal(noRetiredApi, true);
// Renderer state must not regain the old Bot/Work selection surface.
const state = createActiveContextState();
assert.equal(state.activeTaskId, null);
assert.equal(Object.keys(state).some(key => /bot|selectedWork|selectedTeam|foregroundRequest/i.test(key)), false);

const root = mkdtempSync(join(tmpdir(), "retired-bot-"));
const db = new AppDatabase(join(root, "app.db"));
try {
  const goals = new ConversationGoalService(new GoalStore(db.connection), () => {});
  const created = goals.create({ taskId: "ordinary-task", title: "当前目标", criteria: [{ text: "真实核对" }] });
  assert(created.ok);
  assert.equal(goals.update({ goalId: created.goal.id, status: "achieved" }).ok, false, "unverified Goal cannot complete");
  const updated = goals.update({ goalId: created.goal.id, criterionUpdates: [{ id: created.goal.criteria[0]!.id, status: "met", evidence: "已核对" }] });
  assert(updated.ok);
  assert.equal(updated.goal.criteria[0]?.status, "met");
  const completed = goals.update({ goalId: created.goal.id, status: "achieved", progressSummary: "完成" });
  assert(completed.ok);
  assert.equal(completed.goal.status, "achieved");
  const persisted = goals.getGoal(created.goal.id);
  assert.equal(persisted?.closureConclusion, "succeeded");
  assert.equal(persisted?.closureSummary, "完成");
  const evidence = goals.readEvidence("ordinary-task", created.goal.id);
  assert(evidence?.verification.some(item => item.criterionId === created.goal.criteria[0]!.id && item.evidence.length > 0),
    "Goal verification evidence remains readable");
  console.log("PASS retired Bot IPC/state surfaces unavailable; Goal evidence and completion remain live");
} finally { db.close(); rmSync(root, { recursive: true, force: true }); }
