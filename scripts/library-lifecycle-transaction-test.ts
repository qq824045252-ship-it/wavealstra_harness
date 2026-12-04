/**
 * 资料库生命周期事务测试。
 *
 * 两部分：
 * 1. 宿主 SQLite 夹具：仓库层（repo）事务补偿（FTS 刷新失败回滚标题、集合/空间删除先库后文件、
 *    清理队列不误删同路径有效资料、条目删除级联向量行）。这部分始终运行，覆盖本机 SQLite 单写路径。
 * 2. `--native`：受监督 Rust Core 上的删除语义（已提交/未确认回执不重放、库先行文件、作用域、
 *    树、历史、引用、搜索、重启重试），所有读写都走 LibraryService 的异步 Core API。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { LibraryService } from "../src/main/library/LibraryService";
import { shutdownCoreWorker } from "../src/main/platform/core-client";
import {
  locateRuntimeAudit, RuntimeAuditOperationFailedError, RuntimeAuditUnknownOperationError,
  type RuntimeLibraryDeleteReply,
} from "../src/main/platform/runtime-audit";
import { emptyProjectPolicies } from "../src/shared/project-domain";

const useNative = process.argv.includes("--native");
const runtimeAuditExecutable = useNative ? locateRuntimeAudit(process.cwd()) : undefined;
if (useNative) assert.ok(runtimeAuditExecutable && existsSync(runtimeAuditExecutable));

const root = mkdtempSync(join(tmpdir(), "mybuddy-library-lifecycle-tx-"));
// 隔离 HOME：LibraryService 把资料库文件写到 ~/.mybuddy/library（POSIX 的 os.homedir() 读 HOME），
// 只把 SQLite 放进临时目录而不同时隔离 HOME，会把夹具文档写进真实用户资料库。
process.env.HOME = root;
process.env.USERPROFILE = root;

/* ---- 宿主 SQLite 夹具：仓库层事务补偿 ---- */
async function verifyHostLifecycleTransactions(): Promise<void> {
  const fixtureRoot = join(root, "host");
  mkdirSync(fixtureRoot, { recursive: true });
  const db = new AppDatabase(join(fixtureRoot, "app.db"));
  db.connection.prepare(`INSERT INTO projects(id,name,created_at,updated_at) VALUES ('p1','P1',1,1)`).run();
  const libraryRoot = join(fixtureRoot, "library");
  const library = new LibraryService(db, { libraryRoot });
  const internal = library as any;
  const repo = internal.repo;
  try {
    const personal = library.ensureReady();

    // 1. title-only metadata update must compensate when FTS refresh fails.
    const text = await library.createItemAsync({ spaceId: personal.id, collectionId: null, kind: "markdown", title: "Old Unique Title" });
    await library.writeContentAsync({ id: text.id, content: "body-stable" });
    const realRefreshFts = internal.refreshFts.bind(internal);
    let ftsCalls = 0;
    internal.refreshFts = (item: unknown) => {
      ftsCalls += 1;
      if (ftsCalls === 1) throw new Error("fixture title fts failure");
      return realRefreshFts(item);
    };
    await assert.rejects(() => library.updateItemAsync({ id: text.id, title: "New Unique Title" }), /fixture title fts failure/);
    internal.refreshFts = realRefreshFts;
    assert.equal(library.getItem(text.id)!.title, "Old Unique Title", "title metadata restored after FTS failure");
    assert((await library.searchAsync({ query: "Old Unique Title" })).some((row) => row.id === text.id), "old FTS title restored");
    assert.equal((await library.searchAsync({ query: "New Unique Title" })).some((row) => row.id === text.id), false, "failed title never leaks into FTS");

    // 2. Collection recursive deletion: any DB failure rolls back all rows before files are touched.
    const space = await library.createSpaceAsync({ name: "Project Space", projectId: "p1" });
    const parent = await library.createCollectionAsync({ spaceId: space.id, parentId: null, name: "Parent" });
    const child = await library.createCollectionAsync({ spaceId: space.id, parentId: parent.id, name: "Child" });
    const pItem = await library.createItemAsync({ spaceId: space.id, collectionId: parent.id, kind: "markdown", title: "Parent item" });
    const cItem = await library.createItemAsync({ spaceId: space.id, collectionId: child.id, kind: "markdown", title: "Child item" });
    const pPath = library.absolutePath(pItem);
    const cPath = library.absolutePath(cItem);
    const realDeleteCollection = repo.deleteCollection.bind(repo);
    let collectionDeletes = 0;
    repo.deleteCollection = (id: string) => {
      collectionDeletes += 1;
      if (collectionDeletes === 1) throw new Error("fixture collection DB failure");
      return realDeleteCollection(id);
    };
    await assert.rejects(() => library.deleteCollectionAsync(parent.id), /fixture collection DB failure/);
    repo.deleteCollection = realDeleteCollection;
    assert(library.getCollection(parent.id), "parent collection row survives rolled-back delete");
    assert(library.getCollection(child.id), "child collection row survives rolled-back delete");
    assert(library.getItem(pItem.id) && library.getItem(cItem.id), "item rows survive rolled-back collection delete");
    assert(existsSync(pPath) && existsSync(cPath), "managed files are untouched before durable collection commit");
    await library.deleteCollectionAsync(parent.id);
    assert.equal(library.getCollection(parent.id), null);
    assert.equal(library.getCollection(child.id), null);
    assert.equal(library.getItem(pItem.id), null);
    assert.equal(library.getItem(cItem.id), null);
    assert.equal(existsSync(pPath), false);
    assert.equal(existsSync(cPath), false);

    // 3. Space deletion: failure at the final space-row delete rolls back item/collection deletion too.
    const doomed = await library.createSpaceAsync({ name: "Doomed Space", projectId: "p1" });
    const doomedCollection = await library.createCollectionAsync({ spaceId: doomed.id, parentId: null, name: "Folder" });
    const doomedRootItem = await library.createItemAsync({ spaceId: doomed.id, collectionId: null, kind: "markdown", title: "Root item" });
    const doomedNestedItem = await library.createItemAsync({ spaceId: doomed.id, collectionId: doomedCollection.id, kind: "markdown", title: "Nested item" });
    const rootPath = library.absolutePath(doomedRootItem);
    const nestedPath = library.absolutePath(doomedNestedItem);
    const realDeleteSpace = repo.deleteSpace.bind(repo);
    repo.deleteSpace = () => { throw new Error("fixture space DB failure"); };
    await assert.rejects(() => library.deleteSpaceAsync(doomed.id), /fixture space DB failure/);
    repo.deleteSpace = realDeleteSpace;
    assert(library.getSpace(doomed.id), "space row survives transaction rollback");
    assert(library.getCollection(doomedCollection.id), "collection row survives space rollback");
    assert(library.getItem(doomedRootItem.id) && library.getItem(doomedNestedItem.id), "all item rows survive space rollback");
    assert(existsSync(rootPath) && existsSync(nestedPath), "all files survive space rollback");
    await library.deleteSpaceAsync(doomed.id);
    assert.equal(library.getSpace(doomed.id), null);
    assert.equal(library.getCollection(doomedCollection.id), null);
    assert.equal(library.getItem(doomedRootItem.id), null);
    assert.equal(library.getItem(doomedNestedItem.id), null);
    assert.equal(existsSync(rootPath), false);
    assert.equal(existsSync(nestedPath), false);

    // 4. Item deletion removes its chunk embeddings and search rows in the same transaction.
    const embedded = await library.createItemAsync({ spaceId: personal.id, kind: "markdown", title: "向量级联", content: "墨岩向量关键字" });
    const embeddedPath = library.absolutePath(embedded);
    const chunk = db.connection.prepare("SELECT id,hash FROM library_chunks WHERE item_id=? LIMIT 1")
      .get(embedded.id) as { id: string; hash: string } | undefined;
    if (chunk) {
      db.connection.prepare(`
        INSERT INTO library_chunk_embeddings(chunk_id,model_id,model_version,chunk_hash,dimension,embedding,created_at)
        VALUES (?, 'fixture', '1', ?, 1, ?, 1)
      `).run(chunk.id, chunk.hash, Buffer.alloc(4));
    }
    await library.deleteItemAsync(embedded.id);
    if (chunk) {
      assert.equal(db.connection.prepare("SELECT 1 FROM library_chunk_embeddings WHERE chunk_id=?").get(chunk.id), undefined,
        "item deletion cascades vector rows");
    }
    assert.deepEqual(await library.searchAsync({ query: "墨岩向量关键字" }), [], "item deletion clears the search row");
    assert.equal(existsSync(embeddedPath), false, "item deletion removes the managed file after the durable delete");

    // 5. Without a Rust writer the cleanup queue stays inert: it never touches a live item's file.
    const live = await library.createItemAsync({ spaceId: personal.id, kind: "markdown", title: "保留文件", content: "同 ID 有效资料" });
    const livePath = library.absolutePath(live);
    db.connection.prepare("INSERT INTO library_file_cleanup VALUES (?,?,?,?)")
      .run(libraryRoot, live.spaceId, live.id, live.filename);
    await library.recoverFileDeletes();
    assert.equal((await library.readContentAsync(live.id)).content, "同 ID 有效资料", "stale cleanup cannot delete an occupied path");
    assert.equal(existsSync(livePath), true, "the live item keeps its managed file");
    db.connection.prepare("DELETE FROM library_file_cleanup WHERE item_id=?").run(live.id);

    console.log("library lifecycle transaction: PASS (host SQLite: title FTS compensation, collection/space DB-first delete, vector cascade, occupied path)");
  } finally {
    db.close();
  }
}

