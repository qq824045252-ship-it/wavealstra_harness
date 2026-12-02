import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase, CURRENT_DATABASE_SCHEMA_VERSION } from "../src/main/db/AppDatabase";
import { WorkspaceNotesService } from "../src/main/workspace/WorkspaceNotesService";
import { WORKSPACE_NOTE_MAX_CHARS } from "../src/shared/workspace-notes";
import { appendWorkspaceNotes } from "../src/main/capabilities/subagent/context";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";
import { shutdownCoreWorker } from "../src/main/platform/core-client";

void (async () => {

const root = mkdtempSync(join(tmpdir(), "workspace-notes-"));
const useNative = process.argv.includes("--native");
const runtimeAuditExecutable = useNative ? locateRuntimeAudit(process.cwd()) : undefined;
if (useNative) assert(runtimeAuditExecutable && existsSync(runtimeAuditExecutable));
const openDatabase = () => runtimeAuditExecutable
  ? AppDatabase.open(join(root, "app.db"), { runtimeAuditExecutable, runtimeAuditSupervised: true })
  : Promise.resolve(new AppDatabase(join(root, "app.db")));
let db = await openDatabase();
try {
  await db.writeWorkspaceUpsert({ id: "parent", name: "Parent" });
  await db.writeWorkspaceUpsert({ id: "child", name: "Child", parentId: "parent" });
  await db.writeWorkspaceUpsert({ id: "sibling", name: "Sibling", parentId: "parent" });
  await db.writeTaskRecord({ id: "task", title: "Task", spaceId: "child", updatedAt: 1 });
  let notes = new WorkspaceNotesService(db);
  assert.equal((await notes.read("child")).revision, 0);
  await notes.save({ workspaceId: "parent", content: "# Parent\n- [ ] checklist", expectedRevision: 0 });
  const saved = await notes.save({ workspaceId: "child", content: "# Child\n**manual context**", expectedRevision: 0 });
  await notes.save({ workspaceId: "sibling", content: "sibling-private", expectedRevision: 0 });
  await assert.rejects(notes.save({ workspaceId: "child", content: "stale", expectedRevision: 0 }), /其他窗口/);
  await assert.rejects(notes.save({ workspaceId: "child", content: "x".repeat(WORKSPACE_NOTE_MAX_CHARS + 1), expectedRevision: saved.revision }), /最多/);
  await assert.rejects(notes.read("missing"), /不存在/);
  assert.deepEqual((await notes.sources("task")).map(s => s.id), ["workspace-note:child", "workspace-note:parent"]);
  assert.equal((await notes.sources("unknown")).length, 0);
  const prompt = appendWorkspaceNotes("Do task", await notes.forSubagent("task"));
  assert(prompt.startsWith("Do task"));
  assert(prompt.includes("manual context") && prompt.includes("checklist"));
  assert(!prompt.includes("sibling-private"));
  const evidence = (await notes.sources("task"))[0];
  await notes.save({ workspaceId: "child", content: "", expectedRevision: saved.revision });
  await assert.rejects(async () => evidence.validate(), /已清空/);
  assert(!(await notes.forSubagent("task")).includes("manual context"), "resumed delegation gets fresh notes");
  await notes.save({ workspaceId: "child", content: "中".repeat(WORKSPACE_NOTE_MAX_CHARS), expectedRevision: saved.revision + 1 });
  assert(Buffer.byteLength(await notes.forSubagent("task"), "utf8") <= 12_000);
  assert((await notes.forSubagent("task")).includes("截断"));
  await db.writeSpaceArchive("parent", true);
  assert.equal((await notes.sources("task")).length, 0, "archived ancestor excludes descendants");
  await assert.rejects(notes.save({ workspaceId: "child", content: "no", expectedRevision: saved.revision + 2 }), /归档/);
  await db.writeSpaceArchive("parent", false);
  const concurrent = await Promise.allSettled([
    notes.save({ workspaceId: "child", content: "甲😀", expectedRevision: saved.revision + 2 }),
    notes.save({ workspaceId: "child", content: "乙😀", expectedRevision: saved.revision + 2 }),
  ]);
  assert.equal(concurrent.filter(result => result.status === "fulfilled").length, 1);
  assert.equal((await notes.read("child")).revision, saved.revision + 3);
  await db.runtimeAuditReader?.close();
  db.close();
  db = await openDatabase();
  notes = new WorkspaceNotesService(db);
  if (useNative) assert.ok(db.coreIdentity, "the reopened database is still Core-owned");
  else assert.equal(db.schemaVersion, CURRENT_DATABASE_SCHEMA_VERSION);
  assert.equal((await notes.read("parent")).content, "# Parent\n- [ ] checklist", "persists after reopen without schema discard");
  await db.writeWorkspaceDelete("sibling");
  await assert.rejects(notes.read("sibling"), /不存在/);
  await db.writeTaskRecord({ id: "task", title: "Task", spaceId: "parent", updatedAt: 2 });
  assert.deepEqual((await notes.sources("task")).map(s => s.id), ["workspace-note:parent"], "rebind does not retain old space");
  console.log("PASS workspace notes: persistence, conflict, isolation, inheritance, archive, deletion, subagent freshness and budget");
} finally {
  await db.runtimeAuditReader?.close();
  db.close();
  if (useNative) await shutdownCoreWorker(root, join(root, "app.db"));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* supervised Core may still hold the directory */ }
}
})();
