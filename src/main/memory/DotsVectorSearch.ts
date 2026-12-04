import type Database from "better-sqlite3";
import { setImmediate as yieldThread } from "node:timers/promises";
import { SEMANTIC_DIMENSION as dim, SEMANTIC_MODEL_ID, SEMANTIC_MODEL_VERSION } from "../retrieval/SemanticModelManager";
import { getSharedSemanticWorker, type SemanticWorkerHost } from "../retrieval/SemanticWorkerHost";
import { searchEpoch } from "./MemorySearchEpoch";
import { memorySearchWhere, type MemorySearchScope } from "./MemorySearchScope";
import type { MemorySemanticHit } from "./MemorySemanticProvider";

interface MemoryWorkerState {
  ns: string;
  version: number;
  workerGen: number;
  hashes: Map<string, string>;
  syncing?: Promise<void>;
}

let nextMemoryDbId = 1;
const states = new WeakMap<Database.Database, MemoryWorkerState>();

function getMemoryWorkerState(db: Database.Database): MemoryWorkerState {
  let state = states.get(db);
  if (!state) {
    state = {
      ns: `mem:${nextMemoryDbId++}`,
      version: -1,
      workerGen: -1,
      hashes: new Map<string, string>(),
    };
    states.set(db, state);
  }
  return state;
}

function blobToF32(blob: Buffer | Uint8Array): Float32Array {
  const width = Float32Array.BYTES_PER_ELEMENT;
  const bytes = blob.byteOffset % width === 0 ? blob : Uint8Array.from(blob);
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / width));
}

function isFiniteVector(vec: Float32Array): boolean {
  for (let i = 0; i < vec.length; i++) {
    if (!Number.isFinite(vec[i]!)) return false;
  }
  return true;
}

/** Incremental push when MemorySemanticProvider indexes a single memory record. */
export async function upsertMemoryVectorInWorker(
  db: Database.Database,
  memoryId: string,
  contentHash: string,
  vector: Float32Array,
): Promise<void> {
  if (!db.open || vector.length !== dim || !isFiniteVector(vector)) return;
  const state = states.get(db);
  if (!state || state.workerGen < 0) return; // Not yet hydrated; lazy full sync on first search.
  const worker = getSharedSemanticWorker();
  if (state.workerGen !== worker.generation) return;
  const currentVersion = searchEpoch(db, "vector_version");
  const wasCurrent = state.version >= 0 && currentVersion === state.version + 1;
  try {
    await worker.upsert([{ id: memoryId, vector }], state.ns);
    state.hashes.set(memoryId, contentHash);
    if (wasCurrent && db.open && searchEpoch(db, "vector_version") === currentVersion) {
      state.version = currentVersion;
    }
  } catch {
    state.workerGen = -1;
    state.version = -1;
    state.hashes.clear();
  }
}

async function syncMemoryMatrix(
  db: Database.Database,
  state: MemoryWorkerState,
  worker: SemanticWorkerHost,
  generation: number,
): Promise<void> {
  if (!db.open) return;
  const targetVersion = searchEpoch(db, "vector_version");
  if (state.workerGen === generation && state.version === targetVersion) return;

  if (state.syncing) {
    await state.syncing;
    if (!db.open) return;
    if (state.workerGen === generation && state.version === searchEpoch(db, "vector_version")) return;
  }

  const run = (async () => {
    const startVersion = searchEpoch(db, "vector_version");
    if (state.workerGen !== generation) {
      state.hashes.clear();
      state.version = -1;
      state.workerGen = generation;
    }

    const listStmt = db.prepare(
      `SELECT memory_id, content_hash
       FROM memory_embeddings
       WHERE model_id=? AND model_version=? AND dimension=? AND length(embedding)=? AND memory_id>?
       ORDER BY memory_id LIMIT 512`,
    );

    const seen = new Map<string, string>();
    const needSync: string[] = [];
    let cursor = "";
    let started = performance.now();

    while (db.open) {
      const page = listStmt.all(SEMANTIC_MODEL_ID, SEMANTIC_MODEL_VERSION, dim, dim * 4, cursor) as Array<{
        memory_id: string;
        content_hash: string;
      }>;
      if (!page.length) break;
      cursor = page[page.length - 1]!.memory_id;
      for (const row of page) {
        seen.set(row.memory_id, row.content_hash);
        if (state.hashes.get(row.memory_id) !== row.content_hash) {
          needSync.push(row.memory_id);
        }
      }
      if (performance.now() - started >= 4) {
        await yieldThread();
        if (!db.open) return;
        started = performance.now();
      }
    }
    if (!db.open) return;

    const deletedIds: string[] = [];
    for (const existingId of state.hashes.keys()) {
      if (!seen.has(existingId)) deletedIds.push(existingId);
    }
    if (deletedIds.length > 0) {
      await worker.delete(deletedIds, state.ns);
      for (const id of deletedIds) state.hashes.delete(id);
    }

    const BATCH = 256;
    for (let offset = 0; offset < needSync.length; offset += BATCH) {
      if (!db.open) return;
      const slice = needSync.slice(offset, offset + BATCH);
      const ph = slice.map(() => "?").join(",");
      const rows = db.prepare(
        `SELECT memory_id, content_hash, embedding
         FROM memory_embeddings
         WHERE model_id=? AND model_version=? AND dimension=? AND length(embedding)=?
           AND memory_id IN (${ph})`,
      ).all(SEMANTIC_MODEL_ID, SEMANTIC_MODEL_VERSION, dim, dim * 4, ...slice) as Array<{
        memory_id: string;
        content_hash: string;
        embedding: Buffer;
      }>;

      const batchIds: string[] = [];
      const batchVecs: Float32Array[] = [];
      for (const row of rows) {
        const vec = blobToF32(row.embedding);
        if (vec.length !== dim || !isFiniteVector(vec)) continue;
        batchIds.push(row.memory_id);
        batchVecs.push(vec);
      }
      if (batchIds.length > 0) {
        const flat = new Float32Array(batchIds.length * dim);
        for (let i = 0; i < batchVecs.length; i++) {
          flat.set(batchVecs[i]!, i * dim);
        }
        await worker.upsertPacked(batchIds, flat, dim, state.ns);
        for (let i = 0; i < batchIds.length; i++) {
          const id = batchIds[i]!;
          const hash = seen.get(id);
          if (hash !== undefined) state.hashes.set(id, hash);
        }
      }
      if (offset + BATCH < needSync.length) {
        await yieldThread();
      }
    }

    if (db.open && state.workerGen === generation && searchEpoch(db, "vector_version") === startVersion) {
      state.version = startVersion;
    }
  })();

  state.syncing = run;
  try {
    await run;
  } finally {
    if (state.syncing === run) state.syncing = undefined;
  }
}

