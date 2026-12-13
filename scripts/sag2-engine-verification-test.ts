import assert from "node:assert/strict";
import { AppDatabase } from "../src/main/db/AppDatabase";
import {
  SagChunkStore,
  SagRetriever,
  annotateRelativeDates,
  tokenizeForSag,
} from "../src/main/memory/sag";

const db = new AppDatabase(":memory:");
const store = new SagChunkStore(db);
const retriever = new SagRetriever(db);

try {
  // 1. Chinese tokenization supports 2-char queries against compound Chinese words
  const tokens = tokenizeForSag("差旅报销流程需要在每月25日前提交财务审批");
  assert.ok(tokens.includes("报销"), "Tokenizer must emit 2-char Chinese term");

  // 2. Multi-hop cross-session recall via zero-LLM seed expansion
  const scope = "dots";
  const t1 = Date.UTC(2026, 10, 10, 9, 0, 0);
  const t2 = Date.UTC(2026, 11, 8, 15, 30, 0);
  store.upsertSource({
    scopeKey: scope,
    sourceKind: "dots_turn",
    sourceId: "turn-1",
    title: "客户沟通",
    text: "昨天和张总确认了 WA-900 仪器的初步报价为 12 万元，含税。",
    createdAt: t1,
  });
  store.upsertSource({
    scopeKey: scope,
    sourceKind: "dots_note",
    sourceId: "note-1",
    title: "价格调整记录",
    text: "WA-900 仪器最终成交价调整为 10.8 万元，交付周期压缩到 20 天。",
    createdAt: t2,
  });
  store.upsertSource({
    scopeKey: scope,
    sourceKind: "dots_turn",
    sourceId: "turn-noise",
    title: "无关闲聊",
    text: "今天中午吃了一碗牛肉面，味道不错。",
    createdAt: t2,
  });

  // Query mentions "张总" (in turn-1), seed expansion extracts "wa-900" and pulls note-1 in Round 2!
  const hits = await retriever.retrieve({
    query: "张总 报价",
    scopeKeys: [scope],
    enableSemanticRerank: false,
    limit: 5,
  });
  const sourceIds = hits.map((h) => h.chunk.sourceId);
  assert.ok(sourceIds.includes("turn-1"), "Round 1 must match direct seed turn-1");
  assert.ok(sourceIds.includes("note-1"), "Round 2 seed expansion via WA-900 must pull bridge note-1");
  assert.ok(!sourceIds.includes("turn-noise"), "Unrelated chunk must not be recalled");

  // 3. Read-time relative date annotation
  const turn1Hit = hits.find((h) => h.chunk.sourceId === "turn-1")!;
  assert.ok(turn1Hit.annotatedText.includes("昨天(2026-11-09)"), "Relative date must be annotated against chunk createdAt");
  assert.ok(annotateRelativeDates("yesterday we met", t1).includes("yesterday(2026-11-09)"));

  // 4. Tombstone soft-delete removes chunk from FTS5 immediately
  const removed = store.softDeleteBySource(scope, "dots_note", "note-1");
  assert.equal(removed, 1);
  const afterForget = await retriever.retrieve({
    query: "10.8 万元",
    scopeKeys: [scope],
    enableSemanticRerank: false,
    limit: 5,
  });
  assert.ok(!afterForget.some((h) => h.chunk.sourceId === "note-1"), "Forgotten chunk must never be recalled");

  // 5. Zero-LLM backfill from memory_turns
  db.connection.prepare(
    `INSERT INTO memory_turns (id, task_id, user_text, assistant_text, content_hash, captured_at, extraction_state, attempt_count, metadata_json)
     VALUES ('mturn_backfill_1', 'mybuddy-dots', '报销发票什么时候交？', '每月25日前提交。', 'hash_bf_1', ?, 'completed', 1, '{}')`,
  ).run(t2);
  const bf = store.backfillFromMemoryTurns("mybuddy-dots", scope);
  assert.equal(bf.scanned, 1);
  assert.equal(bf.upserted, 1);
  const cjk2Hits = await retriever.retrieve({
    query: "报销",
    scopeKeys: [scope],
    enableSemanticRerank: false,
    limit: 5,
  });
  assert.equal(cjk2Hits[0]?.chunk.sourceId, "mturn_backfill_1", "2-char Chinese query must recall backfilled turn");

  console.log("PASS: sag2-engine-verification-test (tokenizer, 2-hop expansion, temporal, tombstone, backfill)");
} finally {
  db.close();
}
