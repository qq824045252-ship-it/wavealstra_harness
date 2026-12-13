import { createHash } from "node:crypto";
import type { AppDatabase } from "../../db/AppDatabase";
import { tokenizeForSag } from "./SagTokenizer";

export type SagSourceKind =
  | "dots_turn"
  | "dots_note"
  | "task_outcome"
  | "resident_snapshot"
  | "workspace_turn"
  | "workspace_doc";

export interface SagChunkDto {
  id: string;
  scopeKey: string;
  sourceKind: SagSourceKind;
  sourceId: string;
  chunkIndex: number;
  speaker: string;
  title: string;
  rawText: string;
  contentHash: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface SagUpsertSourceInput {
  scopeKey: string;
  sourceKind: SagSourceKind;
  sourceId: string;
  title?: string;
  speaker?: string;
  text: string;
  createdAt?: number;
  maxChunkChars?: number;
  overlapChars?: number;
}

const DEFAULT_MAX_CHUNK_CHARS = 1400;
const DEFAULT_OVERLAP_CHARS = 160;

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function makeChunkId(scopeKey: string, sourceKind: SagSourceKind, sourceId: string, chunkIndex: number): string {
  const digest = sha256(`${scopeKey}\0${sourceKind}\0${sourceId}\0${chunkIndex}`).slice(0, 20);
  return `sag_${digest}`;
}

/** Splits text into ~512-token (~1400-char) overlapping chunks along paragraph/sentence boundaries. */
export function chunkTextForSag(
  rawText: string,
  maxChars = DEFAULT_MAX_CHUNK_CHARS,
  overlapChars = DEFAULT_OVERLAP_CHARS,
): string[] {
  const text = rawText.trim();
  if (!text) return [];
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let start = 0;
  const safeMax = Math.max(200, maxChars);
  const safeOverlap = Math.min(Math.floor(safeMax / 3), Math.max(0, overlapChars));
  while (start < text.length) {
    let end = Math.min(text.length, start + safeMax);
    if (end < text.length) {
      const window = text.slice(start, end);
      const breakAt = Math.max(
        window.lastIndexOf("\n\n"),
        window.lastIndexOf("\n"),
        window.lastIndexOf("。"),
        window.lastIndexOf(". "),
      );
      if (breakAt >= Math.floor(safeMax * 0.55)) {
        end = start + breakAt + 1;
      }
    }
    const slice = text.slice(start, end).trim();
    if (slice) chunks.push(slice);
    if (end >= text.length) break;
    start = Math.max(start + 1, end - safeOverlap);
  }
  return chunks;
}

export class SagChunkStore {
  constructor(private readonly db: AppDatabase) {}

  private get conn() {
    return this.db.connection;
  }

  upsertSource(input: SagUpsertSourceInput): { upserted: number; unchanged: number; chunkIds: string[] } {
    const pieces = chunkTextForSag(input.text, input.maxChunkChars, input.overlapChars);
    const now = Date.now();
    const createdAt = input.createdAt ?? now;
    const title = (input.title ?? "").trim().slice(0, 240);
    const speaker = (input.speaker ?? "").trim().slice(0, 80);

    let upserted = 0;
    let unchanged = 0;
    const chunkIds: string[] = [];

    this.conn.transaction(() => {
      for (let i = 0; i < pieces.length; i++) {
        const rawText = pieces[i]!;
        const id = makeChunkId(input.scopeKey, input.sourceKind, input.sourceId, i);
        chunkIds.push(id);
        const contentHash = sha256(`${title}\0${speaker}\0${rawText}`);
        const existing = this.conn.prepare(
          "SELECT content_hash, deleted_at FROM sag_chunks WHERE id = ?",
        ).get(id) as { content_hash: string; deleted_at: number | null } | undefined;

        if (existing && existing.content_hash === contentHash && existing.deleted_at === null) {
          unchanged++;
          continue;
        }
        const tokenizedText = tokenizeForSag(`${title}\n${rawText}`);
        this.conn.prepare(
          `INSERT INTO sag_chunks (
             id, scope_key, source_kind, source_id, chunk_index, speaker, title,
             raw_text, tokenized_text, content_hash, created_at, updated_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(id) DO UPDATE SET
             speaker = excluded.speaker,
             title = excluded.title,
             raw_text = excluded.raw_text,
             tokenized_text = excluded.tokenized_text,
             content_hash = excluded.content_hash,
             updated_at = excluded.updated_at,
             deleted_at = NULL`,
        ).run(
          id,
          input.scopeKey,
          input.sourceKind,
          input.sourceId,
          i,
          speaker,
          title,
          rawText,
          tokenizedText,
          contentHash,
          createdAt,
          now,
        );
        upserted++;
      }

      // Soft-delete obsolete trailing chunks if an updated note/doc shrank.
      this.conn.prepare(
        `UPDATE sag_chunks SET deleted_at = ?, updated_at = ?
         WHERE scope_key = ? AND source_kind = ? AND source_id = ? AND chunk_index >= ? AND deleted_at IS NULL`,
      ).run(now, now, input.scopeKey, input.sourceKind, input.sourceId, pieces.length);
    })();

    return { upserted, unchanged, chunkIds };
  }

