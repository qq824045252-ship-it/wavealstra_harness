import { useEffect, useState } from "react";
import { starredExcerpt } from "../../../../shared/starred-message";
import "./MessageStar.css";

/**
 * #17 消息星标。
 *
 * 平时只有一个 hover 才浮现的淡星按钮；已收藏的消息在右上角留一盏极淡的小星，
 * hover 时让位给按钮（不叠两个星）。没有彩色边框、没有常驻图标。
 */
export default function MessageStar({ taskId, messageId, text }: {
  taskId?: string;
  messageId: string;
  text: string;
}) {
  const [starred, setStarred] = useState(false);
  const [busy, setBusy] = useState(false);
  const client = window.api?.starredMessage;
  const excerpt = starredExcerpt(text);

  useEffect(() => {
    if (!client || !taskId) return;
    let active = true;
    void client.list().then(rows => {
      if (active) setStarred(rows.some(row => row.taskId === taskId && row.messageId === messageId));
    }).catch(() => undefined);
    return () => { active = false; };
  }, [client, taskId, messageId]);

  if (!client || !taskId) return null;

  const toggle = (): void => {
    if (busy) return;
    setBusy(true);
    void client.toggle({ taskId, messageId, excerpt })
      .then(result => setStarred(result.starred))
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };

  return (
    <span className="msg-star">
      <button type="button" className="msg-star-btn" aria-pressed={starred} disabled={busy}
        title={starred ? "取消收藏" : "收藏这条消息"} aria-label={starred ? "取消收藏" : "收藏这条消息"}
        onClick={toggle}>
        <span aria-hidden="true">{starred ? "★" : "☆"}</span>
      </button>
      {starred && <span className="msg-star-mark" aria-hidden="true">★</span>}
    </span>
  );
}
