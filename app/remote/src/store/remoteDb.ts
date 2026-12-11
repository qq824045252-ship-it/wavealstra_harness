/**
 * 安卓端本地数据库（IndexedDB）。
 *
 * 目的：手机端原来没有持久化——每次进任务都要向电脑端全量拉取，离线时整屏空白。
 * 这里把「任务列表快照」和「每个任务的历史」落到本机，使：
 *
 *   - 冷启动先用本地快照渲染，联网成功后再覆盖（stale-while-revalidate）
 *   - 切任务直接读本地历史，网络只做后台校正
 *   - 离线可读已缓存的对话
 *
 * 设计取舍：
 *   - 用浏览器原生 IndexedDB，不引入 SQLite 插件：Capacitor WebView 原生支持，
 *     零新依赖，不需要 Android 侧 gradle 配置，也不需要处理数据库文件路径与升级。
 *   - 保存服务端投影及尚未拿到回执的输入身份，不存凭据——凭据仍走
 *     原有 credentialStore 的加密存储，避免把 token 复制进另一个存储介质。
 *   - 投影缓存失败可降级；发送身份必须先保存成功，避免断线重试产生重复任务。
 */
import type { RemoteBootstrap, RemoteRuntimeSnapshot, RemoteTaskHistory, RemoteTaskSummary } from '@mybuddy/shared'

const DB_NAME = 'mybuddy-remote'
/** v1：tasks / histories / meta 三个 store */
const DB_VERSION = 1
const STORE_TASKS = 'tasks'
const STORE_HISTORIES = 'histories'
const STORE_META = 'meta'

/** 本地保留的任务历史条数上限：超出按 lastUsedAt 淘汰，避免无限增长 */
const HISTORY_KEEP = 20
/** 本地任务列表快照的最大条数 */
const TASK_SUMMARY_KEEP = 300

let dbPromise: Promise<IDBDatabase | null> | null = null

function openDatabase(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    // 无 IndexedDB 的环境（Node 测试 / 受限 WebView）直接降级
    if (typeof indexedDB === 'undefined') { resolve(null); return }
    let settled = false
    const finish = (value: IDBDatabase | null) => { if (!settled) { settled = true; resolve(value) } }
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_TASKS)) db.createObjectStore(STORE_TASKS, { keyPath: 'key' })
        if (!db.objectStoreNames.contains(STORE_HISTORIES)) {
          const store = db.createObjectStore(STORE_HISTORIES, { keyPath: 'taskId' })
          store.createIndex('lastUsedAt', 'lastUsedAt')
        }
        if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: 'key' })
      }
      request.onsuccess = () => {
        const db = request.result
        // 其它标签页/版本升级时主动让位，避免 blocked 卡死
        db.onversionchange = () => { db.close(); dbPromise = null }
        finish(db)
      }
      request.onerror = () => finish(null)
      request.onblocked = () => finish(null)
    } catch {
      finish(null)
    }
  })
  return dbPromise
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T | null> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(null)
  })
}

function transactionDone(tx: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(true)
    tx.onerror = () => resolve(false)
    tx.onabort = () => resolve(false)
  })
}

/** ── 任务列表快照 ───────────────────────────────────────────── */

export interface CachedTaskList {
  at: number
  tasks: RemoteTaskSummary[]
}

/**
 * 保存任务列表快照。key 绑定到服务器（baseUrl + deviceId），
 * 换服务器或重新配对时必须互不污染。
 */
export async function saveTaskList(serverKey: string, bootstrap: RemoteBootstrap): Promise<void> {
  const db = await openDatabase()
  if (!db) return
  try {
    const tx = db.transaction(STORE_TASKS, 'readwrite')
    const tasks = (bootstrap.tasks ?? []).filter((task) => !task.archived).slice(0, TASK_SUMMARY_KEEP)
    tx.objectStore(STORE_TASKS).put({ key: serverKey, at: Date.now(), tasks, bootstrap })
    await transactionDone(tx)
  } catch {
    /* 缓存失败不得影响主流程 */
  }
}

/** Persist before POST: a lost response or app restart reuses the same business input identity. */
export async function pendingPromptOperation(serverKey: string, route: string, serializedInput: string): Promise<{ key: string; operationId: string; serializedInput: string }> {
  const db = await openDatabase()
  if (!db) throw new Error('无法保存发送回执身份，请恢复本机存储后重试')
  const key = JSON.stringify(['pending-prompt', serverKey, route])
  const tx = db.transaction(STORE_META, 'readwrite')
  const finished = transactionDone(tx)
  const store = tx.objectStore(STORE_META)
  const operations = storedPromptOperations(await requestToPromise(store.get(key)))
  const identity = promptOperationIdentity(serializedInput)
  const prior = operations.find(item => promptOperationIdentity(item.serializedInput) === identity)
  const operationId = prior
    ? prior.operationId
    : Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('')
  if (!prior) operations.push({ operationId, serializedInput })
  store.put({ key, operations })
  if (!await finished) throw new Error('无法保存发送回执身份，请重试')
  return { key, operationId, serializedInput: prior?.serializedInput ?? serializedInput }
}