  /** Tombstone hard-filter: marks chunks deleted and removes them from FTS5 + embeddings. */
  softDeleteByIds(ids: readonly string[]): number {
    if (!ids.length) return 0;
    const now = Date.now();
    let count = 0;
    this.conn.transaction(() => {
      const updateStmt = this.conn.prepare("UPDATE sag_chunks SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL");
      const delEmbedStmt = this.conn.prepare("DELETE FROM sag_chunk_embeddings WHERE chunk_id = ?");
      for (const id of ids) {
        const res = updateStmt.run(now, now, id);
        if (res.changes) {
          delEmbedStmt.run(id);
          count += res.changes;
        }
      }
    })();
    return count;
  }

  softDeleteBySource(scopeKey: string, sourceKind: SagSourceKind, sourceId: string): number {
    const rows = this.conn.prepare(
      "SELECT id FROM sag_chunks WHERE scope_key = ? AND source_kind = ? AND source_id = ? AND deleted_at IS NULL",
    ).all(scopeKey, sourceKind, sourceId) as Array<{ id: string }>;
    return this.softDeleteByIds(rows.map((r) => r.id));
  }

  getById(id: string): SagChunkDto | undefined {
    const row = this.conn.prepare("SELECT * FROM sag_chunks WHERE id = ? AND deleted_at IS NULL").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  listByScope(scopeKey: string, limit = 50): SagChunkDto[] {
    const rows = this.conn.prepare(
      "SELECT * FROM sag_chunks WHERE scope_key = ? AND deleted_at IS NULL ORDER BY created_at DESC, chunk_index ASC LIMIT ?",
    ).all(scopeKey, Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }

  /** Zero-LLM idempotent backfill from existing `memory_turns` for a given task (e.g. Dots). */
  backfillFromMemoryTurns(taskId: string, scopeKey: string, sourceKind: SagSourceKind = "dots_turn", limit = 2000): { scanned: number; upserted: number } {
    const rows = this.conn.prepare(
      `SELECT id, user_text, assistant_text, captured_at
       FROM memory_turns WHERE task_id = ? ORDER BY captured_at ASC, rowid ASC LIMIT ?`,
    ).all(taskId, Math.max(1, Math.min(5000, limit))) as Array<{
      id: string;
      user_text: string;
      assistant_text: string;
      captured_at: number;
    }>;
    let upserted = 0;
    for (const row of rows) {
      const text = `用户：${row.user_text.trim()}\n助手：${row.assistant_text.trim()}`.trim();
      if (!text) continue;
      const res = this.upsertSource({
        scopeKey,
        sourceKind,
        sourceId: row.id,
        speaker: "对话",
        text,
        createdAt: row.captured_at,
      });
      upserted += res.upserted;
    }
    return { scanned: rows.length, upserted };
  }

  private mapRow(row: Record<string, unknown>): SagChunkDto {
    return {
      id: String(row.id),
      scopeKey: String(row.scope_key),
      sourceKind: String(row.source_kind) as SagSourceKind,
      sourceId: String(row.source_id),
      chunkIndex: Number(row.chunk_index ?? 0),
      speaker: String(row.speaker ?? ""),
      title: String(row.title ?? ""),
      rawText: String(row.raw_text ?? ""),
      contentHash: String(row.content_hash ?? ""),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
      deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
    };
  }
}
