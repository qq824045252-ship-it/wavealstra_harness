/**
 * 资料库域测试（current schema）：schema、个人空间引导文、集合/条目 CRUD、URL、收藏、
 * 内容搜索、版本快照、任务引用、产物保存（provenance、幂等、大文件）、
 * 二进制门禁、项目删除级联、任务删除清理、集合递归删除/跨项目移动拒绝、
 * symlink/junction 逃逸拒绝、原子写、旧 schema current-only 重建策略。
 *
 * 域内行为一律走 LibraryService 的异步接口：`--native` 时针对受监督 Rust Core
 * （AppDatabase.open(..., { runtimeAuditSupervised: true })），否则回落宿主 SQLite。
 * 只有需要直接干预 SQLite（建表、触发器、索引行、版本快照损坏、原始重试队列）的
 * 夹具断言保留在独立的宿主 SQLite 夹具库上，两种模式都执行。
 */
import assert from "node:assert/strict";
import { closeSync, existsSync, ftruncateSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { AppDatabase, CURRENT_DATABASE_SCHEMA_VERSION } from "../src/main/db/AppDatabase";
import { LibraryService } from "../src/main/library/LibraryService";
import { atomicWriteFileSync, assertManagedPathSafe, sha256File } from "../src/main/library/library-file-io";
import { libraryNotesBackup } from "../src/main/library/library-note-backup";
import { shutdownCoreWorker } from "../src/main/platform/core-client";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";
import { LIBRARY_PERSONAL_SPACE_ID } from "../src/shared/library-ipc";
import { assemblePrompt } from "../src/main/agent/PromptAssembly";
import { emptyModePolicy, type ModeProfileDto } from "../src/shared/mode-profile";
import { emptyProjectPolicies } from "../src/shared/project-domain";

const useNative = process.argv.includes("--native");
const runtimeAuditExecutable = useNative ? locateRuntimeAudit(process.cwd()) : undefined;
if (useNative) assert.ok(runtimeAuditExecutable && existsSync(runtimeAuditExecutable));

const root = mkdtempSync(join(tmpdir(), "mybuddy-library-"));
// 隔离 HOME：LibraryService 把资料库文件写到 ~/.mybuddy/library（POSIX 的 os.homedir() 读 HOME），
// 只把 SQLite 放进临时目录而不同时隔离 HOME，会把夹具文档写进真实用户资料库。
process.env.HOME = root;
process.env.USERPROFILE = root;

const coreDatabases: Array<{ directory: string; path: string }> = [];

/** 域行为使用的数据库：`--native` 时受监督 Rust Core，否则宿主 SQLite。 */
async function openDatabase(name: string): Promise<AppDatabase> {
  // 每个受监督数据库独占一个 Core 数据目录：一个数据目录只允许一个 Core 数据库。
  const directory = join(root, "databases", name.replace(/\.db$/u, ""));
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "app.db");
  if (!useNative) return new AppDatabase(path);
  coreDatabases.push({ directory, path });
  return AppDatabase.open(path, { runtimeAuditExecutable: runtimeAuditExecutable!, runtimeAuditSupervised: true });
}

async function seedProject(db: AppDatabase, id: string, name: string): Promise<void> {
  const reader = db.runtimeAuditReader;
  if (!reader) {
    db.connection.prepare(`INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, 1, 1)`).run(id, name);
    return;
  }
  assert.equal(await reader.writeProject(`fixture-create-project-${id}`, {
    kind: "create",
    project: { id, name, createdAt: 1, updatedAt: 1, resourceBudgetChars: 128_000 },
    policiesJson: JSON.stringify(emptyProjectPolicies()),
    resources: [],
  }), "changed", `seed project ${id}`);
}

async function setProjectArchived(db: AppDatabase, id: string, archived: boolean): Promise<void> {
  const reader = db.runtimeAuditReader;
  if (!reader) {
    db.connection.prepare("UPDATE projects SET archived=? WHERE id=?").run(archived ? 1 : 0, id);
    return;
  }
  assert.equal(await reader.writeProject(`fixture-archive-project-${id}-${archived}`, {
    kind: "archive", id, archived, updatedAt: Date.now(),
  }), "changed", `archive project ${id}`);
}

