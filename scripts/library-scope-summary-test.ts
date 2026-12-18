/**
 * 笔记摘要 / 受管随手记 / 对话回链的域测试：
 * scopeSummary 只回摘要（无 artifacts/storage），owner 可见范围一致；
 * excerpt 折叠空白后按码点截断到 100；随手记幂等唯一、不可删除也不进回收站；
 * 拆分后随手记正文清空、新笔记保留内容；chatRef 落库并原样读回。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { LibraryService, LIBRARY_EXCERPT_MAX_CODEPOINTS, firstExcerpt } from "../src/main/library/LibraryService";
import type { LibraryScopeSummaryDto } from "../src/shared/library-ipc";

const root = mkdtempSync(join(tmpdir(), "mybuddy-library-scope-summary-"));
// 隔离 HOME：LibraryService 把受管文件写到 ~/.mybuddy/library。
process.env.HOME = root;
process.env.USERPROFILE = root;
const db = new AppDatabase(join(root, "app.db"));
const service = new LibraryService(db, { libraryRoot: join(root, "library") });

const codePoints = (text: string): number => [...text].length;

try {
  db.connection.exec("INSERT INTO spaces(id,name,parent_id,created_at,updated_at) VALUES ('ws','Workspace',NULL,1,1)");
  const personal = service.ensureOwnedSpace({ type: "personal" });
  const workspaceSpace = service.ensureOwnedSpace({ type: "workspace", workspaceId: "ws" });
  assert.notEqual(personal.id, workspaceSpace.id, "个人空间与工作空间是不同资料空间");

  // 1. excerpt：折叠连续空白（含换行）后按码点截断，emoji 不被切半。
  const longBody = "第一行 有空格\n\n\n第二段\t制表符" + "记".repeat(120) + "🧪🧪";
  const longNote = service.createItem({
    spaceId: personal.id, collectionId: null, kind: "markdown", title: "", content: longBody,
  });
  const stored = service.getItem(longNote.id)!;
  assert.equal(stored.excerpt, firstExcerpt(longBody), "创建时写入的摘要与 firstExcerpt 一致");
  assert.ok(!/[\n\t]/.test(stored.excerpt ?? ""), "摘要不再包含换行或制表符");
  assert.ok(codePoints(stored.excerpt ?? "") <= LIBRARY_EXCERPT_MAX_CODEPOINTS,
    `摘要不超过 ${LIBRARY_EXCERPT_MAX_CODEPOINTS} 码点，实际 ${codePoints(stored.excerpt ?? "")}`);
  assert.ok(!stored.excerpt!.includes("\uFFFD"), "摘要没有替换字符，说明没有切坏代理对");
  assert.equal(firstExcerpt("   "), "", "纯空白正文的摘要为空");

  // 2. 摘要随正文更新，且不把超长正文带进列表载荷。
  service.writeContent({ id: longNote.id, content: "更新后的正文" });
  assert.equal(service.getItem(longNote.id)!.excerpt, "更新后的正文", "改写正文后摘要跟着更新");

  // 3. chatRef：对话回链落库并原样读回。
  const fromChat = service.createItem({
    spaceId: personal.id, collectionId: null, kind: "markdown", title: "",
    content: "对话里的一段回答", chatRef: { taskId: "task-1", messageId: "msg-1", title: "重构资料库" },
  });
  assert.deepEqual(service.getItem(fromChat.id)!.chatRef,
    { taskId: "task-1", messageId: "msg-1", title: "重构资料库" }, "chatRef 原样保留");
  assert.equal(service.readContent(fromChat.id).item.chatRef?.taskId, "task-1", "readContent 也带 chatRef");

  // 4. scopeSummary：只有摘要字段，没有 artifacts/storage，也不越出 owner 的可见范围。
  const personalSummary: LibraryScopeSummaryDto = service.listScopeSummary({ type: "personal" });
  assert.deepEqual(Object.keys(personalSummary).sort(), ["collections", "items", "ownerName", "recent", "spaces"],
    "摘要只回 spaces/collections/items/recent/ownerName");
  assert.ok(typeof personalSummary.ownerName === "string" && personalSummary.ownerName.length > 0, "摘要带归属名");
  assert.deepEqual(personalSummary.spaces.map((space) => space.id), [personal.id], "个人摘要只含个人空间");
  assert.ok(personalSummary.items.some((entry) => entry.id === longNote.id), "个人摘要能看见自己的笔记");

  const workspaceSummary = service.listScopeSummary({ type: "workspace", workspaceId: "ws" });
  assert.deepEqual(workspaceSummary.spaces.map((space) => space.id), [workspaceSpace.id], "工作空间摘要只含该空间");
  assert.ok(!workspaceSummary.items.some((entry) => entry.id === longNote.id), "跨 owner 的笔记不出现在工作空间摘要");

  // 5. 受管随手记：每空间幂等唯一，标题固定。
  const first = service.ensureScratchpad({ type: "personal" }, personal.id);
  const second = service.ensureScratchpad({ type: "personal" }, personal.id);
  assert.equal(first.id, second.id, "同一空间重复调用返回同一条随手记");
  assert.equal(first.scratchpad, true, "随手记带 scratchpad 标记");
  assert.equal(first.title, "随手记", "随手记标题固定");
  assert.equal(service.listItems(personal.id).filter((entry) => entry.scratchpad).length, 1, "空间内只有一份随手记");

  // 6. 随手记不可删除、也不进回收站。
  assert.throws(() => service.deleteItem(first.id), /受管随手记不能删除/, "直接删除被拒绝");
  assert.throws(() => service.setNoteTrashed({ type: "personal" }, [first.id], true), /受管随手记不能删除/,
    "移入回收站被拒绝");

  // 7. 拆分：新笔记拿到正文与首行标题，随手记正文清空。
  service.writeContent({ id: first.id, content: "# 今日跟进\n\n- 卡点：快照太多\n" });
  const split = service.splitScratchpad({ type: "personal" }, first.id);
  assert.equal(split.scratchpad, undefined, "拆分产物不是随手记");
  assert.equal(split.title, "今日跟进", "标题取正文首个非空行（去掉井号）");
  assert.equal(service.readContent(split.id).content, "# 今日跟进\n\n- 卡点：快照太多\n", "新笔记保留原文");
  assert.equal(service.readContent(first.id).content, "", "随手记正文已清空");
  assert.equal(service.ensureScratchpad({ type: "personal" }, personal.id).id, first.id, "拆分后仍是同一份随手记");
  assert.throws(() => service.splitScratchpad({ type: "personal" }, first.id), /随手记是空的/, "空随手记不能拆");
  assert.throws(() => service.splitScratchpad({ type: "personal" }, split.id), /只能拆分受管随手记/,
    "普通笔记不能被当作随手记拆分");

  // 8. 非所有者不能碰别人的随手记。
  assert.throws(() => service.ensureScratchpad({ type: "workspace", workspaceId: "ws" }, personal.id), /不属于/,
    "跨 owner 取随手记被拒绝");

  console.log("library-scope-summary: ok");
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
