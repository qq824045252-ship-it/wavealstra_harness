import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOTS_TASK_ID } from "../src/shared/dots";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { MemoryService } from "../src/main/memory/MemoryService";
import { DOTS_SAG_SCOPE } from "../src/main/memory/sag";
import { resolvePinnedMemoryRules } from "../src/main/memory/PinnedMemoryRules";

const root = mkdtempSync(join(tmpdir(), "mybuddy-sag2-dots-"));
const db = new AppDatabase(":memory:");
const memory = new MemoryService(db, { semantic: false });

try {
  db.openDots();
  const ws = db.createSpace({ name: "商务报价空间" });
  const t1 = Date.UTC(2026, 10, 5, 10, 0, 0);
  const t2 = Date.UTC(2026, 11, 1, 14, 0, 0);
  const t3 = Date.UTC(2026, 11, 10, 16, 0, 0);

  // 1. Dots omnichannel ingestion: turn + note + task_outcome + resident_snapshot
  memory.sag.ingestDotsTurn({
    id: "turn_wa",
    userText: "昨天和王总沟通了 GX-300 项目的付款节点",
    assistantText: "已记录，首付 30%。",
    capturedAt: t1,
  });
  memory.sag.ingestDotsNote({
    id: "note_wa",
    title: "GX-300 客户备注",
    content: "王总要求 GX-300 发票必须开具 13% 增值税专用发票。",
    updatedAt: t2,
  });
  memory.sag.ingestTaskOutcome({
    taskId: "task_quote_1",
    title: "GX-300 报价单定稿",
    summary: "已交付 GX-300 最终报价单 v4，总价 28.5 万元含税。",
    completedAt: t3,
  });
  memory.sag.ingestResidentSnapshot({
    source: "imap",
    refId: "uid-901",
    title: "Re: GX-300 交期确认",
    text: "王总邮件回复确认 GX-300 交期为 2026-12-28 前到货。",
    capturedAt: t3,
  });

  const omni = await memory.sag.retrieveDotsEvidence("王总 GX-300 报价 交期", {
    limit: 8,
    enableSemanticRerank: false,
  });
  const kinds = new Set(omni.hits.map((h) => h.chunk.sourceKind));
  assert.ok(kinds.has("dots_turn"), "Dots omnichannel recall must include dots_turn");
  assert.ok(kinds.has("dots_note"), "Dots omnichannel recall must include dots_note");
  assert.ok(kinds.has("task_outcome"), "Dots omnichannel recall must include task_outcome");
  assert.ok(kinds.has("resident_snapshot"), "Dots omnichannel recall must include resident_snapshot");
  assert.ok(omni.text.includes("昨天(2026-11-04)"), "Omnichannel recall must carry absolute temporal annotation");

  // 2. Working-mode SAG-Wiki incremental workspace doc sync + deletion cleanup
  const docPath = join(root, "报价口径.md");
  writeFileSync(docPath, "# 报价口径\n所有渠道代理商统一九折，华东区满 50 万额外返点 3%。\n", "utf8");
  const sync1 = memory.sag.syncWorkspaceDocs(ws.id, root);
  assert.equal(sync1.scannedFiles, 1);
  assert.ok(sync1.upsertedChunks >= 1);

  const wsEvidence = await memory.sag.retrieveWorkspaceEvidence(ws.id, "返点 代理商", {
    includeDotsReadOnly: false,
    enableSemanticRerank: false,
  });
  assert.equal(wsEvidence.hits[0]?.chunk.sourceKind, "workspace_doc");
  assert.ok(wsEvidence.text.includes("额外返点 3%"));

  // Privacy gate: an ordinary task may only read its own workspace archive; the Dots
  // personal archive stays invisible unless the caller explicitly opts in.
  const dotsArchive = await memory.sag.retrieveWorkspaceEvidence(ws.id, "王总 GX-300 发票", {
    includeDotsReadOnly: false,
    enableSemanticRerank: false,
  });
  assert.ok(!dotsArchive.hits.some((hit) => hit.chunk.sourceKind.startsWith("dots_")),
    "ordinary workspace recall must not reach the Dots archive");
  const optedIn = await memory.sag.retrieveWorkspaceEvidence(ws.id, "王总 GX-300 发票", {
    includeDotsReadOnly: true,
    enableSemanticRerank: false,
  });
  assert.ok(optedIn.hits.some((hit) => hit.chunk.sourceKind.startsWith("dots_")),
    "the Dots archive is reachable only through an explicit opt-in");

  unlinkSync(docPath);
  const sync2 = memory.sag.syncWorkspaceDocs(ws.id, root);
  assert.equal(sync2.removedSources, 1, "Deleted workspace doc must be tombstoned on next sync");
  const afterDelete = await memory.sag.retrieveWorkspaceEvidence(ws.id, "返点 代理商", {
    includeDotsReadOnly: false,
    enableSemanticRerank: false,
  });
  assert.equal(afterDelete.hits.length, 0, "Tombstoned workspace doc must not be recalled");

  // 3. Layer 1 Supersede-on-Write: updating an explicit preference supersedes conflicting old rule
  const oldRule = memory.upsertPinnedRuleWithSupersede({
    kind: "preference",
    title: "汇报格式偏好",
    content: "每周汇报默认使用英文长段落。",
    scopeType: "task",
    scopeId: DOTS_TASK_ID,
    importance: 2,
    explicit: true,
    sourceType: "user",
  });
  const newRule = memory.upsertPinnedRuleWithSupersede({
    kind: "preference",
    title: "汇报格式偏好",
    content: "每周汇报默认使用简体中文三行要点。",
    scopeType: "task",
    scopeId: DOTS_TASK_ID,
    importance: 2,
    explicit: true,
    sourceType: "user",
  });
  assert.notEqual(newRule.record.id, oldRule.record.id);
  assert.ok(newRule.supersededIds.includes(oldRule.record.id), "Conflicting Layer 1 rule must be superseded automatically");
  assert.equal(memory.get(oldRule.record.id)?.status, "superseded");
  const pinned = resolvePinnedMemoryRules(memory, { taskId: DOTS_TASK_ID });
  assert.ok(pinned.items.some((i) => i.id === newRule.record.id));
  assert.ok(!pinned.items.some((i) => i.id === oldRule.record.id), "Superseded rule must not remain in Layer 1");

  // 4. Forget matching SAG chunks
  const forgotten = await memory.sag.forgetMatching(DOTS_SAG_SCOPE, { query: "GX-300 交期" });
  assert.ok(forgotten >= 1);

  console.log("PASS: sag2-dots-upgrade-test (omnichannel recall, SAG-Wiki sync/delete, Layer 1 supersede, tombstone forget)");
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