/* ---------------- 资料目录：集合/条目/范围/回收站/导出恢复 ---------------- */
async function catalogSuite(): Promise<void> {
  const catalogDb = await openDatabase("note-catalog.db");
  const catalog = new LibraryService(catalogDb, { libraryRoot: join(root, "note-catalog") });
  const personal = { type: "personal" as const };
  const project = { type: "project" as const, projectId: "p-catalog" };
  try {
    assert.equal((await catalog.readSnapshot({ owner: personal })).spaces.length, 0);
    await seedProject(catalogDb, "p-catalog", "项目验收");
    const own = await catalog.ensureOwnedSpaceAsync(personal);
    const folder = await catalog.createCollectionAsync({ spaceId: own.id, name: "笔记分类" });
    const unicode = await catalog.createItemAsync({ spaceId: own.id, kind: "html", title: "Unicode 正文", content: "😀字" });
    const readOnHost = (catalog as any).readContent.bind(catalog);
    if (useNative) {
      (catalog as any).readContent = (id: string, maxChars?: number) => {
        assert.notEqual(id, unicode.id, "bounded text reads must use the Rust worker");
        return readOnHost(id, maxChars);
      };
    }
    for (const [limit, expected, truncated] of [[1, "", true], [2, "😀", true], [3, "😀字", false]] as const) {
      const content = await catalog.readContentAsync(unicode.id, limit);
      assert.deepEqual([content.content, content.contentTruncated], [expected, truncated]);
    }
    const rendered = await catalog.readContentAsync(unicode.id);
    assert.equal(rendered.content, "😀字");
    assert.equal(rendered.previewUrl, catalog.previewUrl(unicode.id));
    (catalog as any).readContent = readOnHost;
    await catalog.deleteItemAsync(unicode.id);
    const projectSpace = await catalog.ensureOwnedSpaceAsync(project);
    const secret = await catalog.createItemAsync({ spaceId: projectSpace.id, kind: "markdown", title: "项目笔记", content: "# Project" });
    const note = await catalog.createItemAsync({ spaceId: own.id, collectionId: folder.id, kind: "markdown", title: "个人笔记", content: "版本一" });
    await catalog.writeContentAsync({ id: note.id, content: "版本二" });
    await catalog.writeContentAsync({ id: note.id, content: "版本三" });
    await Promise.all([
      catalog.writeNoteMetadata(personal, note.id, { tags: [" 测试 ", "研究", "测试"] }),
      catalog.writeNoteMetadata(personal, note.id, { pinned: true }),
    ]);
    await catalog.visitItem(note.id);
    await catalog.visitItem(secret.id);

    const visible = await catalog.readSnapshot({ owner: personal, spaceId: own.id });
    const loaded = visible.items.find(item => item.id === note.id);
    assert.deepEqual(visible.collections.map(entry => [entry.id, entry.name]), [[folder.id, "笔记分类"]]);
    assert.deepEqual([loaded?.tags, loaded?.pinned, loaded?.collectionId], [["测试", "研究"], true, folder.id]);
    const projectFolder = await catalog.createCollectionAsync({ spaceId: projectSpace.id, name: "项目资料夹" });
    await assert.rejects(catalog.moveNotes(personal, [note.id], projectFolder.id), /同一资料位置/);
    await catalog.moveNotes(personal, [note.id], null);
    assert.equal((await catalog.readSnapshot({ owner: personal, itemId: note.id })).items[0]?.collectionId, null);
    await catalog.moveNotes(personal, [note.id], folder.id);
    assert(visible.recent.some(entry => entry.id === note.id));
    assert(!visible.items.some(entry => entry.id === secret.id) && !visible.recent.some(entry => entry.id === secret.id));
    assert.equal(visible.storage.usedBytes, visible.items.reduce((sum, entry) => sum + entry.sizeBytes, 0));
    const ownedProject = await catalog.readSnapshot({ owner: project });
    assert.deepEqual(ownedProject.items.map(entry => entry.title), ["项目笔记"]);
    assert.equal(ownedProject.spaces[0]?.projectName, "项目验收");
    assert.deepEqual((await catalog.readSnapshot({ owner: project, itemId: note.id })).items, []);
    assert.deepEqual((await catalog.readSnapshot({ owner: personal, spaceId: projectSpace.id })).spaces, []);
    if (useNative) {
      const pendingTrash = catalog.trashNotes(project, [secret.id]);
      await setProjectArchived(catalogDb, "p-catalog", true);
      await assert.rejects(pendingTrash, /归档状态已变化/);
      assert.equal((await catalog.readSnapshot({ owner: project })).items[0]?.id, secret.id);
      await setProjectArchived(catalogDb, "p-catalog", false);
    }
    const exact = await catalog.readSnapshot({ owner: personal, itemId: note.id });
    assert.deepEqual(exact.items.map(entry => entry.title), ["个人笔记"]);
    assert.deepEqual(exact.collections, []);
    assert.deepEqual((await catalog.readVersions(note.id)).map(entry => entry.version), [2, 1]);
    assert.equal(await catalog.readVersionBody(note.id, 2), "版本二");
    await assert.rejects(catalog.readVersionBody(note.id, 99), /此版本不存在/);

    await assert.rejects(catalog.trashNotes(personal, [note.id, secret.id]), /当前查看范围/);
    assert.deepEqual(await catalog.readTrashedNotes(personal), []);
    await catalog.trashNotes(project, [secret.id]);
    await catalog.trashNotes(personal, [note.id, note.id]);
    assert.deepEqual((await catalog.readTrashedNotes(personal)).map(entry => [entry.title, entry.tags]), [
      ["个人笔记", ["测试", "研究"]],
    ]);
    assert.deepEqual((await catalog.readSnapshot({ owner: personal, itemId: note.id })).items, []);
    await assert.rejects(catalog.readVersions(note.id), /笔记已不可用/);
    await assert.rejects(catalog.readVersionBody(note.id, 2), /已移入回收站/);
    await catalog.restoreNotes(personal, [note.id]);
    assert.deepEqual((await catalog.readVersions(note.id)).map(entry => entry.version), [2, 1]);

    const longBody = "文".repeat(350_000) + "\n\n苇塘旧标记";
    const longNote = await catalog.createItemAsync({ spaceId: own.id, kind: "markdown", title: "长正文恢复", content: longBody });
    const longPath = catalog.absolutePath(longNote);
    await catalog.trashNotes(personal, [note.id, longNote.id]);
    writeFileSync(catalog.absolutePath(note), "棱镜桥索引");
    rmSync(longPath);
    const failedRestore = catalog.restoreNotes(personal, [note.id, longNote.id]);
    if (useNative) await assert.rejects(failedRestore, /资料正文文件不可读取/);
    else await assert.rejects(failedRestore);
    assert.equal(await catalog.readItemAsync(note.id), null, "one missing file must roll back the entire restore");
    await assert.rejects(catalog.readContentAsync(note.id), /条目不存在/);
    assert.equal(await catalog.readItemAsync(longNote.id), null);
    assert.deepEqual(await catalog.searchAsync({ query: "棱镜桥", owner: personal }), []);
    writeFileSync(longPath, longBody.replace("苇塘旧标记", "月桥恢复标记"));

    await catalog.restoreNotes(personal, [note.id, longNote.id, note.id]);
    assert.deepEqual((await catalog.searchAsync({ query: "棱镜桥", owner: personal })).map(hit => hit.id), [note.id]);
    assert.deepEqual((await catalog.searchAsync({ query: "月桥恢复", owner: personal })).map(hit => hit.id), [longNote.id]);
    assert.deepEqual(await catalog.searchAsync({ query: "苇塘旧标记", owner: personal }), []);
    assert.deepEqual(await catalog.readTrashedNotes(personal), []);
    assert.equal(await catalog.readVersionBody(note.id, 2), "版本二", "restoring trash keeps note versions");
    const restoredAt = (await catalog.readItemAsync(longNote.id))?.updatedAt;
    await catalog.restoreNotes(personal, [note.id, longNote.id]);
    assert.equal((await catalog.readItemAsync(longNote.id))?.updatedAt, restoredAt, "repeating restore changes nothing");
    console.log("PASS note catalog, exact item reads, tags, pins, moves, trash restore, streamed search and historical text");

    const imageBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4eAAAAAASUVORK5CYII=", "base64");
    const attachment = await catalog.addNoteImageAsync(personal, own.id, folder.id, "backup.png", "image/png", imageBytes);
    const url = await catalog.createUrlAsync({ spaceId: own.id, collectionId: folder.id, title: "备份书签", url: "https://example.com/backup" });
    await catalog.trashNotes(personal, [url.id]);
    if (useNative) {
      const badGzip = join(root, "invalid-notes.mynotes");
      writeFileSync(badGzip, "invalid gzip");
      await assert.rejects(catalog.importNoteBackup(personal, badGzip), /这不是有效的 MyBuddy 笔记备份/);
    }
    const archivePath = join(root, "note-export.mynotes");
    await catalog.exportNoteBackup(personal, archivePath);
    const archiveBytes = readFileSync(archivePath);
    const exported = JSON.parse(gunzipSync(archiveBytes).toString("utf8"));
    const backup = libraryNotesBackup.parse(exported);
    assert(!backup.items.some(({ item }) => item.id === secret.id), "other owner content is excluded");
    assert.equal(backup.items.find(({ item }) => item.id === url.id)?.body, null);
    const restoreDb = await openDatabase("note-export-restore.db");
    try {
      const restored = new LibraryService(restoreDb, { libraryRoot: join(root, "note-export-restore-files") });
      const restoreReader = restoreDb.runtimeAuditReader;
      const restoreNative = restoreReader?.restoreLibraryBackup.bind(restoreReader);
      if (restoreReader && restoreNative) {
        restored.restoreNoteBackup = () => { throw new Error("native restore must perform the backup mutation"); };
        restoreReader.restoreLibraryBackup = async (...args) => {
          assert.equal((await restoreNative(...args))?.status, "restored");
          return undefined;
        };
      }
      assert.deepEqual(await restored.importNoteBackup(personal, archivePath), { restored: backup.items.length, skipped: 0 });
      if (restoreReader && restoreNative) restoreReader.restoreLibraryBackup = restoreNative;
      assert.deepEqual(await restored.importNoteBackup(personal, archivePath), { restored: 0, skipped: backup.items.length });
      assert.equal(await restored.readVersionBody(note.id, 2), "版本二");
      assert.equal((await restored.readTrashedNotes(personal)).some((item) => item.id === url.id), true);
      assert.deepEqual(readFileSync(restored.absolutePath((await restored.readItemAsync(attachment.id))!)), imageBytes);
      assert.deepEqual((await restored.searchAsync({ query: "月桥恢复", owner: personal })).map(hit => hit.id), [longNote.id]);
    } finally {
      await restoreDb.runtimeAuditReader?.close();
      restoreDb.close();
    }
    if (useNative) {
      const reader = catalogDb.runtimeAuditReader!;
      const exportNative = reader.exportLibraryBackup.bind(reader);
      reader.exportLibraryBackup = async (...args) => {
        assert.equal(await exportNative(...args), "saved");
        return undefined;
      };
      await assert.rejects(catalog.exportNoteBackup(personal, archivePath), /笔记备份失败/);
      reader.exportLibraryBackup = exportNative;
      assert.deepEqual(readFileSync(archivePath), archiveBytes, "an unacknowledged export never publishes its staged file");
    }
    rmSync(longPath);
    await assert.rejects(catalog.exportNoteBackup(personal, archivePath));
    assert.deepEqual(readFileSync(archivePath), archiveBytes);
    if (useNative) {
      const fd = openSync(longPath, "w");
      try { ftruncateSync(fd, 192 * 1024 * 1024 + 1); }
      finally { closeSync(fd); }
      await assert.rejects(catalog.exportNoteBackup(personal, archivePath), /超过单份本地备份的大小上限/);
      assert.deepEqual(readFileSync(archivePath), archiveBytes, "oversized export never replaces a good backup");
    }
    assert.equal(readdirSync(root).some(name => name.startsWith(".mybuddy-notes-")), false);
    console.log("PASS library v1 backup format, scoped streaming export, compatible restore and atomic replacement");
  } finally {
    await catalog.flushPendingIndexes();
    await catalogDb.runtimeAuditReader?.close();
    catalogDb.close();
  }
}

