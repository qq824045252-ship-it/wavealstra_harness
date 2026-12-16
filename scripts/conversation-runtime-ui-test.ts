import assert from "node:assert/strict";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { applyPatchToMessage } from "../src/renderer/src/store/appStore";
import { ConversationInteractionCard } from "../src/renderer/src/components/chat/ConversationRuntimeCards";
import MessageBlockView from "../src/renderer/src/components/chat/MessageBlockView";
import { deriveTaskStatus, matchesTaskFilter } from "../src/renderer/src/utils/taskFilters";
import type { ChatMessage, Task } from "../src/renderer/src/types";
import type { ConversationGoalDto } from "../src/shared/conversation-goal";

const base: ChatMessage = { id: "assistant-a", role: "assistant", blocks: [], createdAt: 1, streaming: true };
const interaction = {
  id: "interaction-a", taskId: "task-a", executionId: "exec-a", assistantMessageId: "assistant-a",
  kind: "single_select" as const, title: "选择方案", options: [{ id: "a", label: "方案 A", recommended: true }, { id: "b", label: "方案 B" }],
  status: "pending" as const, version: 1, createdAt: 2,
};

const started = applyPatchToMessage(base, { type: "assistant_start", taskId: "task-a", messageId: "assistant-a", executionId: "exec-a" });
assert.equal(started.executionId, "exec-a");
const withInteraction = applyPatchToMessage(started, { type: "conversation_interaction_snapshot", taskId: "task-a", executionId: "exec-a", messageId: "assistant-a", interaction });
assert.equal(withInteraction.interactions?.[0]?.id, "interaction-a");

const task: Task = { id: "task-a", title: "A", updatedAt: 1, messages: [withInteraction] };
assert.equal(deriveTaskStatus(task), "pending");
assert.equal(matchesTaskFilter(task, "pending", "all"), true);
assert.equal(matchesTaskFilter(task, "in_progress", "all"), false);

const interactionHtml = renderToStaticMarkup(createElement(ConversationInteractionCard, { interaction }));
assert.match(interactionHtml, /需要你的回答/);
assert.match(interactionHtml, /方案 A/);
assert.match(interactionHtml, /推荐/);

const legacyPlan = { type: "plan", title: "历史计划内容", items: [{ text: "以前已经完成的步骤", done: true }, { text: "仍可阅读的步骤", done: false }] };
const legacyHtml = renderToStaticMarkup(createElement(MessageBlockView, { block: legacyPlan as any, index: 0 }));
assert.match(legacyHtml, /历史计划内容/);
assert.match(legacyHtml, /以前已经完成的步骤/);
assert.match(legacyHtml, /仍可阅读的步骤/);
assert.doesNotMatch(legacyHtml, /<button|<input|<progress|role="checkbox"|plan-card|批准执行/);
const malformedHtml = renderToStaticMarkup(createElement(MessageBlockView, { block: { type: "plan", title: "旧记录", items: [null, 2, { text: 3 }, { text: "合法历史文本" }] } as any, index: 0 }));
assert.match(malformedHtml, /合法历史文本/);
assert.doesNotMatch(malformedHtml, /<button|<input|<progress/);

async function goalArtifactPreviewKeepsExactVersion(): Promise<void> {
  const { parseHTML } = await import("linkedom/worker");
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const { default: ConversationGoalChip } = await import("../src/renderer/src/components/chat/ConversationGoalChip");
  const goal: ConversationGoalDto = { id: "goal", taskId: "task", title: "核对交付物", status: "active",
    criteria: [{ id: "c1", text: "检查交付物", status: "pending" }], version: 1, createdBy: "user", createdAt: 1, updatedAt: 2,
    source: { taskId: "task", conversationId: "conversation", messageId: "message", role: "user", text: "帮我核对" } };
  const historical: ConversationGoalDto = { ...goal, id: "historical", title: "旧目标", status: "achieved",
    closedAt: 1, progressSummary: "历史材料已送审", criteria: [] };
  Object.assign(window, { api: { conversationRuntime: {
    snapshot: async () => ({ taskId: "task", activeGoal: goal, goals: [goal, historical], interactions: [] }),
  } } });
  const root = createRoot(document.getElementById("root")!);
  const click = async (selector: string, label?: string) => {
    const target = [...document.querySelectorAll(selector)].find(node => label === undefined || node.textContent === label);
    assert.ok(target, `找不到 ${label ?? selector}`);
    await act(async () => target.dispatchEvent(new window.Event("click", { bubbles: true })));
  };
  try {
    await act(async () => root.render(createElement(ConversationGoalChip, { taskId: "task", goal })));
    await click(".conversation-goal-chip");
    assert.equal(document.querySelector(".conversation-goal-dialog h2")?.textContent, "核对交付物");
    assert.match(document.querySelector(".conversation-goal-dialog")?.textContent ?? "", /进行中/);
    assert.match(document.querySelector(".conversation-goal-dialog")?.textContent ?? "", /检查交付物/);
    assert.equal(document.querySelector(".conversation-goal-dialog > p[role=status]"), null, "active goal has no stale wait status");
    await click(".conversation-goal-list li:nth-child(2) button");
    assert.equal(document.querySelector(".conversation-goal-dialog h2")?.textContent, "旧目标");
    assert.doesNotMatch(document.querySelector(".conversation-goal-dialog")?.textContent ?? "", /自动续跑/);
    await click('.conversation-goal-dialog button[aria-label="关闭"]');
  } finally {
    await act(async () => root.unmount());
  }
}

void goalArtifactPreviewKeepsExactVersion().then(() => {
  console.log("conversation runtime ui tests: ok");
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
