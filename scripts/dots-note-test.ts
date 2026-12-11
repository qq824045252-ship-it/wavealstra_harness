/**
 * Dots 写「我的笔记」：新建、追加、检索、读取，以及开关门禁。
 * 资料库用最小内存替身；不下发真实文件，也不起数据库。
 */
import assert from "node:assert/strict";
import type { LibraryItemDto, LibraryListRowDto, LibrarySpaceDto } from "../src/shared/library-ipc";
import type { DotsSettings } from "../src/shared/dots-settings";
import { appendPersonalNote, createPersonalNote, dotsNoteUri, listPersonalNotes, readPersonalNote, type DotsNotesLibrary } from "../src/main/dots/DotsNotes";
import { DOTS_NOTE, dotsNoteExtension, dotsNoteToolAllowed } from "../src/main/dots/DotsNoteExtension";

const space = { id: "sp-personal", name: "我的笔记", kind: "personal" } as LibrarySpaceDto;
const otherSpace = { id: "sp-project", name: "项目资料", kind: "team" } as LibrarySpaceDto;

function makeLibrary(): DotsNotesLibrary {
  const items = new Map<string, LibraryItemDto>();
  const bodies = new Map<string, string>();
  let seq = 0;
  const api = {
    ensureOwnedSpace: () => space,
    getItem: (id: string) => items.get(id),
    createItem: (req: { spaceId: string; kind: "markdown" | "html" | "csv"; title?: string; content?: string }) => {
      seq += 1;
      const item = {
        id: `item-${seq}`, spaceId: req.spaceId, collectionId: null, kind: req.kind, title: req.title ?? "未命名",
        filename: "", mimeType: "text/markdown", sizeBytes: 0, owner: "me", favorite: false,
        createdAt: Date.now(), updatedAt: Date.now(), contentHash: `hash-${seq}`,
      } as LibraryItemDto;
      items.set(item.id, item);
      bodies.set(item.id, req.content ?? "");
      return item;
    },
    updateTextContent: (req: { id: string; content: string; expectedContentHash?: string }) => {
      const item = items.get(req.id)!;
      if (req.expectedContentHash && req.expectedContentHash !== item.contentHash) throw new Error("此笔记已在别处更新");
      seq += 1;
      const next = { ...item, contentHash: `hash-${seq}`, updatedAt: item.updatedAt + 1 };
      items.set(req.id, next);
      bodies.set(req.id, req.content);
      return next;
    },
    readContent: (id: string, maxChars = 20_000) => {
      const item = items.get(id)!;
      const body = bodies.get(id) ?? "";
      return { item, content: body.slice(0, maxChars), contentTruncated: body.length > maxChars };
    },
    listItems: (spaceId: string) => [...items.values()].filter(item => item.spaceId === spaceId),
    searchOwnedScope: (query: string) => [...items.values()]
      .filter(item => item.title.includes(query) || (bodies.get(item.id) ?? "").includes(query))
      .map(item => ({ id: item.id, source: "library", kind: item.kind, title: item.title, owner: "me",
        location: "我的笔记", updatedAt: item.updatedAt } as LibraryListRowDto)),
  };
  return api as unknown as DotsNotesLibrary;
}

const throws = (label: string, run: () => unknown, pattern: RegExp): void => {
  try { run(); } catch (error) {
    assert.match(error instanceof Error ? error.message : String(error), pattern, label);
    console.log(`  ✓ ${label}`);
    return;
  }
  throw new Error(`✗ ${label}（没有抛错）`);
};

const library = makeLibrary();
const created = createPersonalNote(library, { title: "邮箱授权码", content: "163 授权码 XNXJC399LehvF8Xh" });
assert.equal(created.title, "邮箱授权码");
assert.equal(created.spaceId, space.id);
assert.equal(created.uri, dotsNoteUri(created.id));
console.log("  ✓ create 写入个人笔记并返回入口链接");

throws("create 空正文被拒", () => createPersonalNote(library, { title: "空", content: "   " }), /正文/);
throws("create 空标题被拒", () => createPersonalNote(library, { title: "  ", content: "x" }), /标题/);
throws("create 超长标题被拒", () => createPersonalNote(library, { title: "长".repeat(201), content: "x" }), /200/);

const appended = appendPersonalNote(library, { noteId: created.id, content: "- 再加一句：保存到密码管理器" });
const afterAppend = readPersonalNote(library, { noteId: created.id });
assert.equal(appended.id, created.id);
assert.match(afterAppend.content, /授权码 XNXJC399LehvF8Xh\n\n- 再加一句：保存到密码管理器/, "追加保留原文并空行分隔");
console.log("  ✓ append 按 noteId 追加并保留原文");