/* ---------------- 空间/集合/条目/URL/搜索/版本/笔记 ---------------- */
async function serviceSuite(): Promise<void> {
  const db = await openDatabase("app.db");
  const libraryRoot = join(root, "library");
  const service = new LibraryService(db, { libraryRoot });
  const fresh = await service.readSnapshot();
  assert.equal(fresh.spaces.some((s) => s.id === LIBRARY_PERSONAL_SPACE_ID), false, "new installations do not create a personal library on snapshot");
  // 明确创建旧空间仅用于兼容性回归，不代表新产品有个人资料入口。
  await service.ensureOwnedSpaceAsync({ type: "personal" });
  const snap = await service.readSnapshot();
  assert.ok(snap.spaces.some((s) => s.id === LIBRARY_PERSONAL_SPACE_ID && s.kind === "personal"));
  assert.ok(snap.items.some((i) => i.title === "一分钟玩转资料库" && i.kind === "markdown"));
  assert.ok(Array.isArray(snap.collections));
  assert.ok(snap.recent.length >= 1);
  assert.ok(snap.ownerName.length > 0);
  const welcome = snap.items.find((i) => i.title === "一分钟玩转资料库")!;
  const content = await service.readContentAsync(welcome.id);
  assert.match(content.content, /Markdown、CSV、HTML/);

  // 回归：引导文允许真正删除，后续 snapshot 不得因为个人空间为空而重新播种。
  await service.deleteItemAsync(welcome.id);
  const afterDelete = await service.readSnapshot();
  assert.equal(afterDelete.items.some((i) => i.title === "一分钟玩转资料库"), false);
  assert.equal(afterDelete.recent.some((i) => i.id === welcome.id), false);

  /* ---- 集合/条目分层 + 引用解析 ---- */
  {
    const space = await service.createSpaceAsync({ name: "生活工作台" });
    assert.equal(space.kind, "team");
    const folder = await service.createCollectionAsync({ spaceId: space.id, name: "归档" });
    assert.equal(folder.parentId, null);
    const childFolder = await service.createCollectionAsync({ spaceId: space.id, parentId: folder.id, name: "子归档" });
    assert.equal(childFolder.parentId, folder.id);
    const md = await service.createItemAsync({ spaceId: space.id, collectionId: folder.id, kind: "markdown", title: "生活工作台" });
    const csv = await service.createItemAsync({ spaceId: space.id, collectionId: folder.id, kind: "csv", title: "待买清单" });
    const html = await service.createItemAsync({ spaceId: space.id, collectionId: childFolder.id, kind: "html", title: "看板" });
    assert.equal(md.collectionId, folder.id);
    assert.equal(html.collectionId, childFolder.id);
    assert.ok(existsSync(service.absolutePath(csv)));

    await service.writeContentAsync({ id: csv.id, content: "物品,数量\n牛奶,2\n" });
    const resolved = await service.readPreview(html.id, "待买清单.csv");
    assert.ok(resolved);
    assert.equal(resolved!.path, service.absolutePath(csv));

    assert.equal(await service.readPreview(html.id, "../secret.csv"), null);
    assert.equal(await service.readPreview(html.id, "a/b.csv"), null);

    // 跨项目/跨作用域移动拒绝
    await seedProject(db, "proj-other", "其它项目");
    await assert.rejects(service.moveCollectionAsync({ id: folder.id, parentId: childFolder.id }), /子集合/);
    await assert.rejects(service.moveCollectionAsync({ id: folder.id, parentId: folder.id }), /自身/);
    const otherSpace = await service.createSpaceAsync({ name: "另一个项目", projectId: "proj-other" });
    await assert.rejects(service.moveCollectionAsync({ id: folder.id, parentId: "nope" }), /不属于同一空间/);
    await assert.rejects(
      service.createItemAsync({ spaceId: otherSpace.id, collectionId: folder.id, kind: "markdown", title: "越界" }),
      /不属于同一空间|不属于该资料空间/,
    );

    const hits = await service.searchAsync({ query: "待买" });
    assert.ok(hits.some((h) => h.title === "待买清单"));

    await service.visitItem(html.id);
    const recent = (await service.readSnapshot()).recent;
    assert.equal(recent[0]?.id, html.id);

    // 集合递归删除：子集合 + 全部条目 + 受管文件
    const child = await service.createItemAsync({ spaceId: space.id, collectionId: childFolder.id, kind: "markdown", title: "旧稿" });
    const childPath = service.absolutePath(child);
    await service.deleteCollectionAsync(folder.id);
    assert.equal(await service.readItemAsync(child.id), null);
    assert.equal(await service.readItemAsync(md.id), null);
    assert.ok(!existsSync(childPath), "递归删除后受管文件清理");
    const snapAfter = await service.readSnapshot();
    assert.ok(!snapAfter.collections.some((c) => c.id === folder.id || c.id === childFolder.id));

    const src = join(root, "note.md");
    writeFileSync(src, "# imported\n");
    const imported = await service.importFileAsync({ spaceId: space.id, sourcePath: src });
    assert.equal(imported.kind, "markdown");
    assert.match((await service.readContentAsync(imported.id)).content, /imported/);
    await service.deleteSpaceAsync(space.id);
    assert.equal((await service.readSnapshot()).spaces.some((s) => s.id === space.id), false);
    await service.deleteSpaceAsync(otherSpace.id);
  }

  /* ---- 项目资料作用域 ---- */
  {
    await seedProject(db, "proj-1", "仪表项目");
    const project = await service.createSpaceAsync({ name: "仪表项目资料", projectId: "proj-1" });
    assert.equal(project.projectId, "proj-1");
    assert.ok((await service.readSnapshot({ owner: { type: "project", projectId: "proj-1" } })).spaces.some((s) => s.id === project.id));
    await assert.rejects(service.createSpaceAsync({ name: "幽灵项目", projectId: "proj-nope" }), /项目不存在/);
    const snap = await service.readSnapshot();
    assert.ok(snap.spaces.some((s) => s.id === project.id && s.projectName === "仪表项目"));
    await service.deleteSpaceAsync(project.id);
  }

  /* ---- URL + 收藏 ---- */
  {
    const urlItem = await service.createUrlAsync({
      spaceId: LIBRARY_PERSONAL_SPACE_ID,
      url: "https://example.com/docs?q=1",
      title: "示例文档",
    });
    assert.equal(urlItem.kind, "url");
    await assert.rejects(service.createUrlAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, url: "ftp://x" }), /http/);
    const content = await service.readContentAsync(urlItem.id);
    assert.equal(content.previewUrl, urlItem.url);
    await assert.rejects(service.writeContentAsync({ id: urlItem.id, content: "x" }), /没有可写正文|非文本|不支持文本编辑/);
    await assert.rejects(service.readItemLocation(urlItem.id), /没有本地文件/);
    const fav = await service.setFavorite({ id: urlItem.id, favorite: true });
    assert.equal(fav.favorite, true);
    await service.setFavorite({ id: urlItem.id, favorite: false });
    await service.deleteItemAsync(urlItem.id);
  }

  /* ---- 内容搜索 + 版本快照 ---- */
  {
    const md = await service.createItemAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, kind: "markdown", title: "内容搜索目标" });
    await service.writeContentAsync({ id: md.id, content: "# 内容搜索目标\n\n关键句：氯丁橡胶密封圈。\n" });
    assert.ok((await service.searchAsync({ query: "氯丁橡胶" })).some((h) => h.id === md.id), "内容全文搜索命中");
    assert.equal((await service.searchAsync({ query: "" })).length, 0);
    assert.equal((await service.readVersions(md.id)).length, 1, "真实变更快照上一版本");
    await service.writeContentAsync({ id: md.id, content: "# 内容搜索目标\n\n更新后。\n" });
    assert.equal((await service.readVersions(md.id)).length, 2);
    const noop = await service.writeContentAsync({ id: md.id, content: "# 内容搜索目标\n\n更新后。\n" });
    assert.equal((await service.readVersions(md.id)).length, 2, "同内容写入不产生新版本");
    assert.equal(noop.contentHash, (await service.readItemAsync(md.id))!.contentHash);
    assert.equal(await service.readVersionBody(md.id, 2), "# 内容搜索目标\n\n关键句：氯丁橡胶密封圈。\n");
    await service.deleteItemAsync(md.id);
  }

  /* ---- 独立笔记：附件、版本、长正文检索、回收站与本地备份 ---- */
  {
    const owner = { type: "personal" as const };
    const space = await service.ensureOwnedSpaceAsync(owner);
    const folder = await service.createCollectionAsync({ spaceId: space.id, name: "验收笔记" });
    const image = await service.addNoteImageAsync(owner, space.id, folder.id, "figure.png", "image/png", Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4eAAAAAASUVORK5CYII=", "base64"));
    const before = "原有版本\n\n![图](" + service.previewUrl(image.id) + ")\n";
    const note = await service.createItemAsync({ spaceId: space.id, collectionId: folder.id, kind: "markdown", title: "长笔记", content: before });
    const content = "a".repeat(280 * 1024) + "\n\n验收关键字：凛星浮墨。";
    await service.writeContentAsync({ id: note.id, content, expectedContentHash: note.contentHash, expectedTitle: note.title });
    await assert.rejects(service.writeContentAsync({ id: note.id, content: "stale", expectedContentHash: note.contentHash }), /已在别处更新/);
    assert.equal(await service.noteImageUrlAsync(note.id, service.previewUrl(image.id), 1), service.previewUrl(image.id));
    assert.ok((await service.searchAsync({ query: "凛星", owner })).some((hit) => hit.id === note.id));
    assert.ok((await service.searchAsync({ query: "凛星浮墨", owner, filter: { spaceId: space.id } })).some((hit) => hit.id === note.id));
    await service.writeNoteMetadata(owner, note.id, { tags: ["  工作 ", "工作"], pinned: true });
    await service.trashNotes(owner, [note.id]);
    assert.equal(await service.readItemAsync(note.id), null);
    assert.equal((await service.searchAsync({ query: "凛星浮墨", owner, filter: { spaceId: space.id } })).length, 0);
    assert.ok((await service.readTrashedNotes(owner)).some((entry) => entry.id === note.id));
    await service.restoreNotes(owner, [note.id]);
    assert.equal(await service.readVersionBody(note.id, 1), before);
    assert.deepEqual((await service.readItemAsync(note.id))?.tags, ["工作"]);

    const exportedPath = join(root, "notes-export.mynotes");
    await service.exportNoteBackup(owner, exportedPath);
    const exported = libraryNotesBackup.parse(JSON.parse(gunzipSync(readFileSync(exportedPath)).toString("utf8")));
    const backupFolder = exported.folders.find((entry) => entry.id === folder.id)!;
    const backup = { ...exported, folders: [backupFolder], items: exported.items.filter((entry) => [image.id, note.id].includes(entry.item.id)) };
    const backupPath = join(root, "notes-subset.mynotes");
    writeFileSync(backupPath, gzipSync(JSON.stringify(backup)));
    const backupDatabase = await openDatabase("notes-restore.db");
    try {
      const restoredService = new LibraryService(backupDatabase, { libraryRoot: join(root, "notes-restore-assets") });
      assert.deepEqual(await restoredService.importNoteBackup(owner, backupPath), { restored: 2, skipped: 0 });
      assert.deepEqual(await restoredService.importNoteBackup(owner, backupPath), { restored: 0, skipped: 2 });
      assert.equal((await restoredService.readContentAsync(note.id)).content, content);
      assert.equal(await restoredService.readVersionBody(note.id, 1), before);
      assert.equal(await restoredService.noteImageUrlAsync(note.id, restoredService.previewUrl(image.id), 1), restoredService.previewUrl(image.id));
      assert.deepEqual((await restoredService.readItemAsync(note.id))?.tags, ["工作"]);
    } finally {
      await backupDatabase.runtimeAuditReader?.close();
      backupDatabase.close();
    }
    await service.deleteItemAsync(note.id);
    await service.deleteItemAsync(image.id);
    await service.deleteCollectionAsync(folder.id);
  }

  /* ---- 导入本地文件夹 ---- */
  const largeFileSize = 256 * 1024 * 1024 + 5;
  const largeSource = join(root, "我的资料", "huge.bin");
  {
    const owner = { type: "personal" as const };
    const spaceId = LIBRARY_PERSONAL_SPACE_ID;
    const source = join(root, "我的资料");
    mkdirSync(join(source, "章节", "图片"), { recursive: true });
    mkdirSync(join(source, "空目录"));
    const overview = "[明细](章节/明细.md#小节)\n\n![图](章节/图片/配图.png)\n";
    writeFileSync(join(source, "总览.md"), overview);
    writeFileSync(join(source, "章节", "明细.md"), "# 小节\n\n[回总览](../总览.md)\n");
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4eAAAAAASUVORK5CYII=", "base64");
    writeFileSync(join(source, "章节", "图片", "配图.png"), image);
    const fd = openSync(largeSource, "w");
    try { writeSync(fd, Buffer.from("tail!"), 0, 5, largeFileSize - 5); }
    finally { closeSync(fd); }
    const outside = join(root, "目录外");
    mkdirSync(outside);
    writeFileSync(join(outside, "目录外的文件.md"), "这不是源目录里的文件");
    symlinkSync(outside, join(source, "目录快捷方式"), "junction");
    const parent = await service.createCollectionAsync({ spaceId, name: "导入目的地" });
    const imported = await service.importFolder({ owner, spaceId, collectionId: parent.id, sourcePath: source });
    assert.equal(imported.folder.name, "我的资料");
    assert.equal(imported.folder.parentId, parent.id);
    assert.equal(imported.fileCount, 4, "被 Markdown 引用的图片只导入一次，大文件一同导入");
    assert.equal(imported.skippedEntries, 1, "导入跳过指向目录外的链接");
    const tree = await service.readSnapshot({ spaceId });
    const collections = tree.collections;
    const chapter = collections.find((folder) => folder.parentId === imported.folder.id && folder.name === "章节")!;
    const pictures = collections.find((folder) => folder.parentId === chapter.id && folder.name === "图片")!;
    assert.equal(collections.find((folder) => folder.parentId === imported.folder.id && folder.name === "空目录")?.name, "空目录");
    const itemsIn = (collectionId: string) => tree.items.filter((item) => item.collectionId === collectionId);
    const topNote = itemsIn(imported.folder.id).find((item) => item.title === "总览")!;
    const detail = itemsIn(chapter.id).find((item) => item.title === "明细")!;
    const photo = itemsIn(pictures.id).find((item) => item.title === "配图")!;
    assert.equal((await service.readContentAsync(topNote.id)).content, `[明细](mybuddy-library://local/${detail.id}/#小节)\n\n![图](mybuddy-library://local/${photo.id}/)\n`);
    assert.equal((await service.readContentAsync(detail.id)).content, `# 小节\n\n[回总览](mybuddy-library://local/${topNote.id}/)\n`);
    assert.deepEqual(readFileSync(service.absolutePath(photo)), image);
    const largeItem = itemsIn(imported.folder.id).find((item) => item.filename === "huge.bin")!;
    assert.equal(largeItem.sizeBytes, largeFileSize);
    assert.equal(sha256File(service.absolutePath(largeItem)), sha256File(largeSource));
    assert.equal(readFileSync(join(source, "总览.md"), "utf8"), overview);

    const failing = join(root, "失败的目录");
    mkdirSync(failing);
    writeFileSync(join(failing, "A.md"), "这篇文件已暂存");
    writeFileSync(join(failing, "故障.md"), "注入数据库写入失败");
    const beforeFiles = readdirSync(join(libraryRoot, spaceId));
    if (useNative) {
      const reader = db.runtimeAuditReader!;
      const writeNote = reader.writeLibraryNote.bind(reader);
      reader.writeLibraryNote = async (change: { kind: string }) => {
        if (change.kind === "import") throw new Error("测试写入失败");
        return writeNote(change as never);
      };
      try {
        await assert.rejects(service.importFolder({ owner, spaceId, collectionId: parent.id, sourcePath: failing }), /测试写入失败|资料文件夹导入/);
      } finally { reader.writeLibraryNote = writeNote; }
    } else {
      db.connection.exec(`CREATE TEMP TRIGGER reject_folder_import BEFORE INSERT ON library_items
        WHEN NEW.title = '故障' BEGIN SELECT RAISE(ABORT, '测试写入失败'); END`);
      try {
        await assert.rejects(service.importFolder({ owner, spaceId, collectionId: parent.id, sourcePath: failing }), /测试写入失败/);
      } finally { db.connection.exec("DROP TRIGGER reject_folder_import"); }
    }
    assert.deepEqual((await service.readSnapshot({ spaceId })).collections.filter((folder) => folder.parentId === parent.id).map((folder) => folder.name), ["我的资料"]);
    assert.deepEqual(readdirSync(join(libraryRoot, spaceId)), beforeFiles, "失败后仅保留之前导入的文件");
    console.log("library folder import: PASS (nested folders, links, >256 MiB retained byte-for-byte, rollback)");
  }

  /* ---- TaskLibraryReference + 任务删除清理 ---- */
  {
    await db.writeTaskRecord({ id: "task-x", title: "引用测试", status: "pending", updatedAt: 1 });
    await db.writeTaskRecord({ id: "task-del", title: "待删除引用测试", status: "pending", updatedAt: 1 });
    const md = await service.createItemAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, kind: "markdown", title: "接力文档" });
    await service.attachToTaskAsync({ itemId: md.id, taskId: "task-x" });
    await service.attachToTaskAsync({ itemId: md.id, taskId: "task-x" });
    assert.equal((await service.readTaskReferences("task-x")).items.length, 1, "重复附加幂等");
    await service.detachFromTaskAsync({ itemId: md.id, taskId: "task-x" });
    assert.equal((await service.readTaskReferences("task-x")).items.length, 0);
    await service.attachToTaskAsync({ itemId: md.id, taskId: "task-del" });
    await db.deleteTaskAsync("task-del");
    assert.equal((await service.readTaskReferences("task-del")).items.length, 0, "删除任务清理引用");
    await service.attachToTaskAsync({ itemId: md.id, taskId: "task-x" });
    await service.deleteItemAsync(md.id);
    assert.equal((await service.readTaskReferences("task-x")).items.length, 0, "条目删除后引用级联清理");
  }

  /* ---- symlink/junction 逃逸拒绝 ---- */
  {
    const outside = join(root, "outside-secret");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.md"), "secret");
    const md = await service.createItemAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, kind: "markdown", title: "symlink 目标" });
    const targetPath = service.absolutePath(md);
    // 用真实文件顶替受管文件位置，再把库内路径换成指向库外的 junction/symlink
    writeFileSync(targetPath, "normal");
    rmSync(targetPath, { force: true });
    let linked = false;
    try {
      symlinkSync(outside, targetPath, "junction");
      linked = true;
    } catch {
      /* 环境不支持 junction/symlink → 跳过 */
    }
    if (linked) {
      console.log("  [library-domain] symlink 读取门禁分支已执行（本机支持 junction）");
      await assert.rejects(service.readContentAsync(md.id), /符号链接|junction/, "读取拒绝 symlink 逃逸");
      const leaked = await service.searchAsync({ query: "secret" });
      assert.ok(!leaked.some((row) => row.id === md.id), "搜索跳过 symlink 文件，不泄露库外内容");
      rmSync(targetPath, { force: true });
    }
    await service.deleteItemAsync(md.id);
  }

  await service.flushPendingIndexes();
  await db.runtimeAuditReader?.close();
  db.close();
}

