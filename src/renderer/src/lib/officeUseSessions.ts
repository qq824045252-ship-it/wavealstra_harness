import { useEffect, useState } from "react";

/**
 * 顶栏与编辑视图之间的会话登记表。
 *
 * Office / CAD 的编辑会话 id 只存在于 OfficeDocumentView 的局部状态里，而“保存 / 下载”按钮在顶栏，
 * 两者是兄弟组件。这里用最小登记表把它们接起来：编辑视图声明 artifact → 会话 id，顶栏按 artifact
 * 取会话，取不到就退回主进程按磁盘内容另存副本。
 */
const sessions = new Map<string, string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function registerOfficeSession(key: string, session: string | undefined): () => void {
  if (!session) return () => {};
  sessions.set(key, session);
  notify();
  return () => {
    if (sessions.get(key) !== session) return;
    sessions.delete(key);
    notify();
  };
}

export function officeSession(key: string | undefined): string | undefined {
  return key ? sessions.get(key) : undefined;
}

export function useOfficeSession(key: string | undefined): string | undefined {
  const [session, setSession] = useState<string | undefined>(() => officeSession(key));
  useEffect(() => {
    if (!key) {
      setSession(undefined);
      return;
    }
    const sync = (): void => setSession(officeSession(key));
    sync();
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, [key]);
  return session;
}
