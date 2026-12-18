import { useState } from "react";
import type { SendCardPromptResult } from "@/lib/sendCardPromptCore";
import "./DotsRetryApproval.css";

/**
 * 这两个回复就是主进程认的授权原话：`允许` 由 dotsRetryApprovalInput 接住并恢复原任务，
 * 「不要重试…」由 denyContinuation 接住，Dots 只能留在当前对话解释。
 */
export const DOTS_RETRY_APPROVAL = "允许";
export const DOTS_RETRY_DECLINE = "不要重试这一步，保留已有的执行记录。";

type State = "idle" | "sending" | "sent";

/**
 * Dots 的重试确认问题原本只有一段文字，用户只能自己猜着回一句「允许」。
 * 这里给出两个等价于手打的回答入口：按钮走 sendCardPrompt，发的是同一条用户消息。
 */
export function DotsRetryApproval({ send }: { send: (text: string) => Promise<SendCardPromptResult> }): React.JSX.Element {
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState("");
  const busy = state === "sending";
  const settled = busy || state === "sent";

  const answer = async (text: string): Promise<void> => {
    if (settled) return;
    setState("sending");
    setError("");
    try {
      const result = await send(text);
      if (!result.ok) {
        setState("idle");
        setError(result.reason);
        return;
      }
      setState("sent");
    } catch (cause) {
      setState("idle");
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return <div className="dots-retry-approval" data-state={state}>
    <div className="dots-retry-approval-actions" role="group" aria-label="回答 Dots 的重试确认">
      <button type="button" className="dots-retry-approval-allow" disabled={settled}
        title="把「允许」发给 Dots，让它在原任务里重试这一步"
        onClick={() => void answer(DOTS_RETRY_APPROVAL)}>允许重试</button>
      <button type="button" disabled={settled}
        title="告诉 Dots 不要重试，保留已有的执行记录"
        onClick={() => void answer(DOTS_RETRY_DECLINE)}>不重试</button>
    </div>
    {error
      ? <p className="dots-retry-approval-note is-error" role="alert">{error}</p>
      : <p className="dots-retry-approval-note" role="status">
        {state === "sending" ? "正在发送回答…" : state === "sent" ? "已发送，等待 Dots 回应…" : "回答会作为你的消息发给 Dots。"}
      </p>}
  </div>;
}
