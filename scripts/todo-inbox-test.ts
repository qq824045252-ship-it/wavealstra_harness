/**
 * Dots 待办（收件箱）领域测试。
 *
 * 覆盖服务层的读取、动作与乐观锁；捕获在 Core 事务里，这里用同一份 DDL 的
 * 内存夹具验证「合并只发生在活跃态」和「已读即停」两条不变式。
 */
import Database from "better-sqlite3";
import { TodoInboxService } from "../src/main/todo/TodoInboxService";
import { TodoFollowUp } from "../src/main/todo/TodoFollowUp";
import { defaultSnoozeUntil, todoTimeLine } from "../src/renderer/src/lib/dotsTodoPresentation";
import {
  buildDotsTodoBrief, dotsTodoBodyText, dotsTodoClaimable, dotsTodoExcerpt, formatDotsTodoTitle, taskTodoParts,
  DEFAULT_DOTS_TODO_SETTINGS,
} from "../src/shared/todo-domain";

const SCHEMA = `
CREATE TABLE dots_todos (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('reminder','digest','task','manual')),
  source_id TEXT, merge_key TEXT, source_ref TEXT,
  status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox','doing','done','archived')),
  priority TEXT, due_at INTEGER, snoozed_until INTEGER, read_at INTEGER,
  claimed_at INTEGER, last_reminded_at INTEGER,
  follow_up_count INTEGER NOT NULL DEFAULT 0, merged_count INTEGER NOT NULL DEFAULT 1,
  task_id TEXT, project_todo_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER
);
CREATE UNIQUE INDEX dots_todos_source ON dots_todos(source_id) WHERE source_id IS NOT NULL;
CREATE UNIQUE INDEX dots_todos_active_merge ON dots_todos(merge_key)
  WHERE merge_key IS NOT NULL AND status IN ('inbox','doing');
CREATE TABLE core_dots_control_config (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
`;

let failures = 0;
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    console.log(`  ok   ${label}`);
    return;
  }
  failures += 1;
  console.error(`  FAIL ${label}`, detail === undefined ? "" : detail);
}

function makeService() {
  const db = new Database(":memory:");
  db.exec(SCHEMA);
  const settings = { current: { dotsTodoSettings: { ...DEFAULT_DOTS_TODO_SETTINGS } } };
  const service = new TodoInboxService({ fixture: db }, {
    read: () => settings.current as never,
    write: (partial) => {
      settings.current = { ...settings.current, ...partial } as never;
      return settings.current as never;
    },
  });
  return { db, service, settings };
}

function insertCaptured(db: Database.Database, input: {
  id: string; title: string; sourceId: string | null; mergeKey: string | null; createdAt?: number;
  body?: string; dueAt?: number;
}) {
  const now = input.createdAt ?? Date.now();
  db.prepare(`INSERT INTO dots_todos(id,title,body,source_kind,source_id,merge_key,source_ref,status,
    due_at,follow_up_count,merged_count,created_at,updated_at)
    VALUES (?,?,?,'reminder',?,?,'notification-1','inbox',?,0,1,?,?)`)
    .run(input.id, input.title, input.body ?? null, input.sourceId, input.mergeKey, input.dueAt ?? null, now, now);
}

console.log("todo inbox");
{
  const { db, service } = makeService();

  const created = await service.createAsync({ title: "给王工回电话", body: "讨论联调窗口" });
  check("create returns the row", created.title === "给王工回电话" && created.sourceKind === "manual");
  check("manual todo without a backlink keeps sourceRef empty", created.sourceRef === undefined);

  const linked = await service.createAsync({ title: "把迁移方案写进笔记", sourceRef: "note:lib-abc123" });
  check("create keeps the note backlink", linked.sourceRef === "note:lib-abc123", linked.sourceRef);
  check("backlink reads back from the list", (await service.getAsync(linked.id))?.sourceRef === "note:lib-abc123");
  let invalidLink = false;
  try { await service.createAsync({ title: "坏的", sourceRef: "not a ref" }); } catch { invalidLink = true; }
  check("a malformed backlink is refused", invalidLink);
  const dueInput = await service.getAsync(linked.id);
  await service.updateAsync({ id: linked.id, dueAt: Date.now() + 86_400_000, expectedUpdatedAt: dueInput!.updatedAt });
  check("update can set a due date", (await service.getAsync(linked.id))?.dueAt != null);
  const beforeClear = await service.getAsync(linked.id);
  await service.updateAsync({ id: linked.id, clearDueAt: true, expectedUpdatedAt: beforeClear!.updatedAt });
  check("clearDueAt removes the date", (await service.getAsync(linked.id))?.dueAt === undefined);

  const listed = await service.listAsync({});
  check("list includes the new todos", listed.length === 2 && listed.some(todo => todo.id === created.id));

  const counts = await service.countAsync();
  check("count treats them as open and unread", counts.open === 2 && counts.unread === 2, counts);

  const readResult = await service.markReadAsync(created.id);
  const afterRead = await service.getAsync(created.id);
  check("markRead stamps read_at", readResult === "saved" && afterRead?.readAt != null);
  check("read keeps status inbox (已读 ≠ 处理完)", afterRead?.status === "inbox");

  const beforeSnooze = await service.getAsync(created.id);
  const snoozed = await service.snoozeAsync(created.id, defaultSnoozeUntil());
  const afterSnooze = await service.getAsync(created.id);
  check("snooze writes snoozed_until", snoozed === "saved" && (afterSnooze?.snoozedUntil ?? 0) > 0);
  check("snooze does not fake a read", afterSnooze?.readAt === beforeSnooze?.readAt);

  const done = await service.setStatusAsync(created.id, "done", afterSnooze!.updatedAt);
  const afterDone = await service.getAsync(created.id);
  check("complete sets status and done_at", done === "saved" && afterDone?.status === "done" && afterDone?.doneAt != null);

  // 用比当前更早的时间戳模拟「别处先改过」；同毫秒内两次写不算过期。
  const stale = await service.setStatusAsync(created.id, "archived", afterSnooze!.updatedAt - 1);
  check("stale write is rejected instead of overwriting", stale === "stale", stale);

  const archivedCount = (await service.countAsync()).archived;
  check("archived counter includes done", archivedCount === 1, archivedCount);
  db.close();
}

