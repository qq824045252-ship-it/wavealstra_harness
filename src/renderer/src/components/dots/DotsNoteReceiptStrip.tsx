import { useMemo } from "react";
import type { MessageBlock } from "@/types";
import { extractDotsNoteReceipts } from "@/lib/dotsNoteReceipt";
import { useAppStore } from "@/store/appStore";
import { IconArrowUpRight, IconBook } from "@/components/common/icons";
import "./DotsDeliveryCard.css";

const ACTION_LABELS = { create: "已写入", append: "已追加", list: "笔记", read: "已读" } as const;

/** 极轻单行笔记回执条：点击直接打开对应「我的笔记」条目。 */
export function DotsNoteReceiptStrip({ blocks }: { blocks: readonly MessageBlock[] }): React.JSX.Element | null {
  const receipts = useMemo(() => extractDotsNoteReceipts(blocks), [blocks]);
  if (!receipts.length) return null;
  const shown = receipts.slice(0, 3);
  const extra = receipts.length - shown.length;
  return <div className="dots-note-receipts" aria-label="笔记回执">
    {shown.map(receipt => <button
      key={receipt.id}
      type="button"
      className="dots-note-receipt"
      title={receipt.uri}
      onClick={() => useAppStore.getState().requestLibraryNav({ view: "item", itemId: receipt.id })}
    >
      <IconBook size={13} aria-hidden="true" />
      <span>{ACTION_LABELS[receipt.action]} · 《{receipt.title}》</span>
      <IconArrowUpRight size={12} aria-hidden="true" />
    </button>)}
    {extra > 0 && <span className="dots-note-receipts-more">+{extra} 篇笔记</span>}
  </div>;
}
