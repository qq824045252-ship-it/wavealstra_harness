import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { MemoryService } from "../src/main/memory/MemoryService";
import { MemoryPipelineManager } from "../src/main/memory/MemoryPipelineManager";
import { MemoryRepository } from "../src/main/memory/MemoryRepository";
import { MemoryGatewayService } from "../src/main/memory/MemoryGatewayService";
import { MemoryGardenerResident } from "../src/main/dots/residents/MemoryGardenerResident";
import { extractCandidates } from "../src/main/memory/MemoryCandidateExtraction";
import { parseMemoryExpiry, parseMemoryTimestamp } from "../src/main/memory/MemoryTemporal";

const root = mkdtempSync(join(tmpdir(), "mybuddy-memory-upgrade-"));
const dbPath = join(root, "app.db");

async function main() {
  const db = new AppDatabase(dbPath);
  try {
    const space = db.createSpace({ id: "ws-upgrade", name: "Upgrade Space" });
    db.upsertTask({
      id: "task-upgrade",
      title: "Upgrade Task",
      spaceId: space.id,
      status: "in_progress",
      updatedAt: Date.now(),
    });

    const memory = new MemoryService(db, { semantic: false });
    const repo = new MemoryRepository(db);
    const now = Date.now();
    const DAY = 86_400_000;

    // -----------------------------------------------------------------------
    // 1. Temporal grounding: eventTime, validUntil expiry, asOf point-in-time
    // -----------------------------------------------------------------------
    const parsedCandidates = extractCandidates(JSON.stringify({
      candidates: [
        {
          kind: "progress",
          title: "下周固件评审会议",
          content: "明天下午三点评审 FPGA 固件 v2.1。",
          scopeType: "workspace",
          confidence: 0.9,
          importance: 1,
          explicit: false,
          operationHint: "create",
          eventTime: "2026-12-05T10:00:00Z",
          expiresAt: "2026-12-06",
          userEvidence: "明天下午三点评审 FPGA 固件 v2.1",
        },
        {
          kind: "fact",
          title: "支付团队规模补充",
          content: "Alex 负责支付核心模块，带领 5 人研发团队。",
          scopeType: "workspace",
          confidence: 0.92,
          importance: 2,
          explicit: false,
          operationHint: "extends",
          replaces: "Alex 任职信息",
          userEvidence: "Alex 负责支付核心模块，带领 5 人研发团队",
        },
      ],
    }));
    assert.equal(parsedCandidates.length, 2);
    assert.equal(parsedCandidates[0]!.eventTime, "2026-12-05T10:00:00Z");
    assert.equal(parsedCandidates[0]!.expiresAt, "2026-12-06");
    assert.equal(parsedCandidates[1]!.operationHint, "extends");
    assert.ok(parseMemoryTimestamp("2026-12-05T10:00:00Z"));
    assert.ok(parseMemoryExpiry("2026-12-06")! > parseMemoryTimestamp("2026-12-06")!);

    const expiring = memory.create({
      kind: "progress",
      title: "临时评审日程",
      content: "FPGA 固件评审临时会议。",
      scopeType: "workspace",
      scopeId: space.id,
      validFrom: now - DAY,
      validUntil: now + 2 * DAY,
      metadata: { eventTime: now - DAY },
    });

    // Visible today, automatically filtered out after expiry via asOf
    const activeToday = memory.search({ taskId: "task-upgrade", query: "FPGA 固件评审", asOf: now });
    assert.equal(activeToday.some((h) => h.memory.id === expiring.id), true, "active before validUntil");
    const afterExpiry = memory.search({ taskId: "task-upgrade", query: "FPGA 固件评审", asOf: now + 3 * DAY });
    assert.equal(afterExpiry.some((h) => h.memory.id === expiring.id), false, "expired after validUntil");

    // MemoryGardenerResident surfaces expired valid_until records in stale()
    const gardener = new MemoryGardenerResident({
      settings: () => ({ enabled: true, checkDays: 7, staleDays: 90, duplicateThreshold: 0.8 }),
      db: { query: <T>(sql: string, params: readonly unknown[] = []) => db.connection.prepare(sql).all(...params) as T[] },
      now: () => now + 3 * DAY,
    });
    assert.equal(gardener.stale().some((row) => row.id === expiring.id), true, "gardener flags expired valid_until");

    // -----------------------------------------------------------------------
    // 2. 1-hop Graph Relation Expansion (SUPPORTS + CONTRADICTS)
    // -----------------------------------------------------------------------
    const baseFact = memory.create({
      kind: "fact",
      title: "部署架构基线",
      content: "核心后端服务默认部署在杭州主集群。",
      scopeType: "workspace",
      scopeId: space.id,
      importance: 2,
    });
    const supportingDetail = memory.create({
      kind: "fact",
      title: "边缘缓存节点配置",
      content: "Redis 哨兵采用 3 节点高可用拓扑，TTL 设为 600 秒。",
      scopeType: "workspace",
      scopeId: space.id,
      importance: 1,
    });
    const contradictingFact = memory.create({
      kind: "decision",
      title: "海外节点切换争议",
      content: "新加坡备用集群暂时不接管写流量。",
      scopeType: "workspace",
      scopeId: space.id,
      importance: 2,
    });

    repo.addRelation({
      id: "mrel-support-1",
      fromMemoryId: supportingDetail.id,
      relation: "SUPPORTS",
      toMemoryId: baseFact.id,
      createdAt: now,
    });
    repo.addRelation({
      id: "mrel-conflict-1",
      fromMemoryId: contradictingFact.id,
      relation: "CONTRADICTS",
      toMemoryId: baseFact.id,
      createdAt: now,
    });

    // Query matches ONLY baseFact lexically, yet 1-hop expansion pulls both SUPPORTS & CONTRADICTS neighbors
    const expandedHits = await memory.searchHybrid({
      taskId: "task-upgrade",
      query: "杭州主集群",
      limit: 10,
    });
    assert.equal(expandedHits.some((h) => h.memory.id === baseFact.id), true, "seed hit present");
    const supHit = expandedHits.find((h) => h.memory.id === supportingDetail.id);
    const conflictHit = expandedHits.find((h) => h.memory.id === contradictingFact.id);
    assert.ok(supHit, "1-hop SUPPORTS neighbor expanded");
    assert.equal(supHit!.relationContext?.via, "SUPPORTS");
    assert.ok(conflictHit, "1-hop CONTRADICTS neighbor expanded");
    assert.equal(conflictHit!.relationContext?.via, "CONTRADICTS");
    assert.equal(conflictHit!.reasons.includes("conflict-warning"), true);

    // Opt-out via includeRelations: false keeps only direct matches
    const directOnly = await memory.searchHybrid({
      taskId: "task-upgrade",
      query: "杭州主集群",
      includeRelations: false,
      limit: 10,
    });
    assert.equal(directOnly.some((h) => h.memory.id === supportingDetail.id), false, "includeRelations=false disables expansion");

    // -----------------------------------------------------------------------
    // 3. Dynamic Working Profile in MemoryContextProjection
    // -----------------------------------------------------------------------
    const recentDecision = memory.create({
      kind: "decision",
      title: "本周优先完成信号采样校准",
      content: "先收敛 ADC 温漂误差再启动外壳打样。",
      scopeType: "workspace",
      scopeId: space.id,
      importance: 3,
      metadata: { eventTime: now - 3_600_000 },
    });

    const ctx = memory.resolveContext({
      taskId: "task-upgrade",
      query: "杭州主集群",
      budgetChars: 6000,
    });
    assert.ok(ctx.dynamicProfile, "dynamicProfile attached to ResolvedMemoryContext");
    assert.equal(ctx.dynamicProfile!.items.some((item) => item.id === recentDecision.id), true, "recent decision in dynamic profile");
    assert.match(ctx.text, /Dynamic 近期动态/, "dynamic profile rendered into context text");
    assert.match(ctx.text, /conflict with L1/, "contradiction badge rendered into context text");

    // -----------------------------------------------------------------------
    // 4. Dual-Lane Dreaming (instant vs dynamic micro-batching)
    // -----------------------------------------------------------------------
    const dynPipeline = new MemoryPipelineManager(db, {
      mode: "dynamic",
      batchSize: 3,
      maxWaitMs: 60_000,
      instantOnExplicit: true,
      instantOnProcedure: true,
    });

    const t1 = dynPipeline.capture({
      taskId: "task-upgrade",
      assistantMessageId: "dyn-a1",
      userText: "我们先看一下日志里的延迟分布。",
      assistantText: "好的。",
      capturedAt: now,
    });
    assert.equal(t1.lane, "dynamic");
    assert.equal(t1.shouldExtractL1, false);
    assert.equal(t1.reason, "deferred_batch");
    assert.ok((t1.flushAfterMs ?? 0) > 0);

    const t2 = dynPipeline.capture({
      taskId: "task-upgrade",
      assistantMessageId: "dyn-a2",
      userText: "再对比一下上周的 P99。",
      assistantText: "已对比。",
      capturedAt: now + 5_000,
    });
    assert.equal(t2.shouldExtractL1, false);
    assert.equal(t2.reason, "deferred_batch");

    const t3 = dynPipeline.capture({
      taskId: "task-upgrade",
      assistantMessageId: "dyn-a3",
      userText: "确认瓶颈在序列化阶段。",
      assistantText: "收到。",
      capturedAt: now + 10_000,
    });
    assert.equal(t3.shouldExtractL1, true, "3rd turn hits batch_threshold");
    assert.equal(t3.reason, "batch_threshold");
    assert.equal(t3.pendingTurns.length, 3);
    dynPipeline.beginL1(t3.pendingTurns);
    dynPipeline.completeL1("task-upgrade", t3.pendingTurns);

    // Explicit user instruction takes instant fast lane immediately
    const tExplicit = dynPipeline.capture({
      taskId: "task-upgrade",
      assistantMessageId: "dyn-a4",
      userText: "请记住以后所有报告都附带时间戳。",
      assistantText: "已记住。",
      capturedAt: now + 15_000,
    });
    assert.equal(tExplicit.lane, "instant");
    assert.equal(tExplicit.shouldExtractL1, true);
    assert.equal(tExplicit.reason, "instant_explicit");

    // -----------------------------------------------------------------------
    // 5. Unified Read-Only Memory + Library Hybrid Search (RRF)
    // -----------------------------------------------------------------------
    const gateway = new MemoryGatewayService(db, memory, {
      searchLibrary: async (_ctx, query, limit) => [
        {
          itemId: "lib-doc-1",
          title: "杭州集群运维手册.pdf",
          kind: "pdf",
          snippet: `关于 ${query} 的运维切换步骤与回滚预案。`,
          rank: 1,
          spaceId: space.id,
          spaceName: space.name,
        },
      ].slice(0, limit),
    });

    const unified = await gateway.hybridSearch({
      taskId: "task-upgrade",
      query: "杭州主集群",
      mode: "hybrid",
      limit: 10,
    });
    assert.equal(unified.mode, "hybrid");
    assert.ok(unified.memoryCount >= 1, "hybrid includes memory hits");
    assert.equal(unified.libraryCount, 1, "hybrid includes library chunk hits");
    assert.equal(unified.hits.some((h) => h.source === "memory" && h.id === baseFact.id), true);
    assert.equal(unified.hits.some((h) => h.source === "library" && h.id === "lib-doc-1"), true);

    const chunksOnly = await gateway.hybridSearch({
      taskId: "task-upgrade",
      query: "杭州主集群",
      mode: "chunks",
      limit: 10,
    });
    assert.equal(chunksOnly.memoryCount, 0);
    assert.equal(chunksOnly.libraryCount, 1);

    console.log("PASS: memory-supermemory-upgrade-test (all 5 capabilities verified)");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
