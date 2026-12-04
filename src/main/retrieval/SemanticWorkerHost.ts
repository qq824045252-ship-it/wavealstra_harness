import { Worker } from "node:worker_threads";

/**
 * Resident cosine-scan worker. The worker keeps a flat Float32Array with one
 * contiguous row per vector, so the main thread never runs the O(N*dim) scan.
 * The entry is evaluated from an inline source: it needs no asar-unpacked file
 * and no extra native dependency.
 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
const vectors = new Map();
let ids = [];
let matrix = new Float32Array(0);
let dimension = 0;
let dirty = true;
function rebuild() {
  ids = [...vectors.keys()];
  dimension = ids.length > 0 ? vectors.get(ids[0]).length : 0;
  matrix = new Float32Array(ids.length * dimension);
  let offset = 0;
  for (const id of ids) { matrix.set(vectors.get(id), offset); offset += dimension; }
  dirty = false;
}
parentPort.on("message", (message) => {
  if (message.type === "upsert") {
    for (const item of message.items) vectors.set(item.id, item.vector);
    dirty = true;
    parentPort.postMessage({ id: message.id, ok: true });
    return;
  }
  if (message.type === "delete") {
    for (const id of message.ids) vectors.delete(id);
    dirty = true;
    parentPort.postMessage({ id: message.id, ok: true });
    return;
  }
  if (message.type === "search") {
    if (dirty) rebuild();
    const query = message.query;
    const limit = Math.max(1, message.limit || 10);
    const scores = new Float32Array(ids.length);
    for (let row = 0; row < ids.length; row++) {
      let dot = 0;
      const offset = row * dimension;
      for (let i = 0; i < dimension; i++) dot += matrix[offset + i] * query[i];
      scores[row] = dot;
    }
    const top = [];
    for (let row = 0; row < scores.length; row++) {
      const score = scores[row];
      if (top.length < limit) {
        top.push({ row, score });
      } else {
        let weakest = 0;
        for (let i = 1; i < top.length; i++) if (top[i].score < top[weakest].score) weakest = i;
        if (score > top[weakest].score) top[weakest] = { row, score };
      }
    }
    top.sort((a, b) => b.score - a.score);
    parentPort.postMessage({ id: message.id, ok: true, result: top.map((entry) => ({ id: ids[entry.row], score: entry.score })) });
  }
});
`;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export class SemanticWorkerHost {
  private readonly worker = new Worker(WORKER_SOURCE, { eval: true });
  private readonly pending = new Map<number, Pending>();
  private sequence = 0;

  constructor() {
    // A resident optimization must never keep the host process alive after the
    // owning window/service is gone (tests and app shutdown rely on this).
    this.worker.unref();
    this.worker.on("message", (message: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.ok) entry.resolve(message.result);
      else entry.reject(new Error(message.error ?? "semantic worker failed"));
    });
    this.worker.on("error", (error) => {
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
    });
  }

  private request<T>(payload: Record<string, unknown>): Promise<T> {
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.worker.postMessage({ ...payload, id });
    });
  }

  upsert(items: ReadonlyArray<{ id: string; vector: Float32Array }>): Promise<void> {
    return this.request<void>({ type: "upsert", items });
  }

  delete(ids: readonly string[]): Promise<void> {
    return this.request<void>({ type: "delete", ids });
  }

  search(query: Float32Array, limit = 10): Promise<Array<{ id: string; score: number }>> {
    return this.request<Array<{ id: string; score: number }>>({ type: "search", query, limit });
  }

  async close(): Promise<void> {
    await this.worker.terminate();
  }
}
