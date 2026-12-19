import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { currentTerminalOwnerKey } from "../src/renderer/src/store/app/selectors";

// 工作空间详情页的终端和扩展栏（侧栏）终端必须是两套独立的标签/会话。
const workspacePage = { page: "workspace", activeWorkspaceId: "ws1", activeTaskId: null };
assert.equal(currentTerminalOwnerKey(workspacePage, "workspace"), "workspace:ws:ws1");
assert.equal(currentTerminalOwnerKey(workspacePage, "panel"), "ws:ws1");
assert.equal(currentTerminalOwnerKey({ page: "chat", activeTaskId: "t1" }, "workspace"), "workspace:task:t1");
assert.equal(currentTerminalOwnerKey({ page: "chat", activeTaskId: "t1" }, "panel"), "task:t1");
assert.equal(currentTerminalOwnerKey({}, "panel"), "default");
assert.notEqual(currentTerminalOwnerKey(workspacePage, "workspace"), currentTerminalOwnerKey(workspacePage, "panel"),
  "workspace surface must not share the panel owner key");

// 终端渲染面已随产品调整移除；仅保留 owner key 区分语义，避免断言已不存在的组件。
console.log("PASS terminal surfaces: owner keys keep workspace and panel sessions independent");
