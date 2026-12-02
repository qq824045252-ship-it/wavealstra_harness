import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { AppDatabase, CURRENT_DATABASE_SCHEMA_VERSION } from "../src/main/db/AppDatabase";
import { MemoryService } from "../src/main/memory/MemoryService";
import { ProjectRepository } from "../src/main/project/ProjectRepository";
import { ProjectService } from "../src/main/project/ProjectService";
import { ProjectContextResolver } from "../src/main/project/ProjectContextResolver";
import { deleteProjectWithLifecycle } from "../src/main/project/ProjectDeletion";
import { LibraryService } from "../src/main/library/LibraryService";
import { assemblePrompt } from "../src/main/agent/PromptAssembly";
import { emptyModePolicy, type ModeProfileDto } from "../src/shared/mode-profile";
import { assemblyInputsChanged } from "../src/main/agent/SessionRegistry";
import { filterSkillsForMode } from "../src/main/agent/SkillPolicy";
import { RuntimeContextSnapshotRepository } from "../src/main/agent/RuntimeContextSnapshotRepository";
import {
  resolveMcpCapability,
  resolveRuntimePolicy,
  resolveSelectionCapability,
  resolveSkillCapability,
} from "../src/shared/runtime-policy";
import {
  getProjectMcpPolicyState,
  getProjectSelectionPolicyState,
  getProjectSkillPolicyState,
  mergeProjectCapabilityOptions,
  setProjectMcpPolicyState,
  setProjectSelectionPolicyState,
  setProjectSkillPolicyState,
} from "../src/shared/project-policy-editor";
import { resolveProjectTaskDefaults } from "../src/shared/project-task-defaults";
import { diffRuntimeAuditSnapshots, sanitizeRuntimeAuditSnapshot } from "../src/shared/runtime-audit-inspector";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";
import { shutdownCoreWorker } from "../src/main/platform/core-client";
import { readSoulProfile, writeSoulProfile } from "../src/main/agent/SoulProfileData";
import type { RuntimeContextSnapshotDto } from "../src/shared/agent-ipc";

const nativeFlag = process.argv.indexOf("--native");
const useNative = nativeFlag >= 0;
const runtimeAuditExecutable = useNative
  ? locateRuntimeAudit(process.argv[nativeFlag + 1] ?? process.cwd())
  : undefined;
if (useNative) assert(runtimeAuditExecutable && existsSync(runtimeAuditExecutable), "Rust worker executable is required");
const root = mkdtempSync(join(tmpdir(), "mybuddy-project-domain-"));
const appPath = join(root, "app.db");
const openDatabase = (path: string) => runtimeAuditExecutable
  ? AppDatabase.open(path, { runtimeAuditExecutable, runtimeAuditSupervised: true })
  : Promise.resolve(new AppDatabase(path));

const db = await openDatabase(appPath);
// Core sessions own the database: `db.connection` throws, so every domain read/write below
// goes through the async AppDatabase / ProjectService / ProjectRepository APIs.
const memory = new MemoryService(db, { semantic: false });
const repository = new ProjectRepository(db.fixtureConnection, db.runtimeAuditReader);
const service = new ProjectService(repository, memory);
const resolver = new ProjectContextResolver(db, repository, memory);
const library = new LibraryService(db, { libraryRoot: join(root, "library") });
const auditRepository = new RuntimeContextSnapshotRepository(db.fixtureConnection, db.runtimeAuditReader);
const cronStub = {
  withPlanMaintenance: <T>(maintain: () => T | Promise<T>): Promise<T> => Promise.resolve(maintain()),
  removeProjectData: (_projectId: string): string[] => [],
  publishRemovedProjectJobs: (_ids: string[]): void => {},
};

async function deleteProject(id: string): Promise<void> {
  // Production deletes Projects through the lifecycle helper (Rust DeleteProject in Core
  // mode, host transaction otherwise); ProjectService itself has no async delete twin.
  await deleteProjectWithLifecycle(id, {
    db,
    projects: service,
    library,
    cron: cronStub,
    cancelCadence: (_id: string) => {},
  });
}

async function readResource(projectId: string, resourceId: string) {
  return (await service.readDetails(projectId))?.resources.find((resource) => resource.id === resourceId);
}

/** Resolve a Task's Project context without the host-only resolver.resolveTask(). */
async function resolvedTask(taskId: string) {
  const task = await db.readTask(taskId);
  return task?.projectId ? resolver.readResolvedProject(task.projectId) : null;
}

type AuditInput = Parameters<RuntimeContextSnapshotRepository["record"]>[0];

async function recordAudit(
  snapshots: RuntimeContextSnapshotRepository,
  input: AuditInput,
): Promise<RuntimeContextSnapshotDto> {
  if (!useNative) return snapshots.record(input);
  snapshots.capture({ ...input, executionId: `exec-${randomUUID()}` });
  await snapshots.flush(input.taskId);
  const saved = (await snapshots.readList(input.taskId, 200)).find((row) => row.userMessageId === input.userMessageId);
  assert.ok(saved, `Rust Core must persist audit snapshot ${input.userMessageId}`);
  return saved;
}

async function captureAudit(snapshots: RuntimeContextSnapshotRepository, input: AuditInput, executionId: string): Promise<void> {
  if (!useNative) {
    snapshots.record(input);
    return;
  }
  snapshots.capture({ ...input, executionId });
}

{
  const expert = setProjectSelectionPolicyState(
    { allow: ["reviewer"], deny: [], recommended: ["reviewer"] },
    "reviewer",
    "deny",
  );
  assert.deepEqual(expert, { allow: [], deny: ["reviewer"], recommended: [] });
  assert.equal(getProjectSelectionPolicyState(expert, "reviewer"), "deny");

  const skill = setProjectSkillPolicyState(
    { allow: ["git"], prefer: ["git"], demote: [], hide: [] },
    "git",
    "hide",
  );
  assert.deepEqual(skill, { allow: [], prefer: [], demote: [], hide: ["git"] });
  assert.equal(getProjectSkillPolicyState(skill, "git"), "hide");

  const mcp = setProjectMcpPolicyState(
    { mode: "soft", allow: ["github"], deny: [] },
    "github",
    "deny",
  );
  assert.deepEqual(mcp, { mode: "soft", allow: [], deny: ["github"] });
  assert.equal(getProjectMcpPolicyState(mcp, "github"), "deny");

  const options = mergeProjectCapabilityOptions([{ id: "known", name: "Known" }], ["known", "missing"]);
  assert.deepEqual(options.map((option) => option.id), ["known", "missing"]);

  const defaults = resolveProjectTaskDefaults({
    tasks: [
      { projectId: "p", spaceId: "old", welcomeMode: "working", modePresetId: "old-tag", updatedAt: 1 },
      { projectId: "p", spaceId: "recent", welcomeMode: "general", modePresetId: "ui", updatedAt: 2 },
      { projectId: "other", spaceId: "wrong", updatedAt: 3 },
    ],
    projectId: "p",
  });
  assert.deepEqual(defaults, {
    spaceId: "recent",
    welcomeMode: "general",
    modePresetId: "ui",
    source: "recent-task",
  });
}