/* ---------------- 宿主 SQLite 夹具：直接干预表的断言 ---------------- */
async function fixtureSuite(): Promise<void> {
  const fixtureRoot = join(root, "fixtures");
  mkdirSync(fixtureRoot, { recursive: true });
  const db = new AppDatabase(join(fixtureRoot, "app.db"));
  const libraryRoot = join(fixtureRoot, "library");
  const service = new LibraryService(db, { libraryRoot });
  const owner = { type: "personal" as const };
  service.ensureReady();
  // 引导文没有派生 FTS 行，先清空个人空间，避免它混进 FTS 覆盖候选。
  for (const seeded of service.listItems(LIBRARY_PERSONAL_SPACE_ID)) await service.deleteItemAsync(seeded.id);
  try {
    /* ---- schema 形状 ---- */
    assert.equal(db.schemaVersion, CURRENT_DATABASE_SCHEMA_VERSION);
    const tables = db.connection
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('library_spaces','library_items','library_collections','library_versions','task_library_references')`)
      .all() as Array<{ name: string }>;
    assert.equal(tables.length, 5, `v${CURRENT_DATABASE_SCHEMA_VERSION} 应创建全部资料库表`);
    const itemCols = new Set(
      (db.connection.prepare("PRAGMA table_info(library_items)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    assert.ok(itemCols.has("collection_id") && !itemCols.has("parent_id"), "items 用 collection_id，无 parent_id");
    const itemKindSql = (db.connection.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='library_items'").get() as { sql: string }).sql;
    assert.ok(!itemKindSql.includes("'folder'"), "items kind 不再含 folder");

    /* ---- FTS 覆盖维护（只扫描受影响尺寸带） ---- */
    const tail = await service.createItemAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, kind: "markdown", title: "FTS 尾部覆盖" });
    await service.writeContentAsync({ id: tail.id, content: "A".repeat(220 * 1024) + "\nTAIL-FTS-UNIQUE-220K\n" });
    assert.ok((await service.searchAsync({ query: "TAIL-FTS-UNIQUE-220K" })).some((h) => h.id === tail.id), "FTS 覆盖 200KB 之后、256KB 上限内的正文");
    db.connection.prepare(`UPDATE library_fts SET body = substr(body, 1, ?) WHERE item_id = ?`).run(200 * 1024, tail.id);
    db.connection.prepare(`INSERT INTO library_index_state(key,value,updated_at) VALUES ('text-fts-coverage-version','1',?) ON CONFLICT(key) DO UPDATE SET value='1', updated_at=excluded.updated_at`).run(Date.now());
    const legacyService = new LibraryService(db, { libraryRoot });
    assert.ok((await legacyService.searchAsync({ query: "TAIL-FTS-UNIQUE-220K" })).some((h) => h.id === tail.id), "重启后 v2 未完成时只扫描迁移候选，旧 200KB FTS 仍保留尾部搜索语义");
    const upgraded = await legacyService.recoverTextFtsCoverageV2({ batchSize: 1 });
    assert.equal(upgraded.processed, 1, "FTS v2 只重建受影响尺寸带条目");
    assert.equal(upgraded.failed, 0);
    assert.ok((await legacyService.searchAsync({ query: "TAIL-FTS-UNIQUE-220K" })).some((h) => h.id === tail.id), "FTS v2 升级恢复 200–256KB 历史正文覆盖");
    assert.deepEqual(await legacyService.recoverTextFtsCoverageV2({ batchSize: 1 }), { processed: 0, failed: 0 }, "FTS v2 checkpoint 后重复启动零重建");
    db.connection.prepare(`DELETE FROM library_fts WHERE item_id = ?`).run(tail.id);
    const restartedService = new LibraryService(db, { libraryRoot });
    assert.ok((await restartedService.searchAsync({ query: "TAIL-FTS-UNIQUE-220K" })).some((h) => h.id === tail.id), "重启后缺 FTS 行只对缺失条目 targeted fallback，不漏搜正文");
    const repairedMissing = await restartedService.recoverTextFtsCoverageV2({ batchSize: 1 });
    assert.deepEqual(repairedMissing, { processed: 1, failed: 0 }, "v2 checkpoint 后仍修复新出现的缺 FTS 行");
    assert.deepEqual(await restartedService.recoverTextFtsCoverageV2({ batchSize: 1 }), { processed: 0, failed: 0 }, "缺失行修复后再次恢复零工作");
    await restartedService.deleteItemAsync(tail.id);

    /* ---- 版本快照损坏后不可内联打开 ---- */
    const versioned = await service.createItemAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, kind: "markdown", title: "历史快照损坏", content: "版本一" });
    await service.writeContentAsync({ id: versioned.id, content: "版本二" });
    db.connection.prepare("UPDATE library_versions SET snapshot=? WHERE item_id=? AND version=1")
      .run(Buffer.from("损坏快照"), versioned.id);
    await assert.rejects(service.readVersionBody(versioned.id, 1), /正文副本已不可用/);

    /* ---- 导出格式等价 + 旧导出器兼容恢复 + 非法 mime 拒绝 ---- */
    const clip = await service.createItemAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, kind: "markdown", title: "摘录笔记", content: "摘录正文" });
    db.connection.prepare("UPDATE library_items SET note_metadata=json_set(note_metadata,'$.clipSource',json(?)) WHERE id=?")
      .run(JSON.stringify({ title: "摘录", url: "https://example.com/clip", capturedAt: 1, internalPath: "fixture-private" }), clip.id);
    await service.writeContentAsync({ id: clip.id, content: "摘录正文更新" });
    const bookmark = await service.createUrlAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, title: "备份书签", url: "https://example.com/backup" });
    await service.trashNotes(owner, [bookmark.id]);
    await service.flushPendingTextWrites();
    const legacyArchive = JSON.parse(JSON.stringify(libraryNotesBackup.parse(service.createNoteBackup(owner))));
    const archivePath = join(fixtureRoot, "note-export.mynotes");
    await service.exportNoteBackup(owner, archivePath);
    const archiveBytes = readFileSync(archivePath);
    const exported = JSON.parse(gunzipSync(archiveBytes).toString("utf8"));
    const backup = libraryNotesBackup.parse(exported);
    assert(isDeepStrictEqual(exported, legacyArchive), "gzipped v1 archive matches the old exporter including corrupt and valid history");
    assert(!JSON.stringify(exported).includes("fixture-private"), "clip internal path never reaches the backup archive");
    assert.equal(backup.items.find(({ item }) => item.id === bookmark.id)?.body, null);

    const legacyPath = join(fixtureRoot, "legacy-note-export.mynotes");
    writeFileSync(legacyPath, gzipSync(JSON.stringify(legacyArchive)));
    const target = new AppDatabase(join(fixtureRoot, "note-export-restore.db"));
    try {
      const restored = new LibraryService(target, { libraryRoot: join(fixtureRoot, "note-export-restore-files") });
      assert.deepEqual(await restored.importNoteBackup(owner, legacyPath), { restored: backup.items.length, skipped: 0 });
      assert.deepEqual(await restored.importNoteBackup(owner, archivePath), { restored: 0, skipped: backup.items.length });
      assert.equal(restored.readVersion(clip.id, 1), "摘录正文");
      assert.equal(restored.listTrashedNotes(owner).some((item) => item.id === bookmark.id), true);
      assert.deepEqual(restored.searchOwnedScope("摘录正文", owner).map(hit => hit.id), [clip.id]);
    } finally {
      await target.runtimeAuditReader?.close();
      target.close();
    }
    db.connection.prepare("UPDATE library_items SET mime_type='text/plain; invalid' WHERE id=?").run(clip.id);
    await assert.rejects(service.exportNoteBackup(owner, archivePath), /mimeType|不符合备份格式/);
    assert.deepEqual(readFileSync(archivePath), archiveBytes);
    db.connection.prepare("UPDATE library_items SET mime_type=? WHERE id=?").run(clip.mimeType, clip.id);
    await verifyRestoreRollback(fixtureRoot, archivePath, clip.id);

    /* ---- Artifact → 保存：provenance / 幂等 / 大小上限 / 二进制门禁 ---- */
    db.connection.exec(`
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        space_id TEXT,
        kind TEXT NOT NULL,
        source_type TEXT NOT NULL,
        entry_file TEXT,
        root_dir TEXT NOT NULL,
        storage_path TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        title TEXT,
        mime_type TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const artifactDir = join(fixtureRoot, "artifact-task");
    mkdirSync(artifactDir, { recursive: true });
    const artifactFile = join(artifactDir, "report.md");
    writeFileSync(artifactFile, "# 产物报告\n");
    const binFile = join(artifactDir, "drawing.pdf");
    writeFileSync(binFile, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02, 0xff]));
    db.connection
      .prepare(
        `INSERT INTO artifacts (id, task_id, space_id, kind, source_type, entry_file, root_dir,
           storage_path, version, capabilities_json, title, mime_type, created_at, updated_at)
         VALUES ('art-1', 'task-art', NULL, 'markdown', 'workspace-file', ?, ?, NULL, 1, '{}', '产物报告', 'text/markdown', 1, 1),
                ('art-2', 'task-art', NULL, 'pdf', 'workspace-file', ?, ?, NULL, 1, '{}', '图纸', 'application/pdf', 1, 1)`,
      )
      .run(artifactFile, artifactDir, binFile, artifactDir);

    const saved = await service.saveArtifactAsync({ artifactId: "art-1", spaceId: LIBRARY_PERSONAL_SPACE_ID });
    assert.equal(saved.sourceType, "artifact");
    assert.equal(saved.sourceTaskId, "task-art");
    assert.equal(saved.sourceArtifactId, "art-1");
    assert.ok(existsSync(artifactFile), "原始产物文件不被移动/删除");
    const again = await service.saveArtifactAsync({ artifactId: "art-1", spaceId: LIBRARY_PERSONAL_SPACE_ID });
    assert.equal(again.id, saved.id, "同 artifact 同目标空间幂等（返回已有条目）");
    db.connection
      .prepare(`INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj-save', '产物项目', 1, 1)`)
      .run();
    const otherSpace = await service.createSpaceAsync({ name: "产物落点", projectId: "proj-save" });
    const otherTarget = await service.saveArtifactAsync({ artifactId: "art-1", spaceId: otherSpace.id });
    assert.notEqual(otherTarget.id, saved.id, "不同目标空间允许另存");
    await service.deleteSpaceAsync(otherSpace.id);

    // 二进制门禁：readContent 不得 utf8 直读
    const bin = await service.saveArtifactAsync({ artifactId: "art-2", spaceId: LIBRARY_PERSONAL_SPACE_ID });
    const binContent = await service.readContentAsync(bin.id);
    assert.equal(binContent.requiresFileAccess, true);
    assert.equal(binContent.content, "");
    assert.ok(binContent.managedPath && existsSync(binContent.managedPath!));
    await assert.rejects(() => service.writeContentAsync({ id: bin.id, content: "x" }), /非文本/);

    const largeFileSize = 256 * 1024 * 1024 + 5;
    const largeSource = join(root, "我的资料", "huge.bin");
    const large = await service.importFileAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, sourcePath: largeSource });
    assert.equal(large.sizeBytes, largeFileSize);
    assert.equal(sha256File(service.absolutePath(large)), sha256File(largeSource));
    await service.deleteItemAsync(large.id);

    db.connection.prepare(`INSERT INTO artifacts (id, task_id, kind, source_type, entry_file, root_dir, created_at, updated_at)
      VALUES ('art-large', 'task-art', 'file', 'workspace-file', ?, ?, 1, 1)`).run(largeSource, root);
    const largeArtifact = await service.saveArtifactAsync({ artifactId: "art-large", spaceId: LIBRARY_PERSONAL_SPACE_ID });
    assert.equal(statSync(service.absolutePath(largeArtifact)).size, largeFileSize);
    assert.equal(largeArtifact.contentHash, sha256File(largeSource));
    assert.equal((await service.saveArtifactAsync({ artifactId: "art-large", spaceId: LIBRARY_PERSONAL_SPACE_ID })).id, largeArtifact.id);
    await service.deleteItemAsync(largeArtifact.id);

    const previousLargeText = "项目正文\n".repeat(110_000);
    writeFileSync(artifactFile, previousLargeText);
    await service.saveArtifactAsync({ artifactId: "art-1", spaceId: LIBRARY_PERSONAL_SPACE_ID });
    writeFileSync(artifactFile, "新版正文");
    await service.saveArtifactAsync({ artifactId: "art-1", spaceId: LIBRARY_PERSONAL_SPACE_ID });
    const previousVersion = service.listVersions(saved.id)[0]!;
    assert.equal(service.readVersion(saved.id, previousVersion.version), previousLargeText);
    const storedVersion = db.connection.prepare("SELECT path, snapshot IS NULL AS file_backed FROM library_versions WHERE id=?")
      .get(previousVersion.id) as { path: string; file_backed: number };
    assert.equal(storedVersion.file_backed, 1, "大文本版本保存在受管文件中");

    await service.deleteItemAsync(saved.id);
    assert(!existsSync(storedVersion.path), "删除源资料时清理文件版本");
    await service.deleteItemAsync(bin.id);

    /* ---- 项目删除：级联清理项目资料（personal 不受影响） ---- */
    db.connection.prepare(`INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj-del', '待删项目', 1, 1)`).run();
    db.connection.prepare(`INSERT INTO tasks(id,title,status,updated_at,project_id) VALUES ('task-proj-del','项目资料删除测试','pending',1,'proj-del')`).run();
    const projectSpace = await service.createSpaceAsync({ name: "待删资料", projectId: "proj-del" });
    const projectFolder = await service.createCollectionAsync({ spaceId: projectSpace.id, name: "归档" });
    const projectItem = await service.createItemAsync({ spaceId: projectSpace.id, collectionId: projectFolder.id, kind: "markdown", title: "项目文档" });
    const projectItemPath = service.absolutePath(projectItem);
    await service.attachToTaskAsync({ itemId: projectItem.id, taskId: "task-proj-del" });
    service.deleteProjectLibrary("proj-del");
    assert.equal(service.snapshot().spaces.some((s) => s.id === projectSpace.id), false, "项目资料空间被删除");
    assert.equal(service.getItem(projectItem.id), null);
    assert.ok(!existsSync(projectItemPath), "项目受管文件被清理");
    assert.equal(service.listTaskReferences("task-proj-del").items.length, 0, "项目条目引用级联清理");
    assert.ok(service.snapshot().spaces.some((s) => s.id === LIBRARY_PERSONAL_SPACE_ID), "personal 不受影响");

    /* ---- 写路径守卫：空间目录被 junction 替换 → create/import/saveArtifact/write 拒绝，库外零新文件 ---- */
    const outsideWrite = join(fixtureRoot, "outside-write");
    mkdirSync(outsideWrite, { recursive: true });
    db.connection
      .prepare(`INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj-junc', 'junction项目', 1, 1)`)
      .run();
    const junctionSpace = await service.createSpaceAsync({ name: "junction资料", projectId: "proj-junc" });
    const victim = await service.createItemAsync({ spaceId: junctionSpace.id, kind: "markdown", title: "受害文档" });
    const spaceDir = join(libraryRoot, junctionSpace.id);
    const outsideCount = (): number => readdirSync(outsideWrite).length;
    rmSync(spaceDir, { recursive: true, force: true });
    let junctionLinked = false;
    try {
      symlinkSync(outsideWrite, spaceDir, "junction");
      junctionLinked = true;
    } catch {
      /* 环境不支持 junction → 跳过 */
    }
    if (junctionLinked) {
      console.log("  [library-domain] junction 写路径守卫分支已执行（本机支持 junction）");
      const before = outsideCount();
      await assert.rejects(
        () => service.createItemAsync({ spaceId: junctionSpace.id, kind: "markdown", title: "越界新建" }),
        /符号链接|junction/,
        "createItem 拒绝 junction 空间目录",
      );
      await assert.rejects(
        () => service.writeContentAsync({ id: victim.id, content: "越界写入" }),
        /符号链接|junction/,
        "writeContent 拒绝 junction 空间目录",
      );
      const src2 = join(fixtureRoot, "note2.md");
      writeFileSync(src2, "import");
      await assert.rejects(
        () => service.importFileAsync({ spaceId: junctionSpace.id, sourcePath: src2 }),
        /符号链接|junction/,
        "importFile 拒绝 junction 空间目录",
      );
      await assert.rejects(
        () => service.saveArtifactAsync({ artifactId: "art-1", spaceId: junctionSpace.id }),
        /符号链接|junction/,
        "saveArtifact 拒绝 junction 空间目录",
      );
      assert.equal(outsideCount(), before, "库外目录无任何新文件（写入被完整拦截）");
      rmSync(spaceDir, { force: true });
    }
    await service.deleteSpaceAsync(junctionSpace.id);

    /* ---- 原子写 helper（成功 + 失败路径） ---- */
    const atomicTarget = join(fixtureRoot, "atomic", "doc.md");
    atomicWriteFileSync(atomicTarget, "v1");
    assert.equal(readFileSync(atomicTarget, "utf8"), "v1");
    atomicWriteFileSync(atomicTarget, "v2");
    assert.equal(readFileSync(atomicTarget, "utf8"), "v2", "覆盖写原子完成");
    const leftovers = readdirSync(join(fixtureRoot, "atomic")).filter((f) => f.includes(".tmp-"));
    assert.equal(leftovers.length, 0, "无 tmp 残留");
    assert.throws(
      () => atomicWriteFileSync(join(fixtureRoot, "atomic", "doc.md", "x.md"), "x"),
      /ENOTDIR|EEXIST|ENOENT/,
      "目标父路径是文件应抛错且清理 tmp",
    );
    assert.throws(() => assertManagedPathSafe(libraryRoot, join(root, "outside-secret", "secret.md")), /越界/);

    /* ---- catalog 限域 + 装配段 ---- */
    db.connection.prepare(`INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj-cat', '目录项目', 1, 1)`).run();
    const catalogSpace = await service.createSpaceAsync({ name: "目录项目资料", projectId: "proj-cat" });
    await service.createItemAsync({ spaceId: catalogSpace.id, kind: "markdown", title: "项目机密文档" });
    const personalItem = await service.createItemAsync({ spaceId: LIBRARY_PERSONAL_SPACE_ID, kind: "markdown", title: "个人文档甲" });
    const catPersonal = service.formatCatalog(36, { projectId: null });
    assert.ok(!catPersonal.includes("个人文档甲"), "unbound/independent task catalog must not include legacy personal documents");
    assert.ok(catPersonal.includes("独立任务没有长期资料库"));
    assert.ok(!catPersonal.includes("项目机密文档"), "未绑定任务不注入项目资料");
    const catProject = service.formatCatalog(36, { projectId: "proj-cat" });
    assert.ok(catProject.includes("项目机密文档") && !catProject.includes("个人文档甲"), "仅项目预览也不能自动注入个人资料");
    assert.deepEqual(service.retrieve("个人文档甲", { projectId: "proj-cat" }), [], "仅项目搜索不会泄露个人资料");
    db.connection.prepare("INSERT INTO project_context_pins(id,project_id,item_id,created_at) VALUES ('catalog-pin','proj-cat',?,1)").run(personalItem.id);
    assert.ok(service.formatCatalog(36, { projectId: "proj-cat" }).includes("个人文档甲"), "项目预览遵循精确固定资料引用");
    assert.deepEqual(service.retrieve("个人文档甲", { projectId: "proj-cat" }).map((row) => row.itemId), [personalItem.id]);
    db.connection.prepare("DELETE FROM project_context_pins WHERE id = 'catalog-pin'").run();
    assert.ok(!service.formatCatalog(36, { projectId: "proj-cat" }).includes("个人文档甲"), "取消固定后预览即时撤权");
    assert.deepEqual(service.retrieve("个人文档甲", { projectId: "missing-project" }), [], "失效项目不可回落到个人范围");
    assert.ok(!service.formatCatalog(36, { projectId: "missing-project" }).includes("个人文档甲"));
    const catOther = service.formatCatalog(36, { projectId: "proj-1" });
    assert.ok(!catOther.includes("项目机密文档"), "其他项目不可见");
    // 任务附件段：附加幂等 + 附件摘要进入装配段
    db.connection.exec(`INSERT INTO tasks(id,title,status,updated_at) VALUES ('task-x','引用测试','pending',1)`);
    await service.attachToTaskAsync({ itemId: personalItem.id, taskId: "task-x" });
    await service.attachToTaskAsync({ itemId: personalItem.id, taskId: "task-x" });
    assert.equal(service.listTaskReferences("task-x").items.length, 1, "重复附加幂等");
    const attachments = service.formatTaskAttachments("task-x");
    assert.ok(attachments && attachments.includes("个人文档甲") && attachments.includes("已附加到本任务"));
    assert.equal(service.formatTaskAttachments("task-empty"), null);
    await service.deleteSpaceAsync(catalogSpace.id);

    const profile: ModeProfileDto = {
      id: "working",
      labelZh: "日常办公",
      version: "1",
      blocks: [],
      policy: emptyModePolicy(),
      hasUserOverride: false,
      totalChars: 0,
      userDir: "",
      policyPath: "",
    };
    const trace = assemblePrompt({
      welcomeMode: "working",
      profile,
      soul: { name: "测", alias: "你", persona: "助手" },
      permissionMode: "default",
      platform: "win32",
      memoryEnabled: false,
      libraryCatalog: catPersonal,
      libraryAttachments: attachments,
    });
    assert.ok(trace.segments.some((s) => s.id === "library" && s.content.includes("资料库")));
  } finally {
    await service.flushPendingIndexes();
    db.close();
  }

  /* ---- 旧 schema 策略：current-only，v6 整库重建，不再执行 folder→collection 原地迁移 ---- */
  {
    const legacyPath = join(fixtureRoot, "legacy-v6.db");
    const raw = new (require("better-sqlite3") as typeof import("better-sqlite3"))(legacyPath);
    raw.exec(`
      CREATE TABLE library_spaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('personal', 'team')),
        project_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE library_items (
        id TEXT PRIMARY KEY, space_id TEXT NOT NULL, parent_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('folder','markdown','html','csv','office','pdf','image','file','url')),
        title TEXT NOT NULL, filename TEXT NOT NULL, mime_type TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0, owner TEXT NOT NULL DEFAULT '',
        favorite INTEGER NOT NULL DEFAULT 0, url TEXT,
        source_type TEXT NOT NULL DEFAULT 'created', source_task_id TEXT, source_artifact_id TEXT,
        original_path TEXT, content_hash TEXT, extract_status TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_visited_at INTEGER,
        FOREIGN KEY (space_id) REFERENCES library_spaces(id) ON DELETE CASCADE,
        FOREIGN KEY (parent_id) REFERENCES library_items(id) ON DELETE CASCADE
      );
      INSERT INTO library_spaces (id, name, kind, created_at, updated_at) VALUES ('personal', '我的文档', 'personal', 1, 1);
      INSERT INTO library_items (id, space_id, parent_id, kind, title, filename, created_at, updated_at)
        VALUES ('folder-a', 'personal', NULL, 'folder', '归档', '归档', 1, 1),
               ('item-1', 'personal', 'folder-a', 'markdown', '老文档', '老文档.md', 1, 1);
      PRAGMA user_version = 6;
    `);
    raw.close();

    const up = new AppDatabase(legacyPath);
    const upService = new LibraryService(up, { libraryRoot: join(fixtureRoot, "legacy-library-files") });
    assert.equal(up.schemaVersion, CURRENT_DATABASE_SCHEMA_VERSION, "旧 v6 schema 重建为 current schema");
    const cols = new Set(
      (up.connection.prepare("PRAGMA table_info(library_items)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    assert.ok(cols.has("collection_id") && !cols.has("parent_id"), "重建后只保留 current collection_id 契约");
    assert.equal(upService.getItem("folder-a"), null, "旧 folder 行不会伪装成已迁移 collection");
    assert.equal(upService.getItem("item-1"), null, "不兼容旧库数据按 current-only 策略清空");
    up.close();

    const again = new AppDatabase(legacyPath);
    assert.equal(again.schemaVersion, CURRENT_DATABASE_SCHEMA_VERSION, "current schema 二次启动保持稳定");
    again.close();
  }
}

/**
 * 备份恢复的失败边界：损坏归档/损坏历史/提交阶段失败都不得留下任何条目或半发布文件。
 * 这里用宿主 SQLite 夹具触发器把失败推进到 COMMIT 阶段（延迟约束在提交时才报错），
 * 验证恢复事务整体回滚。受监督 Core 的恢复重试队列（library_restore_files）由 Rust 持有，
 * 宿主无法再直接播种，故不再在此处伪造。
 */
async function verifyRestoreRollback(fixtureRoot: string, archive: string, itemId: string) {
  const libraryRoot = join(fixtureRoot, "restore-rollback-files");
  const owner = { type: "personal" as const };
  const db = new AppDatabase(join(fixtureRoot, "restore-rollback.db"));
  try {
    const library = new LibraryService(db, { libraryRoot });
    const badGzip = join(fixtureRoot, "invalid-notes.mynotes");
    writeFileSync(badGzip, "invalid gzip");
    await assert.rejects(library.importNoteBackup(owner, badGzip), /incorrect header check|这不是有效的 MyBuddy 笔记备份/);
    assert.deepEqual((await library.readSnapshot({ owner })).spaces, []);

    const corrupt = libraryNotesBackup.parse(JSON.parse(gunzipSync(readFileSync(archive)).toString("utf8")));
    corrupt.items.find(({ item }) => item.id === itemId)!.history[0].body = Buffer.from("不匹配的历史").toString("base64");
    const corruptPath = join(fixtureRoot, "invalid-history.mynotes");
    writeFileSync(corruptPath, gzipSync(JSON.stringify(corrupt)));
    await assert.rejects(library.importNoteBackup(owner, corruptPath), /备份版本校验失败/);
    assert.equal(library.getItem(itemId), null);

    db.connection.exec(`
      CREATE TABLE fixture_restore_parent(id TEXT PRIMARY KEY);
      CREATE TABLE fixture_restore_failure(parent TEXT REFERENCES fixture_restore_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fixture_restore_commit_failure BEFORE INSERT ON library_items
      BEGIN INSERT INTO fixture_restore_failure VALUES ('absent'); END;
    `);
    await assert.rejects(library.importNoteBackup(owner, archive), /FOREIGN KEY/);
    const storedItem = db.connection.prepare("SELECT 1 FROM library_items WHERE id=?");
    assert(corrupt.items.every(({ item }) => storedItem.get(item.id) === undefined));
    const space = await library.ensureOwnedSpaceAsync(owner);
    const dir = join(libraryRoot, space.id);
    assert(readdirSync(dir).every(name => !name.startsWith(".mybuddy-restore-") && !name.startsWith(itemId)));
    assert.deepEqual(db.connection.prepare("SELECT item_id FROM library_restore_files").all(), []);
    db.connection.exec("DROP TRIGGER fixture_restore_commit_failure");

    // 失败之后同一个恢复目标仍必须可用：没有任何半发布文件挡住后续成功恢复。
    assert.equal((await library.importNoteBackup(owner, archive)).restored, corrupt.items.length);
    assert.deepEqual(db.connection.prepare("SELECT item_id FROM library_restore_files").all(), []);
  } finally {
    await db.runtimeAuditReader?.close();
    db.close();
  }
}

async function main(): Promise<void> {
  try {
    await catalogSuite();
    await serviceSuite();
    await fixtureSuite();
    console.log("library-domain-test: ok");
  } finally {
    if (useNative) {
      for (const { directory, path } of coreDatabases) await shutdownCoreWorker(directory, path).catch(() => undefined);
    }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* 受监督 Core 可能仍持有沙箱目录 */ }
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
