import { useState } from "react";
import { IconDots } from "@/components/common/icons";
import { setDotsTaskTracked, useDotsTrackedTasks } from "@/lib/dotsTrackedTasks";
import "./DotsTrackButton.css";

/**
 * 把当前任务明确交给 Dots 追踪：只有交给过的任务才会出现在 Dots 的「所有任务」里。
 * Dots 已经委派过的任务本来就在清单里，这里只管用户自己发布的任务。
 */
export function DotsTrackButton({ taskId }: { taskId: string }) {
  const { ids, ready } = useDotsTrackedTasks();
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState("");
  const tracked = ids.has(taskId);
  const label = tracked ? "取消 Dots 追踪" : "交给 Dots 追踪";

  const toggle = async (): Promise<void> => {
    setPending(true);
    setNote("");
    try {
      const result = await setDotsTaskTracked(taskId, !tracked);
      if (result !== !tracked) setNote("这个任务不能交给 Dots 追踪");
    } catch (error) {
      setNote(String(error));
    } finally {
      setPending(false);
    }
  };

  return <>
    <button type="button" className={`icon-btn dots-track-btn${tracked ? " toggled" : ""}`}
      aria-pressed={tracked} aria-label={label} data-dots-tracked={tracked}
      title={tracked ? "Dots 正在追踪这个任务 · 点击取消" : "交给 Dots 追踪：这个任务会出现在 Dots 的「所有任务」里"}
      disabled={!ready || pending} onClick={() => void toggle()}>
      <IconDots size={15} />
    </button>
    {note && <span className="dots-track-note" role="status">{note}</span>}
  </>;
}