async function checkEditorWrites(): Promise<void> {
  const native = db.runtimeAuditReader;
  if (native) {
    assert.equal(await native.supportsProjectWrites(), true);
    assert.equal(await native.projectMetadata({ kind: "details", projectId: "unknown-editor-fixture" }), null);
  }
  const project = await service.createAsync({ name: "Concurrent project edits", description: "original" });
  const space = await db.writeWorkspaceUpsert({ id: `sp-${randomUUID()}`, name: "Project source folder", path: root });
  await Promise.all([
    service.updateAsync({ id: project.id, description: "updated description", defaultSpaceId: space.id,
      policies: { mcp: { mode: "soft", allow: ["search"], deny: [] } } }),
    service.updateAsync({ id: project.id, goal: "updated goal",
      policies: { expert: { allow: [], deny: [], recommended: ["review"] } } }),
  ]);
  const saved = (await service.readDetails(project.id))!;
  assert.deepEqual([saved.description, saved.goal, saved.defaultSpaceId], ["updated description", "updated goal", space.id]);
  assert.deepEqual(saved.policies.mcp, { mode: "soft", allow: ["search"], deny: [] });
  assert.deepEqual(saved.policies.expert.recommended, ["review"]);

  const folders = await Promise.all(["Reference", "Reports"].map(title =>
    service.createResourceAsync({ projectId: project.id, kind: "folder", title, value: "" })));
  assert.deepEqual((await service.readDetails(project.id))?.resources.map(resource => resource.sortOrder), [0, 1]);
  const resource = await service.createResourceAsync({ projectId: project.id, kind: "text", title: "Draft", value: "Input", parentId: folders[0].id });
  await Promise.all([
    service.updateResourceAsync({ id: resource.id, title: "Reference draft", enabled: false }),
    service.updateResourceAsync({ id: resource.id, value: "Revised input", sortOrder: 8 }),
  ]);
  const edited = await readResource(project.id, resource.id);
  assert.deepEqual([edited?.title, edited?.value, edited?.sortOrder, edited?.enabled, edited?.parentId],
    ["Reference draft", "Revised input", 8, false, folders[0].id]);
  // Concurrent creates legitimately interleave, so only the persisted ordering contract is fixed:
  // the two folders take the first two slots in either order and the edited Resource moves last.
  const editorResources = (await service.readDetails(project.id))!.resources;
  assert.deepEqual(editorResources.map(item => item.sortOrder), [0, 1, 8]);
  assert.deepEqual(editorResources.slice(0, 2).map(item => item.title).sort(), ["Reference", "Reports"]);
  assert.equal(editorResources[2]?.title, "Reference draft");

  const copies = await Promise.all([service.duplicateAsync({ sourceId: project.id }), service.duplicateAsync({ sourceId: project.id })]);
  assert.deepEqual(copies.map(copy => copy.name).sort(), ["Concurrent project edits 副本", "Concurrent project edits 副本 2"]);
  for (const copy of copies) {
    const copyFolder = copy.resources.find(item => item.title === "Reference")!;
    assert.notEqual(copyFolder.id, folders[0].id);
    assert.equal(copy.resources.find(item => item.title === "Reference draft")?.parentId, copyFolder.id);
    assert.deepEqual(copy.policies, saved.policies);
  }

  const moves = await Promise.allSettled([
    service.updateResourceAsync({ id: folders[0].id, parentId: folders[1].id }),
    service.updateResourceAsync({ id: folders[1].id, parentId: folders[0].id }),
  ]);
  assert.equal(moves.filter(move => move.status === "fulfilled").length, 1);
  assert.match(String(moves.find(move => move.status === "rejected")?.reason), /自己的子目录/);

  // The domain owns the write transaction: a failed Project write must roll back the whole patch.
  const beforeFailedWrite = (await service.readDetails(project.id))!;
  if (native) {
    // Core has no fault-injection hook, so the failure is raised at the write boundary instead of
    // inside a SQLite trigger; the visible state must still be the pre-write snapshot.
    const write = native.writeProject.bind(native);
    native.writeProject = async () => { throw new Error("fixture policy failure"); };
    try {
      await assert.rejects(service.updateAsync({ id: project.id, description: "must roll back", policies: { skill: { allow: ["fixture"], prefer: [], demote: [], hide: [] } } }),
        /fixture policy failure/);
    } finally {
      native.writeProject = write;
    }
  } else {
    db.connection.exec(`CREATE TRIGGER fixture_reject_project_policy BEFORE UPDATE ON project_skill_policy
      WHEN new.project_id='${project.id}' BEGIN SELECT RAISE(ABORT,'fixture policy failure'); END;`);
    try {
      await assert.rejects(service.updateAsync({ id: project.id, description: "must roll back", policies: { skill: { allow: ["fixture"], prefer: [], demote: [], hide: [] } } }),
        /fixture policy failure|项目数据写入失败/);
    } finally {
      db.connection.exec("DROP TRIGGER fixture_reject_project_policy");
    }
  }
  const afterFailedWrite = (await service.readDetails(project.id))!;
  assert.deepEqual(
    [afterFailedWrite.description, afterFailedWrite.policies, afterFailedWrite.updatedAt, afterFailedWrite.goal],
    [beforeFailedWrite.description, beforeFailedWrite.policies, beforeFailedWrite.updatedAt, beforeFailedWrite.goal],
    "A rejected Project write must not leave a partial update behind",
  );
  assert.equal((await service.readDetails(project.id))?.description, "updated description");
  assert.deepEqual((await service.readDetails(project.id))?.policies, saved.policies);

  if (native) {
    const write = native.writeProject.bind(native);
    native.writeProject = async (...args) => {
      assert.equal(await write(...args), "changed");
      throw new Error("discard reply after commit");
    };
    try {
      const recovered = await service.updateAsync({ id: project.id, currentStage: "Recovered from disk" });
      assert.equal(recovered.currentStage, "Recovered from disk");
      assert.equal((await service.readDetails(project.id))?.currentStage, "Recovered from disk");
    } finally {
      native.writeProject = write;
    }

    const alternate = await db.writeWorkspaceUpsert({ id: `sp-${randomUUID()}`, name: "Archived just before commit", path: root });
    native.writeProject = async (...args) => {
      await db.writeSpaceArchive(alternate.id, true);
      return write(...args);
    };
    try {
      await assert.rejects(service.updateAsync({ id: project.id, defaultSpaceId: alternate.id, name: "Invalid folder rename" }), /项目文件夹已移动、归档/);
      assert.equal((await service.readDetails(project.id))?.defaultSpaceId, space.id);
      assert.equal((await service.readDetails(project.id))?.name, project.name);
    } finally {
      native.writeProject = write;
    }
  }

  assert.equal((await service.archiveAsync(project.id, true)).archived, true);
  await assert.rejects(service.deleteResourceAsync(resource.id), /归档/);
  assert.equal((await readResource(project.id, resource.id))?.title, "Reference draft");
  assert.equal((await service.archiveAsync(project.id, false)).archived, false);
  await service.deleteResourceAsync(folders[0].id);
  assert.equal(await readResource(project.id, resource.id), undefined);
  assert.deepEqual((await service.updateAsync({ id: project.id, defaultSpaceId: null })).defaultSpaceId, undefined);
}

async function checkDiscussionPosts(): Promise<void> {
  const discussion = await service.createAsync({ name: "Discussion fixture" });
  const unrelated = await service.createAsync({ name: "Separate discussion fixture" });
  // Project activity is a domain clock: adding a post must not touch it.
  const activityBefore = (await service.readDetails(discussion.id))!.updatedAt;
  if (!useNative) {
    const connection = db.connection;
    connection.prepare("UPDATE projects SET updated_at = 123 WHERE id = ?").run(discussion.id);
  }
  const saved = await service.createPost({ projectId: discussion.id, body: "  实测记录 📝\n下一步  " });
  await service.createPost({ projectId: unrelated.id, body: "其他项目的留言" });
  assert.deepEqual((await service.listPosts(discussion.id)).map(post => post.body), ["实测记录 📝\n下一步"]);
  assert.equal(saved.body, "实测记录 📝\n下一步");
  assert.equal((await service.readDetails(discussion.id))?.updatedAt, useNative ? activityBefore : 123);
  await assert.rejects(service.createPost({ projectId: discussion.id, body: "\uFEFF  " }), /留言不能为空/);
  await assert.rejects(service.createPost({ projectId: "", body: "   " }), /项目不存在：$/);
  await assert.rejects(service.listPosts(""), /项目不存在：$/);
  await service.deletePost("");

  await service.archiveAsync(discussion.id, true);
  await assert.rejects(service.createPost({ projectId: discussion.id, body: "归档后留言" }), /已归档/);
  await assert.rejects(service.deletePost(saved.id), /已归档/);
  assert.deepEqual((await service.listPosts(discussion.id)).map(post => post.body), ["实测记录 📝\n下一步"]);

  await service.archiveAsync(discussion.id, false);
  await service.deletePost(saved.id);
  await service.deletePost(saved.id);
  assert.deepEqual(await service.listPosts(discussion.id), []);
  assert.deepEqual((await service.listPosts(unrelated.id)).map(post => post.body), ["其他项目的留言"]);
  console.log("PASS  Project post creation, scoped reads, deletion and archive guards");
}