console.log("merge & idempotency");
{
  const { db } = makeService();
  const first = Date.now() - 1000;
  insertCaptured(db, { id: "todo-a", title: "收件箱有 3 封新邮件", sourceId: "gmail-1", mergeKey: "gmail:personal", createdAt: first });

  // 同类合并：活跃态命中 merge_key。
  const merged = db.prepare("UPDATE dots_todos SET merged_count=merged_count+1 WHERE merge_key=? AND status IN ('inbox','doing')")
    .run("gmail:personal");
  check("active merge hits the open card", merged.changes === 1);
  const row = db.prepare("SELECT merged_count FROM dots_todos WHERE id='todo-a'").get() as { merged_count: number };
  check("merged_count increments in place", row.merged_count === 2, row);

  // 归档后释放 merge_key，下一封生成新卡，不复活旧卡。
  db.prepare("UPDATE dots_todos SET status='archived' WHERE id='todo-a'").run();
  insertCaptured(db, { id: "todo-b", title: "收件箱有 1 封新邮件", sourceId: "gmail-2", mergeKey: "gmail:personal" });
  const fresh = db.prepare("SELECT id,merged_count FROM dots_todos WHERE merge_key='gmail:personal' AND status IN ('inbox','doing')")
    .all() as { id: string; merged_count: number }[];
  check("archived card releases the merge key", fresh.length === 1 && fresh[0]?.id === "todo-b" && fresh[0]?.merged_count === 1, fresh);
  const old = db.prepare("SELECT status FROM dots_todos WHERE id='todo-a'").get() as { status: string };
  check("archived card is not revived", old.status === "archived");

  // 单条幂等：同一个 source_id 不生成第二条。
  const duplicate = db.prepare(`INSERT INTO dots_todos(id,title,source_kind,source_id,status,follow_up_count,merged_count,created_at,updated_at)
    VALUES ('todo-c','重复','reminder','gmail-2','inbox',0,1,1,1) ON CONFLICT DO NOTHING`).run();
  check("same source_id does not insert twice", duplicate.changes === 0, duplicate.changes);
  db.close();
}

console.log("follow-up claims");
{
  const { db, service } = makeService();
  const now = Date.now();
  insertCaptured(db, { id: "todo-r", title: "准备评审材料", sourceId: "gmail-9", mergeKey: null, createdAt: now - 30 * 3_600_000 });
  await service.createAsync({ title: "随手记一条" });

  const due = await service.claimableAsync(DEFAULT_DOTS_TODO_SETTINGS, now);
  check("only Dots-pushed reminders are claimable", due.length === 1 && due[0]?.id === "todo-r", due.map((todo) => todo.id));

  const claimed = await service.claimAsync("todo-r", now);
  const afterClaim = await service.getAsync("todo-r");
  check("claim books the follow-up", claimed === "saved" && afterClaim?.followUpCount === 1 && afterClaim?.claimedAt === now, afterClaim);

  const again = await service.claimableAsync(DEFAULT_DOTS_TODO_SETTINGS, now + 60_000);
  check("interval blocks an immediate second nudge", again.length === 0);

  const later = await service.claimableAsync(DEFAULT_DOTS_TODO_SETTINGS, now + 48 * 3_600_000);
  check("once budget stops after one follow-up", later.length === 0);

  const daily = await service.claimableAsync({ ...DEFAULT_DOTS_TODO_SETTINGS, followUp: "daily" }, now + 25 * 3_600_000);
  check("daily mode nudges again after the interval", daily.length === 1);

  await service.markReadAsync("todo-r");
  const afterRead = await service.claimableAsync({ ...DEFAULT_DOTS_TODO_SETTINGS, followUp: "daily" }, now + 100 * 3_600_000);
  check("read stops every future nudge", afterRead.length === 0);
  check("claim after read is skipped, not silently applied", (await service.claimAsync("todo-r", now)) === "skipped");
  db.close();
}

