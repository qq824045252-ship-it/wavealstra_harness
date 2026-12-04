import { useCallback, useRef } from "react";
import "./MailboxArt.css";

/**
 * 邮箱插画：箱体 + 投递口 + 小旗 + 立柱，随主题换色，不引图标资源。
 * `invalid` 是逾期条数，大于 0 时小旗变红。
 */
export function Mailbox({ invalid, compact = false }: { invalid: number; compact?: boolean }): React.JSX.Element {
  return (
    <svg className={`todo-mailbox${compact ? " is-compact" : ""}`} viewBox="0 0 132 112" role="img"
      aria-label={invalid ? `邮箱，${invalid} 条待办逾期` : "邮箱"}>
      <rect x="60" y="82" width="10" height="28" rx="3" fill="var(--todo-post)" />
      <path className="todo-mailbox-body" d="M20 66c0-25 21-42 46-42s46 17 46 42v16c0 6-4 10-10 10H30c-6 0-10-4-10-10z" fill="var(--todo-box)" />
      <path d="M20 66c0-25 21-42 46-42 12 0 23 4 31 11-8-4-18-6-28-6-25 0-45 16-45 39v22c-3-3-4-7-4-11z" fill="rgb(255 255 255 / 12%)" />
      <rect x="30" y="70" width="58" height="6" rx="3" fill="var(--todo-box-dark)" />
      <rect className="todo-mailbox-slot" x="38" y="71" width="42" height="4" rx="2" fill="var(--fg)" opacity=".82" />
      <ellipse cx="66" cy="92" rx="46" ry="5" fill="rgb(0 0 0 / 10%)" />
      <g className="todo-mailbox-flag">
        <rect x="110" y="42" width="4.5" height="30" rx="2.2" fill="var(--todo-box-dark)" />
        <path d="M114 42h16l-5 8 5 8h-16z" fill={invalid ? "var(--danger)" : "var(--todo-box-dark)"} />
      </g>
    </svg>
  );
}

/**
 * 投递动画：信封淡入 → 沿小弧线落进投递口 → 箱体回弹。
 * 只用 120/160/200ms 三档；reduced-motion 下整段跳过，只留列表淡入。
 */
async function flyEnvelope(box: HTMLElement | null): Promise<void> {
  if (!box) return;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const slot = box.querySelector<SVGElement>(".todo-mailbox-slot")?.getBoundingClientRect();
  if (!slot) return;
  const envelope = document.createElement("div");
  envelope.className = "todo-envelope";
  document.body.appendChild(envelope);
  const startX = slot.left + slot.width / 2 + 22;
  const startY = Math.max(8, slot.top - 88);
  try {
    await envelope.animate(
      [{ opacity: 0, transform: `translate(${startX}px, ${startY - 12}px) rotate(-12deg) scale(.94)` },
        { opacity: 1, transform: `translate(${startX}px, ${startY}px) rotate(-10deg) scale(1)` }],
      { duration: 120, easing: "ease-out", fill: "forwards" },
    ).finished;
    const dx = slot.left + slot.width / 2 - startX;
    const dy = slot.top + slot.height / 2 - startY;
    await envelope.animate(
      [{ transform: `translate(${startX}px, ${startY}px) rotate(-10deg) scale(1)` },
        { transform: `translate(${startX + dx * 0.55}px, ${startY + dy * 0.4 - 20}px) rotate(-4deg) scale(.98)` },
        { transform: `translate(${startX + dx}px, ${startY + dy}px) rotate(0deg) scale(.82)` }],
      { duration: 220, easing: "cubic-bezier(.35,.6,.2,1)", fill: "forwards" },
    ).finished;
    await envelope.animate(
      [{ opacity: 1, transform: `translate(${startX + dx}px, ${startY + dy}px) scale(.82)` },
        { opacity: 0, transform: `translate(${startX + dx}px, ${startY + dy}px) scale(.5)` }],
      { duration: 100, easing: "ease-in" },
    ).finished;
    box.classList.add("is-dinging");
    window.setTimeout(() => box.classList.remove("is-dinging"), 220);
  } catch {
    /* 动画被打断不算失败 */
  } finally {
    envelope.remove();
  }
}

/**
 * 把「新到」变成一次投递动画。
 * 首次加载只登记不播放——打开面板不重放历史。
 */
export function useMailboxDelivery(): { artRef: React.RefObject<HTMLDivElement | null>; deliver: () => Promise<void> } {
  const artRef = useRef<HTMLDivElement>(null);
  const deliver = useCallback(async () => { await flyEnvelope(artRef.current); }, []);
  return { artRef, deliver };
}
