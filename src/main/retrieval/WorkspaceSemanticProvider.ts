/**
 * R3.1 WorkspaceSemanticProvider — scoped semantic search (production)
 * 冻结契约：
 * - Scope：统一任务范围（整库/文件夹/单条引用）在排名之前约束，禁止全库后 filter
 * - 仅定位：返回 SemanticCandidate {itemId,chunkId,chunkIndex,charOffset,score,preview}，不含全文
 * - 真模型：onnxruntime-node CPU via SemanticRuntime (lazy singleton), BGE-M3 INT8 sentence_embedding 1024d L2-normalized
 * - 无模型时：抛出 SemanticUnavailableError，绝不回退 hash（hash 仅在 tests 中通过专用 helper 使用）
 * - 检索：工作区 chunk 向量常驻 SemanticWorkerHost 扁平 Float32Array 矩阵，主线程只传 query 与允许 chunk 集合、异步收 topK
 * - 读侧安全：过滤 model_id/version/dimension，且要求 embedding chunk_hash == library_chunks.hash（stale 自动忽略）
 */
import type { AppDatabase } from "../db/AppDatabase";
import { SemanticModelManager, SEMANTIC_DIMENSION, SEMANTIC_MODEL_ID, SEMANTIC_MODEL_VERSION } from "./SemanticModelManager";
import { getSemanticRuntime, SemanticUnavailableError } from "./SemanticRuntime";
import { getSharedSemanticWorker, type SemanticWorkerHost } from "./SemanticWorkerHost";

export { SEMANTIC_MODEL_ID, SEMANTIC_MODEL_VERSION, SEMANTIC_DIMENSION };
export const SEMANTIC_THRESHOLD = 0.50; // cosine global: neg max 0.496 => 0.50 neg FP 0, semantic pos min 0.614 (semantic/long) safe; alias 0.408 filtered but abbreviation 3/3 via lexical
export { SemanticUnavailableError };

export interface SemanticCandidate {
  itemId: string;
  chunkId: string;
  chunkIndex: number;
  charOffset: number;
  score: number; // cosine 0..1 (relevance)
  preview: string;
}
export interface SemanticSearchInput {
  query: string;
  /** 整库 scope */
  allowedLibrarySpaceIds: string[];
  /** 已展开到子树的文件夹 id scope */
  allowedLibraryCollectionIds?: string[];
  /** 显式单条引用，不授予同一资料位置的其他条目 */
  allowedLibraryItemIds?: string[];
  limit: number;
  threshold?: number; // cosine; 0 = disabled (return all)
}

function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}
function blobToF32(blob: Buffer | Uint8Array): Float32Array {
  // SQLite may return a view into a pooled byte buffer at a non-aligned offset.
  const width = Float32Array.BYTES_PER_ELEMENT;
  const bytes = blob.byteOffset % width === 0 ? blob : Uint8Array.from(blob);
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / width));
}
export function f32ToBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function isFiniteVector(vec: Float32Array): boolean {
  for (let i = 0; i < vec.length; i++) {
    if (!Number.isFinite(vec[i]!)) return false;
  }
  return true;
}

interface WorkspaceWorkerSyncState {
  ns: string;
  workerGen: number;
  syncedHashes: Map<string, string>;
}

let nextWorkspaceDbId = 1;
const workspaceSyncByConn = new WeakMap<object, WorkspaceWorkerSyncState>();

function getConn(db: AppDatabase): any {
  const dbAny = db as any;
  return dbAny.connection ?? dbAny.db ?? dbAny;
}

function getWorkspaceSyncState(conn: object): WorkspaceWorkerSyncState {
  let state = workspaceSyncByConn.get(conn);
  if (!state) {
    state = {
      ns: `ws:${nextWorkspaceDbId++}`,
      workerGen: -1,
      syncedHashes: new Map<string, string>(),
    };
    workspaceSyncByConn.set(conn, state);
  }
  return state;
}

