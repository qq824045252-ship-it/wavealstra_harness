import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { GadgetRepository } from "../src/main/gadget/GadgetRepository";
import { GadgetStorage } from "../src/main/gadget/GadgetStorage";
import { GadgetRegistry } from "../src/main/gadget/GadgetRegistry";
import { GadgetRuntime } from "../src/main/gadget/GadgetRuntime";
import { GadgetService } from "../src/main/gadget/GadgetService";
import type { GadgetChangedEvent } from "../src/shared/gadget-ipc";

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "gadget-save-copies-"));
  const db = new AppDatabase(":memory:");
  const storage = new GadgetStorage(join(root, "storage"));
  const repository = new GadgetRepository(db.connection);
  const registry = new GadgetRegistry();
  const runtime = new GadgetRuntime(storage, registry);
  const events: GadgetChangedEvent[] = [];
  const service = new GadgetService({ repository, storage, registry, runtime,
    workspaceExists: id => ["ws", "other", "archived"].includes(id),
    workspaceEffectiveArchived: id => id === "archived",
    taskExists: id => ["a", "b", "c"].includes(id),
    taskWorkspaceId: id => id === "c" ? "other" : "ws",
    workspaceAncestors: () => [],
    resolveTaskDirectory: id => join(root, id), onChanged: e => events.push(e),
  });
  try {
    for (const id of ["a", "b", "c"]) mkdirSync(join(root, id));
    const original = (await service.createAsync({ name: "Independent", scope: { type: "task", taskId: "a" },
      description: "keep description", defaultConfig: { nested: { value: 1 } }, metadata: { value: "keep" },
      entry: "pages/index.html", files: [
        { path: "pages/index.html", content: '<h1>original</h1><script>const apiKey="keep-exact-source"</script>' },
        { path: "assets/blob.bin", encoding: "base64", content: Buffer.from([0, 255, 10]).toString("base64") },
      ] }));
    const originalSnapshot = (await service.readSourceAsync(original.id));
    writeFileSync(join(storage.paths(original.id).dataPath, "private.json"), "private");
    // Workspace destinations deliberately have no disk path dependency.
    const ws = (await service.copyScopeAsync(original.id, { type: "workspace", workspaceId: "ws" }));
    const global = (await service.copyScopeAsync(ws.id, { type: "global" }));
    assert.equal(new Set([original.id, ws.id, global.id]).size, 3);
    assert.equal(new Set([original.sourcePath, ws.sourcePath, global.sourcePath]).size, 3);
    for (const copy of [ws, global]) {
      assert.deepEqual((await service.readSourceAsync(copy.id)), originalSnapshot);
      assert.equal(copy.createdByTaskId, "a");
      assert.equal(copy.description, original.description);
      assert.deepEqual(copy.metadata, original.metadata);
      assert.equal(existsSync(join(storage.paths(copy.id).dataPath, "private.json")), false);
      assert.equal((await service.read(copy.id))?.runtime.status, "stopped");
      assert(events.some(e => e.type === "created" && e.gadgetId === copy.id));
    }
    const taskB = (await service.copyScopeAsync(global.id, { type: "task", taskId: "b" }));
    assert.equal(taskB.createdByTaskId, "a", "copy retains origin provenance, not ownership");
    assert.equal((await service.readForTask(taskB.id, "b")).id, taskB.id);
    await assert.rejects(service.readForTask(taskB.id, "a"), /其它任务/);
    (await service.updateAsync({ gadgetId: taskB.id, defaultConfig: { nested: { value: 2 } } }));
    assert.deepEqual((await service.readSourceAsync(original.id)).manifest.defaultConfig, { nested: { value: 1 } });
    assert.deepEqual((await service.readSourceAsync(global.id)).manifest.defaultConfig, { nested: { value: 1 } });
    assert.deepEqual((await service.readSourceAsync(taskB.id)).manifest.defaultConfig, { nested: { value: 2 } });
    assert.deepEqual((await service.read(original.id))?.scope, { type: "task", taskId: "a" });
    assert((await service.readList({ scope: { type: "task", taskId: "b" }, includeInherited: true })).some(x => x.id === ws.id));
    await assert.rejects(service.readForTask(original.id, "b"), /其它任务/);
    await assert.rejects(service.readForTask(ws.id, "c"), /可见作用域/);
    await assert.rejects(service.copyScopeAsync(original.id, { type: "task", taskId: "b" }), /其它任务/);
    await assert.rejects(service.copyScopeAsync(ws.id, { type: "task", taskId: "c" }), /可见作用域/);
    await assert.rejects(service.copyScopeAsync(original.id, { type: "workspace", workspaceId: "archived" }), /归档/);
    await assert.rejects(service.copyScopeAsync(original.id, { type: "workspace", workspaceId: "missing" }), /不存在/);
    await assert.rejects(service.copyScopeAsync("missing", { type: "global" }), /不存在/);
    // Editing any one copy must not modify the other two.
    (await service.updateSourceAsync({ gadgetId: ws.id, expectedRevision: originalSnapshot.revision, files: [{ path: "pages/index.html", content: "workspace edited" }] }));
    assert.deepEqual((await service.readSourceAsync(original.id)), originalSnapshot);
    assert.deepEqual((await service.readSourceAsync(global.id)), originalSnapshot);
    const exported = (await service.saveToTaskDirectoryAsync({ gadgetId: ws.id, taskId: "b" }));
    assert.equal(readFileSync(exported.entryPath, "utf8"), "workspace edited");
    await assert.rejects(service.saveToTaskDirectoryAsync({ gadgetId: ws.id, taskId: "c" }), /可见作用域/);
    assert.equal(existsSync(join(root, "c", "gadgets")), false);
    // Failed insert cleans up only the new directory and emits no successful event; retry succeeds.
    const before = readdirSync(join(root, "storage")).sort();
    const eventCount = events.length;
    const create = repository.create.bind(repository);
    repository.create = () => { throw new Error("injected insert failure"); };
    await assert.rejects(service.copyScopeAsync(original.id, { type: "global" }), /injected insert failure/);
    repository.create = create;
    assert.deepEqual(readdirSync(join(root, "storage")).sort(), before);
    assert.equal(events.length, eventCount);
    const writeSourceFile = storage.writeSourceFile.bind(storage);
    storage.writeSourceFile = () => { throw new Error("injected storage failure"); };
    await assert.rejects(service.copyScopeAsync(original.id, { type: "global" }), /injected storage failure/);
    storage.writeSourceFile = writeSourceFile;
    assert.deepEqual(readdirSync(join(root, "storage")).sort(), before);
    assert.equal(events.length, eventCount);
    assert.deepEqual((await service.readSourceAsync(original.id)), originalSnapshot);
    const retry = (await service.copyScopeAsync(original.id, { type: "global" }));
    const repeated = await Promise.all(Array.from({ length: 4 }, () => Promise.resolve().then(async () => (await service.copyScopeAsync(original.id, { type: "global" })))));
    assert.equal(new Set(repeated.map(x => x.id)).size, 4);
    // Missing source fails before creating a partial copy and is retryable after restoration.
    const entry = join(original.sourcePath, "pages/index.html");
    const entryBytes = readFileSync(entry);
    rmSync(entry);
    const beforeBadSource = readdirSync(join(root, "storage")).sort();
    await assert.rejects(service.copyScopeAsync(original.id, { type: "global" }), /入口/);
    assert.deepEqual(readdirSync(join(root, "storage")).sort(), beforeBadSource);
    const binaryPath = join(original.sourcePath, "assets/blob.bin");
    const binaryBytes = readFileSync(binaryPath);
    rmSync(binaryPath);
    await assert.rejects(service.copyScopeAsync(original.id, { type: "global" }), /空源码/);
    assert.deepEqual(readdirSync(join(root, "storage")).sort(), beforeBadSource);
    writeFileSync(binaryPath, binaryBytes);
    writeFileSync(entry, entryBytes);
    await service.delete(global.id);
    assert.deepEqual((await service.readSourceAsync(original.id)), originalSnapshot);
    assert.equal((await service.readSourceAsync(ws.id)).files.find(f => f.path === "pages/index.html")?.content, "workspace edited");
    await service.deleteByTask("a");
    assert((await service.read(taskB.id)), "deleting origin task scope must not delete target task copy");
    assert.equal(readFileSync(exported.entryPath, "utf8"), "workspace edited");
    assert((await service.read(ws.id)));
    assert.deepEqual((await service.readSourceAsync(retry.id)), originalSnapshot);
    await service.delete(ws.id);
    assert.deepEqual((await service.readSourceAsync(retry.id)), originalSnapshot);
    assert.equal(readFileSync(exported.entryPath, "utf8"), "workspace edited");
    // The explicitly named move still moves the same ID.
    const moved = (await service.moveScopeAsync(retry.id, { type: "workspace", workspaceId: "other" }));
    assert.equal(moved.id, retry.id);
    assert.deepEqual(moved.scope, { type: "workspace", workspaceId: "other" });
    console.log("PASS gadget-save-copies: independent IDs/files, scope visibility, edits, deletes, failures/retries, concurrent copies and export");
  } finally {
    await service.disposeAll();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