async function checkSoulProfile(): Promise<void> {
  const initial = { name: "MyBuddy", alias: "老板", persona: "你是本地桌面助理，简洁、可靠、会动手。" };
  const updated = { name: "项目负责人 🗂", alias: "", persona: "  带空格的描述\n第二行  " };
  const read = () => readSoulProfile(db);
  const write = (patch: Partial<{ name: string; alias: string; persona: string }>) => writeSoulProfile(db, patch);
  assert.deepEqual(await read(), initial);
  const renamed = await write({ name: updated.name });
  assert.deepEqual(renamed, { ...initial, name: updated.name });
  await Promise.all([
    write({ alias: updated.alias }),
    write({ persona: updated.persona }),
  ]);
  assert.deepEqual(await read(), updated);
  assert.deepEqual(await write({}), updated);
  assert.deepEqual(await readSoulProfile(db), updated);
  await writeSoulProfile(db, initial);
  console.log("PASS  Soul defaults, concurrent partial updates, exact text and persisted profile");
}

async function checkProjectPins(): Promise<void> {
  const project = await service.createAsync({ name: "Pins fixture" });
  const other = await service.createAsync({ name: "Other pins fixture" });
  const previousOwner = (await readSoulProfile(db)).name;
  await writeSoulProfile(db, { name: "资料负责人 🗂" });
  const activityBefore = (await service.readDetails(project.id))!.updatedAt;
  // Core refuses raw library inserts, so the fixture is seeded through the async library API there.
  let personalItemId: string;
  let otherItemId: string;
  if (useNative) {
    const reader = db.runtimeAuditReader!;
    const insertSpace = (id: string, name: string, kind: "personal" | "team", projectId: string | null) =>
      reader.batch3Write({ kind: "libraryInsertSpace", id, name, spaceKind: kind, projectId, workspaceId: null,
        createdAt: 1, updatedAt: 1 });
    assert.deepEqual(await insertSpace("pins-personal-space", "Personal", "personal", null), { ok: true });
    assert.deepEqual(await insertSpace("pins-other-space", "Other project", "team", other.id), { ok: true });
    personalItemId = (await library.createItemAsync({ spaceId: "pins-personal-space", kind: "markdown", title: "个人资料" })).id;
    otherItemId = (await library.createItemAsync({ spaceId: "pins-other-space", kind: "markdown", title: "另一项目资料" })).id;
  } else {
    const connection = db.connection;
    const insertSpace = connection.prepare(`INSERT INTO library_spaces
      (id, name, kind, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)`);
    insertSpace.run("pins-personal-space", "Personal", "personal", null);
    insertSpace.run("pins-other-space", "Other project", "team", other.id);
    const insertItem = connection.prepare(`INSERT INTO library_items
      (id, space_id, kind, title, filename, created_at, updated_at) VALUES (?, ?, 'markdown', ?, '', 1, 1)`);
    insertItem.run("pins-personal-item", "pins-personal-space", "个人资料");
    insertItem.run("pins-other-item", "pins-other-space", "另一项目资料");
    personalItemId = "pins-personal-item";
    otherItemId = "pins-other-item";
  }
  try {
    const request = { projectId: project.id, itemId: personalItemId };
    const startedAt = Date.now();
    const pin = await service.pinProjectItemAsync({ ...request, note: "  查看第 2 页  " });
    assert.deepEqual(
      [pin.projectId, pin.itemId, pin.itemTitle, pin.itemKind, pin.note, pin.createdBy],
      [project.id, personalItemId, "个人资料", "markdown", "查看第 2 页", "资料负责人 🗂"],
    );
    assert.match(pin.id, /^ppin_/);
    assert(pin.createdAt >= startedAt && pin.createdAt <= Date.now());
    const otherRequest = { projectId: other.id, itemId: otherItemId, note: "同时固定" };
    const [otherPin, duplicate] = await Promise.all([
      service.pinProjectItemAsync(otherRequest),
      service.pinProjectItemAsync(otherRequest),
    ]);
    assert.deepEqual([otherPin.itemId, otherPin.note, duplicate.id], [otherItemId, "同时固定", otherPin.id]);
    const repeated = await Promise.all([
      service.pinProjectItemAsync({ ...request, note: "second" }),
      service.pinProjectItemAsync(request),
    ]);
    assert.deepEqual(repeated.map(({ id, note, createdAt }) => [id, note, createdAt]), [
      [pin.id, "查看第 2 页", pin.createdAt],
      [pin.id, "查看第 2 页", pin.createdAt],
    ]);
    await assert.rejects(service.pinProjectItemAsync({ projectId: project.id, itemId: otherItemId }), /跨项目隔离/);
    await assert.rejects(service.pinProjectItemAsync({ projectId: project.id, itemId: "pins-missing-item" }), /资料条目不存在/);
    assert.deepEqual((await service.listProjectPinsAsync(project.id)).map(row => row.itemId), [personalItemId]);
    assert.equal((await service.readDetails(project.id))?.updatedAt, activityBefore);

    await service.archiveAsync(project.id, true);
    if (useNative) await library.updateItemAsync({ id: personalItemId, title: "个人资料新标题" });
    else db.connection.prepare("UPDATE library_items SET title = ? WHERE id = ?").run("个人资料新标题", personalItemId);
    await assert.rejects(service.pinProjectItemAsync(request), /已归档/);
    await assert.rejects(service.unpinProjectItemAsync(request), /已归档/);
    assert.deepEqual((await service.listProjectPinsAsync(project.id)).map(row => row.itemTitle), ["个人资料新标题"]);

    await service.archiveAsync(project.id, false);
    await service.unpinProjectItemAsync(request);
    await service.unpinProjectItemAsync(request);
    assert.deepEqual(await service.listProjectPinsAsync(project.id), []);
    assert.deepEqual((await service.listProjectPinsAsync(other.id)).map(row => row.itemTitle), ["另一项目资料"]);
  } finally {
    await writeSoulProfile(db, { name: previousOwner });
  }
  console.log("PASS  Project pins scope, owner, idempotence, live title and archive guards");
}

/**
 * Host-database format handling (schema-version discard and legacy FK rebuild) is owned by the
 * local SQLite engine. A supervised Core holds the database lock, so these fixtures only run on
 * the host path; Core sessions are covered by the restart assertions above.
 */
