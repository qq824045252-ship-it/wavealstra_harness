import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";
import type { NotificationChangedEvent, NotificationDto, NotificationListRequest } from "../src/shared/notification";

/**
 * 通知中心「阅读」的位置回归：正文跟在被读那一行下面展开，不再作为列表上方的固定面板；
 * 标为已读触发的列表刷新也不能把正文挪到别的行或页面顶部。
 */
const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
const document = window.document;
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  MouseEvent: window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const now = Date.now();
const taskRow = (id: string, title: string, body: string, createdAt: number, readAt?: number): NotificationDto => ({
  id, type: "task.completed", level: "success", title, body, sourceType: "task", taskId: `task-${id}`,
  target: { kind: "task", taskId: `task-${id}` }, createdAt, readAt,
});

let rows: NotificationDto[] = [
  taskRow("n-1", "任务已完成：整理报价", "报价单已生成，等你核对。", now - 60_000),
  {
    id: "n-2", type: "automation.completed", level: "info", title: "Dots · 工作区：wavealstra_harness",
    body: "main: 27 个文件未提交。", sourceType: "automation", target: { kind: "automation" }, createdAt: now - 120_000,
    group: {
      key: "dots:wavealstra_harness", count: 34, unreadCount: 30, activationId: "n-2", target: { kind: "automation" },
      preview: { title: "Dots · 工作区：wavealstra_harness", body: "main: 27 个文件未提交。\n自动化完成 34 条 · 30 条未读", createdAt: now - 120_000 },
    },
  },
  taskRow("n-3", "任务已完成：3d 仿真", "任务完成 7 条 · 5 条未读", now - 180_000, now - 100_000),
];

const calls: string[] = [];
let changed: ((event: NotificationChangedEvent) => void) | undefined;

Object.assign(window, {
  api: {
    notification: {
      list: async (_request?: NotificationListRequest) => rows,
      unreadCount: async () => rows.reduce((sum, row) => sum + (row.group?.unreadCount ?? Number(row.readAt == null)), 0),
      markRead: async (id: string) => { calls.push(`markRead:${id}`); },
      markAllRead: async () => { calls.push("markAllRead"); },
      dismiss: async (id: string) => { calls.push(`dismiss:${id}`); },
      dismissAll: async () => { calls.push("dismissAll"); },
      activate: async (id: string) => { calls.push(`activate:${id}`); },
      acknowledgeActivation: async () => undefined,
      consumeActivation: async () => null,
      onActivation: () => () => undefined,
      onChanged: (callback: (event: NotificationChangedEvent) => void) => {
        changed = callback;
        return () => { changed = undefined; };
      },
    },
  },
});

const flush = async (ms = 0): Promise<void> => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
};

const page = (): HTMLElement => document.getElementById("desktop-notifications")!;
const listRows = (): HTMLElement[] => [...page().querySelectorAll(".notifications-list li")] as HTMLElement[];
const action = (row: Element, label: string): HTMLElement => {
  const button = [...row.querySelectorAll(".notifications-row-actions button")]
    .find(candidate => (candidate.textContent ?? "").trim() === label) as HTMLElement | undefined;
  assert.ok(button, `行「${row.querySelector("strong")?.textContent ?? ""}」缺少「${label}」按钮`);
  return button;
};
const click = async (button: Element): Promise<void> => {
  await act(async () => { (button as unknown as { click: () => void }).click(); await Promise.resolve(); });
  await flush(10);
};

