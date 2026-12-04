import { Worker } from "node:worker_threads";

/**
 * Resident cosine-scan worker. Each namespace keeps a single flat Float32Array
 * matrix with O(1) in-place upsert and swap-remove delete, so the main thread
 * never runs O(N*dim) cosine scans and the worker never duplicates vectors.
 * The entry is evaluated from an inline source: it needs no asar-unpacked file
 * and no extra native dependency.
 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");

const namespaces = new Map();

function getNamespace(name) {
  const key = name || "default";
  let ns = namespaces.get(key);
  if (!ns) {
    ns = {
      ids: [],
      idToRow: new Map(),
      matrix: new Float32Array(0),
      count: 0,
      capacity: 0,
      dimension: 0,
    };
    namespaces.set(key, ns);
  }
  return ns;
}

function ensureCapacity(ns, needed, dim) {
  if (ns.dimension === 0) ns.dimension = dim;
  if (ns.dimension !== dim) {
    // Dimension change (e.g. model upgrade): reset namespace matrix cleanly.
    ns.ids = [];
    ns.idToRow.clear();
    ns.count = 0;
    ns.capacity = 0;
    ns.dimension = dim;
    ns.matrix = new Float32Array(0);
  }
  if (needed <= ns.capacity) return;
  const nextCap = Math.max(needed, ns.capacity ? ns.capacity * 2 : 256);
  const next = new Float32Array(nextCap * ns.dimension);
  if (ns.count > 0) next.set(ns.matrix.subarray(0, ns.count * ns.dimension), 0);
  ns.matrix = next;
  ns.capacity = nextCap;
}

function upsertOne(ns, id, vec) {
  const dim = vec.length;
  if (dim <= 0) return;
  const existing = ns.idToRow.get(id);
  if (existing !== undefined && ns.dimension === dim) {
    ns.matrix.set(vec, existing * dim);
    return;
  }
  ensureCapacity(ns, ns.count + 1, dim);
  const row = ns.count++;
  ns.ids[row] = id;
  ns.idToRow.set(id, row);
  ns.matrix.set(vec, row * dim);
}

function deleteIds(ns, ids) {
  const dim = ns.dimension;
  for (const id of ids) {
    const row = ns.idToRow.get(id);
    if (row === undefined) continue;
    const last = ns.count - 1;
    if (row !== last) {
      const lastId = ns.ids[last];
      ns.ids[row] = lastId;
      ns.idToRow.set(lastId, row);
      if (dim > 0) {
        ns.matrix.copyWithin(row * dim, last * dim, (last + 1) * dim);
      }
    }
    ns.ids.pop();
    ns.idToRow.delete(id);
    ns.count = last;
  }
}

function betterHit(scoreA, idA, scoreB, idB) {
  if (scoreA !== scoreB) return scoreA > scoreB;
  return idA < idB;
}

parentPort.on("message", (message) => {
  try {
    const nsName = message.ns || "default";
    if (message.type === "upsert") {
      const ns = getNamespace(nsName);
      for (const item of message.items) {
        if (item && item.vector && item.vector.length > 0) {
          upsertOne(ns, item.id, item.vector);
        }
      }
      parentPort.postMessage({ id: message.id, ok: true });
      return;
    }
    if (message.type === "upsertPacked") {
      const ns = getNamespace(nsName);
      const ids = message.ids;
      const flat = message.flat;
      const dim = message.dimension;
      if (dim > 0 && ids.length > 0) {
        ensureCapacity(ns, ns.count + ids.length, dim);
        for (let i = 0; i < ids.length; i++) {
          const vec = flat.subarray(i * dim, (i + 1) * dim);
          upsertOne(ns, ids[i], vec);
        }
      }
      parentPort.postMessage({ id: message.id, ok: true });
      return;
    }
    if (message.type === "delete") {
      const ns = namespaces.get(nsName);
      if (ns && message.ids && message.ids.length > 0) deleteIds(ns, message.ids);
      parentPort.postMessage({ id: message.id, ok: true });
      return;
    }
    if (message.type === "clear") {
      namespaces.delete(nsName);
      parentPort.postMessage({ id: message.id, ok: true });
      return;
    }
    if (message.type === "search") {
      const ns = namespaces.get(nsName);
      const query = message.query;
      if (!ns || ns.count === 0 || !query || query.length !== ns.dimension) {
        parentPort.postMessage({ id: message.id, ok: true, result: [] });
        return;
      }
      const limit = Math.max(1, message.limit || 10);
      const hasThreshold = typeof message.threshold === "number" && Number.isFinite(message.threshold);
      const threshold = hasThreshold ? message.threshold : -Infinity;
      const dim = ns.dimension;
      const matrix = ns.matrix;
      const ids = ns.ids;
      const top = [];
      let weakestIdx = 0;
      let weakestScore = -Infinity;
      let weakestId = "";

      const insertTop = (rowId, dot) => {
        if (top.length < limit) {
          top.push({ id: rowId, score: dot });
          if (top.length === limit) {
            weakestIdx = 0;
            for (let k = 1; k < top.length; k++) {
              if (betterHit(top[weakestIdx].score, top[weakestIdx].id, top[k].score, top[k].id)) {
                weakestIdx = k;
              }
            }
            weakestScore = top[weakestIdx].score;
            weakestId = top[weakestIdx].id;
          }
        } else if (betterHit(dot, rowId, weakestScore, weakestId)) {
          top[weakestIdx] = { id: rowId, score: dot };
          weakestIdx = 0;
          for (let k = 1; k < top.length; k++) {
            if (betterHit(top[weakestIdx].score, top[weakestIdx].id, top[k].score, top[k].id)) {
              weakestIdx = k;
            }
          }
          weakestScore = top[weakestIdx].score;
          weakestId = top[weakestIdx].id;
        }
      };

      if (Array.isArray(message.allowedIds)) {
        const seen = new Set();
        for (let a = 0; a < message.allowedIds.length; a++) {
          const allowedId = message.allowedIds[a];
          if (seen.has(allowedId)) continue;
          seen.add(allowedId);
          const row = ns.idToRow.get(allowedId);
          if (row === undefined) continue;
          let dot = 0;
          const offset = row * dim;
          for (let i = 0; i < dim; i++) dot += matrix[offset + i] * query[i];
          if (dot >= threshold && (top.length < limit || dot >= weakestScore)) {
            insertTop(ids[row], dot);
          }
        }
      } else {
        const count = ns.count;
        for (let row = 0; row < count; row++) {
          let dot = 0;
          const offset = row * dim;
          for (let i = 0; i < dim; i++) dot += matrix[offset + i] * query[i];
          if (dot >= threshold && (top.length < limit || dot >= weakestScore)) {
            insertTop(ids[row], dot);
          }
        }
      }

      top.sort((a, b) => (b.score !== a.score ? b.score - a.score : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
      parentPort.postMessage({ id: message.id, ok: true, result: top });
      return;
    }
    parentPort.postMessage({ id: message.id, ok: false, error: "unknown semantic worker command: " + String(message.type) });
  } catch (err) {
    parentPort.postMessage({ id: message.id, ok: false, error: err && err.message ? err.message : String(err) });
  }
});
`;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class SemanticWorkerCrashedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SemanticWorkerCrashedError";
  }
}

export interface SemanticWorkerSearchOptions {
  namespace?: string;
  threshold?: number;
  allowedIds?: readonly string[];
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const activeHosts = new Set<SemanticWorkerHost>();
let sharedHost: SemanticWorkerHost | null = null;

export class SemanticWorkerHost {
  private worker: Worker | null = null;
  private readonly pending = new Map<number, Pending>();
  private sequence = 0;
  private closed = false;
  private _generation = 0;

  constructor(private readonly timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    activeHosts.add(this);
    this.spawnWorker();
  }

  /** Monotonically increases each time the underlying worker is created or respawned. */
  get generation(): number {
    return this._generation;
  }

  private spawnWorker(): Worker {
    if (this.closed) throw new Error("SemanticWorkerHost is closed");
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_SOURCE, { eval: true });
    this.worker = worker;
    this._generation += 1;

    worker.on("message", (message: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (this.pending.size === 0 && this.worker === worker) {
        worker.unref();
      }
      if (message.ok) entry.resolve(message.result);
      else entry.reject(new Error(message.error ?? "semantic worker failed"));
    });

    worker.on("error", (error) => {
      if (this.worker === worker) this.worker = null;
      this.rejectAllPending(new SemanticWorkerCrashedError(error instanceof Error ? error.message : String(error)));
    });

    worker.on("exit", (code) => {
      if (this.worker === worker) this.worker = null;
      if (!this.closed) {
        this.rejectAllPending(new SemanticWorkerCrashedError(`semantic worker exited unexpectedly (code ${code})`));
      }
    });

    // Attach listeners FIRST, then unref: registering "message" starts the underlying
    // MessagePort and calls ref(), so unref() MUST run after listener registration.
    worker.unref();
    return worker;
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private request<T>(payload: Record<string, unknown>, transferList?: readonly ArrayBuffer[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error("SemanticWorkerHost is closed"));
    const worker = this.spawnWorker();
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (this.pending.size === 0 && this.worker === worker) {
          worker.unref();
        }
        entry.reject(new SemanticWorkerCrashedError(`semantic worker request timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      timer.unref();
      if (this.pending.size === 0) {
        worker.ref();
      }
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        if (transferList && transferList.length > 0) {
          worker.postMessage({ ...payload, id }, transferList as ArrayBuffer[]);
        } else {
          worker.postMessage({ ...payload, id });
        }
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (this.pending.size === 0 && this.worker === worker) {
          worker.unref();
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Run a worker operation with at most 1 automatic respawn + matrix reload on
   * unexpected worker exit, never silently falling back to main-thread scanning.
   */
  async runWithRecovery<T>(
    syncMatrix: (generation: number) => Promise<void>,
    operation: () => Promise<T>,
  ): Promise<T> {
    let attempts = 0;
    while (true) {
      if (this.closed) throw new Error("SemanticWorkerHost is closed");
      this.spawnWorker();
      const expectedGen = this._generation;
      try {
        await syncMatrix(expectedGen);
        if (!this.worker || this._generation !== expectedGen) {
          throw new SemanticWorkerCrashedError("semantic worker died before search");
        }
        const result = await operation();
        if (!this.worker || this._generation !== expectedGen) {
          throw new SemanticWorkerCrashedError("semantic worker respawned during search");
        }
        return result;
      } catch (error) {
        if (error instanceof SemanticWorkerCrashedError && !this.closed && attempts === 0) {
          attempts += 1;
          const old = this.worker;
          this.worker = null;
          if (old) {
            try { await old.terminate(); } catch { /* best effort */ }
          }
          continue;
        }
        throw error;
      }
    }
  }

  upsert(items: ReadonlyArray<{ id: string; vector: Float32Array }>, namespace = "default"): Promise<void> {
    if (items.length === 0) return Promise.resolve();
    return this.request<void>({ type: "upsert", ns: namespace, items });
  }

  upsertPacked(
    ids: readonly string[],
    flat: Float32Array,
    dimension: number,
    namespace = "default",
  ): Promise<void> {
    if (ids.length === 0) return Promise.resolve();
    return this.request<void>({ type: "upsertPacked", ns: namespace, ids, flat, dimension });
  }

  delete(ids: readonly string[], namespace = "default"): Promise<void> {
    if (ids.length === 0) return Promise.resolve();
    return this.request<void>({ type: "delete", ns: namespace, ids });
  }

  clear(namespace = "default"): Promise<void> {
    return this.request<void>({ type: "clear", ns: namespace });
  }

  search(
    query: Float32Array,
    limit = 10,
    options?: SemanticWorkerSearchOptions,
  ): Promise<Array<{ id: string; score: number }>> {
    return this.request<Array<{ id: string; score: number }>>({
      type: "search",
      ns: options?.namespace ?? "default",
      query,
      limit,
      ...(options?.threshold !== undefined ? { threshold: options.threshold } : {}),
      ...(options?.allowedIds !== undefined ? { allowedIds: options.allowedIds } : {}),
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    activeHosts.delete(this);
    if (sharedHost === this) sharedHost = null;
    this.rejectAllPending(new Error("SemanticWorkerHost closed"));
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      await worker.terminate();
    }
  }
}

export function getSharedSemanticWorker(): SemanticWorkerHost {
  if (!sharedHost) {
    sharedHost = new SemanticWorkerHost();
  }
  return sharedHost;
}

export async function closeAllSemanticWorkers(): Promise<void> {
  const hosts = [...activeHosts];
  sharedHost = null;
  await Promise.allSettled(hosts.map((host) => host.close()));
}