/** Incremental push when LibraryIndexMaintenance writes new/updated chunk embeddings. */
export function notifyWorkspaceChunksUpserted(
  db: AppDatabase,
  items: ReadonlyArray<{ chunkId: string; chunkHash: string; vector: Float32Array }>,
): void {
  if (items.length === 0) return;
  const conn = getConn(db);
  if (!conn || typeof conn !== "object") return;
  const state = workspaceSyncByConn.get(conn);
  if (!state || state.workerGen < 0) return; // Worker not yet hydrated for this DB; lazy sync on first search.
  const worker = getSharedSemanticWorker();
  if (state.workerGen !== worker.generation) return;
  const validIds: string[] = [];
  const validVecs: Float32Array[] = [];
  for (const item of items) {
    if (item.vector.length !== SEMANTIC_DIMENSION || !isFiniteVector(item.vector)) continue;
    validIds.push(item.chunkId);
    validVecs.push(item.vector);
    state.syncedHashes.set(item.chunkId, item.chunkHash);
  }
  if (validIds.length === 0) return;
  const flat = new Float32Array(validIds.length * SEMANTIC_DIMENSION);
  for (let i = 0; i < validVecs.length; i++) {
    flat.set(validVecs[i]!, i * SEMANTIC_DIMENSION);
  }
  void worker.upsertPacked(validIds, flat, SEMANTIC_DIMENSION, state.ns).catch(() => {
    state.workerGen = -1;
    state.syncedHashes.clear();
  });
}

/** Incremental push when LibraryIndexMaintenance removes or invalidates chunk embeddings. */
export function notifyWorkspaceChunksDeleted(db: AppDatabase, chunkIds: readonly string[]): void {
  if (chunkIds.length === 0) return;
  const conn = getConn(db);
  if (!conn || typeof conn !== "object") return;
  const state = workspaceSyncByConn.get(conn);
  if (!state || state.workerGen < 0) return;
  const present: string[] = [];
  for (const id of chunkIds) {
    if (state.syncedHashes.delete(id)) present.push(id);
  }
  if (present.length === 0) return;
  const worker = getSharedSemanticWorker();
  if (state.workerGen !== worker.generation) return;
  void worker.delete(present, state.ns).catch(() => {
    state.workerGen = -1;
    state.syncedHashes.clear();
  });
}

export class WorkspaceSemanticProvider {
  private readonly manager: SemanticModelManager;
  private readonly runtime: ReturnType<typeof getSemanticRuntime>;
  private readonly customWorker?: SemanticWorkerHost;
  private readonly customSyncState?: WorkspaceWorkerSyncState;

  constructor(
    private readonly db: AppDatabase,
    opts?: { manager?: SemanticModelManager; runtime?: ReturnType<typeof getSemanticRuntime>; worker?: SemanticWorkerHost },
  ) {
    this.manager = opts?.manager ?? new SemanticModelManager();
    this.runtime = opts?.runtime ?? getSemanticRuntime(this.manager);
    this.customWorker = opts?.worker;
    if (opts?.worker) {
      this.customSyncState = { ns: `ws:custom:${nextWorkspaceDbId++}`, workerGen: -1, syncedHashes: new Map() };
    }
  }

