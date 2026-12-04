import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "@/store/appStore";
import type { ChatMessage, Task } from "@/types";
import { mergeFullTaskHistory, readFullTaskHistory, readTaskHistoryPage } from "@/lib/fullTaskHistory";

const EMPTY: ChatMessage[] = [];
const MAX_ARCHIVED_VIEWS = 24;
const identity = (task: Task | null | undefined): string => JSON.stringify([task?.id, task?.durable?.historyId]);
type HistoryMatch = (message: ChatMessage) => boolean;

type CachedArchive = {
  messages: ChatMessage[];
  before: number | undefined;
};

/** Bounded per-conversation archive cache so switching away and back preserves loaded pages without blanking. */
const archivedViews = new Map<string, CachedArchive>();

function readArchivedView(key: string): CachedArchive | undefined {
  const cached = archivedViews.get(key);
  if (!cached) return undefined;
  archivedViews.delete(key);
  archivedViews.set(key, cached);
  return cached;
}

function writeArchivedView(key: string, entry: CachedArchive): void {
  archivedViews.delete(key);
  archivedViews.set(key, entry);
  if (archivedViews.size > MAX_ARCHIVED_VIEWS) {
    const oldest = archivedViews.keys().next().value;
    if (oldest !== undefined) archivedViews.delete(oldest);
  }
}

function messagesUnchangedAfterMerge(previous: ChatMessage[], merged: ChatMessage[]): boolean {
  return previous.length === merged.length && previous.every((row, index) => row === merged[index]);
}

function seedHistoryView(key: string, task: Task): {
  messages: ChatMessage[];
  before: number | undefined;
  recoverTo: number | undefined;
} {
  const durable = task.durable!;
  const cached = readArchivedView(key);
  if (!cached) {
    return { messages: task.messages, before: durable.historyBefore, recoverTo: undefined };
  }
  const lastKnown = cached.messages.reduce((newest, row) => Math.max(newest, Number(row.entryId) || 0), 0);
  const liveBefore = durable.historyBefore;
  if (liveBefore !== undefined && lastKnown > 0 && liveBefore > lastKnown && !cached.messages.some(row => Number(row.entryId) >= liveBefore)) {
    return { messages: cached.messages, before: cached.before, recoverTo: liveBefore };
  }
  const merged = mergeFullTaskHistory(cached.messages, task.messages);
  const messages = messagesUnchangedAfterMerge(cached.messages, merged) ? cached.messages : merged;
  const before = cached.before === undefined ? undefined
    : liveBefore === undefined ? cached.before
    : Math.min(cached.before, liveBefore);
  return { messages, before, recoverTo: undefined };
}

type HistoryView = {
  key: string;
  messages: ChatMessage[];
  before: number | undefined;
  error?: string;
};