console.log("follow-up coordinator");
{
  const { db, service } = makeService();
  const now = Date.now();
  const dueAt = now + 86_400_000;
  insertCaptured(db, { id: "todo-f", title: "准备评审材料", sourceId: "gmail-10", mergeKey: null,
    createdAt: now - 30 * 3_600_000, body: "周五评审要用的三张图还没出。", dueAt });
  const posted: { key: string; text: string; todo: { id: string }; card?: { kind: string; title: string; body?: string; hint?: string } }[] = [];
  const followUp = new TodoFollowUp(service, () => ({ ...DEFAULT_DOTS_TODO_SETTINGS }), (notice) => posted.push(notice), () => now);
  await followUp.runCycle();
  check("one notice per claimable todo", posted.length === 1 && posted[0]?.todo.id === "todo-f", posted);
  await followUp.runCycle();
  check("second cycle does not repeat the same nudge", posted.length === 1, posted.length);
  check("notice is plain text and tells the user where to act",
    !posted[0]!.text.includes("**") && posted[0]!.text.includes("待办"), posted[0]!.text);
  // 只说「有件事没看」等于让用户再点一次：消息里要能看出是哪件、什么时候、讲什么。
  check("notice names the todo", posted[0]!.text.includes("准备评审材料"), posted[0]!.text);
  check("notice says where it came from and when it is due",
    posted[0]!.text.includes("提醒") && posted[0]!.text.includes("截止"), posted[0]!.text);
  check("notice carries the body excerpt", posted[0]!.text.includes("周五评审要用的三张图还没出。"), posted[0]!.text);
  // 会话里的 Markdown 只认空行分段：整条消息必须是自己一行一行分得开的。
  check("notice reads as separate blocks", posted[0]!.text.split("\n\n").length === 3, JSON.stringify(posted[0]!.text));
  check("notice carries a full todo card payload", posted[0]!.card?.kind === "todo"
    && posted[0]!.card?.title === "准备评审材料" && posted[0]!.card?.body === "周五评审要用的三张图还没出。"
    && Boolean(posted[0]!.card?.hint?.includes("打开「待办」")));
  db.close();
}

console.log("claim rules");
{
  const now = Date.now();
  const base = {
    id: "t", title: "x", sourceKind: "reminder" as const, status: "inbox" as const,
    followUpCount: 0, mergedCount: 1, createdAt: now - 25 * 3_600_000, updatedAt: now,
  };
  check("unread reminder is claimable after the interval",
    dotsTodoClaimable({ ...base }, DEFAULT_DOTS_TODO_SETTINGS, now));
  check("read reminder is never claimable",
    !dotsTodoClaimable({ ...base, readAt: now - 1000 }, DEFAULT_DOTS_TODO_SETTINGS, now));
  check("manual todo is never claimed by Dots",
    !dotsTodoClaimable({ ...base, sourceKind: "manual" }, DEFAULT_DOTS_TODO_SETTINGS, now));
  check("task todo is never claimed by Dots",
    !dotsTodoClaimable({ ...base, sourceKind: "task" }, DEFAULT_DOTS_TODO_SETTINGS, now));
  check("snoozed todo waits",
    !dotsTodoClaimable({ ...base, snoozedUntil: now + 3_600_000 }, DEFAULT_DOTS_TODO_SETTINGS, now));
  check("followUp off means never",
    !dotsTodoClaimable({ ...base }, { ...DEFAULT_DOTS_TODO_SETTINGS, followUp: "off" }, now));
  check("once mode stops after one follow-up",
    !dotsTodoClaimable({ ...base, followUpCount: 1, lastRemindedAt: now - 48 * 3_600_000 }, DEFAULT_DOTS_TODO_SETTINGS, now));
  check("a brand-new todo still passes the interval check",
    dotsTodoClaimable({ ...base, createdAt: now - 30 * 3_600_000, mergedCount: 3 }, DEFAULT_DOTS_TODO_SETTINGS, now));
}

