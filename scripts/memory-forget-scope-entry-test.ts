import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { MemoryService } from "../src/main/memory/MemoryService";
import { MemoryPipelineManager } from "../src/main/memory/MemoryPipelineManager";
import type { MemoryCandidateDto, MemoryScopeType, MemorySearchRequest, MemoryTurnDto } from "../src/shared/memory-kernel";

// Real database, scope graph, MemoryService, persisted L0 and public review entry.
// Candidate JSON is controlled input: this is not model extraction / UI acceptance.
// Task scope cannot legitimately span distinct tasks; that cross-conversation
// case is intentionally excluded, not made to pass by injecting a hint.
const A = { title: "AsterPreference", content: "AsterPreference 的标记是紫杉7319" };
const B = { title: "HeliosCalibration", content: "HeliosCalibration 的标记是青丘8264" };
const BPending = { title: "HeliosMeasurementUnit", content: "HeliosMeasurementUnit 的默认单位为毫秒" };
type Layout = "same-message" | "different-message" | "different-conversation";
const scopes: MemoryScopeType[] = ["project", "workspace", "task", "global"];
let cases = 0;
for (const scopeType of scopes) for (const layout of ["same-message", "different-message", "different-conversation"] as Layout[]) {
  if (layout === "different-conversation" && scopeType === "task") continue;
  const db = new AppDatabase(":memory:");
  try {
    for (const id of ["project-owner", "project-outsider"]) db.connection.prepare(
      "INSERT INTO projects(id,name,created_at,updated_at,archived,resource_budget_chars) VALUES(?,?,1,1,0,128000)").run(id, id);
    const space = db.createSpace({ name: "owner workspace" }), otherSpace = db.createSpace({ name: "other workspace" });
    for (const [id, projectId, spaceId] of [["task-one", "project-owner", space.id], ["task-two", "project-owner", space.id],
      ["task-other", "project-outsider", otherSpace.id]]) db.upsertTask({ id, projectId, spaceId, title: id, status: "completed", updatedAt: 1 });
    const ids: Record<string, string | undefined> = { project: "project-owner", workspace: space.id,
      task: "task-one", global: undefined };
    const contexts: Record<string, MemorySearchRequest> = { project: { taskId: "task-one" },
      workspace: { taskId: "task-one" }, task: { taskId: "task-one" }, global: {} };
    const outsiders: Record<string, MemorySearchRequest> = { project: { taskId: "task-other" },
      workspace: { taskId: "task-other" }, task: { taskId: "task-other" }, global: { botId: "outsider" } };
    const scopeId = ids[scopeType], context = { ...contexts[scopeType], scopeTypes: [scopeType], includeInherited: false };
    const outsider = { ...outsiders[scopeType], scopeTypes: [scopeType], includeInherited: false };
    const memory = new MemoryService(db, { semantic: false }), pipeline = new MemoryPipelineManager(db);
    const source1 = "task-one";
    const source2 = layout === "different-conversation" ? "task-two" : source1;
    const capture = (taskId: string, text: string): MemoryTurnDto => pipeline.capture({ taskId, sessionId: taskId,
      userMessageId: randomUUID(), userText: text, assistantText: "", metadata: {} }).turn;
    const turnA = capture(source1, layout === "same-message" ? `${A.content}；${B.content}；${BPending.content}。` : `${A.content}。`);
    const turnB = layout === "same-message" ? turnA : capture(source2, `${B.content}；${BPending.content}。`);
    const create = (fact: typeof A, turn: MemoryTurnDto) => memory.create({ scopeType, scopeId, kind: "fact", sourceType: "user", explicit: true,
      title: fact.title, content: fact.content, confidence: 1, evidence: [{ evidenceKind: "conversation", refId: turn.id,
        excerpt: `用户：${turn.userText}\n助手：` }] });
    const atomA = create(A, turnA), atomB = create(B, turnB);
    assert(memory.search({ ...context, query: A.title }).some(hit => hit.memory.id === atomA.id));
    assert(memory.search({ ...context, query: B.title }).some(hit => hit.memory.id === atomB.id));
    // Legacy unshared global facts are intentionally inaccessible to Bot contexts.
    assert.equal(memory.getForRecall(atomB.id, outsider), undefined, `${scopeType} must not expose B outside its scope`);
    const stage = (fact: typeof A, turn: MemoryTurnDto): string => {
      const candidate: MemoryCandidateDto = { id: randomUUID(), taskId: turn.taskId, kind: "fact", title: fact.title, content: fact.content,
        scopeType, scopeId, confidence: 1, importance: 1, explicit: true, operationHint: "create", status: "needs_review", createdAt: turn.capturedAt,
        rawJson: JSON.stringify({ sourceTurnIds: [turn.id], userEvidence: fact.content }) };
      memory.repository.insertCandidate(candidate);
      return candidate.id;
    };
    // Both candidates are persisted before deletion, modelling delayed review/retry.
    const candidateA = stage(A, turnA), candidateB = stage(B, turnB), candidatePendingB = stage(BPending, turnB);
    assert.deepEqual(memory.detachScope(atomA.id, scopeType, scopeId), { detached: true, forgotten: true });
    assert.equal(memory.get(atomA.id), undefined);
    assert.equal(memory.getForRecall(atomA.id, context), undefined);
    assert(!memory.search({ ...context, query: A.title }).some(hit => hit.memory.content.includes("紫杉7319")));
    const recalledB = memory.getForRecall(atomB.id, context);
    assert(recalledB?.content.includes("青丘8264"));
    assert(!JSON.stringify(recalledB).includes("紫杉7319"), "retained B recall evidence must not leak withdrawn A");
    assert.equal(memory.resolveCandidateReview(candidateA, "approve").status, "rejected", "delayed A cannot revive even via approval");
    // Exact duplicates are rejected with resolvedMemoryId after eligible evidence is
    // attached. A withdrawal rejection has no memoryId. Assert both paths distinctly.
    assert.deepEqual(memory.resolveCandidateReview(candidateB, "approve"), { status: "rejected", memoryId: atomB.id },
      "eligible duplicate B must reach reconciliation, not source withdrawal");
    const pendingB = memory.resolveCandidateReview(candidatePendingB, "approve");
    assert.equal(pendingB.status, "committed", "unrelated old unextracted B remains eligible");
    assert(pendingB.memoryId);
    const newlyRecalledB = memory.getForRecall(pendingB.memoryId, context);
    assert.equal(newlyRecalledB?.content, BPending.content);
    assert(!JSON.stringify(newlyRecalledB).includes("紫杉7319"), "new B evidence cannot resurrect A");
    assert.equal(memory.getForRecall(pendingB.memoryId, outsider), undefined);
    assert(memory.search({ ...context, query: B.title }).some(hit => hit.memory.id === atomB.id));
    assert.equal(memory.getForRecall(atomB.id, outsider), undefined, "deletion/review cannot widen the original read scope");
    assert.equal(memory.repository.getCandidate(candidateA)?.status, "rejected");
    assert.equal((db.connection.prepare("SELECT resolved_memory_id FROM memory_candidates WHERE id=?").get(candidateB) as { resolved_memory_id: string }).resolved_memory_id, atomB.id);
    assert.equal(memory.repository.getCandidate(candidatePendingB)?.status, "committed");
    assert.equal((db.connection.prepare("SELECT count(*) n FROM memory_forget_watermarks").get() as { n: number }).n, 0,
      "one-record detach must not create a coarse scope cutoff");
    cases++; console.log(`PASS #41 service/candidate scope=${scopeType} layout=${layout}`);
  } finally { db.close(); }
}
assert.equal(cases, 11);
console.log("memory-forget-scope-entry-test: PASS (11 real service/review cases; no real model or UI)");
