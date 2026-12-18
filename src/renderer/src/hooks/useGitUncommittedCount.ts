import { useEffect, useRef, useState } from "react";
import { DOTS_TASK_ID } from "@shared/dots";
import { useAppStore } from "@/store/appStore";

/** Durable 运行期 messages.length 不变，计数靠 revision 驱动，所以刷新按节流走。 */
const REFRESH_MS = 2000;

/**
 * 当前任务的 Git 未提交文件数。
 *
 * 顶栏徽标（`pendingReviewCount + gitUncommittedCount`）与右侧栏 `git-branch` 徽标必须用
 * 同一份口径，否则「只有 Git 未提交变更」时一处显示 1、一处什么都不显示。所以探测只做一份：
 * 这里不按侧栏是否打开而关闭探测 —— 侧栏打开时正好就是它在用这个数。
 */
export function useGitUncommittedCount(): number {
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
  }, [taskId, taskStatus, messageCount, durableRevision, durableBusy]);

  return count;
}
