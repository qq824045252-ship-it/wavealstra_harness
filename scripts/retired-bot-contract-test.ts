import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BotWorkIpc } from "../src/shared/bot-work-ipc";
import { ConversationRuntimeIpc } from "../src/shared/conversation-runtime";
import { createActiveContextState } from "../src/renderer/src/store/app/slices/activeContext";
import type { BotWorkApi } from "../src/shared/bot-work-ipc";

assert.equal(existsSync(join(process.cwd(), "src/main/agent/work")), false, "retired Work implementation is gone");
assert.equal(existsSync(join(process.cwd(), "src/main/workgraph")), false, "retired WorkGraph implementation is gone");
for (const retired of [
  "src/main/agent/ConversationGoalService.ts",
  "src/main/agent/ConversationGoalActivity.ts",
  "src/main/agent/GoalStore.ts",
  "src/main/agent/GoalAuthority.ts",
  "src/main/agent/durable/GoalNativeEvidence.ts",
  "src/shared/conversation-goal.ts",
  "src/shared/conversation-goal-activity.ts",
]) assert.equal(existsSync(join(process.cwd(), retired)), false, `retired Goal implementation is gone: ${retired}`);

// The retired Bot/Work and Goal runtime contracts are empty; no channel can return from the grave.
assert.deepEqual(BotWorkIpc, {});
assert.deepEqual(Object.keys(ConversationRuntimeIpc).sort(), ["cancelInteraction", "respondInteraction", "snapshot"]);
type RetiredApiKeys = keyof BotWorkApi;
const noRetiredApi: [RetiredApiKeys] extends [never] ? true : never = true;
assert.equal(noRetiredApi, true);
// Renderer state must not regain the old Bot/Work selection or Goal surface.
const state = createActiveContextState();
assert.equal(state.activeTaskId, null);
assert.equal(Object.keys(state).some(key => /bot|selectedWork|selectedTeam|foregroundRequest|goal/i.test(key)), false);
console.log("PASS retired Bot/Work/Goal APIs, state and implementation files are unavailable");
