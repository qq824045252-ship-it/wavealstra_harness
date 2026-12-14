/**
 * 笔记模块「待办」视图：检索、筛选、就地新增与右侧处理面板。
 * 只渲染组件，不启动应用；DotsTodo 走注入替身。
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import type { DotsTodoDto } from "../src/shared/todo-domain";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, {
  window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const now = Date.now();
let seq = 0;
function todo(input: { title: string; body?: string; status?: DotsTodoDto["status"]; sourceRef?: string; dueAt?: number }): DotsTodoDto {
  seq += 1;
  return {
    id: `todo-${seq}`, title: input.title, body: input.body, sourceKind: "manual", status: input.status ?? "inbox",
    followUpCount: 0, mergedCount: 1, createdAt: now, updatedAt: now,
    ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
    ...(input.sourceRef === undefined ? {} : { sourceRef: input.sourceRef }),
  };
}
let todos: DotsTodoDto[] = [
  todo({ title: "商标注册缴费", body: "12 号前完成支付", dueAt: now + 86_400_000 }),
  todo({ title: "跟进评审", sourceRef: "note:lib-9" }),
  todo({ title: "已完成的旧事", status: "done" }),
];
const created: Array<{ title: string; dueAt?: number }> = [];
const calls: string[] = [];
const opened: string[] = [];
const notices: string[] = [];

Object.assign(window, {
  api: {
    dotsTodo: {
      list: async () => [...todos],
      count: async () => ({
        open: todos.filter(item => item.status === "inbox" || item.status === "doing").length,
        unread: 0, overdue: 0, archived: todos.filter(item => item.status !== "inbox" && item.status !== "doing").length,
      }),
      create: async (input: { title: string; dueAt?: number }) => {
        created.push(input);
        const row = todo({ title: input.title, dueAt: input.dueAt });
        todos = [...todos, row];
        return row;
      },
      update: async (input: { id: string; title?: string }) => {
        calls.push(`update:${input.id}`);
        todos = todos.map(item => item.id === input.id ? { ...item, title: input.title ?? item.title, updatedAt: Date.now() } : item);
        return "saved";
      },
      setStatus: async (id: string, status: DotsTodoDto["status"]) => {
        calls.push(`status:${id}:${status}`);
        todos = todos.map(item => item.id === id ? { ...item, status, updatedAt: Date.now(), ...(status === "done" ? { doneAt: Date.now() } : {}) } : item);
        return "saved";
      },
      snooze: async () => "saved",
      markRead: async () => "saved",
      onChanged: () => () => undefined,
    },
  },
});

const flush = async (ms = 20): Promise<void> => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
};
const setValue = async (control: HTMLInputElement, value: string): Promise<void> => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(control, value);
    control.dispatchEvent(new window.Event("input", { bubbles: true }));
    control.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
};

async function main(): Promise<void> {
  const { default: NotesTodoWorkspace } = await import("../src/renderer/src/components/pages/library/NotesTodoWorkspace");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(<NotesTodoWorkspace onOpenNote={id => opened.push(id)} onNotice={message => notices.push(message)} />);
    });
    await flush();

  const rows = (): Element[] => [...document.querySelectorAll(".notes-todo-rows li")];
  assert.equal(rows().length, 2, "the open filter lists only unfinished todos");
  assert.match(document.querySelector(".notes-todo-filters")?.textContent ?? "", /未完成 2/, "the open filter reports its count");
  // 左列不能只有标题：正文摘要要直接读得到，没正文的那条不占位。
  assert.match(rows()[0]?.querySelector(".notes-todo-row-excerpt")?.textContent ?? "", /12 号前完成支付/,
    "the row shows a one-line excerpt of the body");
  assert.equal(rows()[1]?.querySelector(".notes-todo-row-excerpt"), null, "a todo without a body has no excerpt line");

  const search = document.querySelector(".notes-todo-search input") as HTMLInputElement;
  await setValue(search, "缴费");
  assert.equal(rows().length, 1, "search narrows by title");
  await setValue(search, "12 号前");
  assert.equal(rows().length, 1, "search also looks inside the body");
  await setValue(search, "");

  const doneFilter = [...document.querySelectorAll(".notes-todo-filters button")].find(button => button.textContent?.startsWith("已完成")) as HTMLElement;
  await act(async () => { doneFilter.click(); });
  assert.equal(rows().length, 1, "the done filter shows finished todos");
  const openFilter = [...document.querySelectorAll(".notes-todo-filters button")].find(button => button.textContent?.startsWith("未完成")) as HTMLElement;
  await act(async () => { openFilter.click(); });

  // 右侧详情：标题、正文、回链和完成动作。
  await act(async () => { (rows()[1]?.querySelector(".notes-todo-row") as HTMLElement).click(); });
  const detail = document.querySelector(".notes-todo-detail-pane")!;
  assert.equal((document.querySelector(".notes-todo-detail-title") as HTMLInputElement).value, "跟进评审",
    "the selected todo opens on the right");
  const linked = [...detail.querySelectorAll("button")].find(button => button.textContent === "打开关联笔记") as HTMLElement | undefined;
  assert.ok(linked, "a linked todo exposes the note jump");
  await act(async () => { linked.click(); });
  assert.deepEqual(opened, ["lib-9"], "the jump goes back to the linked note");

  await act(async () => { (rows()[0]?.querySelector(".notes-todo-row") as HTMLElement).click(); });
  assert.match(document.querySelector(".notes-todo-body")?.textContent ?? "", /12 号前完成支付/, "the body is shown on the right");
  const done = [...document.querySelectorAll(".notes-todo-detail-actions button")].find(button => button.textContent?.includes("完成")) as HTMLElement;
  await act(async () => {
    done.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await flush();
  assert.ok(calls.some(call => call.startsWith("status:") && call.endsWith(":done")), "completing calls setStatus");
  assert.equal(rows().length, 1, "the finished todo leaves the open filter");
  assert.ok(notices.includes("已标记完成"), "a receipt is shown");

  // 就地新增：标题 + 截止日期。
  const quickTitle = document.querySelector(".notes-todo-quick input") as HTMLInputElement;
  const quickDue = document.querySelector('.notes-todo-quick input[type="date"]') as HTMLInputElement;
  await setValue(quickTitle, "缴专利年费");
  await setValue(quickDue, "2026-12-12");
  await act(async () => {
    document.querySelector(".notes-todo-quick")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await flush();
  assert.equal(created.length, 1, "quick add creates one todo");
  assert.equal(created[0]?.title, "缴专利年费");
  assert.equal(new Date(created[0]!.dueAt!).getHours(), 23, "the due date lands at the end of the day");
  assert.equal(rows().length, 2, "the new todo is listed immediately");

    console.log("notes todo workspace DOM ok: search, filters, detail, complete, quick add");
  } finally {
    // 组件自带 60s 时钟；失败时也要卸载，否则测试进程不会退出。
    await act(async () => root.unmount());
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
