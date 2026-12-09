import { useSyncExternalStore } from "react";

type Snapshot = { ids: ReadonlySet<string>; ready: boolean };

let snapshot: Snapshot = { ids: new Set(), ready: false };
let loading: Promise<void> | undefined;
let unsubscribe: (() => void) | undefined;
const listeners = new Set<() => void>();

function publish(): void {
  listeners.forEach(listener => listener());
}

async function read(): Promise<void> {
  if (loading) return loading;
  const api = window.api?.dots;
  if (!api?.trackedTasks) {
    snapshot = { ids: new Set(), ready: true };
    publish();
    return;
  }
  loading = api.trackedTasks()
    .then(ids => { snapshot = { ids: new Set(ids), ready: true }; })
    .catch(error => {
      snapshot = { ...snapshot, ready: true };
      console.warn("[Dots] 追踪清单读取失败", error);
    })
    .finally(() => { loading = undefined; publish(); });
  return loading;
}

/** 主进程是追踪清单的唯一真相：本地先乐观更新，再用广播后的读取对齐。 */
export async function setDotsTaskTracked(taskId: string, tracked: boolean): Promise<boolean> {
  const api = window.api?.dots;
  if (!api?.setTaskTracked) return false;
  const ids = new Set(snapshot.ids);
  if (tracked) ids.add(taskId);
  else ids.delete(taskId);
  snapshot = { ids, ready: snapshot.ready };
  publish();
  try {
    return await api.setTaskTracked(taskId, tracked);
  } finally {
    void read();
  }
}

export function refreshDotsTrackedTasks(): void {
  void read();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    unsubscribe = window.api?.dots?.onChanged(refreshDotsTrackedTasks);
    refreshDotsTrackedTasks();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
}

export function useDotsTrackedTasks(): Snapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}