/** A pending draft retains its original selections even when reconnect resets UI overrides. */
export function promptOperationIdentity(serializedInput: string): string {
  const input: unknown = JSON.parse(serializedInput)
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('无效的待发送草稿')
  return JSON.stringify(Object.fromEntries(Object.entries(input)
    .filter(([key]) => key !== 'modelId' && key !== 'permissionMode')
    .sort(([a], [b]) => a.localeCompare(b))))
}

export async function acknowledgePromptOperation(key: string, operationId: string): Promise<void> {
  const db = await openDatabase()
  if (!db) return
  const tx = db.transaction(STORE_META, 'readwrite')
  const finished = transactionDone(tx)
  const store = tx.objectStore(STORE_META)
  const operations = storedPromptOperations(await requestToPromise(store.get(key))).filter(item => item.operationId !== operationId)
  if (operations.length) store.put({ key, operations })
  else store.delete(key)
  await finished
}

function storedPromptOperations(value: unknown): Array<{ operationId: string; serializedInput: string }> {
  if (!value || typeof value !== 'object' || !('operations' in value) || !Array.isArray(value.operations)) return []
  return value.operations.flatMap((item: unknown) => item && typeof item === 'object'
    && 'operationId' in item && typeof item.operationId === 'string'
    && 'serializedInput' in item && typeof item.serializedInput === 'string'
    ? [{ operationId: item.operationId, serializedInput: item.serializedInput }] : [])
}

/** 读取任务列表快照；键不匹配（换服务器）时返回 null */
export async function loadTaskList(serverKey: string): Promise<CachedTaskList | null> {
  const db = await openDatabase()
  if (!db) return null
  try {
    const tx = db.transaction(STORE_TASKS, 'readonly')
    const row = await requestToPromise(tx.objectStore(STORE_TASKS).get(serverKey)) as
      | { key: string; at: number; tasks: RemoteTaskSummary[] }
      | null
    if (!row || !Array.isArray(row.tasks)) return null
    return { at: row.at, tasks: row.tasks }
  } catch {
    return null
  }
}

/** ── 单任务历史 ─────────────────────────────────────────────── */

export interface CachedHistory {
  taskId: string
  at: number
  lastUsedAt: number
  history: RemoteTaskHistory
  runtime?: RemoteRuntimeSnapshot
}

interface StoredHistoryRow extends CachedHistory {
  realTaskId?: string
  serverKey?: string
  durableSharesMessages?: boolean
}

/** 轻量内存 LRU 表（key = serverKey\0taskId → lastUsedAt），避免每次读/写都整库反序列化 */
const historyLruMap = new Map<string, number>()

function lruMetaKey(serverKey: string): string {
  return `history-lru:${serverKey}`
}

function compactHistoryForStorage(history: RemoteTaskHistory): { history: RemoteTaskHistory; durableSharesMessages: boolean } {
  if (history.durable && history.durable.messages === history.messages) {
    return {
      history: { ...history, durable: { ...history.durable, messages: [] } },
      durableSharesMessages: true,
    }
  }
  return { history, durableSharesMessages: false }
}

function restoreStoredHistory(row: StoredHistoryRow): CachedHistory {
  if (row.durableSharesMessages && row.history.durable && row.history.durable.messages.length === 0) {
    return {
      ...row,
      history: {
        ...row.history,
        durable: { ...row.history.durable, messages: row.history.messages },
      },
    }
  }
  return row
}

function recordHistoryAccess(db: IDBDatabase, serverKey: string, key: string, now: number): void {
  historyLruMap.set(key, now)
  // 异步更新极小的 meta 索引（<1KB），绝不重写整条多 MB 的历史记录，也不阻塞 loadHistory 返回
  try {
    const tx = db.transaction(STORE_META, 'readwrite')
    const metaStore = tx.objectStore(STORE_META)
    const metaKey = lruMetaKey(serverKey)
    const req = metaStore.get(metaKey)
    req.onsuccess = () => {
      const existing = req.result as { key: string; lru?: Record<string, number> } | undefined
      const lru: Record<string, number> = { ...(existing?.lru ?? {}), [key]: now }
      metaStore.put({ key: metaKey, lru })
    }
  } catch {
    /* LRU 元数据更新失败不影响主流程 */
  }
}