async function main(): Promise<void> {
  const { default: NotificationsPage } = await import("../src/renderer/src/components/pages/NotificationsPage");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(<NotificationsPage onBack={() => undefined} />); });
  await flush(30);

  assert.equal(listRows().length, 3, "三条通知都渲染出来");
  assert.equal(page().querySelector(".notification-reading"), null, "没有点开阅读时不显示正文");

  // 1) 点「阅读」：正文在被读那一行的下方展开，而不是置顶到整个页面上面。
  const groupRow = listRows()[1]!;
  await click(action(groupRow, "阅读"));
  const panel = groupRow.querySelector(".notification-reading") as HTMLElement | null;
  assert.ok(panel, "阅读正文在被读那一行里展开");
  assert.equal(panel!.parentElement, groupRow, "面板就是这一行的子节点");
  assert.equal(groupRow.lastElementChild, panel, "面板落在这行的标题与操作条下方");
  assert.equal(panel!.previousElementSibling?.className, "notifications-row-main", "上方仍是这一行自己的内容");
  assert.ok(panel!.closest(".notifications-list"), "阅读面板在可滚动的通知列表内");
  assert.equal([...page().children].some(child => child.className === "notification-reading"), false,
    "页面上不再有置顶的阅读面板");
  assert.equal(listRows()[0]!.querySelector(".notification-reading"), null, "别的行不跟着展开");
  assert.deepEqual(calls.filter(call => call.startsWith("markRead:")), ["markRead:n-2"], "阅读时把该分组最早未读标为已读");
  assert.match(panel!.textContent ?? "", /main: 27 个文件未提交/, "正文取分组预览的内容");
  assert.equal(groupRow.getAttribute("data-expanded"), "true", "这一行标记为展开");
  assert.equal(action(groupRow, "收起").getAttribute("aria-expanded"), "true", "按钮反映展开状态");
  assert.equal(action(groupRow, "收起").getAttribute("aria-controls"), "notification-reading", "按钮指向正文面板");

  // 2) 列表因未读变化刷新（新通知插到最前）：正文仍停在被读那一行，不跟着列表顶部走。
  rows = [
    taskRow("n-4", "任务已完成：新到的通知", "刚跑完的自动化。", now + 1_000),
    rows[0]!,
    {
      ...rows[1]!,
      group: { ...rows[1]!.group!, unreadCount: 29, preview: { ...rows[1]!.group!.preview, body: "main: 27 个文件未提交。\n自动化完成 34 条 · 29 条未读" } },
    },
    rows[2]!,
  ];
  await act(async () => { changed?.({ unreadCount: 3 }); await Promise.resolve(); });
  await flush(30);
  const refreshed = listRows();
  assert.equal(refreshed.length, 4, "刷新后新通知排到最前");
  assert.equal(page().querySelectorAll(".notification-reading").length, 1, "刷新后仍只有一处阅读正文");
  const stillOpen = refreshed.find(row => (row.textContent ?? "").includes("Dots · 工作区"))!;
  assert.ok(stillOpen.querySelector(".notification-reading"), "正文仍留在被读的那一行");
  assert.equal(refreshed[0]!.querySelector(".notification-reading"), null, "正文没有跑到最上面那行");
  assert.match(stillOpen.querySelector(".notification-reading")?.textContent ?? "", /29 条未读/, "刷新后正文跟着最新数据");

  // 3) 关闭阅读后收起；换成另一行时正文搬过去，同时只开一处。
  await click([...stillOpen.querySelectorAll(".notification-reading button")].find(button => button.textContent === "关闭阅读")!);
  assert.equal(stillOpen.querySelector(".notification-reading"), null, "关闭阅读后正文收起");
  assert.equal(stillOpen.getAttribute("data-expanded"), "false", "行标记回落到未展开");

  const third = listRows().find(row => (row.textContent ?? "").includes("3d 仿真"))!;
  await click(action(third, "阅读"));
  assert.ok(third.querySelector(".notification-reading"), "换一行阅读时正文在新的行里展开");
  assert.equal(page().querySelectorAll(".notification-reading").length, 1, "同时只展开一处正文");
  assert.equal(listRows().find(row => (row.textContent ?? "").includes("Dots · 工作区"))!.querySelector(".notification-reading"), null,
    "上一行的正文已经收起");

  // 4) 再点一次「收起」即可原地折回，不显示成第 5 行。
  await click(action(third, "收起"));
  assert.equal(third.querySelector(".notification-reading"), null, "收起按钮原地折回正文");
  assert.equal(listRows().length, 4, "折叠不会改变列表行数");

  await act(async () => { root.unmount(); });
  console.log("notifications page DOM ok: reading panel expands under its own row and stays there across refresh");
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