/**
 * Worker-resident exact Float32 cosine search for Memory & Dots vectors.
 * Main thread never scans Float32Arrays; SQLite verifies scope and current
 * content_hash for every accepted candidate.
 */
export async function searchMemoryVectorsInWorker(
  db: Database.Database,
  query: Float32Array,
  scope: MemorySearchScope,
  accept: (id: string, hash: string) => boolean,
  keep: number,
  threshold: number,
): Promise<MemorySemanticHit[]> {
  if (!db.open || query.length !== dim || !scope.scopes.length) return [];
  const worker = getSharedSemanticWorker();
  const state = getMemoryWorkerState(db);

  const where = memorySearchWhere(scope);
  const verifyRow = db.prepare(
    `SELECT e.content_hash
     FROM memory_embeddings e
     JOIN memory_records m ON m.id=e.memory_id
     WHERE e.memory_id=? AND e.model_id=? AND e.model_version=? AND e.dimension=? AND length(e.embedding)=?
       AND m.content_hash=e.content_hash AND ${where.sql}`,
  );

  const filterCandidates = (candidates: ReadonlyArray<{ id: string; score: number }>): MemorySemanticHit[] => {
    const hits: MemorySemanticHit[] = [];
    for (const candidate of candidates) {
      if (!Number.isFinite(candidate.score) || candidate.score < threshold) continue;
      if (!db.open) return [];
      const row = verifyRow.get(
        candidate.id,
        SEMANTIC_MODEL_ID,
        SEMANTIC_MODEL_VERSION,
        dim,
        dim * 4,
        ...where.args,
      ) as { content_hash: string } | undefined;
      if (!row || !accept(candidate.id, row.content_hash)) continue;
      hits.push({ memoryId: candidate.id, score: candidate.score, contentHash: row.content_hash });
      if (hits.length >= keep) break;
    }
    return hits;
  };

  const candidateLimit = Math.max(keep * 8, 256);

  const hits = await worker.runWithRecovery(
    (generation) => syncMemoryMatrix(db, state, worker, generation),
    async () => {
      if (!db.open) return [];
      const stage1 = await worker.search(query, candidateLimit, {
        namespace: state.ns,
        threshold,
      });
      if (!db.open) return [];
      const stage1Hits = filterCandidates(stage1);
      if (stage1Hits.length >= keep || stage1.length < candidateLimit) {
        return stage1Hits;
      }

      // Stage 2: out-of-scope or filtered-out vectors filled the stage-1 cap;
      // pass the exact in-scope ID list to the worker so in-scope matches are never crowded out.
      const allowedRows = db.prepare(
        `SELECT m.id FROM memory_records m WHERE ${where.sql}`,
      ).all(...where.args) as Array<{ id: string }>;
      if (!allowedRows.length || !db.open) return [];
      const allowedIds = allowedRows.map((row) => row.id);
      const stage2 = await worker.search(query, allowedIds.length, {
        namespace: state.ns,
        threshold,
        allowedIds,
      });
      if (!db.open) return [];
      return filterCandidates(stage2);
    },
  );

  if (!db.open || hits.length === 0) return [];
  const current = memorySearchWhere(scope);
  const exists = db.prepare(`SELECT 1 FROM memory_records m WHERE m.id=? AND m.content_hash=? AND ${current.sql}`);
  return hits.filter((hit) => Boolean(exists.get(hit.memoryId, hit.contentHash, ...current.args)) && accept(hit.memoryId, hit.contentHash));
}

/** Dots vector search now shares the exact resident Float32 SemanticWorkerHost index. */
export async function searchDotsVectors(
  db: Database.Database,
  query: Float32Array,
  scope: MemorySearchScope,
  accept: (id: string, hash: string) => boolean,
  keep: number,
  threshold: number,
): Promise<MemorySemanticHit[] | undefined> {
  if (query.length !== dim) return undefined;
  return searchMemoryVectorsInWorker(db, query, scope, accept, keep, threshold);
}
