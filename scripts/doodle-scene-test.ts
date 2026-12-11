/**
 * 涂鸦底稿：存在图片旁边的 sidecar，可读回、可覆盖（再次编辑），删图时一起清理。
 * 同时走一遍 IPC 分发层，防止「渲染层比主进程新」时未知操作被静默当成成功。
 * 用真实的 AppDatabase + LibraryService，不 mock 文件系统。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { LibraryService } from "../src/main/library/LibraryService";
import { runLibraryNoteOperation } from "../src/main/library/LibraryNoteOperations";
import { isVisibleLibraryFile } from "../src/shared/library-visibility";

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "mybuddy-doodle-scene-"));
  const db = new AppDatabase(join(root, "doodle.db"));
  const library = new LibraryService(db, { libraryRoot: join(root, "library") });
  const owner = { type: "personal" as const };
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const viaIpc = (request: object) => runLibraryNoteOperation(library, {} as never, null, request as never);

  try {
    const space = library.ensureOwnedSpace(owner);
    const image = library.addNoteImage(owner, space.id, null, "白板-1.png", "image/png", png);
    assert.equal(library.readDoodleScene(owner, image.id), null, "普通图片没有底稿");

    // 内联图（白板底图）用隐藏文件名：正文里照常显示，但不占笔记列表一行。
    const inline = library.addNoteImage(owner, space.id, null, "白板-2.png", "image/png", png, true);
    assert.ok(inline.filename.startsWith("."), "内联图用前导点隐藏");
    assert.equal(isVisibleLibraryFile(inline, new Set()), false, "内联图不出现在列表");
    assert.equal(isVisibleLibraryFile(image, new Set()), true, "普通图片仍出现在列表");
    console.log("  ✓ 内联图不占列表行");

    const scene = JSON.stringify({
      elements: [{ id: "r1", type: "rectangle", x: 10, y: 10, width: 80, height: 40 }],
      appState: { viewBackgroundColor: "#ffffff" },
      files: {},
    });
    assert.equal(library.saveDoodleScene(owner, image.id, scene), true);
    const sidecar = library.doodleScenePath(image);
    assert.ok(sidecar.endsWith(`${image.id}.png.doodle.json`), "底稿与图片同级、同名前缀");
    assert.ok(existsSync(sidecar), "底稿落盘");
    assert.equal(library.readDoodleScene(owner, image.id), scene, "读回与写入逐字节一致");

    const edited = JSON.stringify({ elements: [], appState: { zoom: 2 }, files: {} });
    library.saveDoodleScene(owner, image.id, edited);
    assert.equal(library.readDoodleScene(owner, image.id), edited, "再次编辑覆盖同一份底稿");
    console.log("  ✓ 底稿按图片存取，可覆盖编辑");

    assert.throws(() => library.saveDoodleScene(owner, image.id, "   "), /为空/);
    const note = library.createItem({ spaceId: space.id, collectionId: null, kind: "markdown", title: "笔记" });
    assert.throws(() => library.saveDoodleScene(owner, note.id, scene), /只有图片/);
    console.log("  ✓ 空底稿与非图片都被拒");

    // 走一遍 IPC 分发层：以前渲染层比主进程新时，未知操作会静默返回 undefined，
    // 上层把「没执行」当成功，于是留下了一张改不了的图。
    assert.equal(await viaIpc({ type: "doodleScene", owner, id: image.id }), edited, "读取走 IPC 分支");
    const ipcScene = JSON.stringify({ elements: [{ id: "e1" }], appState: {}, files: {} });
    assert.equal(await viaIpc({ type: "saveDoodleScene", owner, id: image.id, scene: ipcScene }), true, "写入走 IPC 分支");
    assert.equal(library.readDoodleScene(owner, image.id), ipcScene);
    await assert.rejects(() => viaIpc({ type: "doodleNope", owner, id: image.id }), /未知的资料操作/);
    console.log("  ✓ doodleScene/saveDoodleScene 已接进 IPC，未知操作显式报错");

    library.deleteItem(image.id);
    assert.equal(existsSync(library.absolutePath(image)), false, "图片文件已删除");
    assert.equal(existsSync(sidecar), false, "底稿随图片一起清理");
    console.log("  ✓ 删图连带清掉底稿");

    // 删笔记连带删内联图；仍被别的笔记引用的图保留。
    const withImages = library.createItem({ spaceId: space.id, collectionId: null, kind: "markdown", title: "带图笔记" });
    const exclusive = library.addNoteImage(owner, space.id, null, "白板-a.png", "image/png", png, true);
    const shared = library.addNoteImage(owner, space.id, null, "白板-b.png", "image/png", png, true);
    library.writeContent({ id: withImages.id, content: `![a](${library.previewUrl(exclusive.id)})\n\n![b](${library.previewUrl(shared.id)})` });
    const other = library.createItem({ spaceId: space.id, collectionId: null, kind: "markdown", title: "共享图笔记" });
    library.writeContent({ id: other.id, content: `![b](${library.previewUrl(shared.id)})` });
    library.deleteItem(withImages.id);
    assert.equal(library.getItem(exclusive.id), null, "独占内联图随笔记删除");
    assert.equal(existsSync(library.absolutePath(exclusive)), false, "独占内联图的文件也没了");
    assert.ok(library.getItem(shared.id), "仍被其它笔记引用的图保留");
    console.log("  ✓ 删笔记连带删内联图，共享的保留");

    console.log("\ndoodle-scene: all checks passed");
  } finally {
    try { db.close(); } catch { /* 清理失败不掩盖断言 */ }
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
