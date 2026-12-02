/**
 * Dots 待办页面：渲染与动作接线（DOM 级）。
 * 只验证「数据和点击接对了」，不验证像素。
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import type { DotsTodoCounts, DotsTodoDto } from "../src/shared/todo-domain";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, {
  window, document: window.document, HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const now = Date.now();
const rows: DotsTodoDto[] = [
  {
    id: "todo-mail", title: "收件箱有 4 封新邮件", body: "其中 1 封来自财务。",
    sourceKind: "reminder", status: "inbox", mergedCount: 4, followUpCount: 0,
    createdAt: now - 60_000, updatedAt: now,
  },
  {
    id: "todo-note", title: "给王工回电话", body: "讨论联调窗口。",
    sourceKind: "manual", status: "inbox", mergedCount: 1, followUpCount: 0,
    readAt: now - 5_000, createdAt: now - 120_000, updatedAt: now,
  },
];
const counts: DotsTodoCounts = { open: 2, unread: 1, overdue: 0, archived: 0 };

const calls: { setStatus: string[][]; markRead: string[]; snooze: string[] } = { setStatus: [], markRead: [], snooze: [] };

(window as unknown as { api: unknown }).api = {
  dotsTodo: {
    list: async () => rows,
    count: async () => counts,
    readSettings: async () => ({ enabled: true, followUp: "once", followUpHours: 24 }),
    writeSettings: async (next: unknown) => ({ enabled: true, followUp: "once", followUpHours: 24, ...next as object }),
    onChanged: () => () => undefined,
    markRead: async (id: string) => {
      calls.markRead.push(id);
      // 模拟 Core：已读落库后，刷新读到的就是已读状态。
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
  const { default: TodoInboxPage } = await import("../src/renderer/src/components/pages/TodoInboxPage");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<TodoInboxPage />));

  const letters = document.querySelectorAll(".todo-letter");
  assert.equal(letters.length, 2, "renders one card per open todo");

  const titles = [...document.querySelectorAll(".todo-letter-title")].map((node) => node.textContent);
  assert(titles.includes("处理 4 条提醒"), `merged reminder shows an action title, got ${titles.join(" | ")}`);
  assert(titles.includes("给王工回电话"), "manual todo keeps its own title");

  const unread = document.querySelectorAll(".todo-letter.is-unread");
  assert.equal(unread.length, 1, "only the unread todo is marked");

  assert(document.body.textContent?.includes("未处理"), "stats render");

  const firstCheck = document.querySelector(".todo-letter-check");
  assert(firstCheck, "each card exposes a complete control");
  await act(async () => (firstCheck as HTMLElement).click());
  assert.equal(calls.setStatus.length, 1, "complete calls setStatus once");
  assert.equal(calls.setStatus[0]![1], "done", "complete sets status=done");
  assert.equal(calls.setStatus[0]![2], String(now), "complete sends the updatedAt witness");

  const bodies = [...document.querySelectorAll(".todo-letter-body")] as HTMLElement[];
  await act(async () => bodies[1]!.click());
  assert.deepEqual(calls.markRead, [], "opening an already-read todo does not re-stamp read_at");
  await act(async () => bodies[0]!.click());
  assert.deepEqual(calls.markRead, ["todo-mail"], "opening an unread todo marks it read");

  assert(document.body.textContent?.includes("Dots 不再提醒这条"), "detail explains that read stops follow-up");

  await act(async () => root.unmount());
  console.log("PASS todo inbox page: list, merged title, unread mark, complete witness, mark-read on open");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
