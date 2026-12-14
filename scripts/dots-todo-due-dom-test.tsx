/**
 * 待办到期与「所有任务」角标的 DOM 行为：
 * 逾期的待办整行带 data-overdue 并显示已逾期时间，未到期的显示截止时间；
 * 「所有任务」表头分别给出进行中与已完成的数字。只渲染组件，不启动应用。
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import type { DotsActivityItem } from "../src/shared/dots";
import { DEFAULT_DOTS_TODO_SETTINGS, type DotsTodoDto } from "../src/shared/todo-domain";

const { window } = parseHTML('<html><body><div id="root"></div><div id="todo"></div></body></html>');
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const nodeWindow = window as unknown as Record<string, unknown>;
if (typeof nodeWindow.setTimeout !== "function") Object.assign(window, { setTimeout, clearTimeout, setInterval, clearInterval });

const now = Date.now();
// 正文比摘要（140 字）长：末尾那句必须只在展开后才看得到。
const longBody = "年报材料清单：" + "资产负债表、利润表、现金流量表、审计报告、银行回单、股东名册；".repeat(6)
  + "\n末尾：交之前再核一遍股东签字和盖章。";
const todos: DotsTodoDto[] = [
  { id: "todo-overdue", title: "商标注册缴费", sourceKind: "manual", status: "inbox",
    dueAt: now - 60_000, followUpCount: 0, mergedCount: 1, createdAt: now - 3_600_000, updatedAt: now - 60_000,
    body: "窗口要带营业执照复印件。" },
  { id: "todo-later", title: "提交年报", sourceKind: "reminder", status: "inbox",
    dueAt: now + 86_400_000, followUpCount: 0, mergedCount: 2, createdAt: now - 1_800_000, updatedAt: now - 1_800_000,
    body: longBody },
  { id: "todo-done", title: "已经办完的事", sourceKind: "manual", status: "done",
    followUpCount: 0, mergedCount: 1, createdAt: now - 7_200_000, updatedAt: now - 1_000, doneAt: now - 1_000 },
];
const statusCalls: string[] = [];
let activities: DotsActivityItem[] = [
  { id: "op-running", taskId: "t1", title: "整理报价", space: "客户交付", summary: "", updatedAt: now, state: "running", phase: "working" },
  { id: "op-done-1", taskId: "t2", title: "核对合同", space: "客户交付", summary: "", updatedAt: now - 1, state: "delivered", deliveryKey: "d2", fileCount: 0 },
  { id: "op-done-2", taskId: "t3", title: "库存盘点", space: "运营工作", summary: "", updatedAt: now - 2, state: "delivered", deliveryKey: "d3", fileCount: 2 },
  { id: "own-done", taskId: "t4", title: "我自己安排的任务", space: "运营工作", summary: "", updatedAt: now - 3, state: "completed" },
];

Object.assign(window, {
  api: {
    dotsTodo: {
      list: async (request: { statuses?: DotsTodoDto["status"][] } = {}) => {
        const statuses = request.statuses ?? [];
        return todos.filter(todo => !statuses.length || statuses.includes(todo.status));
      },
      count: async () => ({ open: 2, unread: 2, overdue: 1, archived: 1 }),
      setStatus: async (id: string, status: DotsTodoDto["status"]) => {
        statusCalls.push(`${id}:${status}`);
        const row = todos.find(item => item.id === id);
        if (row) row.status = status;
        return "saved";
      },
      readSettings: async () => ({ ...DEFAULT_DOTS_TODO_SETTINGS }),
      onChanged: () => () => undefined,
    },
    dots: {
      activity: async () => activities,
      dismissActivity: async (id: string) => {
        const before = activities.length;
        activities = activities.filter(item => item.id !== id);
        return activities.length < before;
      },
      clearCompleted: async () => {
        const before = activities.length;
        activities = activities.filter(item => item.state !== "delivered" && item.state !== "completed");
        return before - activities.length;
      },
      onChanged: () => () => undefined,
    },
  },
});

const flush = async (ms = 260): Promise<void> => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
};

async function main(): Promise<void> {
  const [{ DotsTodoInbox }, { DotsAllTasks }, feed] = await Promise.all([
    import("../src/renderer/src/components/chat/DotsTodoInbox"),
    import("../src/renderer/src/components/chat/DotsActivity"),
    import("../src/renderer/src/lib/dotsActivityFeed"),
  ]);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  const todoRoot = createRoot(document.getElementById("todo")!);
  await act(async () => {
    root.render(<DotsAllTasks />);
    todoRoot.render(<DotsTodoInbox />);
  });
  await flush();

  const rows = [...document.querySelectorAll("#todo .dots-todo-inbox li")];
  assert.equal(rows.length, 2, "both todos rendered");
  const [overdueRow, laterRow] = rows as [Element, Element];
  assert.equal(overdueRow.getAttribute("data-overdue"), "true", "past due row is flagged overdue");
  assert.match(overdueRow.querySelector("small")?.textContent ?? "", /已逾期/, "overdue row shows the missed deadline");
  assert.equal(laterRow.hasAttribute("data-overdue"), false, "future due row stays normal");
  assert.match(laterRow.querySelector("small")?.textContent ?? "", /截止/, "future due row shows its deadline");
  // 只有标题时用户得逐条点开：每行标题下面要能读到正文摘要。
  assert.match(overdueRow.querySelector(".dots-todo-inbox-excerpt")?.textContent ?? "", /营业执照复印件/,
    "the row shows an excerpt of its body");
  assert.equal(overdueRow.querySelector(".dots-todo-inbox-more"), null, "a body that fits the excerpt needs no expander");
  const expander = laterRow.querySelector(".dots-todo-inbox-more") as HTMLElement | null;
  assert.ok(expander, "a long body offers an expander");
  assert.equal(expander.getAttribute("aria-expanded"), "false", "the expander starts closed");
  assert.doesNotMatch(laterRow.querySelector(".dots-todo-inbox-excerpt")?.textContent ?? "", /股东签字/,
    "the collapsed excerpt stops before the end of the body");
  await act(async () => {
    expander.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.equal(laterRow.querySelector(".dots-todo-inbox-more")?.getAttribute("aria-expanded"), "true",
    "expanding is reflected on the control");
  assert.match(laterRow.querySelector(".dots-todo-inbox-excerpt")?.textContent ?? "", /股东签字/,
    "the expanded row shows the rest of the body");

  // 已完成视图：点掉之后还能回看，并能恢复。
  const doneTab = [...document.querySelectorAll("#todo .dots-todo-inbox-modes button")]
    .find(button => button.textContent === "已完成") as HTMLElement | undefined;
  assert.ok(doneTab, "the inbox offers a completed history");
  await act(async () => {
    doneTab.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await flush();
  const doneRows = [...document.querySelectorAll("#todo .dots-todo-inbox li")];
  assert.equal(doneRows.length, 1, "completed todos are listed in their own view");
  assert.match(doneRows[0]?.textContent ?? "", /已经办完的事/, "the completed row keeps its title");
  const restore = doneRows[0]?.querySelector(".dots-todo-inbox-restore") as HTMLElement | null;
  assert.ok(restore, "a completed todo can be restored");
  await act(async () => {
    restore.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await flush();
  assert.deepEqual(statusCalls, ["todo-done:inbox"], "restore moves it back to unfinished");
  assert.equal(document.querySelectorAll("#todo .dots-todo-inbox li").length, 0, "it leaves the completed view");

  const header = document.querySelector("#root .dots-all-tasks header")!;
  assert.match(header.textContent ?? "", /4 项/, "header still reports the total");
  assert.equal(header.querySelector(".dots-all-tasks-count.is-active")?.textContent, "1 进行中",
    "running task counts as in progress");
  assert.equal(header.querySelector(".dots-all-tasks-count.is-done")?.textContent, "3 已完成",
    "delivered and completed tasks share the completed badge");
  assert.equal(header.querySelector(".dots-all-tasks-count.is-other"), null, "no extra badge without failed or stopped tasks");

  // 图标边上的角标和待办一样贴在入口上：进行中 + 已完成，各占一枚。
  const entry = document.querySelector("#root .dots-activity-entry")!;
  assert.equal(entry.querySelector(".dots-activity-badge.is-active")?.textContent, "1",
    "the icon shows the in-progress count beside it");
  assert.equal(entry.querySelector(".dots-activity-badge.is-done")?.textContent, "3",
    "the icon shows the completed count beside it");
  assert.deepEqual([...entry.querySelectorAll(".dots-activity-badge")].map(badge => badge.textContent), ["1", "3"],
    "badges keep the in-progress number before the completed one");

  // 打开弹层后，每条已有结果的任务都能单独收起。
  const popover = document.querySelector("#root .dots-all-tasks")!;
  await act(async () => {
    const event = new window.Event("toggle", { bubbles: true });
    Object.defineProperty(event, "newState", { value: "open" });
    popover.dispatchEvent(event);
  });
  await flush();
  const tasks = [...document.querySelectorAll("#root .dots-all-tasks li")];
  assert.equal(tasks.length, 4, "all tasks are listed once the popover opens");
  const target = tasks.find(li => li.textContent?.includes("核对合同"))!;
  const dismiss = target.querySelector(".dots-all-tasks-dismiss") as HTMLElement | null;
  assert.ok(dismiss, "a completed task offers a per-item dismiss");
  await act(async () => {
    dismiss.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await flush();
  assert.equal([...document.querySelectorAll("#root .dots-all-tasks li")].some(li => li.textContent?.includes("核对合同")), false,
    "only the dismissed task leaves the list");
  assert.equal(document.querySelector("#root .dots-all-tasks-count.is-done")?.textContent, "2 已完成",
    "the completed badge drops by one");
  assert.equal(document.querySelector("#root .dots-activity-badge.is-done")?.textContent, "2",
    "the icon badge follows the same count");

  activities = [...activities, { id: "op-failed", taskId: "t5", title: "失败的交办", space: "运营工作",
    summary: "", updatedAt: now - 4, state: "failed" }];
  feed.refreshDotsActivity();
  await flush();
  assert.equal(document.querySelector("#root .dots-all-tasks-count.is-other")?.textContent, "1 其他",
    "failed work is reported separately instead of as in progress");
  assert.equal(document.querySelector("#root .dots-all-tasks-count.is-active")?.textContent, "1 进行中",
    "a failure does not inflate the in-progress count");
  assert.equal(document.querySelector("#root .dots-activity-badge.is-active")?.textContent, "1",
    "the icon badge ignores failed work too");

  const clear = document.querySelector("#root .dots-all-tasks-clear") as HTMLElement | null;
  assert.ok(clear, "completed work offers a clear action");
  await act(async () => {
    clear.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await flush();
  assert.equal(document.querySelector("#root .dots-activity-badge.is-done"), null, "the completed badge disappears");
  assert.equal(document.querySelector("#root .dots-all-tasks-count.is-done")?.textContent, "0 已完成",
    "the header reports nothing completed after clearing");
  assert.equal(document.querySelector("#root .dots-all-tasks-clear"), null, "the clear action hides once nothing is completed");
  assert.equal(document.querySelector("#root .dots-all-tasks-count.is-active")?.textContent, "1 进行中",
    "clearing does not touch the in-progress work");

  await act(async () => { root.unmount(); todoRoot.unmount(); });
  console.log("dots todo due + task counts DOM ok: overdue row, deadline text, icon and header badges");
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
