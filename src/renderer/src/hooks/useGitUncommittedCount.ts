import { useEffect, useRef, useState } from "react";
import { DOTS_TASK_ID } from "@shared/dots";
import { useAppStore } from "@/store/appStore";

/** Durable 运行期 messages.length 不变，计数靠 revision 驱动，所以刷新按节流走。 */
const REFRESH_MS = 2000;

/**
 * 当前任务的 Git 未提交文件数。
 *
 * 顶栏徽标（`pendingReviewCount + gitUncommittedCount`）与右侧栏 `git-branch` 徽标必须用
 * 同一份口径，否则「只有 Git 未提交变更」时一处显示 1、一处什么都不显示。所以两个位置共用
 * 这一个 hook —— 但同一时刻只该有一份在探测：侧栏打开时顶栏徽标本来就隐藏
 * （`ChatView` 只在 `!panelOpen` 渲染它），所以聊天页传 `!panelOpen`，探测权交给侧栏那一个。
 * 每个实例各自持有 `probeAt` / `repoKnown`，两个实例同时跑就是每 2s 打两次 `git`。
 */
export function useGitUncommittedCount(enabled = true): number {
  const taskId = useAppStore((s) => s.activeTaskId);
  const taskStatus = useAppStore((s) => s.tasks.find((task) => task.id === s.activeTaskId)?.status);
  const messageCount = useAppStore((s) => s.tasks.find((task) => task.id === s.activeTaskId)?.messages.length ?? 0);
  const durableRevision = useAppStore((s) => s.tasks.find((task) => task.id === s.activeTaskId)?.durable?.revision);
  const durableBusy = useAppStore((s) => Boolean(s.tasks.find((task) => task.id === s.activeTaskId)?.durable?.busy));
  const [count, setCount] = useState(0);
  // 每个 hook 实例保留自己的探测状态：repoKnown 缓存已知非仓库，避免每条消息都白跑一次 `git`。
  const probeAt = useRef(0);
  const probeSeq = useRef(0);
  const repoKnown = useRef(new Map<string, boolean>());

  useEffect(() => {
    const gitList = window.api?.codeReview?.gitList;
    if (!enabled) return;
    if (!taskId || taskId === DOTS_TASK_ID || !gitList) {
      setCount(0);
      return;
    }
    if (repoKnown.current.get(taskId) === false) {
      setCount(0);
      return;
    }
    const wait = durableBusy ? Math.max(0, REFRESH_MS - (Date.now() - probeAt.current)) : 0;
    let active = true;
    const probe = (): void => {
      if (!active) return;
      const seq = ++probeSeq.current;
      probeAt.current = Date.now();
      void gitList(taskId, { mode: "uncommitted" })
        .then((list) => {
          if (!active || seq !== probeSeq.current) return;
          repoKnown.current.set(taskId, list !== null);
          setCount(list?.files.length ?? 0);
        })
        .catch(() => {
          if (active && seq === probeSeq.current) setCount(0);
        });
    };
    if (wait <= 0) {
      probe();
      return () => { active = false; };
    }
    const timer = window.setTimeout(probe, wait);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [enabled, taskId, taskStatus, messageCount, durableRevision, durableBusy]);

  return count;
}
