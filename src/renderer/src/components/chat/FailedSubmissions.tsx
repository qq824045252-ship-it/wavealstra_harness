import { useAppStore } from "@/store/appStore";

/**
 * 未发送成功的用户消息。它们从未进入会话历史；放在输入框上方，说明原因，
 * 并允许整条放回输入框（追加，不覆盖正在写的内容）或丢弃。
 * 正文故意不进入消息流：否则最早的那条失败会永远排在时间线末尾，看起来像「刚发的那条没发出去」。
 */
export default function FailedSubmissions({ taskId }: { taskId: string }): React.JSX.Element | null {
  const pending = useAppStore((state) => state.tasks.find((task) => task.id === taskId)?.botPendingSubmissions);
  const restore = useAppStore((state) => state.restoreFailedSubmission);
  const discard = useAppStore((state) => state.discardFailedSubmission);
  const failed = (pending ?? []).filter((input) => input.submissionFailed);
  if (!failed.length) return null;
  return (
    <section className="failed-submissions" aria-label="未发送的消息">
      {failed.map((input) => {
        const text = input.blocks
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n")
          .trim();
        const attachments = (input.attachments ?? []).map((item) => item.name).filter(Boolean);
        const mounted = [
          ...(input.skillCommands ?? []).map((command) => `/${command}`),
          ...(input.mcpNames ?? []),
          ...(input.connectorNames ?? []),
        ];
        return (
          <div className="failed-submission" key={input.id}>
            <div className="failed-submission-body">
              <p className="failed-submission-text" title={text || undefined}>
                {text || "（这条消息没有正文）"}
              </p>
              {attachments.length > 0 && (
                <p className="failed-submission-attachments">附件：{attachments.join("、")}</p>
              )}
              {mounted.length > 0 && (
                <p className="failed-submission-attachments">
                  挂载：{mounted.join("、")}（重新编辑只恢复正文，需要时请重新挂载）
                </p>
              )}
              <p className="failed-submission-reason" role="status">
                {input.submissionError ?? "发送失败，消息没有送到会话。"}
              </p>
            </div>
            <div className="failed-submission-actions">
              {text && (
                <button type="button" className="btn btn--small" onClick={() => restore(taskId, input.id)}>
                  重新编辑
                </button>
              )}
              <button
                type="button"
                className="failed-submission-discard"
                title="丢弃这条未发送内容（不可恢复）"
                onClick={() => discard(taskId, input.id)}
              >
                丢弃
              </button>
            </div>
          </div>
        );
      })}
    </section>
  );
}
