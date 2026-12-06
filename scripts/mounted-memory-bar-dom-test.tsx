/**
 * MountedMemoryBar 白盒记忆条 DOM 交互测试：
 * - 空态不渲染占位；
 * - Task 空间红线 + 补充记忆折叠/展开渲染；
 * - 一键「忽略」(detachScope) 与「删除」(forget) 精确传参并刷新；
 * - Dots 标签与 `onMemoryChanged` 实时推送自动刷新。
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import type { MountedMemoryContextDto, MountedMemoryItemDto, MemoryScopeType } from "../src/shared/memory-kernel";
import MountedMemoryBar from "../src/renderer/src/components/chat/MountedMemoryBar";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const pinnedWsItem: MountedMemoryItemDto = {
  id: "mem_ws_redline_1",
  revision: 2,
  kind: "constraint",
  title: "禁止在渲染进程直连 SQLite",
  snippet: "[修改前端数据时] → [禁止直连] → [走 preload IPC]",
  scopeType: "workspace",
  scopeId: "ws-core",
  importance: 3,
  explicit: true,
  layer: "pinned",
};

const recalledProjItem: MountedMemoryItemDto = {
  id: "mem_proj_fact_1",
  revision: 1,
  kind: "decision",
  title: "构建统一走 pnpm",
  snippet: "禁止生成 package-lock.json",
  scopeType: "project",
  scopeId: "proj-core",
  importance: 1,
  explicit: true,
  layer: "recalled",
};

const dotsRuleItem: MountedMemoryItemDto = {
  id: "mem_dots_pref_1",
  revision: 1,
  kind: "preference",
  title: "汇报三行以内",
  snippet: "先给结论再给行动项",
  scopeType: "task",
  scopeId: "mybuddy-dots",
  importance: 2,
  explicit: true,
  layer: "pinned",
};

let stateByTask: Record<string, MountedMemoryContextDto> = {
  "task-empty": { taskId: "task-empty", track: "task", fingerprint: "none", pinned: [], recalled: [] },
  "task-1": {
    taskId: "task-1",
    track: "task",
    fingerprint: "fp-1",
    pinned: [pinnedWsItem],
    recalled: [recalledProjItem],
  },
  "mybuddy-dots": {
    taskId: "mybuddy-dots",
    track: "dots",
    fingerprint: "none",
    pinned: [],
    recalled: [],
  },
};

const detachCalls: Array<{ id: string; scopeType: MemoryScopeType; scopeId?: string }> = [];
const forgetCalls: Array<string | string[]> = [];
const listeners = new Set<() => void>();

(window as unknown as { api: unknown }).api = {
  memory: {
    mountedContext: async (taskId: string): Promise<MountedMemoryContextDto> => structuredClone(stateByTask[taskId]!),
    detachScope: async (id: string, scopeType: MemoryScopeType, scopeId?: string) => {
      detachCalls.push({ id, scopeType, scopeId });
      for (const ctx of Object.values(stateByTask)) {
        ctx.pinned = ctx.pinned.filter((item) => item.id !== id);
        ctx.recalled = ctx.recalled.filter((item) => item.id !== id);
      }
      return { detached: true, forgotten: false };
    },
    forget: async (ids: string | string[]) => {
      forgetCalls.push(ids);
      const set = new Set(Array.isArray(ids) ? ids : [ids]);
      for (const ctx of Object.values(stateByTask)) {
        ctx.pinned = ctx.pinned.filter((item) => !set.has(item.id));
        ctx.recalled = ctx.recalled.filter((item) => !set.has(item.id));
      }
    },
  },
  db: {
    onMemoryChanged: (cb: () => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  },
};

async function main() {
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);

  // 1. Empty state renders nothing
  await act(async () => {
    root.render(<MountedMemoryBar taskId="task-empty" refreshKey={0} />);
  });
  assert.equal(document.querySelector('[data-testid="mounted-memory-bar"]'), null, "Empty state should render null");

  // 2. Task view shows collapsed summary and expands to show pinned + recalled items
  await act(async () => {
    root.render(<MountedMemoryBar taskId="task-1" refreshKey={1} />);
  });
  const bar = document.querySelector('[data-testid="mounted-memory-bar"]');
  assert.ok(bar, "Non-empty task should render mounted-memory-bar");
  assert.match(bar.textContent ?? "", /已挂载：空间红线 ×1 · 补充记忆 ×1/);
  assert.equal(document.querySelectorAll("li").length, 0, "Items should be collapsed by default");

  const toggleBtn = bar.querySelector("button") as HTMLButtonElement;
  await act(async () => {
    toggleBtn.click();
  });
  assert.equal(document.querySelectorAll("li").length, 2, "Expanded view should list both items");
  assert.match(document.body.textContent ?? "", /\[空间红线 · 空间\]/);
  assert.match(document.body.textContent ?? "", /\[召回 · 项目\]/);

  // 3. One-click 「忽略」 calls detachScope and refreshes count
  const detachButtons = [...document.querySelectorAll("li button")].filter((b) => b.textContent === "忽略") as HTMLButtonElement[];
  assert.equal(detachButtons.length, 2);
  await act(async () => {
    detachButtons[0]!.click();
  });
  assert.deepEqual(detachCalls, [{ id: pinnedWsItem.id, scopeType: "workspace", scopeId: "ws-core" }]);
  assert.equal(document.querySelectorAll("li").length, 1);
  assert.match(document.body.textContent ?? "", /已挂载：补充记忆 ×1/);

  // 4. One-click 「删除」 calls forget and collapses to null when last item is removed
  const forgetBtn = [...document.querySelectorAll("li button")].find((b) => b.textContent === "删除") as HTMLButtonElement;
  assert.ok(forgetBtn);
  await act(async () => {
    forgetBtn.click();
  });
  assert.deepEqual(forgetCalls, [recalledProjItem.id]);
  assert.equal(document.querySelector('[data-testid="mounted-memory-bar"]'), null, "Bar should disappear once all items are removed");

  // 5. Dots label + live refresh via window.api.db.onMemoryChanged without refreshKey change
  await act(async () => {
    root.render(<MountedMemoryBar taskId="mybuddy-dots" isDots refreshKey={0} />);
  });
  assert.equal(document.querySelector('[data-testid="mounted-memory-bar"]'), null);
  stateByTask["mybuddy-dots"] = {
    taskId: "mybuddy-dots",
    track: "dots",
    fingerprint: "fp-dots-1",
    pinned: [dotsRuleItem],
    recalled: [],
  };
  await act(async () => {
    for (const cb of listeners) cb();
  });
  const dotsBar = document.querySelector('[data-testid="mounted-memory-bar"]');
  assert.ok(dotsBar, "onMemoryChanged push should immediately reveal new Dots rule");
  assert.match(dotsBar.textContent ?? "", /已挂载：Dots 准则 ×1/);

  await act(async () => {
    root.unmount();
  });
  assert.equal(listeners.size, 0, "Unmount must unsubscribe onMemoryChanged");
  console.log("PASS: mounted-memory-bar-dom-test (all 5 checks green)");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
