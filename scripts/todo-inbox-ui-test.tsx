/**
 * Dots 头部的待办收件箱（DOM 级）：入口、列表、动作、节奏设置。
 * 只验证数据和点击接对了，不验证像素。
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import type { DotsTodoCounts, DotsTodoDto, DotsTodoSettings } from "../src/shared/todo-domain";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, {
  window, document: window.document, HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const now = Date.now();
const rows: DotsTodoDto[] = [
  {
    id: "todo-mail", title: "收件箱有 4 封新邮件", body: "其中 1 封来自财务。",
    sourceKind: "reminder", mergeKey: "gmail:personal", status: "inbox", mergedCount: 4, followUpCount: 0,
    createdAt: now - 60_000, updatedAt: now,
  },
  {
    id: "todo-note", title: "给王工回电话", body: "讨论联调窗口。",
    sourceKind: "manual", status: "inbox", mergedCount: 1, followUpCount: 0,
    readAt: now - 5_000, createdAt: now - 120_000, updatedAt: now,
  },
];
const counts: DotsTodoCounts = { open: 2, unread: 1, overdue: 0, archived: 0 };

const calls: {
  setStatus: string[][]; markRead: string[]; snooze: string[]; settings: Partial<DotsTodoSettings>[];
} = { setStatus: [], markRead: [], snooze: [], settings: [] };
let settings: DotsTodoSettings = { enabled: true, followUp: "once", followUpHours: 24 };

(window as unknown as { api: unknown }).api = {
  dotsTodo: {
    list: async () => rows,
    count: async () => counts,
    readSettings: async () => settings,
    writeSettings: async (next: Partial<DotsTodoSettings>) => {
      calls.settings.push(next);
      settings = { ...settings, ...next };
      return settings;
    },
    onChanged: () => () => undefined,
    markRead: async (id: string) => {
      calls.markRead.push(id);
      const row = rows.find((item) => item.id === id);
      if (row) row.readAt = Date.now();
      return "saved" as const;
    },
    setStatus: async (id: string, status: string, expected?: number) => {
      calls.setStatus.push([id, status, String(expected)]);
      return "saved" as const;
    },
    snooze: async (id: string) => { calls.snooze.push(id); return "saved" as const; },
    create: async () => rows[0]!,
    update: async () => "saved" as const,
  },
};

async function main(): Promise<void> {
  const { DotsTodoInbox } = await import("../src/renderer/src/components/chat/DotsTodoInbox");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<DotsTodoInbox />));

  const entry = document.querySelector(".dots-activity-entry");
  assert(entry, "the Dots header exposes a todo entry next to 所有任务");
  assert(entry!.getAttribute("aria-label")?.startsWith("待办，2 条未处理"),
    `entry label carries the open count, got ${entry!.getAttribute("aria-label")}`);

  assert(document.querySelector(".dots-todo-inbox"), "the entry owns a popover panel");
  assert(document.querySelector(".todo-mailbox"), "the panel keeps the mailbox shape");

  const items = document.querySelectorAll(".dots-todo-inbox li");
  assert.equal(items.length, 2, "lists every open todo");

  const titles = [...document.querySelectorAll(".dots-todo-inbox-heading strong")].map((node) => node.textContent);
  assert(titles.includes("处理 4 封新邮件"), `merged reminder uses the mail wording, got ${titles.join(" | ")}`);

  const done = [...document.querySelectorAll(".dots-todo-inbox-act.is-done")] as HTMLElement[];
  await act(async () => done[0]!.click());
  assert.equal(calls.setStatus.length, 1, "完成 calls setStatus once");
  assert.equal(calls.setStatus[0]![1], "done", "完成 sets status=done");
  assert.equal(calls.setStatus[0]![2], String(now), "完成 sends the updatedAt witness");

  const readButtons = [...document.querySelectorAll(".dots-todo-inbox-act:not(.is-done)")] as HTMLElement[];
  const markReadButton = readButtons.find((button) => button.getAttribute("aria-label")?.startsWith("标记已读"));
  assert(markReadButton, "unread rows offer 已读");
  await act(async () => markReadButton!.click());
  assert.deepEqual(calls.markRead, ["todo-mail"], "已读 calls markRead for the unread row only");

  // 节奏设置：面板里就能改，不用回设置页。
  const rhythm = document.querySelector(".dots-todo-inbox-rhythm") as HTMLElement;
  assert(rhythm, "the panel exposes the reminder cadence");
  await act(async () => rhythm.click());
  const daily = [...document.querySelectorAll(".dots-todo-inbox-settings [role='group'] button")]
    .find((button) => button.textContent === "每天跟进") as HTMLElement;
  assert(daily, "cadence options render");
  await act(async () => daily.click());
  assert.deepEqual(calls.settings, [{ followUp: "daily" }], "changing cadence persists through writeSettings");

  await act(async () => root.unmount());
  console.log("PASS dots todo inbox: entry, mailbox, list, complete, read, cadence");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
