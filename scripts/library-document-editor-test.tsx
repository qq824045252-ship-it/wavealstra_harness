/** Real React lifecycle regression with controlled Library replies; no Electron/display required. */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { LibraryContentDto, LibraryItemDto } from "../src/shared/library-ipc";
import type { ScopedLibraryOperations } from "../src/renderer/src/lib/scopedLibraryOperations";
import { libraryDraftKey, readLibraryDraft } from "../src/renderer/src/lib/libraryDraft";
import { DRAFT_DEBOUNCE_MS, useLibraryDocumentEditor } from "../src/renderer/src/components/pages/library/useLibraryDocumentEditor";

const { window: testWindow, document: testDocument } = parseHTML("<html><body></body></html>");
const entries = new Map<string, string>();
const storage = {
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, text: string) => { entries.set(key, text); },
  removeItem: (key: string) => { entries.delete(key); },
};
Object.assign(globalThis, { window: testWindow, document: testDocument, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(testWindow, "sessionStorage", { value: storage, configurable: true });
Object.defineProperty(testWindow, "localStorage", { value: storage, configurable: true });
const key = (id = "a") => libraryDraftKey("project:project-a", id);
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const documentItem = (id: string): LibraryContentDto => ({
  item: { id, spaceId: "project-a-library", collectionId: null, title: `Document ${id}`, filename: `${id}.md`, kind: "markdown",
    mimeType: "text/markdown", owner: "我", favorite: false, sizeBytes: 10, createdAt: 1, updatedAt: 1, lastVisitedAt: null },
  content: `Saved ${id}`,
});
let saved: LibraryItemDto[] = [];
let documents = new Map<string, LibraryContentDto>();
let read: (id: string) => Promise<LibraryContentDto>;
let write: (id: string, content: string) => Promise<LibraryItemDto>;
let saveNote: (base: LibraryContentDto, title: string, content: string) => Promise<LibraryItemDto>;
let access: ScopedLibraryOperations;
let itemId = "a";
let autoSave = false;
let root: Root;
let editor!: ReturnType<typeof useLibraryDocumentEditor>;
function Harness() {
  editor = useLibraryDocumentEditor({ itemId, access, autoSave, onSaved: (item) => saved.push(item) });
  return <span>{editor.payload?.item.id ?? "loading"}:{editor.draft}</span>;
}
const clone = <T,>(value: T): T => structuredClone(value);
const makeAccess = (readOnly = false) => ({
  scope: { type: "project", projectId: "project-a" }, readOnly,
  read: (id: string) => read(id),
  renameItem: async (id: string, title: string) => {
    const payload = documents.get(id)!;
    payload.item = { ...payload.item, title, updatedAt: payload.item.updatedAt + 1 };
    return clone(payload.item);
  },
  writeContent: (id: string, content: string) => write(id, content),
  saveNote: (base: LibraryContentDto, title: string, content: string) => saveNote(base, title, content),
}) as unknown as ScopedLibraryOperations;
const render = async () => { await act(async () => { root.render(<Harness />); }); };
/** 等防抖窗口过去：草稿不是每键落盘，输入后要等一跳才写进 localStorage。 */
const settleDraft = async () => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, DRAFT_DEBOUNCE_MS + 30)); });
};
const edits = async (content: string, title?: string) => {
  await act(async () => { editor.setDraft(content); if (title) editor.setTitle(title); });
  await settleDraft();
};
async function mount() {
  const { createRoot } = await import("react-dom/client");
  root = createRoot(testDocument.body.appendChild(testDocument.createElement("div")));
  await render();
}
async function reset() {
  if (root) await act(async () => root.unmount());
  entries.clear(); saved = []; itemId = "a"; autoSave = false;
  documents = new Map(["a", "b"].map((id) => [id, documentItem(id)]));
  read = async (id) => clone(documents.get(id)!);
  write = async (id, content) => {
    const payload = documents.get(id)!;
    payload.content = content;
    payload.item = { ...payload.item, updatedAt: payload.item.updatedAt + 1 };
    return clone(payload.item);
  };
  access = makeAccess();
  saveNote = (base, _title, content) => write(base.item.id, content);
  await mount();
}
async function test(name: string, run: () => Promise<void>) {
  await reset();
  await run();
  console.log(`PASS ${name}`);
}
async function main() {
  await test("draft persistence is debounced instead of per keystroke", async () => {
    await act(async () => { editor.setDraft("typed once"); });
    assert.equal(readLibraryDraft(storage, key()), null, "按键当下不写 localStorage");
    assert.equal(editor.dirty, true, "内存里的脏标记已经生效");
    await settleDraft();
    assert.equal(readLibraryDraft(storage, key())?.content, "typed once", "防抖窗口结束后落盘");
    assert.equal(entries.size, 1, "一轮输入只落一次盘");
  });
  await test("save persists title/body and withdraws only the saved draft", async () => {
    await edits("New body", "New title");
    assert.equal(readLibraryDraft(storage, key())?.content, "New body");
    await act(async () => editor.save());
    assert.equal(editor.dirty, false);
    assert.equal(documents.get("a")!.item.title, "New title");
    assert.equal(documents.get("a")!.content, "New body");
    assert.equal(readLibraryDraft(storage, key()), null);
    assert.equal(saved.length, 1);
  });
  await test("failed body save retains draft after successful rename and can retry", async () => {
    await edits("Retry body", "Renamed");
    const persist = write;
    write = async () => { throw new Error("write failed"); };
    await act(async () => assert.rejects(editor.save(), /write failed/));
    assert.equal(editor.payload?.item.title, "Renamed");
    assert.equal(editor.dirty, true);
    assert.equal(editor.saving, false);
    assert.equal(readLibraryDraft(storage, key())?.content, "Retry body");
    write = persist;
    await act(async () => editor.save());
    assert.equal(editor.dirty, false);
    assert.equal(documents.get("a")!.content, "Retry body");
  });
  await test("switching readonly and back preserves the editable draft", async () => {
    await edits("Private unsaved body");
    access = makeAccess(true); await render();
    assert.equal(editor.draft, "Saved a");
    assert.equal(editor.dirty, false);
    assert.equal(readLibraryDraft(storage, key())?.content, "Private unsaved body");
    access = makeAccess(false); await render();
    assert.equal(editor.draft, "Private unsaved body");
    assert.equal(editor.dirty, true);
  });
  await test("switching documents cannot persist the old draft under the next item", async () => {
    await edits("Draft a");
    itemId = "b"; await render();
    assert.equal(editor.payload?.item.id, "b");
    assert.equal(editor.draft, "Saved b");
    assert.equal(readLibraryDraft(storage, key("b")), null);
    assert.equal(readLibraryDraft(storage, key())?.content, "Draft a");
  });
  await test("switching within the debounce window flushes the old draft under its own key", async () => {
    await act(async () => { editor.setDraft("typed just before switching"); });
    assert.equal(readLibraryDraft(storage, key()), null, "防抖窗口内尚未落盘");
    itemId = "b"; await render();
    assert.equal(readLibraryDraft(storage, key())?.content, "typed just before switching",
      "切走时旧草稿按旧 draftKey 立即落盘");
    assert.equal(readLibraryDraft(storage, key("b")), null, "新笔记的 draftKey 未被旧草稿污染");
  });
  await test("late read cannot replace the currently selected document", async () => {
    const pending = deferred<LibraryContentDto>();
    read = (id) => id === "b" ? pending.promise : Promise.resolve(clone(documents.get(id)!));
    itemId = "b"; await render();
    itemId = "a"; await render();
    await act(async () => pending.resolve(clone(documents.get("b")!)));
    assert.equal(editor.payload?.item.id, "a");
    assert.equal(editor.draft, "Saved a");
  });
  await test("save from an unmounted editor cannot erase a reopened, newer draft", async () => {
    await edits("First draft");
    const pending = deferred<LibraryItemDto>();
    write = () => pending.promise;
    let saving!: Promise<void>;
    await act(async () => { saving = editor.save(); });
    await act(async () => root.unmount());
    await mount();
    assert.equal(editor.draft, "First draft");
    await edits("Newer draft after reopening");
    await act(async () => { pending.resolve({ ...documents.get("a")!.item, updatedAt: 2 }); await saving; });
    assert.equal(editor.draft, "Newer draft after reopening");
    assert.equal(readLibraryDraft(storage, key())?.content, "Newer draft after reopening");
    assert.equal(saved.length, 0, "An old save must not refresh the new owner view");
  });
  await test("old save completion cannot unlock or clear a newer generation's save", async () => {
    await edits("Draft a");
    const pendingA = deferred<LibraryItemDto>(), pendingB = deferred<LibraryItemDto>();
    write = (id) => id === "a" ? pendingA.promise : pendingB.promise;
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => { first = editor.save(); });
    itemId = "b"; await render();
    assert.equal(editor.saving, false);
    await edits("Draft b");
    await act(async () => { second = editor.save(); });
    assert.equal(editor.saving, true);
    await act(async () => { pendingA.resolve({ ...documents.get("a")!.item, updatedAt: 2 }); await first; });
    assert.equal(editor.saving, true);
    await act(async () => { pendingB.resolve({ ...documents.get("b")!.item, updatedAt: 2 }); await second; });
    assert.equal(editor.saving, false);
    assert.equal(editor.draft, "Draft b");
    assert.deepEqual(saved.map((item) => item.id), ["b"]);
  });
  await test("a late autosave reply preserves and then saves later typing", async () => {
    autoSave = true;
    await render();
    const first = deferred<LibraryItemDto>();
    const second = deferred<LibraryItemDto>();
    const writes: string[] = [];
    saveNote = async (base, _title, content) => {
      writes.push(content);
      if (writes.length === 1) return first.promise;
      assert.equal(base.content, "first draft");
      return second.promise;
    };
    await edits("first draft");
    let saving!: Promise<void>;
    await act(async () => { saving = editor.save(); });
    await edits("latest draft");
    await act(async () => { first.resolve({ ...documents.get("a")!.item, updatedAt: 2 }); });
    assert.equal(editor.draft, "latest draft");
    assert.equal(readLibraryDraft(storage, key())?.content, "latest draft");
    assert.deepEqual(writes, ["first draft", "latest draft"]);
    await act(async () => { second.resolve({ ...documents.get("a")!.item, updatedAt: 3 }); await saving; });
    assert.equal(editor.payload?.content, "latest draft");
    assert.equal(readLibraryDraft(storage, key()), null);
  });
  await test("a failed autosave retains the draft across the editor lifecycle", async () => {
    autoSave = true;
    await render();
    await edits("recover after failure");
    const persist = saveNote;
    saveNote = async () => { throw new Error("本地写入失败"); };
    await act(async () => { await assert.rejects(editor.save(), /本地写入失败/); });
    assert.equal(editor.savePaused, true);
    assert.equal(readLibraryDraft(storage, key())?.content, "recover after failure");
    await act(async () => root.unmount());
    await mount();
    assert.equal(editor.draft, "recover after failure");
    saveNote = persist;
    await act(async () => editor.save());
    assert.equal(documents.get("a")!.content, "recover after failure");
  });
  await act(async () => root.unmount());
  console.log("library document editor: PASS (10 React lifecycle regressions)");
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