export async function saveHistory(
  serverKey: string, taskId: string, history: RemoteTaskHistory, runtime?: RemoteRuntimeSnapshot,
): Promise<void> {
  const db = await openDatabase()
  if (!db) return
  try {
    const now = Date.now()
    const key = `${serverKey}\u0000${taskId}`
    const prefix = `${serverKey}\u0000`
    historyLruMap.set(key, now)
    const compacted = compactHistoryForStorage(history)

    const tx = db.transaction([STORE_HISTORIES, STORE_META], 'readwrite')
    const store = tx.objectStore(STORE_HISTORIES)
    const metaStore = tx.objectStore(STORE_META)
    store.put({
      taskId: key,
      realTaskId: taskId,
      serverKey,
      at: now,
      lastUsedAt: now,
      history: compacted.history,
      runtime,
      ...(compacted.durableSharesMessages ? { durableSharesMessages: true } : {}),
    })

    // 仅取主键列表（零历史正文反序列化）+ 轻量 LRU 元数据完成淘汰，杜绝 store.getAll() 卡死主线程
    const [allKeys, metaRow] = await Promise.all([
      requestToPromise(store.getAllKeys()) as Promise<IDBValidKey[] | null>,
      requestToPromise(metaStore.get(lruMetaKey(serverKey))) as Promise<{ key: string; lru?: Record<string, number> } | null>,
    ])
    const lru: Record<string, number> = { ...(metaRow?.lru ?? {}) }
    for (const [k, ts] of historyLruMap) {
      if (k.startsWith(prefix)) lru[k] = Math.max(lru[k] ?? 0, ts)
    }
    lru[key] = now

    if (allKeys) {
      const mine = allKeys
        .filter((k): k is string => typeof k === 'string' && k.startsWith(prefix))
      if (mine.length > HISTORY_KEEP) {
        mine.sort((a, b) => (lru[a] ?? 0) - (lru[b] ?? 0))
        for (const victim of mine.slice(0, mine.length - HISTORY_KEEP)) {
          store.delete(victim)
          delete lru[victim]
          historyLruMap.delete(victim)
        }
      }
      // 同步清理已不存在的旧键
      const alive = new Set(mine)
      for (const k of Object.keys(lru)) {
        if (!alive.has(k)) delete lru[k]
      }
    }
    metaStore.put({ key: lruMetaKey(serverKey), lru })
    await transactionDone(tx)
  } catch {
    /* 缓存失败不得影响主流程 */
  }
}

export async function loadHistory(serverKey: string, taskId: string): Promise<CachedHistory | null> {
  const db = await openDatabase()
  if (!db) return null
  try {
    // 只读事务直出缓存，不再在进入任务关键路径上做整条历史的 readwrite 回写
    const tx = db.transaction(STORE_HISTORIES, 'readonly')
    const store = tx.objectStore(STORE_HISTORIES)
    const key = `${serverKey}\u0000${taskId}`
    const row = await requestToPromise(store.get(key)) as StoredHistoryRow | null
    if (row?.history) {
      recordHistoryAccess(db, serverKey, key, Date.now())
      return restoreStoredHistory(row)
    }
    return null
  } catch {
    return null
  }
}

/** 删除任务时同步清掉本地历史，避免回收后还能读到旧对话 */
export async function deleteHistory(serverKey: string, taskId: string): Promise<void> {
  const db = await openDatabase()
  if (!db) return
  try {
    const key = `${serverKey}\u0000${taskId}`
    historyLruMap.delete(key)
    const tx = db.transaction(STORE_HISTORIES, 'readwrite')
    tx.objectStore(STORE_HISTORIES).delete(key)
    await transactionDone(tx)
  } catch {
    /* ignore */
  }
}

/** 清空所有本地缓存（断开连接/切换服务器时调用） */
export async function clearAll(): Promise<void> {
  const db = await openDatabase()
  if (!db) return
  try {
    historyLruMap.clear()
    const tx = db.transaction([STORE_TASKS, STORE_HISTORIES, STORE_META], 'readwrite')
    tx.objectStore(STORE_TASKS).clear()
    tx.objectStore(STORE_HISTORIES).clear()
    tx.objectStore(STORE_META).clear()
    await transactionDone(tx)
  } catch {
    /* ignore */
  }
}

/** 服务器标识：baseUrl + deviceId，用于隔离不同电脑的缓存 */
export function serverCacheKey(baseUrl: string, deviceId?: string | null): string {
  return `${baseUrl.replace(/\/$/, '')}\u0000${deviceId ?? ''}`
}