async function checkHostDatabaseFormatHandling(): Promise<void> {
  const v1Path = join(root, "version-1.db");
  const v1Database = new AppDatabase(v1Path);
  v1Database.upsertTask({ id: "v1-task", title: "V1 audit", updatedAt: 1 });
  const v1AuditRepository = new RuntimeContextSnapshotRepository(v1Database.connection);
  const v1Audit = v1AuditRepository.record({
    taskId: "v1-task", userMessageId: "v1-u", assistantMessageId: "v1-a",
    status: "completed", startedAt: 1, completedAt: 2, assemblyHash: "v1", mode: "coding",
    resolvedInstructions: [], resolvedCapabilities: [], warnings: [],
  });
  const legacyLongSegment = [{ id: "projectResources", title: "Legacy", source: "project", chars: 20_000, content: "L".repeat(20_000) }];
  v1Database.connection.prepare(
    "UPDATE task_runtime_context_snapshots SET resolved_instructions_json = ?, storage_bytes = 0, schema_version = 2 WHERE id = ?",
  ).run(JSON.stringify(legacyLongSegment), v1Audit.id);
  v1Database.connection.pragma("user_version = 1");
  v1Database.connection.close();
  const v2Database = new AppDatabase(v1Path);
  try {
    assert.equal(v2Database.schemaVersion, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.equal(v2Database.getTask("v1-task"), undefined, "incompatible DB task data is intentionally discarded");
    assert.equal(new RuntimeContextSnapshotRepository(v2Database.connection).list("v1-task", 1).length, 0, "incompatible audit rows are intentionally discarded");
    assert.ok(
      (v2Database.connection.pragma("table_info(task_runtime_context_snapshots)") as Array<{ name: string }>).some((column) => column.name === "storage_bytes"),
      "fresh current schema contains audit storage accounting",
    );
  } finally {
    v2Database.connection.close();
  }

  const legacyPath = join(root, "legacy-project-fk.db");
  const legacy = new Database(legacyPath);
  legacy.exec(`
    CREATE TABLE spaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, instructions TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, space_id TEXT, project_id TEXT, status TEXT,
      updated_at INTEGER NOT NULL, session_file TEXT, cwd TEXT, welcome_mode TEXT, model_id TEXT,
      permission_mode TEXT, archived INTEGER NOT NULL DEFAULT 0, expert_id TEXT,
      mode_preset_id TEXT, context_used_tokens INTEGER, context_window_tokens INTEGER,
      FOREIGN KEY (space_id) REFERENCES spaces(id)
    );
    INSERT INTO projects (id, name, created_at, updated_at) VALUES ('legacy-project', 'Legacy', 1, 1);
    INSERT INTO tasks (id, title, project_id, updated_at) VALUES
      ('legacy-valid', 'Valid', 'legacy-project', 1),
      ('legacy-dangling', 'Dangling', 'missing-project', 1);
    CREATE TABLE tasks_project_fk_next (stale TEXT);
  `);
  legacy.close();
  const migrated = new AppDatabase(legacyPath);
  try {
    assert.equal(migrated.schemaVersion, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.equal(migrated.getTask("legacy-valid"), undefined, "legacy task data is discarded instead of migrated");
    assert.equal(migrated.getTask("legacy-dangling"), undefined, "legacy dangling task is discarded with the old DB");
    assert.equal(migrated.connection.pragma("foreign_keys", { simple: true }), 1);
    assert.equal(new ProjectRepository(migrated.connection).get("legacy-project"), undefined, "legacy project data is intentionally discarded");
    assert.ok(
      (migrated.connection.pragma("table_info(project_resources)") as Array<{ name: string }>).some((column) => column.name === "sort_order"),
      "current schema includes Project Resource ordering",
    );
    assert.ok(
      (migrated.connection.pragma("table_info(project_resources)") as Array<{ name: string }>).some((column) => column.name === "parent_id"),
      "current schema includes asset folders",
    );
    assert.ok(
      (migrated.connection.pragma("table_info(task_runtime_context_snapshots)") as Array<{ name: string }>).some((column) => column.name === "storage_bytes"),
      "current schema includes audit storage accounting",
    );
    assert.equal(
      (migrated.connection.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'tasks_project_fk_next'").get() as { count: number }).count,
      0,
      "stale legacy rebuild table is gone because incompatible DB is replaced",
    );
  } finally {
    migrated.connection.close();
  }
}

try {
  const created = await service.createAsync({
    name: "MyBuddy",
    description: "长期产品目标",
    instructions: "保持 Project 与 Space 正交。",
    policies: {
      skill: { prefer: ["typescript"], demote: [], hide: [], allow: ["typescript", "git", "penpot"] },
      mcp: { mode: "hard", allow: ["github"], deny: ["blender"] },
    },
  });
  assert.match(created.id, /^proj_/);
  assert.deepEqual(created.policies.skill.allow, ["typescript", "git", "penpot"]);
  assert.equal((await service.readList()).length, 1);
  const normalizedPolicies = await service.createAsync({
    name: "Policy normalization",
    policies: {
      expert: { allow: ["reviewer"], deny: ["REVIEWER"], recommended: ["reviewer"] },
      skill: { allow: ["git"], prefer: ["git"], demote: ["git"], hide: ["GIT"] },
      connector: { allow: ["github"], deny: ["GITHUB"], recommended: ["github"] },
      mcp: { mode: "soft", allow: ["server"], deny: ["SERVER"] },
    },
  });
  assert.deepEqual(normalizedPolicies.policies.expert, { allow: [], deny: ["REVIEWER"], recommended: [] });
  assert.deepEqual(normalizedPolicies.policies.skill, { allow: [], prefer: [], demote: [], hide: ["GIT"] });
  assert.deepEqual(normalizedPolicies.policies.connector, { allow: [], deny: ["GITHUB"], recommended: [] });
  assert.deepEqual(normalizedPolicies.policies.mcp, { mode: "soft", allow: [], deny: ["SERVER"] });
  await deleteProject(normalizedPolicies.id);
  const resourceFile = join(root, "project-guide.md");
  writeFileSync(resourceFile, "Project file guidance", "utf8");
  const textResource = await service.createResourceAsync({
    projectId: created.id,
    kind: "text",
    title: "Decision log",
    value: "Keep the runtime resolver unified.",
  });
  await service.createResourceAsync({ projectId: created.id, kind: "file", title: "Guide", value: resourceFile });
  await service.createResourceAsync({ projectId: created.id, kind: "url", title: "Reference", value: "https://example.com/spec" });
  assert.equal((await service.readDetails(created.id))?.resources.length, 3);
  const folderProject = await service.createAsync({ name: "Asset Folders" });
  const folder = await service.createResourceAsync({ projectId: folderProject.id, kind: "folder", title: "系统文件", value: "" });
  const nestedFile = await service.createResourceAsync({
    projectId: folderProject.id,
    kind: "file",
    title: "nested.md",
    value: resourceFile,
    parentId: folder.id,
  });
  assert.equal(nestedFile.parentId, folder.id);
  const movedToRoot = await service.updateResourceAsync({ id: nestedFile.id, parentId: null });
  assert.equal(movedToRoot.parentId, undefined);
  const movedBack = await service.updateResourceAsync({ id: nestedFile.id, parentId: folder.id });
  assert.equal(movedBack.parentId, folder.id);
  await assert.rejects(
    service.updateResourceAsync({ id: folder.id, parentId: folder.id }),
    /不能把资料放进自己/,
  );
  const folderContext = await resolver.readResolvedProject(folderProject.id);
  assert.equal(folderContext?.resources.some((resource) => resource.title === "系统文件"), false, "folders are not injected");
  assert.equal(folderContext?.resources.some((resource) => resource.title === "nested.md"), true);
  const duplicatedFolders = await service.duplicateAsync({ sourceId: folderProject.id });
  const duplicatedFolder = duplicatedFolders.resources.find((resource) => resource.kind === "folder");
  const duplicatedChild = duplicatedFolders.resources.find((resource) => resource.title === "nested.md");
  assert.ok(duplicatedFolder, "duplicate keeps folders");
  assert.equal(duplicatedChild?.parentId, duplicatedFolder?.id, "duplicate remaps folder parent ids");
  await deleteProject(duplicatedFolders.id);
  await deleteProject(folderProject.id);
  await service.updateAsync({ id: created.id, goal: "交付可靠的项目页", currentStage: "实现中" });
  const sourceWithResources = (await service.readDetails(created.id))!;
  const duplicated = await service.duplicateAsync({ sourceId: created.id });
  assert.equal(duplicated.name, "MyBuddy 副本");
  assert.equal(duplicated.archived, false);
  assert.equal(duplicated.instructions, created.instructions);
  assert.equal(duplicated.goal, "交付可靠的项目页", "duplicate keeps the long-lived goal");
  assert.equal(duplicated.currentStage, undefined, "duplicate does not copy transient current stage");
  assert.deepEqual(duplicated.policies, created.policies);
  assert.equal(duplicated.resources.length, 3);
  assert.ok(duplicated.resources.every((resource) => resource.projectId === duplicated.id));
  assert.equal(
    duplicated.resources.some((resource) => sourceWithResources.resources.some((source) => source.id === resource.id)),
    false,
    "Duplicated resources must receive independent identities",
  );
  assert.equal((await db.readNonTrashedTasks()).some((task) => task.projectId === duplicated.id), false);
  await deleteProject(duplicated.id);

  await db.writeTaskRecord({ id: "task-1", title: "实现 Project", updatedAt: 1, projectId: created.id });
  assert.equal((await db.readTask("task-1"))?.projectId, created.id);
  await db.writeWorkspaceUpsert({ id: "space-1", name: "Workspace", path: root });
  await service.updateAsync({ id: created.id, defaultSpaceId: "space-1" });
  assert.equal((await repository.readDetails(created.id))?.defaultSpaceId, "space-1");
  assert.equal((await db.readTask("task-1"))?.spaceId, undefined, "Changing default must not rebind existing tasks");
  await assert.rejects(service.updateAsync({ id: created.id, defaultSpaceId: "missing" }), /文件夹/);
  assert.equal(resolveProjectTaskDefaults({ tasks: [{ projectId: created.id, spaceId: "old", updatedAt: 1 }], projectId: created.id, defaultSpaceId: "space-1" }).spaceId, "space-1");
  await service.updateAsync({ id: created.id, defaultSpaceId: null });
  assert.equal((await service.readDetails(created.id))?.defaultSpaceId, undefined);
  await service.updateAsync({ id: created.id, defaultSpaceId: "space-1" });
  await db.writeTaskRecord({
    id: "task-1",
    title: "双重绑定",
    updatedAt: 5,
    projectId: created.id,
    spaceId: "space-1",
  });
  // Core has no counterpart for the host-only deleteSpaceTree() (which recursively unbinds Tasks):
  // the product command refuses a workspace that still owns live Tasks. Prove that guard, unbind the
  // Task the way a real workspace removal does, then delete the now-empty workspace. Both paths must
  // leave the Task's Project binding untouched.
  if (useNative) {
    await assert.rejects(db.writeWorkspaceDelete("space-1"), /子空间、任务或自有资料/);
    await db.writeTaskRecord({ id: "task-1", title: "离开文件夹", updatedAt: 6, spaceId: null, projectId: created.id });
    await db.writeWorkspaceDelete("space-1");
  } else {
    db.deleteSpaceTree("space-1");
  }
  assert.equal((await service.readDetails(created.id))?.defaultSpaceId, undefined, "Deleted folder must clear project preference");
  assert.equal((await db.readTask("task-1"))?.spaceId, undefined);
  assert.equal((await db.readTask("task-1"))?.projectId, created.id, "Explicit Space-tree deletion must not alter Project binding");

  await db.upsertTaskExecutionWorkspaceStateAsync({
    taskId: "task-1",
    directoryName: "task-1",
    state: "active",
    createdAt: 1,
    updatedAt: 1,
  });
  await db.writeTaskRecord({
    id: "old-task",
    title: "升级前任务",
    updatedAt: 1,
  });
  assert.equal((await db.readTask("old-task"))?.projectId, undefined, "Legacy Tasks must remain compatible");

  const context = await resolvedTask("task-1");
  assert.equal(context?.sourceId, created.id);
  assert.equal(context?.instructions, "保持 Project 与 Space 正交。");
  assert.equal(context?.resources.length, 3);
  assert.ok(context?.resources.some((resource) => resource.content.includes("Project file guidance")));
  assert.ok(context?.resources.some((resource) => resource.content.includes("https://example.com/spec")));
  const profile: ModeProfileDto = {
    id: "coding",
    labelZh: "代码开发",
    version: "test",
    blocks: [{ id: "goal", label: "目标", content: "Mode instructions", source: "seed", chars: 17, filePath: "" }],
    policy: emptyModePolicy(),
    hasUserOverride: false,
    totalChars: 17,
    userDir: "",
    policyPath: "",
  };
  const trace = assemblePrompt({
    welcomeMode: "coding",
    profile,
    soul: { name: "Buddy", alias: "用户", persona: "System persona" },
    projectContext: context,
    modePreset: { id: "review", label: "Review", content: "Tag instructions" },
    expertPrompt: "Expert instructions",
    permissionMode: "default",
    platform: "win32",
    memoryEnabled: false,
  });
  const ordered = trace.segments.map((segment) => segment.id);
  assert.ok(ordered.indexOf("mode") < ordered.indexOf("project"));
  assert.ok(ordered.indexOf("project") < ordered.indexOf("modePreset"));
  assert.ok(ordered.indexOf("modePreset") < ordered.indexOf("expert"));
  assert.equal(trace.segments.find((segment) => segment.id === "project")?.sourceId, created.id);
  assert.equal(trace.segments.find((segment) => segment.id === "projectResources")?.sourceId, created.id);
  assert.equal(
    assemblyInputsChanged(
      { expertId: undefined, connectorIds: [], projectContextVersion: "old" },
      null,
      [],
      context?.version,
    ),
    false,
    "Project activity/version clock alone must not invalidate session assembly; runtimeAssembly fingerprint owns real prompt changes",
  );
  const updatedProject = await service.updateAsync({ id: created.id, instructions: "新的长期指令" });
  const updatedContext = await resolvedTask("task-1");
  assert.ok(updatedProject.updatedAt > created.updatedAt);
  assert.notEqual(updatedContext?.version, context?.version);
  assert.equal(updatedContext?.instructions, "新的长期指令");

  const basePolicy = emptyModePolicy();
  const tag = {
    id: "review",
    label: "Review",
    skillPolicy: { prefer: [], demote: [], hide: ["penpot"], allow: ["typescript", "git"] },
    mcpPolicy: { mode: "hard" as const, allow: ["github"], deny: ["blender"] },
  };
  const runtime = resolveRuntimePolicy({ mode: basePolicy, project: created.policies, tag });
  assert.deepEqual(runtime.skillPolicy.allow, ["typescript", "git"]);
  assert.ok(runtime.skillPolicy.hide.includes("penpot"));
  assert.deepEqual(runtime.mcpPolicy.allow, ["github"]);
  assert.ok(runtime.mcpPolicy.deny.includes("blender"));

  const tagOnly = resolveRuntimePolicy({
    mode: basePolicy,
    tag: { id: "tag-only", label: "Tag only", skillPolicy: tag.skillPolicy },
  });
  assert.deepEqual(tagOnly.skillPolicy.allow, ["typescript", "git"]);

  const bundledSkillDecision = resolveSkillCapability("penpot", [
    { source: "project", sourceId: created.id, policy: created.policies.skill },
    { source: "tag", sourceId: tag.id, policy: tag.skillPolicy },
  ]);
  assert.equal(bundledSkillDecision.enabled, false, "Expert-bundled Skills remain subject to Tag policy");
  assert.equal(bundledSkillDecision.reason, "tag_policy_denied");

  const connectorDecision = resolveSelectionCapability("github", "connector", [
    { source: "project", sourceId: created.id, policy: { allow: ["github"], deny: [], recommended: [] } },
    { source: "tag", sourceId: tag.id, policy: { allow: ["github"], deny: ["github"], recommended: [] } },
  ]);
  assert.equal(connectorDecision.enabled, false);
  assert.equal(connectorDecision.reason, "tag_policy_denied");

  for (const kind of ["expert", "connector"] as const) {
    const cases = [
      { project: { allow: ["cap"], deny: [], recommended: [] }, tag: { allow: ["cap"], deny: [], recommended: [] }, enabled: true, reason: undefined },
      { project: { allow: ["cap"], deny: [], recommended: [] }, tag: { allow: ["cap"], deny: ["cap"], recommended: [] }, enabled: false, reason: "tag_policy_denied" },
      { project: { allow: ["cap"], deny: ["cap"], recommended: [] }, tag: { allow: ["cap"], deny: [], recommended: [] }, enabled: false, reason: "project_policy_denied" },
      { project: { allow: ["cap"], deny: ["cap"], recommended: [] }, tag: { allow: ["cap"], deny: ["cap"], recommended: [] }, enabled: false, reason: "project_policy_denied" },
    ];
    for (const item of cases) {
      const decision = resolveSelectionCapability("cap", kind, [
        { source: "project", sourceId: created.id, policy: item.project },
        { source: "tag", sourceId: tag.id, policy: item.tag },
      ]);
      assert.equal(decision.enabled, item.enabled, `${kind} Project/Tag matrix enabled`);
      assert.equal(decision.reason, item.reason, `${kind} Project/Tag matrix reason`);
    }
  }

  const mcpMatrix = [
    { project: { mode: "hard" as const, allow: ["cap"], deny: [] }, tag: { mode: "hard" as const, allow: ["cap"], deny: [] }, enabled: true, reason: undefined },
    { project: { mode: "hard" as const, allow: ["cap"], deny: [] }, tag: { mode: "hard" as const, allow: ["cap"], deny: ["cap"] }, enabled: false, reason: "tag_policy_denied" },
    { project: { mode: "hard" as const, allow: ["cap"], deny: ["cap"] }, tag: { mode: "hard" as const, allow: ["cap"], deny: [] }, enabled: false, reason: "project_policy_denied" },
    { project: { mode: "hard" as const, allow: ["cap"], deny: ["cap"] }, tag: { mode: "hard" as const, allow: ["cap"], deny: ["cap"] }, enabled: false, reason: "project_policy_denied" },
  ];
  for (const item of mcpMatrix) {
    const decision = resolveMcpCapability("cap", [
      { source: "project", sourceId: created.id, policy: item.project },
      { source: "tag", sourceId: tag.id, policy: item.tag },
    ]);
    assert.equal(decision.enabled, item.enabled, "MCP Project/Tag matrix enabled");
    assert.equal(decision.reason, item.reason, "MCP Project/Tag matrix reason");
  }

  assert.equal(
    resolveSelectionCapability("cap", "expert", [
      { source: "tag", sourceId: tag.id, policy: { allow: ["cap"], deny: [], recommended: [] } },
    ]).enabled,
    true,
    "No-Project capability chain remains compatible",
  );

  const expertConflict = resolveSelectionCapability("reviewer", "expert", [
    { source: "project", sourceId: created.id, policy: { allow: ["reviewer"], deny: [], recommended: [] } },
    { source: "tag", sourceId: tag.id, policy: { allow: ["reviewer"], deny: ["reviewer"], recommended: [] } },
  ]);
  assert.equal(expertConflict.enabled, false);
  assert.equal(expertConflict.reason, "tag_policy_denied");
  assert.equal(
    resolveSelectionCapability("reviewer", "expert", [
      { source: "project", sourceId: created.id, policy: { allow: [], deny: ["reviewer"], recommended: [] } },
      { source: "tag", sourceId: tag.id, policy: { allow: ["reviewer"], deny: [], recommended: [] } },
    ]).reason,
    "project_policy_denied",
  );

  const mcpConflict = resolveMcpCapability("github", [
    { source: "project", sourceId: created.id, policy: { mode: "hard", allow: ["github"], deny: [] } },
    { source: "tag", sourceId: tag.id, policy: { mode: "hard", allow: ["github"], deny: ["github"] } },
  ]);
  assert.equal(mcpConflict.enabled, false);
  assert.equal(mcpConflict.reason, "tag_policy_denied");
  assert.equal(
    resolveMcpCapability("github", [
      { source: "project", sourceId: created.id, policy: { mode: "hard", allow: [], deny: ["github"] } },
      { source: "tag", sourceId: tag.id, policy: { mode: "hard", allow: ["github"], deny: [] } },
    ]).reason,
    "project_policy_denied",
  );

  const namedSkill = {
    id: "skill-opaque-id",
    name: "Git Review",
    description: "Reviews pull requests",
    enabled: true,
  };
  const namedPolicy = { prefer: [], demote: [], hide: ["git review"], allow: [] };
  assert.equal(
    resolveSkillCapability(namedSkill, [{ source: "tag", sourceId: tag.id, policy: namedPolicy }]).enabled,
    false,
  );
  const namedSkillFilter = filterSkillsForMode([namedSkill], "coding", namedPolicy);
  assert.deepEqual(
    namedSkillFilter.hidden.map((skill) => skill.id),
    [namedSkill.id],
    "Skill trace and real filter must use the same id/name/description matcher",
  );
  assert.equal(
    namedSkillFilter.capabilities[0]?.reason,
    "mode_policy_denied",
    "Real Skill filter must emit the capability decision consumed by trace",
  );

  // Partial task writes must preserve the binding; explicit null must clear it.
  await db.writeTaskRecord({ id: "task-1", title: "重命名", updatedAt: 2 });
  assert.equal((await db.readTask("task-1"))?.projectId, created.id);
  await db.writeTaskRecord({ id: "task-1", title: "解绑", updatedAt: 3, projectId: null });
  assert.equal((await db.readTask("task-1"))?.projectId, undefined);

  await db.writeTaskRecord({
    id: "task-1",
    title: "重新绑定",
    updatedAt: 4,
    projectId: created.id,
    cwd: root,
    sessionFile: join(root, "session.jsonl"),
  });
  await service.archiveAsync(created.id, true);
  assert.equal((await db.readTask("task-1"))?.archived, false, "Project archive must not archive Task");
  assert.equal((await service.readList()).length, 0);
  assert.equal((await service.readList(true)).length, 1);
  assert.equal(
    (await resolvedTask("task-1"))?.instructions,
    "新的长期指令",
    "Archived Project remains a context source for already-bound Tasks",
  );
  await db.writeTaskRecord({ id: "task-1", title: "归档后继续", updatedAt: 5, projectId: created.id });
  await assert.rejects(
    db.writeTaskRecord({ id: "new-archived-task", title: "禁止新绑定", updatedAt: 1, projectId: created.id }),
    /归档项目不能绑定新任务/,
  );
  await service.archiveAsync(created.id, false);
  await db.writeTaskRecord({ id: "restored-project-task", title: "恢复后可绑定", updatedAt: 1, projectId: created.id });
  await service.archiveAsync(created.id, true);
  const beforeResourceChangeVersion = (await resolvedTask("task-1"))?.version;
  await assert.rejects(
    service.updateResourceAsync({ id: textResource.id, enabled: false }),
    /归档.*只读|只读.*归档/,
    "Archived Project must reject resource mutations in the service layer",
  );
  assert.equal((await resolvedTask("task-1"))?.resources.some((item) => item.id === textResource.id), true);
  assert.equal(
    (await resolvedTask("task-1"))?.version,
    beforeResourceChangeVersion,
    "Rejected archived mutation must not change the Project version",
  );

  const healthProject = await service.createAsync({ name: "Resource Health", resourceBudgetChars: 8_000 });
  const nearBudget = await service.createResourceAsync({
    projectId: healthProject.id,
    kind: "text",
    title: "项目参考名称".repeat(100),
    value: `  ${"x".repeat(70_000)}  `,
  });
  const budgetSkipped = await service.createResourceAsync({
    projectId: healthProject.id,
    kind: "url",
    title: "Budget skipped",
    value: `https://example.com/${"a".repeat(5000)}`,
  });
  const missing = await service.createResourceAsync({
    projectId: healthProject.id,
    kind: "file",
    title: "Missing",
    value: join(root, "missing.txt"),
  });
  const binaryFile = join(root, "binary.bin");
  writeFileSync(binaryFile, Buffer.from([0, 1, 2, 3]));
  const binary = await service.createResourceAsync({ projectId: healthProject.id, kind: "file", title: "Binary", value: binaryFile });
  const largeFile = join(root, "large.txt");
  writeFileSync(largeFile, "z".repeat(64 * 1024 + 1));
  const tooLarge = await service.createResourceAsync({ projectId: healthProject.id, kind: "file", title: "Large", value: largeFile });
  // inspectProjectResources is host-only; Core proves the same selection through the resolved context.
  if (!useNative) {
    const inspection = resolver.inspectProjectResources(healthProject.id);
    assert.equal(inspection?.items.find((item) => item.resourceId === nearBudget.id)?.status, "ready");
    assert.equal(inspection?.items.find((item) => item.resourceId === budgetSkipped.id)?.status, "ready");
    assert.equal(inspection?.items.find((item) => item.resourceId === missing.id)?.status, "missing");
    assert.equal(inspection?.items.find((item) => item.resourceId === binary.id)?.status, "binary");
    assert.equal(inspection?.items.find((item) => item.resourceId === tooLarge.id)?.status, "ready");
  }
  const healthDetails = async () => (await service.readDetails(healthProject.id))!;
  const healthContext = async () => (await resolver.readResolvedProject(healthProject.id))!;
  assert.equal((await healthDetails()).resources.find(item => item.id === nearBudget.id)?.title, "项目参考名称".repeat(100));
  assert.equal((await healthContext()).resources.find((item) => item.id === nearBudget.id)?.title, "项目参考名称".repeat(100));
  assert.equal((await healthDetails()).resources.find(item => item.id === nearBudget.id)?.value, `  ${"x".repeat(70_000)}  `);
  assert.equal((await healthContext()).resources.find((item) => item.id === tooLarge.id)?.content, "z".repeat(64 * 1024 + 1));
  assert.equal((await healthContext()).resources.find((item) => item.id === budgetSkipped.id)?.content, `参考 URL：https://example.com/${"a".repeat(5000)}`);
  assert.ok((await healthContext()).resourceWarnings.some((warning) => warning.includes("Missing") && warning.includes("文件不存在")));
  assert.ok((await healthContext()).resourceWarnings.some((warning) => warning.includes("Binary") && warning.includes("二进制")));
  await assert.rejects(service.createResourceAsync({ projectId: healthProject.id, kind: "url", title: "Invalid", value: "file:///etc/passwd" }), /http\(s\)/);
  await service.updateResourceAsync({ id: budgetSkipped.id, sortOrder: 0 });
  await service.updateResourceAsync({ id: nearBudget.id, sortOrder: 1 });
  assert.equal((await healthDetails()).resources[0]?.id, budgetSkipped.id, "Resource order must be persisted");
  const reorderedContext = await healthContext();
  assert.equal(reorderedContext.resources.find((item) => item.id === budgetSkipped.id)?.content, `参考 URL：https://example.com/${"a".repeat(5000)}`);
  assert.equal(reorderedContext.resources.find((item) => item.id === nearBudget.id)?.title, "项目参考名称".repeat(100));

  const directDelete = await service.createAsync({
    name: "Direct SQL Project",
    policies: { expert: { allow: ["reviewer"], deny: [], recommended: [] } },
  });
  await db.writeTaskRecord({ id: "direct-delete-task", title: "Direct SQL", updatedAt: 1, projectId: directDelete.id });
  if (useNative) {
    await deleteProject(directDelete.id);
    assert.equal((await db.readTask("direct-delete-task"))?.projectId, undefined);
    assert.equal(await repository.readDetails(directDelete.id), undefined, "Project deletion cascades project-owned data");
    assert.equal((await service.readList(true)).some((project) => project.id === directDelete.id), false);
  } else {
    assert.equal(db.connection.pragma("foreign_keys", { simple: true }), 1);
    const taskForeignKeys = db.connection.pragma("foreign_key_list(tasks)") as Array<{
      table: string;
      from: string;
      on_delete: string;
    }>;
    assert.ok(
      taskForeignKeys.some(
        (key) => key.table === "projects" && key.from === "project_id" && key.on_delete === "SET NULL",
      ),
    );
    db.connection.prepare("DELETE FROM projects WHERE id = ?").run(directDelete.id);
    assert.equal((await db.readTask("direct-delete-task"))?.projectId, undefined);
    for (const table of [
      "project_expert_policy",
      "project_skill_policy",
      "project_connector_policy",
      "project_mcp_policy",
    ]) {
      assert.equal(
        (db.connection.prepare(`SELECT count(*) AS count FROM ${table} WHERE project_id = ?`).get(directDelete.id) as { count: number }).count,
        0,
        `Direct SQL deletion must cascade ${table}`,
      );
    }
    assert.throws(
      () =>
        db.connection
          .prepare("INSERT INTO project_skill_policy (project_id) VALUES (?)")
          .run("missing-project"),
      /FOREIGN KEY constraint failed/,
      "Policy tables must reject orphan rows when foreign_keys is enabled",
    );
  }

  // Task-owned audit rows stand in for Task artifacts: Project deletion must not touch them.
  await recordAudit(auditRepository, {
    taskId: "task-1", userMessageId: "task-artifact", assistantMessageId: "task-artifact-a",
    status: "completed", startedAt: 1, completedAt: 2, assemblyHash: "artifact", mode: "coding",
    resolvedInstructions: [], resolvedCapabilities: [], warnings: [],
  });
  await deleteProject(created.id);
  assert.ok(await db.readTask("task-1"), "Project deletion must retain Task");
  assert.equal((await db.readTask("task-1"))?.projectId, undefined);
  assert.equal((await db.readTask("task-1"))?.cwd, root);
  assert.equal((await db.readTask("task-1"))?.sessionFile, join(root, "session.jsonl"));
  assert.ok(
    (await auditRepository.readList("task-1", 10)).some((snapshot) => snapshot.userMessageId === "task-artifact"),
    "Project deletion must retain Task audit artifacts",
  );
  assert.ok(
    await db.readTaskExecutionWorkspaceState("task-1"),
    "Project deletion must retain TaskExecutionWorkspace lifecycle state",
  );
  assert.equal(await service.readDetails(created.id), undefined, "Project deletion cascades Project Resources");
  await assert.rejects(service.listPosts(created.id), /项目不存在/);

  if (!useNative) {
    const projectColumns = db.connection.pragma("table_info(projects)") as Array<{ name: string }>;
    assert.equal(projectColumns.some((column) => column.name === "space_id"), false);
  }

  const projectsPageSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/pages/ProjectsPage.tsx"),
    "utf8",
  );
  const modalSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/pages/NewProjectModal.tsx"),
    "utf8",
  );
  const pickerSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/chat/ProjectPicker.tsx"),
    "utf8",
  );
  const listSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/pages/project/ProjectList.tsx"),
    "utf8",
  );
  const workspaceSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/pages/project/ProjectWorkspace.tsx"),
    "utf8",
  );
  const tasksSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/pages/project/ProjectTasks.tsx"),
    "utf8",
  );
  const capabilitiesSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/pages/project/ProjectCapabilities.tsx"),
    "utf8",
  );
  const settingsSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/pages/project/ProjectSettings.tsx"),
    "utf8",
  );
  const newTaskSource = readFileSync(
    join(process.cwd(), "src/renderer/src/components/pages/project/NewProjectTaskModal.tsx"),
    "utf8",
  );
  assert.equal(projectsPageSource.includes("@/mock/data"), false, "Projects page must not use mock templates");
  assert.ok(projectsPageSource.includes("createProject") || modalSource.includes("createProject"));
  assert.ok(listSource.includes("archiveProject") || settingsSource.includes("archiveProject"));
  assert.ok(listSource.includes("deleteProject") || settingsSource.includes("deleteProject"));
  assert.ok(capabilitiesSource.includes("Expert Policy"));
  assert.ok(capabilitiesSource.includes("Skill Policy"));
  assert.ok(capabilitiesSource.includes("Connector Policy"));
  assert.ok(capabilitiesSource.includes("MCP Policy"));
  assert.ok(capabilitiesSource.includes("recommended"));
  assert.ok(capabilitiesSource.includes("demote"));
  assert.ok(capabilitiesSource.includes("hide"));
  assert.ok(capabilitiesSource.includes("Hard · allow 白名单"));
  assert.ok(pickerSource.includes("bindProjectContext"));
  assert.equal(pickerSource.includes("bindTaskSpace"), false, "Project selector must not mutate Space");
  assert.ok(tasksSource.includes("task.projectId === projectId"), "Project tasks derive from Task.projectId");
  assert.ok(workspaceSource.includes("startProjectTask") || newTaskSource.includes("startProjectTask"));
  assert.ok(newTaskSource.includes("projectLocked") || newTaskSource.includes("project-locked-context"));
  assert.equal(workspaceSource.includes("project_tasks"), false, "Project detail must not invent a relation table");
  assert.equal(projectsPageSource.includes("ProjectDetailModal"), false, "Legacy ProjectDetailModal must be removed");

  await db.writeTaskRecord({ id: "audit-task", title: "Audit", updatedAt: 1 });
  const runningAudit = await recordAudit(auditRepository, {
    workingDirectory: root,
    taskId: "audit-task",
    userMessageId: "audit-user",
    assistantMessageId: "audit-assistant",
    status: "running",
    startedAt: 10,
    assemblyHash: "hash-a",
    mode: "coding",
    resolvedInstructions: [],
    resolvedCapabilities: [],
    warnings: [],
  });
  auditRepository.finish(runningAudit.taskId, runningAudit.executionId, "failed", "expected failure");
  assert.equal((await auditRepository.readList("audit-task", 1))[0]?.status, "failed");
  assert.equal((await auditRepository.readList("audit-task", 1))[0]?.error, "expected failure");
  assert.equal((await auditRepository.readList("audit-task", 1))[0]?.workingDirectory, root);
  const longContent = "sensitive-resource:" + "x".repeat(12_000);
  const compactedAudit = await recordAudit(auditRepository, {
    taskId: "audit-task",
    userMessageId: "compact-user",
    assistantMessageId: "compact-assistant",
    status: "completed",
    startedAt: 11,
    completedAt: 12,
    assemblyHash: "hash-compact",
    mode: "coding",
    resolvedInstructions: [{
      id: "projectResources",
      title: "Project resources",
      source: "project",
      sourceId: "proj-compacted",
      chars: longContent.length,
      content: longContent,
    }],
    resolvedCapabilities: [],
    warnings: [],
  });
  assert.equal(compactedAudit.resolvedInstructions[0]?.storage, "excerpt");
  assert.ok((compactedAudit.resolvedInstructions[0]?.storedChars ?? Infinity) < longContent.length);
  assert.equal(compactedAudit.resolvedInstructions[0]?.content.includes(longContent), false);
  assert.equal(compactedAudit.resolvedInstructions[0]?.contentHash.length, 64);
  assert.ok(compactedAudit.storageBytes < Buffer.byteLength(longContent));
  const sanitized = sanitizeRuntimeAuditSnapshot(compactedAudit) as { instructions: Array<Record<string, unknown>> };
  assert.equal("content" in sanitized.instructions[0]!, false, "Redacted export must omit instruction bodies");
  const changedForDiff = { ...compactedAudit, assemblyHash: "hash-next", mode: "general" as const };
  assert.ok(diffRuntimeAuditSnapshots(compactedAudit, changedForDiff).some((change) => change.startsWith("Mode:")));
  const capabilityAddedForDiff = {
    ...compactedAudit,
    resolvedCapabilities: [{
      id: "opendesign",
      kind: "mcp" as const,
      enabled: false,
      sources: [{ source: "mode" as const, sourceId: "coding", decision: "denied" as const }],
      reason: "mode_not_supported",
    }],
  };
  assert.ok(
    diffRuntimeAuditSnapshots(compactedAudit, capabilityAddedForDiff)
      .includes("mcp:opendesign: added (disabled)"),
    "Snapshot diff must distinguish a newly added disabled capability from disabled -> disabled",
  );
  for (let index = 0; index < 105; index += 1) {
    await captureAudit(auditRepository, {
      taskId: "audit-task",
      userMessageId: `user-${index}`,
      assistantMessageId: `assistant-${index}`,
      status: "completed",
      startedAt: index,
      completedAt: index + 1,
      assemblyHash: `hash-${index}`,
      mode: "coding",
      resolvedInstructions: [],
      resolvedCapabilities: [],
      warnings: [],
    }, `audit-task-${index}`);
  }
  await auditRepository.flush("audit-task");
  assert.equal(
    (await auditRepository.readList("audit-task", 200)).length,
    50,
    "Runtime audit retention must keep at most 50 executions per Task",
  );
  assert.ok(await auditRepository.clearSaved("audit-task") > 0);
  assert.equal((await auditRepository.readList("audit-task")).length, 0);
  await db.writeTaskRecord({ id: "audit-budget-task", title: "Audit Budget", updatedAt: 1 });
  const oldAudit = await recordAudit(auditRepository, {
    taskId: "audit-budget-task", userMessageId: "old", assistantMessageId: "old-a",
    status: "completed", startedAt: 1, completedAt: 2, assemblyHash: "old", mode: "coding",
    resolvedInstructions: [], resolvedCapabilities: [], warnings: ["old"],
  });
  if (!useNative) {
    // Only the host fixture can backdate a row; Core has no rewrite path for created_at.
    db.connection.prepare("UPDATE task_runtime_context_snapshots SET created_at = ? WHERE id = ?")
      .run(Date.now() - 91 * 24 * 60 * 60 * 1000, oldAudit.id);
  }
  for (let index = 0; index < 30; index += 1) {
    await captureAudit(auditRepository, {
      taskId: "audit-budget-task", userMessageId: `budget-u-${index}`, assistantMessageId: `budget-a-${index}`,
      status: "completed", startedAt: index, completedAt: index + 1, assemblyHash: `budget-${index}`, mode: "coding",
      resolvedInstructions: [], resolvedCapabilities: [], warnings: ["w".repeat(100_000)],
    }, `audit-budget-${index}`);
  }
  await auditRepository.flush("audit-budget-task");
  const budgetedAudits = await auditRepository.readList("audit-budget-task", 100);
  if (!useNative) assert.equal(budgetedAudits.some((snapshot) => snapshot.id === oldAudit.id), false, "90-day retention must prune old Audit");
  assert.ok(budgetedAudits.length < 30 && budgetedAudits.length >= 1, "Byte budget must prune oldest Audit records");
  assert.ok(await auditRepository.clearSaved() >= budgetedAudits.length, "Global Audit cleanup must remove all tasks");

  // Core serves one database per data directory, so the restart fixture gets its own sandbox.
  const restartRoot = join(root, "restart");
  mkdirSync(restartRoot, { recursive: true });
  const restartPath = join(restartRoot, "app.db");
  if (useNative) {
    let reopened = await openDatabase(restartPath);
    const createdAgain = await new ProjectService(
      new ProjectRepository(reopened.fixtureConnection, reopened.runtimeAuditReader),
      new MemoryService(reopened, { semantic: false }),
    ).createAsync({ name: "Restart Project", instructions: "Persist me" });
    await reopened.writeTaskRecord({
      id: "restart-task",
      title: "Restart Task",
      updatedAt: 1,
      projectId: createdAgain.id,
    });
    await reopened.runtimeAuditReader?.close();
    reopened.close();
    reopened = await openDatabase(restartPath);
    try {
      const restoredService = new ProjectService(
        new ProjectRepository(reopened.fixtureConnection, reopened.runtimeAuditReader),
        new MemoryService(reopened, { semantic: false }),
      );
      assert.equal((await restoredService.readDetails(createdAgain.id))?.instructions, "Persist me");
      assert.equal((await reopened.readTask("restart-task"))?.projectId, createdAgain.id);
    } finally {
      await reopened.runtimeAuditReader?.close();
      reopened.close();
      await shutdownCoreWorker(restartRoot, restartPath);
    }
  } else {
    const beforeRestart = new AppDatabase(restartPath);
    const restartService = new ProjectService(
      new ProjectRepository(beforeRestart.connection),
      new MemoryService(beforeRestart, { semantic: false }),
    );
    const restartProject = restartService.create({ name: "Restart Project", instructions: "Persist me" });
    beforeRestart.upsertTask({
      id: "restart-task",
      title: "Restart Task",
      updatedAt: 1,
      projectId: restartProject.id,
    });
    beforeRestart.connection.close();
    const afterRestart = new AppDatabase(restartPath);
    try {
      const restoredProject = new ProjectRepository(afterRestart.connection).get(restartProject.id);
      assert.equal(restoredProject?.instructions, "Persist me");
      assert.equal(afterRestart.getTask("restart-task")?.projectId, restartProject.id);
    } finally {
      afterRestart.connection.close();
    }
  }

  if (!useNative) await checkHostDatabaseFormatHandling();
  await checkEditorWrites();
  await checkDiscussionPosts();
  await checkSoulProfile();
  await checkProjectPins();
  console.log("PASS  Project CRUD/policies, Task binding and concurrent editor writes");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await db.runtimeAuditReader?.close();
  db.close();
  if (useNative) await shutdownCoreWorker(root, appPath);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* supervised Core may still hold the directory */ }
}