/* ---- 受监督 Rust Core：删除回执与库先行文件语义 ---- */
async function verifyNativeDeletion(): Promise<void> {
  assert.ok(runtimeAuditExecutable);
  const fixture = join(root, "native");
  mkdirSync(fixture, { recursive: true });
  const libraryRoot = join(fixture, "library");
  const databasePath = join(fixture, "app.db");
  const openDatabase = () => AppDatabase.open(databasePath, {
    runtimeAuditExecutable, runtimeAuditSupervised: true,
  });
  let database = await openDatabase();
  try {
    let service = new LibraryService(database, { libraryRoot });
    const reader = () => database.runtimeAuditReader!;
    assert.equal(await reader().writeProject("fixture-create-project", {
      kind: "create",
      project: { id: "p1", name: "项目", createdAt: 1, updatedAt: 1, resourceBudgetChars: 128_000 },
      policiesJson: JSON.stringify(emptyProjectPolicies()),
      resources: [],
    }), "changed");
    const projectSpace = await service.createSpaceAsync({ name: "项目资料", projectId: "p1" });
    await database.writeTaskRecord({ id: "task", title: "任务", updatedAt: 1, projectId: "p1" });
    const note = await service.createItemAsync({ spaceId: projectSpace.id, kind: "markdown", title: "待删除资料", content: "首版" });
    await service.writeContentAsync({ id: note.id, content: "墨岩索引关键字" });
    await service.attachToTaskAsync({ itemId: note.id, taskId: "task" });
    const path = service.absolutePath(note);
    const versionsDir = path + ".versions";
    mkdirSync(versionsDir);
    writeFileSync(join(versionsDir, "old.md"), "历史文件");

    // Core 侧删除被拒绝：库行、版本、文件、搜索都保持原样。
    const deleteLibrary = reader().deleteLibrary.bind(reader());
    reader().deleteLibrary = async () => {
      throw new RuntimeAuditOperationFailedError("fixture-delete-rejected", "deleteLibrary", "fixture library deletion rejected");
    };
    await assert.rejects(service.deleteItemAsync(note.id), /资料删除失败/);
    reader().deleteLibrary = deleteLibrary;
    assert.equal((await service.readItemAsync(note.id))?.title, "待删除资料");
    assert.equal(await service.readVersionBody(note.id, 1), "首版");
    assert.equal(existsSync(path), true, "failed Rust transaction keeps the file");
    assert((await service.searchAsync({ query: "墨岩索引关键字" })).some(row => row.id === note.id));

    const deleteWithReply = reader().deleteLibrary.bind(reader());
    const queryReceipt = reader().queryOperation.bind(reader());
    const pending = await service.createItemAsync({ spaceId: projectSpace.id, kind: "markdown", title: "结果尚未确认" });
    const pendingPath = service.absolutePath(pending);
    let deleteAttempts = 0;
    let receiptQueries = 0;
    let hostDeletes = 0;
    const hostDelete = (service as any).deleteItem.bind(service);
    (service as any).deleteItem = () => { hostDeletes += 1; throw new Error("unknown delete must not fall back to Host"); };
    reader().deleteLibrary = async () => {
      deleteAttempts += 1;
      throw new RuntimeAuditUnknownOperationError("fixture-unconfirmed-delete", "deleteLibrary");
    };
    reader().queryOperation = async requestId => {
      receiptQueries += 1;
      return { requestId, state: "running" };
    };
    await assert.rejects(service.deleteItemAsync(pending.id), error =>
      error instanceof Error && "code" in error && error.code === "RUNTIME_OPERATION_UNKNOWN"
        && "requestId" in error && error.requestId === "fixture-unconfirmed-delete"
        && /结果尚未确认/.test(error.message));
    assert.equal(deleteAttempts, 1, "an unknown deletion must never be replayed");
    assert.equal(receiptQueries, 1, "unknown outcome is checked against its operation receipt");
    assert.equal(hostDeletes, 0, "unknown outcome must never become a second Node writer");
    assert(await service.readItemAsync(pending.id));
    assert(existsSync(pendingPath), "an unconfirmed operation is not reported as a completed deletion");
    reader().deleteLibrary = deleteWithReply;
    reader().queryOperation = queryReceipt;
    (service as any).deleteItem = hostDelete;
    await service.deleteItemAsync(pending.id);

    let committedReply: RuntimeLibraryDeleteReply | undefined;
    reader().deleteLibrary = async (...args) => {
      committedReply = await deleteWithReply(...args);
      assert.equal(committedReply?.status, "deleted");
      throw new RuntimeAuditUnknownOperationError("fixture-committed-delete", "deleteLibrary");
    };
    reader().queryOperation = async requestId => {
      assert.equal(requestId, "fixture-committed-delete");
      return { requestId, state: "committed", result: committedReply };
    };
    await service.deleteItemAsync(note.id);
    reader().deleteLibrary = deleteWithReply;
    reader().queryOperation = queryReceipt;
    assert.equal(await service.readItemAsync(note.id), null);
    await assert.rejects(service.readVersions(note.id), /笔记已不可用/);
    assert.deepEqual((await service.readSnapshot({ itemId: note.id })).items, []);
    assert.deepEqual((await service.readTaskReferences("task")).items, []);
    assert.deepEqual(await service.searchAsync({ query: "墨岩索引关键字" }), []);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(versionsDir), false);

    const folder = await service.createCollectionAsync({ spaceId: projectSpace.id, name: "目录" });
    const child = await service.createCollectionAsync({ spaceId: projectSpace.id, name: "子目录", parentId: folder.id });
    const descendant = await service.createItemAsync({ spaceId: projectSpace.id, collectionId: child.id, kind: "markdown", title: "已回收条目" });
    await service.trashNotes({ type: "project", projectId: "p1" }, [descendant.id]);
    const rejectCollectionDelete = reader().deleteLibrary.bind(reader());
    reader().deleteLibrary = async () => {
      throw new RuntimeAuditOperationFailedError("fixture-collection-rejected", "deleteLibrary", "fixture library deletion rejected");
    };
    await assert.rejects(service.deleteCollectionAsync(folder.id), /资料删除失败/);
    reader().deleteLibrary = rejectCollectionDelete;
    const remains = await service.readSnapshot({ spaceId: projectSpace.id });
    assert(remains.collections.some(row => row.id === child.id), "failed tree delete keeps descendant collections");
    assert.equal(existsSync(service.absolutePath(descendant)), true, "failed tree delete keeps descendant files");
    await service.deleteCollectionAsync(folder.id);
    assert.deepEqual((await service.readSnapshot({ spaceId: projectSpace.id })).collections, []);
    assert.deepEqual(await service.readTrashedNotes({ type: "project", projectId: "p1" }), []);
    assert.equal(existsSync(service.absolutePath(descendant)), false);
    assert((await service.readSnapshot({ owner: { type: "project", projectId: "p1" } })).spaces.some(row => row.id === projectSpace.id));

    const standalone = await service.createSpaceAsync({ name: "待删除独立资料" });
    const asset = await service.createItemAsync({ spaceId: standalone.id, kind: "markdown", title: "独立空间条目" });
    const outside = join(fixture, "outside-library");
    mkdirSync(outside);
    const sentinel = join(outside, "keep.txt");
    writeFileSync(sentinel, "keep");
    symlinkSync(outside, join(libraryRoot, standalone.id, "linked-directory"), process.platform === "win32" ? "junction" : "dir");
    await service.deleteSpaceAsync(standalone.id);
    assert.equal((await service.readSnapshot({ owner: { type: "personal" } })).spaces.some(row => row.id === standalone.id), false);
    assert.equal(existsSync(service.absolutePath(asset)), false);
    assert.equal(existsSync(sentinel), true, "space cleanup never follows a link outside the managed directory");
    const projectAsset = await service.createItemAsync({ spaceId: projectSpace.id, kind: "markdown", title: "项目资料待清理" });
    assert.equal(await reader().writeProject("fixture-archive-project", {
      kind: "archive", id: "p1", archived: true, updatedAt: Date.now(),
    }), "changed");
    await assert.rejects(service.deleteItemAsync(projectAsset.id), /归档/);
    await assert.rejects(service.deleteSpaceAsync(projectSpace.id), /归档/);
    assert.equal(existsSync(service.absolutePath(projectAsset)), true);

    const personal = await service.ensureOwnedSpaceAsync({ type: "personal" });
    const retry = await service.createItemAsync({ spaceId: personal.id, kind: "markdown", title: "待重试清理" });
    const retryPath = service.absolutePath(retry);
    rmSync(retryPath);
    mkdirSync(retryPath);
    await service.deleteItemAsync(retry.id);
    assert.equal(await service.readItemAsync(retry.id), null, "metadata deletion commits independently of file cleanup");
    assert.equal(existsSync(retryPath), true, "an undeletable managed file is queued instead of blocking the commit");
    rmdirSync(retryPath);
    writeFileSync(retryPath, "尚未删除的旧文件");
    const retained = await service.createItemAsync({ spaceId: personal.id, kind: "markdown", title: "保留文件", content: "同 ID 有效资料" });

    await database.runtimeAuditReader?.close();
    database.close();
    database = await openDatabase();
    service = new LibraryService(database, { libraryRoot });
    await service.recoverFileDeletes();
    await service.recoverFileDeletes();
    assert.equal(existsSync(retryPath), false, "restart finishes a previously unsuccessful cleanup");
    assert.equal((await service.readContentAsync(retained.id)).content, "同 ID 有效资料", "stale cleanup cannot delete an occupied path");
    console.log("PASS Rust library deletion: committed/unknown receipts without replay, DB-first files, scope, tree, history, references, search, restart retry");
  } finally {
    await database.runtimeAuditReader?.close();
    database.close();
  }
}

async function main(): Promise<void> {
  try {
    await verifyHostLifecycleTransactions();
    if (useNative) await verifyNativeDeletion();
  } finally {
    if (useNative) await shutdownCoreWorker(join(root, "native"), join(root, "native", "app.db")).catch(() => undefined);
    try { rmSync(root, { recursive: true, force: true }); } catch { /* 受监督 Core 可能仍持有沙箱目录 */ }
  }
}

void main();