  /** 仅定位，不含全文；调用方从统一任务范围提供三类明确的读取授权。 */
  async search(input: SemanticSearchInput): Promise<SemanticCandidate[]> {
    const q = input.query.trim();
    if (!q) return [];
    const allowed = [...new Set(input.allowedLibrarySpaceIds)].filter(Boolean);
    const allowedCollections = [...new Set(input.allowedLibraryCollectionIds ?? [])].filter(Boolean);
    const allowedItems = [...new Set(input.allowedLibraryItemIds ?? [])].filter(Boolean);
    if (allowed.length === 0 && allowedCollections.length === 0 && allowedItems.length === 0) return [];
    const limit = Math.max(1, Math.min(50, Math.round(input.limit ?? 10)));
    let qVec: Float32Array;
    try {
      qVec = await this.embed(q);
    } catch (e) {
      if (e instanceof SemanticUnavailableError) throw e;
      throw e;
    }
    const conn = getConn(this.db);
    if (!conn || typeof conn.prepare !== "function") return [];
    if (conn.open === false) return [];
    try {
      const hasEmb = conn.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_chunk_embeddings'`).get() != null;
      if (!hasEmb) return [];
    } catch { return []; }

    type MetaRow = {
      chunk_id: string;
      item_id: string;
      chunk_index: number;
      char_offset: number;
      chunk_hash: string;
      dimension: number;
      content: string;
      cur_hash: string;
      space_id: string;
    };

    const scopeClauses: string[] = [];
    const scopeParams: string[] = [];
    if (allowed.length > 0) {
      scopeClauses.push(`li.space_id IN (${allowed.map(() => "?").join(",")})`);
      scopeParams.push(...allowed);
    }
    if (allowedCollections.length > 0) {
      scopeClauses.push(`li.collection_id IN (${allowedCollections.map(() => "?").join(",")})`);
      scopeParams.push(...allowedCollections);
    }
    if (allowedItems.length > 0) {
      scopeClauses.push(`li.id IN (${allowedItems.map(() => "?").join(",")})`);
      scopeParams.push(...allowedItems);
    }

    let rows: MetaRow[] = [];
    try {
      // Metadata-only query: warm searches never read embedding blobs from SQLite.
      rows = conn.prepare(
        `SELECT e.chunk_id, c.item_id AS item_id, c.chunk_index AS chunk_index, c.char_offset AS char_offset,
                e.chunk_hash, e.dimension,
                c.content AS content, c.hash AS cur_hash, li.space_id AS space_id
         FROM library_chunk_embeddings e
         JOIN library_chunks c ON c.id = e.chunk_id
         JOIN library_items li ON li.id = c.item_id
         WHERE (${scopeClauses.join(" OR ")}) AND li.trashed_at IS NULL
           AND e.model_id = ? AND e.model_version = ?`,
      ).all(...scopeParams, SEMANTIC_MODEL_ID, SEMANTIC_MODEL_VERSION) as MetaRow[];
    } catch (e) {
      console.error("[SemanticProvider] SQL failed:", e instanceof Error ? e.message : String(e));
      throw e;
    }
    if (rows.length === 0) return [];

    const validRows = new Map<string, MetaRow>();
    const allowedChunkIds: string[] = [];
    for (const r of rows) {
      if (r.dimension !== SEMANTIC_DIMENSION) continue;
      if (r.chunk_hash !== r.cur_hash) continue;
      validRows.set(r.chunk_id, r);
      allowedChunkIds.push(r.chunk_id);
    }
    if (allowedChunkIds.length === 0) return [];

    const worker = this.customWorker ?? getSharedSemanticWorker();
    const syncState = this.customSyncState ?? getWorkspaceSyncState(conn);
    const threshold = input.threshold ?? SEMANTIC_THRESHOLD;

    const top = await worker.runWithRecovery(
      async (generation) => {
        if (syncState.workerGen !== generation) {
          syncState.syncedHashes.clear();
          syncState.workerGen = generation;
        }
        const needSync: string[] = [];
        for (const chunkId of allowedChunkIds) {
          const row = validRows.get(chunkId)!;
          if (syncState.syncedHashes.get(chunkId) !== row.chunk_hash) {
            needSync.push(chunkId);
          }
        }
        if (needSync.length === 0) return;

        // Batch-read only missing/changed embeddings and pack into flat Float32Array.
        const BATCH = 256;
        for (let offset = 0; offset < needSync.length; offset += BATCH) {
          if (conn.open === false) return;
          const slice = needSync.slice(offset, offset + BATCH);
          const ph = slice.map(() => "?").join(",");
          const embRows = conn.prepare(
            `SELECT chunk_id, chunk_hash, embedding
             FROM library_chunk_embeddings
             WHERE model_id = ? AND model_version = ? AND dimension = ?
               AND chunk_id IN (${ph})`,
          ).all(SEMANTIC_MODEL_ID, SEMANTIC_MODEL_VERSION, SEMANTIC_DIMENSION, ...slice) as Array<{
            chunk_id: string;
            chunk_hash: string;
            embedding: Uint8Array | Buffer;
          }>;
          const batchIds: string[] = [];
          const batchVecs: Float32Array[] = [];
          const staleIds: string[] = [];
          for (const emb of embRows) {
            const meta = validRows.get(emb.chunk_id);
            if (!meta || emb.chunk_hash !== meta.chunk_hash) continue;
            const raw = emb.embedding as any;
            const byteLen = raw?.byteLength ?? raw?.length ?? 0;
            if (byteLen !== 4 * SEMANTIC_DIMENSION) {
              staleIds.push(emb.chunk_id);
              continue;
            }
            const vec = blobToF32(raw);
            if (vec.length !== SEMANTIC_DIMENSION || !isFiniteVector(vec)) {
              staleIds.push(emb.chunk_id);
              continue;
            }
            batchIds.push(emb.chunk_id);
            batchVecs.push(vec);
          }
          if (staleIds.length > 0) {
            await worker.delete(staleIds, syncState.ns);
            for (const id of staleIds) syncState.syncedHashes.delete(id);
          }
          if (batchIds.length > 0) {
            const flat = new Float32Array(batchIds.length * SEMANTIC_DIMENSION);
            for (let i = 0; i < batchVecs.length; i++) {
              flat.set(batchVecs[i]!, i * SEMANTIC_DIMENSION);
            }
            await worker.upsertPacked(batchIds, flat, SEMANTIC_DIMENSION, syncState.ns);
            for (const id of batchIds) {
              const meta = validRows.get(id);
              if (meta) syncState.syncedHashes.set(id, meta.chunk_hash);
            }
          }
        }
      },
      () => worker.search(qVec, Math.max(200, limit * 8), {
        namespace: syncState.ns,
        threshold,
        allowedIds: allowedChunkIds,
      }),
    );

    const bestByItem = new Map<string, { r: MetaRow; s: number }>();
    for (const hit of top) {
      if (!Number.isFinite(hit.score) || hit.score < threshold) continue;
      const r = validRows.get(hit.id);
      if (!r) continue;
      const prev = bestByItem.get(r.item_id);
      if (!prev || hit.score > prev.s) bestByItem.set(r.item_id, { r, s: hit.score });
    }
    const best = [...bestByItem.values()].sort((a, b) => b.s - a.s).slice(0, limit);
    return best.map(({ r, s }) => ({
      itemId: r.item_id,
      chunkId: r.chunk_id,
      chunkIndex: r.chunk_index,
      charOffset: r.char_offset,
      score: s,
      preview: (r.content ?? "").slice(0, 160).replace(/\s+/g, " ").trim(),
    }));
  }

  async embed(text: string): Promise<Float32Array> {
    return this.runtime.embed(text);
  }

  async close(): Promise<void> {
    if (this.customWorker) {
      await this.customWorker.close();
    }
  }

  f32ToBlob = f32ToBlob;
  getLoadMs(): number | null { return this.runtime.getLoadMs(); }
}

// Backwards-compat helpers for tests that previously imported hash export — kept thin, not used in production paths
export function blobToF32Export(b: Buffer | Uint8Array): Float32Array { return blobToF32(b); }
export function cosineExport(a: Float32Array, b: Float32Array): number { return cosine(a, b); }
// hashEmbeddingExport is intentionally NOT provided here; tests should import from ./hashEmbeddingForTests
