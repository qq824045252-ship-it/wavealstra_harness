import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { DOTS_TASK_ID } from "../../../shared/dots";
import type { AppDatabase } from "../../db/AppDatabase";
import { SagChunkStore, type SagSourceKind } from "./SagChunkStore";
import { SagRetriever, type SagEmbedFn, type SagRetrieveHit } from "./SagRetriever";
import { truncateSagSnapshot } from "./SagSourceHooks";

export const DOTS_SAG_SCOPE = "dots";

export function workspaceSagScope(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

const INDEXABLE_DOC_EXTS = new Set([".md", ".markdown", ".txt", ".csv", ".tsv", ".json", ".yaml", ".yml"]);
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "out", "build", ".next", ".venv", "__pycache__"]);

export interface SagWorkspaceSyncResult {
  scannedFiles: number;
  upsertedChunks: number;
  removedSources: number;
}

/**
 * Omnichannel SAG-Mem-Lite orchestrator for Dots and Working-mode workspaces.
 * - Dots: unifies dots_turn, dots_note, task_outcome, and resident_snapshot in one zero-LLM evidence pool.
 * - Working workspaces: SAG-Wiki incremental document indexing + read-only access to Dots business archive.
 */
export class SagDotsBridge {
  readonly store: SagChunkStore;
  readonly retriever: SagRetriever;

  constructor(private readonly db: AppDatabase, options?: { embed?: SagEmbedFn }) {
    this.store = new SagChunkStore(db);
    this.retriever = new SagRetriever(db, options);
  }

  ingestDotsTurn(turn: {
    id: string;
    userText: string;
    assistantText: string;
    capturedAt?: number;
  }): { upserted: number; chunkIds: string[] } {
    const text = `用户：${turn.userText.trim()}\n助手：${turn.assistantText.trim()}`.trim();
    if (!text) return { upserted: 0, chunkIds: [] };
    const res = this.store.upsertSource({
      scopeKey: DOTS_SAG_SCOPE,
      sourceKind: "dots_turn",
      sourceId: turn.id,
      speaker: "对话",
      text,
      createdAt: turn.capturedAt,
    });
    return { upserted: res.upserted, chunkIds: res.chunkIds };
  }

  ingestDotsNote(note: {
    id: string;
    title: string;
    content: string;
    updatedAt?: number;
  }): { upserted: number; chunkIds: string[] } {
    if (!note.content.trim()) return { upserted: 0, chunkIds: [] };
    const res = this.store.upsertSource({
      scopeKey: DOTS_SAG_SCOPE,
      sourceKind: "dots_note",
      sourceId: note.id,
      title: note.title,
      speaker: "我的笔记",
      text: note.content,
      createdAt: note.updatedAt,
    });
    return { upserted: res.upserted, chunkIds: res.chunkIds };
  }

  ingestTaskOutcome(outcome: {
    taskId: string;
    title: string;
    summary: string;
    completedAt?: number;
  }): { upserted: number; chunkIds: string[] } {
    if (!outcome.summary.trim()) return { upserted: 0, chunkIds: [] };
    const res = this.store.upsertSource({
      scopeKey: DOTS_SAG_SCOPE,
      sourceKind: "task_outcome",
      sourceId: outcome.taskId,
      title: outcome.title,
      speaker: "任务交付",
      text: outcome.summary,
      createdAt: outcome.completedAt,
    });
    return { upserted: res.upserted, chunkIds: res.chunkIds };
  }

  ingestResidentSnapshot(snapshot: {
    source: string;
    refId: string;
    title: string;
    text: string;
    capturedAt?: number;
  }): { upserted: number; chunkIds: string[] } {
    // Cap before chunking: re-reading a long mail must not rewrite thousands of chunks.
    const text = truncateSagSnapshot(snapshot.text);
    if (!text) return { upserted: 0, chunkIds: [] };
    const res = this.store.upsertSource({
      scopeKey: DOTS_SAG_SCOPE,
      sourceKind: "resident_snapshot",
      sourceId: `${snapshot.source}:${snapshot.refId}`,
      title: snapshot.title,
      speaker: snapshot.source,
      text,
      createdAt: snapshot.capturedAt,
    });
    return { upserted: res.upserted, chunkIds: res.chunkIds };
  }

  backfillDotsTurns(limit = 2000): { scanned: number; upserted: number } {
    return this.store.backfillFromMemoryTurns(DOTS_TASK_ID, DOTS_SAG_SCOPE, "dots_turn", limit);
  }