/** Older pages belong to the reader. Live snapshots never replace that archive. */
export function useChatHistory(task: Task | null | undefined) {
  const key = identity(task);
  const [view, setView] = useState<HistoryView>();
  const read = useRef<(match?: HistoryMatch) => Promise<boolean>>(null);
  const retryGap = useRef<() => void>(null);
  const loadEarlier = useCallback((match?: HistoryMatch) => read.current?.(match) ?? Promise.resolve(false), []);
  const retry = useCallback(() => retryGap.current?.(), []);

  useLayoutEffect(() => {
    const currentTask = () => useAppStore.getState().tasks.find(candidate => candidate.id === task?.id);
    const initial = currentTask();
    if (!initial?.durable || identity(initial) !== key) return;
    const historyId = initial.durable.historyId;
    const seeded = seedHistoryView(key, initial);
    let messages = seeded.messages;
    let before = seeded.before;
    let closed = false;
    let pending: Promise<boolean> | undefined;
    let live = initial;
    let recoverTo: number | undefined = seeded.recoverTo;
    let recovery: Promise<void> | undefined;
    let error: string | undefined;
    const isCurrent = () => !closed && useAppStore.getState().activeTaskId === initial.id && identity(currentTask()) === key;
    const publish = () => {
      writeArchivedView(key, { messages, before });
      setView(previous =>
        previous?.key === key &&
        previous.messages === messages &&
        previous.before === before &&
        previous.error === error
          ? previous
          : { key, messages, before, error },
      );
    };
    const load = (cursor: number) => {
      const agent = window.api?.agent;
      if (!agent) throw new Error("桌面对话历史接口不可用");
      return agent.loadTaskHistory(initial.id, cursor);
    };

    const recoverGap = () => {
      if (recovery || recoverTo === undefined || !isCurrent()) return;
      const target = recoverTo;
      const lastKnown = messages.reduce((newest, row) => Math.max(newest, Number(row.entryId) || 0), 0);
      recovery = readFullTaskHistory({ before: target, historyId, load, isCurrent,
        stop: cursor => cursor <= lastKnown,
      }).then(gap => {
        if (!gap || !isCurrent() || recoverTo !== target) return;
        const missing = gap.filter(row => Number(row.entryId) > lastKnown);
        const merged = mergeFullTaskHistory([...messages, ...missing], live.messages);
        messages = messagesUnchangedAfterMerge(messages, merged) ? messages : merged;
        recoverTo = undefined;
        error = undefined;
        publish();
      }).catch((cause: unknown) => {
        if (!isCurrent()) return;
        error = cause instanceof Error ? cause.message : String(cause);
        publish();
      }).finally(() => {
        recovery = undefined;
        if (recoverTo !== target) recoverGap();
      });
    };
    retryGap.current = recoverGap;
    const requestEarlier = async (match?: HistoryMatch): Promise<boolean> => {
      if (!isCurrent()) return false;
      if (match && messages.some(match)) return true;
      if (pending) {
        const loaded = await pending;
        return match && loaded && isCurrent() ? requestEarlier(match) : loaded && isCurrent();
      }
      if (before === undefined) return false;
      pending = (async () => {
        const pages: ChatMessage[][] = [];
        let cursor: number | undefined = before;
        let found = false;
        try {
          while (cursor !== undefined && isCurrent()) {
            const page = await readTaskHistoryPage(cursor, historyId, load, isCurrent);
            if (!page) return false;
            cursor = page.before;
            pages.push(page.messages);
            found = match ? page.messages.some(match) : page.messages.length > 0;
            if (found) break;
          }
          if (!isCurrent()) return false;
          before = cursor;
          messages = mergeFullTaskHistory(pages.reverse().flat(), messages);
          publish();
          return found;
        } catch (cause) {
          if (isCurrent()) console.warn("[ChatView] 加载更早消息失败", cause);
          return false;
        }
      })().finally(() => { pending = undefined; });
      return pending;
    };

    read.current = requestEarlier;
    publish();
    if (recoverTo !== undefined) recoverGap();
    const unsubscribe = useAppStore.subscribe(() => {
      if (!isCurrent()) return;
      const next = currentTask();
      if (!next || next.messages === live.messages) return;
      const cursor = next.durable?.historyBefore;
      if (cursor !== undefined && cursor !== live.durable?.historyBefore
        && !live.messages.some(row => Number(row.entryId) >= cursor)) recoverTo = cursor;
      live = next;
      if (recoverTo !== undefined) {
        recoverGap();
        return;
      }
      const merged = mergeFullTaskHistory(messages, live.messages);
      if (messagesUnchangedAfterMerge(messages, merged)) return;
      messages = merged;
      publish();
    });
    return () => {
      closed = true;
      read.current = null;
      retryGap.current = null;
      unsubscribe();
    };
  }, [key]);

  const fallback = useMemo(() => {
    if (!task?.durable || view?.key === key) return undefined;
    return seedHistoryView(key, task);
  }, [key, task?.durable, task?.messages, view?.key]);

  if (!task?.durable) return { messages: task?.messages ?? EMPTY, loading: false, before: undefined, error: undefined, retry, loadEarlier };
  if (view?.key !== key) {
    return {
      messages: fallback?.messages ?? task.messages,
      loading: false,
      before: fallback?.before ?? task.durable.historyBefore,
      error: undefined,
      retry,
      loadEarlier,
    };
  }
  return { ...view, loading: false, retry, loadEarlier };
}
