const assert = require("node:assert/strict");
const { join } = require("node:path");
const { mkdirSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { run } = require("./desktop-dev-harness.cjs");
const { routingControls } = require("./answer-routing-desktop-controls.cjs");

/**
 * 「所有任务」只收 Dots 的委派和用户明确交给 Dots 追踪的任务。
 * 这里验证完整链路：没交给 Dots 的自建任务不出现 → 在任务头部交给 Dots → 出现在列表里
 * 并能从列表打开 → 取消追踪后又从列表里消失。
 */
const ownTasks = [
  { id: "own-completed", title: "我自己安排的任务", status: "completed", at: -1_000 },
  { id: "own-stopped", title: "我自己停下的任务", status: "stopped", at: -2_000 },
];
const delegated = { id: "delegated-task", title: "Dots 委派的任务", operation: "delegated-operation", at: -4_000 };

run(async env => {
  const { evaluate, until, home, report, rpc } = env;
  const { press, screenshot } = routingControls(env);
  const api = (name, ...args) => evaluate(`window.api.${name}(${args.map(arg => JSON.stringify(arg)).join(",")})`);
  const listCount = () => evaluate("document.querySelectorAll('.dots-all-tasks:popover-open li').length");
  const row = `document.querySelector('.dots-all-tasks:popover-open li[data-state="completed"]')`;
  const toggleTasks = () => press("document.querySelector('.chat-header .dots-activity-entry')", "all tasks in Dots header");
  const openPanel = async () => {
    if (!await evaluate("Boolean(document.querySelector('.dots-all-tasks:popover-open'))")) await toggleTasks();
    await evaluate("import('/src/lib/dotsActivityFeed.ts').then(m => m.refreshDotsActivity())");
  };
  const activeTitle = () => evaluate("document.querySelector('.chat-header-title')?.textContent");
  const activeTask = id => until(() => evaluate(`import('/src/store/appStore.ts').then(m => m.useAppStore.getState().activeTaskId === ${JSON.stringify(id)})`),
    "active task is " + id);
  const trackButton = "document.querySelector('.dots-track-btn')";
  const trackedState = () => evaluate(`${trackButton}?.getAttribute('aria-pressed')`);
  const send = async text => {
    await press("document.querySelector('textarea.input-textarea')", "Dots composer");
    await rpc("Input.insertText", { text });
    await press("document.querySelector('button[title=\"发送 (Enter)\"]')", text);
  };
  const openDots = async () => {
    await press("document.querySelector('.sidebar-dots-entry button')", "open Dots");
    await until(async () => await activeTitle() === "MyBuddy Dots", "Dots conversation");
  };
  const openTask = async id => {
    await evaluate(`import('/src/lib/taskBoardVisits.ts').then(m => m.openDotsActivityTarget(${JSON.stringify(id)}))`);
    await activeTask(id);
  };

  const workspace = join(home, "我的工作空间");
  mkdirSync(workspace);
  await api("db.upsertSpace", { id: "sp-own", name: "我的工作空间", path: workspace });
  const now = Date.now();
  for (const task of ownTasks)
    await api("db.upsertTask", { id: task.id, title: task.title, spaceId: "sp-own", status: task.status,
      updatedAt: now + task.at });
  await api("db.upsertTask", { id: delegated.id, title: delegated.title, spaceId: "sp-own", status: "in_progress",
    updatedAt: now + delegated.at });
  report.seededPresentationFacts.push("Seeded two tasks I published myself and one task Dots delegated in the same space.");

  // 委派记录用真实表结构写入：它就是 Dots 侧已有的那份数据。
  const db = new DatabaseSync(join(home, ".mybuddy", "app.db"), { timeout: 2_000 });
  try {
    db.prepare(`INSERT INTO dots_delegations(operation_id,task_id,source_message_id,title,status,text,created_at,updated_at)
      VALUES(?,?,'own-tasks-fixture',?,'running','正在核对台账',?,?)`)
      .run(delegated.operation, delegated.id, delegated.title, now + delegated.at, now + delegated.at);
  } finally {
    db.close();
  }

  await openDots();
  await openPanel();
  await until(async () => await listCount() === 1, "only the delegated task before anything is handed over");
  assert.equal(await evaluate("document.querySelector('.dots-all-tasks:popover-open header span')?.textContent"), "1 项");
  assert.equal(await evaluate("document.querySelectorAll('.dots-all-tasks:popover-open li[data-state=\"completed\"]').length"), 0,
    "a task I never handed to Dots stays out of all tasks");
  await toggleTasks();

  await openTask("own-completed");
  await until(() => evaluate(`Boolean(${trackButton})`), "track button in the task header");
  assert.equal(await trackedState(), "false");
  await press(trackButton, "hand my own task to Dots");
  await until(async () => await trackedState() === "true", "task marked as tracked");
  await openDots();
  await openPanel();
  await until(async () => await listCount() === 2, "my tracked task joins the delegated task");
  assert.equal(await evaluate("document.querySelector('.dots-all-tasks:popover-open header span')?.textContent"), "2 项");
  assert.match(await evaluate(`${row}.innerText`), /我自己安排的任务[\s\S]*已完成[\s\S]*我的工作空间/);
  assert.match(await evaluate(`document.querySelector('.dots-all-tasks:popover-open li[data-state="running"]').innerText`), /Dots 委派的任务/);
  await screenshot("dots-tracked-tasks");

  // 用户在对话里直接让 Dots 追踪：不能只记待办，任务要真的进「所有任务」。
  await toggleTasks();
  await send("把「我自己停下的任务」加入所有任务追踪");
  await until(() => evaluate("document.querySelector('.message-list')?.innerText.includes('已加入。')"), "Dots tracked the task from chat");
  await openPanel();
  await until(async () => await listCount() === 3, "task tracked from chat joins all tasks");
  assert.match(await evaluate("document.querySelector('.dots-all-tasks:popover-open li[data-state=\"stopped\"]').innerText"),
    /我自己停下的任务[\s\S]*已停止/);

  await press(`${row}?.querySelector('button')`, "open my tracked task from all tasks");
  await activeTask("own-completed");
  await until(async () => await trackedState() === "true", "still tracked on my own task");
  await press(trackButton, "stop tracking my task");
  await until(async () => await trackedState() === "false", "task no longer tracked");
  await openDots();
  await openPanel();
  await until(async () => await listCount() === 2, "untracked task leaves all tasks again");
  assert.equal(await evaluate("document.querySelectorAll('.dots-all-tasks:popover-open li[data-state=\"completed\"]').length"), 0);

  await toggleTasks();
  await send("把「我自己停下的任务」移出所有任务追踪");
  await until(() => evaluate("document.querySelector('.message-list')?.innerText.includes('已移出。')"), "Dots stopped tracking from chat");
  await openPanel();
  await until(async () => await listCount() === 1, "task untracked from chat leaves all tasks");
  assert.equal(await evaluate("document.querySelectorAll('.dots-all-tasks:popover-open li[data-state=\"stopped\"]').length"), 0);
  report.actualControlChecks.push("All tasks listed only the Dots delegation until I handed my own task over with the header button; it then appeared with 已完成, opened from the list, and disappeared after I stopped tracking it. Asking Dots in chat to track another task added it as 已停止, and asking it to stop removed it again.");
}, {
  name: "dots-own-tasks-desktop", watchRenderer: false, isolatedDependencyCache: true, settings: { permissionMode: "auto" },
  fixtureModel(request) {
    const last = request.messages.at(-1);
    const user = JSON.stringify(request.messages.findLast(message => message.role === "user")?.content ?? "");
    const action = user.includes("加入所有任务追踪") ? "track" : user.includes("移出所有任务追踪") ? "untrack" : undefined;
    if (!action) return "[]";
    if (last?.role === "tool") return action === "track" ? "已加入。" : "已移出。";
    return { tool: { name: "dots_action", arguments: { action, targetTaskId: "own-stopped" } } };
  },
});
