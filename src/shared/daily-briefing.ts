/** #10 今日简报的只读预览结构（主进程聚合，渲染层只画）。 */
export type DailyBriefingSectionId = "schedule" | "todos" | "engineering" | "feeds" | "focus";

export interface DailyBriefingPreview {
  sections: Record<DailyBriefingSectionId, string[]>;
  /** 本次没取到的来源名，抽屉底部一行说明。 */
  failed: string[];
  totalMs: number;
  todo: { unread: number; overdue: number; open: number };
  doneToday: number;
}