console.log("presentation");
{
  const todo = {
    id: "t", title: "收件箱有 1 封新邮件", sourceKind: "reminder" as const, status: "inbox" as const,
    followUpCount: 0, mergedCount: 4, createdAt: Date.now(), updatedAt: Date.now(),
    body: "收件箱有 4 封新邮件。其中 1 封来自财务。", sourceRef: "notification-9",
  };
  check("merged title becomes an action", formatDotsTodoTitle(todo) === "处理 4 条提醒", formatDotsTodoTitle(todo));
  check("same-mailbox merge reads as mail",
    formatDotsTodoTitle({ ...todo, mergeKey: "gmail:personal" }) === "处理 4 封新邮件",
    formatDotsTodoTitle({ ...todo, mergeKey: "gmail:personal" }));
  check("feed merge reads as subscription",
    formatDotsTodoTitle({ ...todo, sourceKind: "digest", mergeKey: "rss:deep-read" }) === "读 4 条订阅更新");
  check("single item keeps the original title", formatDotsTodoTitle({ ...todo, mergedCount: 1 }) === "收件箱有 1 封新邮件");
  // 任务来源的标题是固定文案，三张未读卡长得一模一样；标题必须换成正文里的「要你回答什么」。
  const taskTodo = {
    ...todo, sourceKind: "task" as const, mergedCount: 1, title: "任务需要你处理", mergeKey: undefined,
    body: "右下角鼠标右键增加剪切板功能 · 这个剪贴板功能是要加在哪个程序上？",
  };
  check("task todo heading is what the user must answer",
    formatDotsTodoTitle(taskTodo) === "这个剪贴板功能是要加在哪个程序上？", formatDotsTodoTitle(taskTodo));
  check("task todo keeps the task name for the origin line",
    taskTodoParts(taskTodo)?.task === "右下角鼠标右键增加剪切板功能", JSON.stringify(taskTodoParts(taskTodo)));
  check("task todo without a separator still shows its body",
    formatDotsTodoTitle({ ...taskTodo, body: "只有一句话" }) === "只有一句话");
  check("task todo without a body falls back to the notice title",
    formatDotsTodoTitle({ ...taskTodo, body: undefined }) === "任务需要你处理");
  const brief = buildDotsTodoBrief(todo);
  check("brief carries the body and the back-reference", brief.includes("其中 1 封来自财务") && brief.includes("notification-9"), brief);
  check("brief stays within budget", brief.length <= 1500, brief.length);

  // 列表每行补一句摘要：只有标题时用户得逐条点开才知道要不要处理。
  check("excerpt is the body, readable in one line",
    dotsTodoExcerpt({ title: "海关取卡", sourceKind: "manual", body: "到海关取卡。\n期限：一周内（截止 2026-12-17）。" })
      === "到海关取卡。 期限：一周内（截止 2026-12-17）。");
  check("excerpt drops the part that repeats the title",
    dotsTodoExcerpt({ title: "交年报", sourceKind: "manual", body: "交年报：3 月 1 日前" }) === "3 月 1 日前");
  check("excerpt hides machine markers",
    !(dotsTodoExcerpt({ title: "等回信", sourceKind: "manual", body: "等你回信 [[dots-waiting:mail-1]]" }) ?? "").includes("[["),
    dotsTodoExcerpt({ title: "等回信", sourceKind: "manual", body: "等你回信 [[dots-waiting:mail-1]]" }));
  check("task todos do not repeat their body in the list",
    dotsTodoExcerpt({ title: "任务需要你处理", sourceKind: "task", body: "任务名 · 要你回答什么" }) === undefined);
  check("long excerpts are clipped", (dotsTodoExcerpt({ title: "x", sourceKind: "manual", body: "字".repeat(400) }, 30) ?? "").length === 30);
  check("expanded body keeps its paragraphs",
    dotsTodoBodyText({ body: "第一行\n\n\n第二行" }) === "第一行\n\n第二行");

  // 收件箱一行只有一列时间：有到期时间就用到期时间，过了就整行标红。
  const now = todo.createdAt;
  const future = todoTimeLine({ ...todo, dueAt: now + 3_600_000 }, now);
  check("upcoming due replaces the arrival time", future.text.includes("截止") && !future.overdue && future.at === now + 3_600_000,
    JSON.stringify(future));
  const past = todoTimeLine({ ...todo, dueAt: now - 60_000 }, now);
  check("overdue due says so and flags the row", past.text.includes("已逾期") && past.overdue && past.at === now - 60_000,
    JSON.stringify(past));
  const undated = todoTimeLine(todo, now);
  check("todo without a due keeps its arrival time", !undated.overdue && undated.at === todo.createdAt && !undated.text.includes("截止"),
    JSON.stringify(undated));
  check("a closed todo never reads as overdue",
    !todoTimeLine({ ...todo, status: "done", dueAt: now - 60_000 }, now).overdue, "done todo");
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log("\nall checks passed");
}
