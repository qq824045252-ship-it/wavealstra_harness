import assert from "node:assert/strict";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { MemoryService } from "../src/main/memory/MemoryService";
import { DOTS_TASK_ID } from "../src/shared/dots";
import type { MemoryScopeType, MemorySearchRequest } from "../src/shared/memory-kernel";

// Real MemoryService and SQLite behavior; no model/mock retrieval or production data.
const db = new AppDatabase(":memory:");
try {
  db.connection.prepare("INSERT INTO projects(id,name,created_at,updated_at,archived,resource_budget_chars) VALUES('p1','Project',1,1,0,128000)").run();
  const root = db.createSpace({ name: "Root" });
  const child = db.createSpace({ name: "Child", parentId: root.id });
  db.upsertTask({ id: "t1", title: "t1", projectId: "p1", spaceId: child.id, updatedAt: 1 });
  db.upsertTask({ id: "t2", title: "t2", projectId: "p1", spaceId: root.id, updatedAt: 1 });

  const memory = new MemoryService(db, { semantic: false });
  const chain = memory.resolveScopeChain({ taskId: "t1" });
  assert.deepEqual(chain.map(item => [item.scopeType, item.scopeId ?? null]),
    [["task", "t1"], ["project", "p1"], ["workspace", child.id], ["workspace", root.id], ["global", null]],
    "surviving scope chain is task/project/workspace/global only");
  assert.equal(chain.some(item => ["work", "bot", "team", "conversation"].includes(item.scopeType)), false);
  assert.deepEqual(memory.resolveScopeChain({ taskId: "t1", includeInherited: false }).map(item => [item.scopeType, item.scopeId ?? null]),
    [["task", "t1"], ["project", "p1"], ["workspace", child.id], ["global", null]]);
  assert.deepEqual(memory.resolveScopeChain({ taskId: "t1", scopeTypes: ["project"] }).map(item => item.scopeId), ["p1"]);

  const atom = (scopeType: MemoryScopeType, scopeId?: string) => memory.create({
    kind: "fact", title: `${scopeType}-${scopeId ?? "public"}`, content: `Unique fact for ${scopeType} ${scopeId ?? "public"}`,
    scopeType, scopeId, sourceType: "user", explicit: true, confidence: 1,
  });
  const taskMemory = atom("task", "t1");
  const projectMemory = atom("project", "p1");
  const childMemory = atom("workspace", child.id);
  const rootMemory = atom("workspace", root.id);
  const globalMemory = atom("global");
  const otherTaskMemory = atom("task", "t2");
  const visible = (request: MemorySearchRequest) => new Set(memory.search({ ...request, limit: 100 }).map(hit => hit.memory.id));
  const seen = visible({ taskId: "t1" });
  for (const expected of [taskMemory, projectMemory, childMemory, rootMemory, globalMemory]) assert(seen.has(expected.id));
  assert(!seen.has(otherTaskMemory.id), "another task's memory stays isolated");
  assert(!visible({ taskId: "t1", scopeTypes: ["project"] }).has(taskMemory.id));
  assert.deepEqual([...visible({})].sort(), [globalMemory.id].sort(), "context-free reads only join global scope");

  // Gateway task memory keeps the Dots task fallback only while its binding is active.
  db.connection.exec(`CREATE TABLE IF NOT EXISTS gateway_dots_bindings(id TEXT PRIMARY KEY, active INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS gateway_dots_tasks(task_id TEXT PRIMARY KEY, binding_id TEXT NOT NULL);`);
  const gatewayTask = `gateway-chat-${"a".repeat(64)}`;
  db.connection.prepare("INSERT INTO gateway_dots_bindings(id,active) VALUES('binding-dots',1)").run();
  db.connection.prepare("INSERT INTO gateway_dots_tasks(task_id,binding_id) VALUES(?,?)").run(gatewayTask, "binding-dots");
  assert.deepEqual(memory.resolveScopeChain({ taskId: gatewayTask }).map(item => [item.scopeType, item.scopeId ?? null]),
    [["task", gatewayTask], ["task", DOTS_TASK_ID]]);
  db.connection.prepare("UPDATE gateway_dots_bindings SET active=0 WHERE id='binding-dots'").run();
  assert.deepEqual(memory.resolveScopeChain({ taskId: gatewayTask }).map(item => [item.scopeType, item.scopeId ?? null]),
    [["task", gatewayTask]]);
  console.log("Assistant scope behavior passed: task/project/workspace/global chain, inherited workspace roots, filtered/Dots gateway scopes, no synthesized Bot/Work/team scopes");
} finally { db.close(); }
