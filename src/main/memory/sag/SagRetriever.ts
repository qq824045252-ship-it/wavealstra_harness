import type { AppDatabase } from "../../db/AppDatabase";
import {
  SEMANTIC_DIMENSION,
  SEMANTIC_MODEL_ID,
  SEMANTIC_MODEL_VERSION,
  SemanticModelManager,
} from "../../retrieval/SemanticModelManager";
import { getSemanticRuntime } from "../../retrieval/SemanticRuntime";
import { annotateChunkTemporal } from "./SagTemporalAnnotator";
import { extractSagQueryTerms, extractSeedExpansionTerms } from "./SagTokenizer";
import type { SagChunkDto, SagSourceKind } from "./SagChunkStore";

export interface SagRetrieveRequest {
  query: string;
  scopeKeys: readonly string[];
  sourceKinds?: readonly SagSourceKind[];
  limit?: number;
  enableSemanticRerank?: boolean;
  semanticTimeoutMs?: number;
}

export interface SagRetrieveHit {
  chunk: SagChunkDto;
  score: number;
  round: 1 | 2;
  semanticScore?: number;
  annotatedText: string;
}

export type SagEmbedFn = (text: string) => Promise<Float32Array>;

function f32ToBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function blobToF32(buf: Buffer): Float32Array {
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (!len) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function buildFtsOrQuery(terms: readonly string[]): string {
  const safe = terms
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length >= 2);
  if (!safe.length) return "";
  return safe.map((t) => `"${t}"`).join(" OR ");
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        timer.unref?.();
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * SAG-Mem-Lite Retriever:
 * Round 1 BM25 (Chinese-segmented FTS5) -> Deterministic seed term extraction (zero LLM)
 * -> Round 2 multi-hop BM25 -> Optional local bge-m3-int8 candidate rerank (<=300ms budget)
 * -> Read-time absolute date annotation.
 */
export class SagRetriever {
  private readonly embedFn?: SagEmbedFn;
  private lazyRuntime?: ReturnType<typeof getSemanticRuntime>;

  constructor(private readonly db: AppDatabase, options?: { embed?: SagEmbedFn }) {
    this.embedFn = options?.embed;
  }

  private get conn() {
    return this.db.connection;
  }

  private async embedText(text: string): Promise<Float32Array> {
    if (this.embedFn) return this.embedFn(text);
    this.lazyRuntime ??= getSemanticRuntime(new SemanticModelManager());
    return this.lazyRuntime.embed(text);
  }

  private queryFts(
    terms: readonly string[],
    scopeKeys: readonly string[],
    sourceKinds: readonly SagSourceKind[] | undefined,
    limit: number,
  ): Array<{ chunk: SagChunkDto; bm25Score: number }> {
    const ftsQuery = buildFtsOrQuery(terms);
    if (!ftsQuery || !scopeKeys.length) return [];
    const scopePlaceholders = scopeKeys.map(() => "?").join(",");
    const kindClause = sourceKinds?.length
      ? ` AND c.source_kind IN (${sourceKinds.map(() => "?").join(",")})`
      : "";
    const args: unknown[] = [ftsQuery, ...scopeKeys, ...(sourceKinds ?? []), Math.max(1, limit)];
    try {
      const rows = this.conn.prepare(
        `SELECT c.*, -bm25(sag_chunks_fts, 2.0, 1.0) AS bm25_score
         FROM sag_chunks_fts f
         JOIN sag_chunks c ON c.id = f.chunk_id
         WHERE sag_chunks_fts MATCH ?
           AND c.deleted_at IS NULL
           AND c.scope_key IN (${scopePlaceholders})${kindClause}
         ORDER BY bm25(sag_chunks_fts, 2.0, 1.0) ASC, c.created_at DESC
         LIMIT ?`,
      ).all(...args) as Array<Record<string, unknown>>;
      return rows.map((row) => ({
        chunk: this.mapRow(row),
        bm25Score: Math.max(0.01, Number(row.bm25_score ?? 0.01)),
      }));
    } catch {
      return [];
    }
  }

  private fallbackSubstringScan(
    query: string,
    scopeKeys: readonly string[],
    sourceKinds: readonly SagSourceKind[] | undefined,
    limit: number,
  ): Array<{ chunk: SagChunkDto; bm25Score: number }> {
    const q = query.trim();
    if (q.length < 2 || !scopeKeys.length) return [];
    const scopePlaceholders = scopeKeys.map(() => "?").join(",");
    const kindClause = sourceKinds?.length
      ? ` AND source_kind IN (${sourceKinds.map(() => "?").join(",")})`
      : "";
    const like = `%${q}%`;
    const rows = this.conn.prepare(
      `SELECT * FROM sag_chunks
       WHERE deleted_at IS NULL
         AND scope_key IN (${scopePlaceholders})${kindClause}
         AND (raw_text LIKE ? OR title LIKE ?)
       ORDER BY created_at DESC LIMIT ?`,
    ).all(...scopeKeys, ...(sourceKinds ?? []), like, like, Math.max(1, limit)) as Array<Record<string, unknown>>;
    return rows.map((row, idx) => ({
      chunk: this.mapRow(row),
      bm25Score: 1 / (1 + idx * 0.25),
    }));
  }

  async retrieve(req: SagRetrieveRequest): Promise<SagRetrieveHit[]> {
    const query = req.query.trim();
    if (!query || !req.scopeKeys.length) return [];
    const limit = Math.max(1, Math.min(40, req.limit ?? 12));
    const queryTerms = extractSagQueryTerms(query);

    // Round 1: initial BM25 seeds (with LIKE fallback for exact short symbols)
    let round1 = this.queryFts(queryTerms, req.scopeKeys, req.sourceKinds, Math.max(12, limit));
    if (!round1.length) {
      round1 = this.fallbackSubstringScan(query, req.scopeKeys, req.sourceKinds, Math.max(12, limit));
    }
    if (!round1.length) return [];

    // Round 2: deterministic zero-LLM seed term expansion for multi-hop bridge evidence
    const seedTexts = round1.slice(0, 5).map((item) => `${item.chunk.title}\n${item.chunk.rawText}`);
    const expansionTerms = extractSeedExpansionTerms(seedTexts, new Set(queryTerms), 6);
    const round2 = expansionTerms.length
      ? this.queryFts([...queryTerms, ...expansionTerms], req.scopeKeys, req.sourceKinds, 30)
      : [];

    // Merge Round 1 & Round 2 into a bounded Top-30 candidate pool
    const pool = new Map<string, { chunk: SagChunkDto; lexicalScore: number; round: 1 | 2 }>();
    round1.forEach((item, idx) => {
      const rankScore = 1 / (1 + idx * 0.25);
      pool.set(item.chunk.id, { chunk: item.chunk, lexicalScore: rankScore * 1.15, round: 1 });
    });
    round2.forEach((item, idx) => {
      const rankScore = 1 / (1 + idx * 0.25);
      const existing = pool.get(item.chunk.id);
      if (existing) {
        existing.lexicalScore += rankScore * 0.45;
      } else {
        pool.set(item.chunk.id, { chunk: item.chunk, lexicalScore: rankScore * 0.85, round: 2 });
      }
    });

    const candidates = [...pool.values()]
      .sort((a, b) => b.lexicalScore - a.lexicalScore || b.chunk.createdAt - a.chunk.createdAt)
      .slice(0, 30);

    // Optional local bge-m3-int8 candidate rerank with strict timeout budget
    const semanticScores = new Map<string, number>();
    if (req.enableSemanticRerank !== false) {
      const timeoutMs = Math.max(50, req.semanticTimeoutMs ?? 300);
      const qVec = await withTimeout(this.embedText(query), timeoutMs);
      if (qVec && qVec.length > 0) {
        const readEmbed = this.conn.prepare(
          `SELECT embedding FROM sag_chunk_embeddings
           WHERE chunk_id = ? AND model_id = ? AND model_version = ? AND content_hash = ? AND dimension = ?`,
        );
        const upsertEmbed = this.conn.prepare(
          `INSERT INTO sag_chunk_embeddings (chunk_id, model_id, model_version, content_hash, dimension, embedding, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chunk_id, model_id, model_version) DO UPDATE SET
             content_hash = excluded.content_hash, dimension = excluded.dimension,
             embedding = excluded.embedding, updated_at = excluded.updated_at`,
        );
        const deadline = Date.now() + timeoutMs;
        for (const item of candidates) {
          const cached = readEmbed.get(
            item.chunk.id,
            SEMANTIC_MODEL_ID,
            SEMANTIC_MODEL_VERSION,
            item.chunk.contentHash,
            qVec.length,
          ) as { embedding: Buffer } | undefined;
          let cVec: Float32Array | undefined = cached ? blobToF32(cached.embedding) : undefined;
          if (!cVec && Date.now() < deadline) {
            cVec = await withTimeout(
              this.embedText(`${item.chunk.title}\n${item.chunk.rawText}`.trim()),
              Math.max(30, deadline - Date.now()),
            );
            if (cVec && cVec.length === SEMANTIC_DIMENSION && this.conn.open) {
              try {
                upsertEmbed.run(
                  item.chunk.id,
                  SEMANTIC_MODEL_ID,
                  SEMANTIC_MODEL_VERSION,
                  item.chunk.contentHash,
                  cVec.length,
                  f32ToBlob(cVec),
                  Date.now(),
                );
              } catch { /* Non-fatal cache write */ }
            }
          }
          if (cVec) {
            semanticScores.set(item.chunk.id, cosineSimilarity(qVec, cVec));
          }
        }
      }
    }

    return candidates
      .map((item): SagRetrieveHit => {
        const semanticScore = semanticScores.get(item.chunk.id);
        const score = semanticScore !== undefined
          ? item.lexicalScore * 0.55 + Math.max(0, semanticScore) * 1.45
          : item.lexicalScore;
        return {
          chunk: item.chunk,
          score,
          round: item.round,
          ...(semanticScore !== undefined ? { semanticScore } : {}),
          annotatedText: annotateChunkTemporal(item.chunk),
        };
      })
      .sort((a, b) => b.score - a.score || b.chunk.createdAt - a.chunk.createdAt)
      .slice(0, limit);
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