  /**
   * SAG-Wiki incremental indexer for working-mode workspace plain/structured text documents.
   * Deterministic, zero-LLM, bounded by file count/size/depth, and removes tombstones for deleted files.
   */
  syncWorkspaceDocs(
    workspaceId: string,
    cwd: string,
    options?: { maxFiles?: number; maxFileBytes?: number; maxDepth?: number },
  ): SagWorkspaceSyncResult {
    const root = cwd.trim();
    if (!workspaceId || !root || !existsSync(root)) {
      return { scannedFiles: 0, upsertedChunks: 0, removedSources: 0 };
    }
    const maxFiles = Math.max(1, Math.min(200, options?.maxFiles ?? 80));
    const maxFileBytes = Math.max(1024, Math.min(512 * 1024, options?.maxFileBytes ?? 128 * 1024));
    const maxDepth = Math.max(1, Math.min(6, options?.maxDepth ?? 4));
    const scopeKey = workspaceSagScope(workspaceId);
    const activeSourceIds = new Set<string>();
    let scannedFiles = 0;
    let upsertedChunks = 0;

    const walk = (dir: string, depth: number) => {
      if (depth > maxDepth || scannedFiles >= maxFiles) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (scannedFiles >= maxFiles) break;
        if (entry.name.startsWith(".") && entry.name !== ".mybuddy") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = extname(entry.name).toLowerCase();
        if (!INDEXABLE_DOC_EXTS.has(ext)) continue;
        try {
          const st = statSync(full);
          if (st.size <= 0 || st.size > maxFileBytes) continue;
          const content = readFileSync(full, "utf8").trim();
          if (!content) continue;
          const rel = relative(root, full).replace(/\\/g, "/");
          activeSourceIds.add(rel);
          scannedFiles++;
          const res = this.store.upsertSource({
            scopeKey,
            sourceKind: "workspace_doc",
            sourceId: rel,
            title: rel,
            speaker: "文件",
            text: content,
            createdAt: Math.floor(st.mtimeMs),
          });
          upsertedChunks += res.upserted;
        } catch {
          continue;
        }
      }
    };

    walk(root, 0);

    // Tombstone chunks whose underlying files were deleted or moved out of the workspace.
    const existingRows = this.db.connection.prepare(
      "SELECT DISTINCT source_id FROM sag_chunks WHERE scope_key = ? AND source_kind = 'workspace_doc' AND deleted_at IS NULL",
    ).all(scopeKey) as Array<{ source_id: string }>;
    let removedSources = 0;
    for (const row of existingRows) {
      if (!activeSourceIds.has(row.source_id)) {
        const deleted = this.store.softDeleteBySource(scopeKey, "workspace_doc", row.source_id);
        if (deleted > 0) removedSources++;
      }
    }

    return { scannedFiles, upsertedChunks, removedSources };
  }

  async retrieveDotsEvidence(
    query: string,
    options?: { limit?: number; budgetChars?: number; sourceKinds?: readonly SagSourceKind[]; enableSemanticRerank?: boolean },
  ): Promise<{ hits: SagRetrieveHit[]; text: string }> {
    const hits = await this.retriever.retrieve({
      query,
      scopeKeys: [DOTS_SAG_SCOPE],
      sourceKinds: options?.sourceKinds,
      limit: options?.limit ?? 10,
      enableSemanticRerank: options?.enableSemanticRerank,
    });
    return this.packHits(hits, options?.budgetChars ?? 6000);
  }

  async retrieveWorkspaceEvidence(
    workspaceId: string | undefined,
    query: string,
    options?: { includeDotsReadOnly?: boolean; limit?: number; budgetChars?: number; enableSemanticRerank?: boolean },
  ): Promise<{ hits: SagRetrieveHit[]; text: string }> {
    const scopeKeys: string[] = [];
    if (workspaceId) scopeKeys.push(workspaceSagScope(workspaceId));
    if (options?.includeDotsReadOnly) scopeKeys.push(DOTS_SAG_SCOPE);
    if (!scopeKeys.length) return { hits: [], text: "" };
    const hits = await this.retriever.retrieve({
      query,
      scopeKeys,
      limit: options?.limit ?? 8,
      enableSemanticRerank: options?.enableSemanticRerank,
    });
    return this.packHits(hits, options?.budgetChars ?? 4500);
  }

  async forgetMatching(scopeKey: string, input: { ids?: readonly string[]; query?: string }): Promise<number> {
    let total = 0;
    if (input.ids?.length) {
      total += this.store.softDeleteByIds(input.ids);
    }
    if (input.query?.trim()) {
      const hits = await this.retriever.retrieve({
        query: input.query.trim(),
        scopeKeys: [scopeKey],
        limit: 8,
        enableSemanticRerank: false,
      });
      if (hits.length) {
        total += this.store.softDeleteByIds(hits.map((h) => h.chunk.id));
      }
    }
    return total;
  }

  private packHits(hits: SagRetrieveHit[], budgetChars: number): { hits: SagRetrieveHit[]; text: string } {
    const selected: SagRetrieveHit[] = [];
    const lines: string[] = [];
    let used = 0;
    for (const hit of hits) {
      const block = hit.annotatedText;
      if (used + block.length + 2 > budgetChars && selected.length > 0) break;
      selected.push(hit);
      lines.push(block);
      used += block.length + 2;
    }
    return { hits: selected, text: lines.join("\n\n") };
  }
}