const byTitle = appendPersonalNote(library, { title: "邮箱授权码", content: "第三行" });
assert.equal(byTitle.id, created.id);
assert.match(readPersonalNote(library, { noteId: created.id }).content, /第三行$/);
console.log("  ✓ append 支持标题精确定位");

createPersonalNote(library, { title: "同名笔记", content: "a" });
createPersonalNote(library, { title: "同名笔记", content: "b" });
throws("同名笔记要求改用 noteId", () => appendPersonalNote(library, { title: "同名笔记", content: "x" }), /多篇/);

const foreign = library.createItem({ spaceId: otherSpace.id, kind: "markdown", title: "项目资料", content: "x" });
throws("不在我的笔记里的条目不能追加", () => appendPersonalNote(library, { noteId: foreign.id, content: "x" }), /我的笔记/);
throws("append 缺少定位信息", () => appendPersonalNote(library, { content: "x" }), /noteId/);

const listed = listPersonalNotes(library, { limit: 10 });
assert.equal(listed.length, 3, "个人空间里的笔记都列出来，项目资料不算");
assert.ok(listed.every(note => note.uri.startsWith("mybuddy-library://local/")));
assert.equal(listPersonalNotes(library, { query: "授权码" }).length, 1, "按标题检索");
assert.equal(listPersonalNotes(library, { query: "第三行" }).length, 1, "按正文检索");
console.log("  ✓ list 只列个人笔记，支持标题/正文检索");

const long = createPersonalNote(library, { title: "长文", content: "字".repeat(500) });
const truncated = readPersonalNote(library, { noteId: long.id, maxChars: 200 });
assert.equal(truncated.content.length, 200);
assert.equal(truncated.truncated, true);
assert.equal(readPersonalNote(library, { noteId: created.id }).truncated, false);
console.log("  ✓ read 按上限截断并标注");

// 工具门禁：写入/读取分别受设置控制。
const tools = new Map<string, { execute: (id: string, args: never, signal: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> }>();
let settings: Partial<DotsSettings> = { notesLibrary: true, operations: { note_write: true, note_read: true } };
dotsNoteExtension(() => settings, () => library)({ registerTool: (tool: { name: string }) => { tools.set(tool.name, tool as never); } } as never);
const noteTool = tools.get(DOTS_NOTE)!;
assert.ok(noteTool, "dots_note 已注册");

// 可见性：Dots 助手和 Dots 交办的后台任务共用这一个判定 —— 读写任一开着就挂出工具，
// 读写全关或整个笔记模块关闭时，任何会话都不该看到它（否则任务里只能退回去改库）。
assert.equal(dotsNoteToolAllowed(undefined), true, "未配置时默认可见");
assert.equal(dotsNoteToolAllowed({ operations: { note_write: true, note_read: false } }), true, "只开写入也可见");
assert.equal(dotsNoteToolAllowed({ operations: { note_write: false, note_read: true } }), true, "只开检索也可见");
assert.equal(dotsNoteToolAllowed({ operations: { note_write: false, note_read: false } }), false, "读写全关时不可见");
assert.equal(dotsNoteToolAllowed({ notesLibrary: false }), false, "关闭笔记模块时不可见");
console.log("  ✓ 可见性判定与读写开关一致");

const writeResult = await noteTool.execute("call-1", { action: "create", title: "通过工具写", content: "正文" } as never, new AbortController().signal);
assert.match(writeResult.content[0]?.text ?? "", /mybuddy-library:\/\/local\//);
const expectError = async (label: string, run: () => Promise<unknown>, pattern: RegExp): Promise<void> => {
  try { await run(); } catch (error) {
    assert.match(error instanceof Error ? error.message : String(error), pattern, label);
    console.log(`  ✓ ${label}`);
    return;
  }
  throw new Error(`✗ ${label}（没有抛错）`);
};
settings = { notesLibrary: true, operations: { note_write: false, note_read: true } };
await expectError("关闭写入后 create 被拒",
  () => noteTool.execute("call-2", { action: "create", title: "被拒", content: "正文" } as never, new AbortController().signal), /写入笔记/);
settings = { notesLibrary: true, operations: { note_write: true, note_read: false } };
await expectError("关闭检索后 list 被拒",
  () => noteTool.execute("call-3", { action: "list" } as never, new AbortController().signal), /检索笔记/);
settings = { notesLibrary: true, operations: { note_write: true, note_read: true } };
const listResult = await noteTool.execute("call-4", { action: "list", query: "邮箱" } as never, new AbortController().signal);
assert.match(listResult.content[0]?.text ?? "", /邮箱授权码/);
console.log("  ✓ 开关分别控制写入与检索");

console.log("\ndots-note: all checks passed");
