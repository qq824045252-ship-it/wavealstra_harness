/**
 * Wave 2-A 的划词浮条：选区校验、胶囊定位、动作路由。
 *
 * 组件只负责监听与渲染，这三件事都在这里做成纯函数，方便对着真实数字做单测。
 */
export interface SelectionRect {
  top: number;
  left: number;
  width: number;
}

export interface PillPlacement {
  left: number;
  top: number;
}

export const SELECTION_MIN = 4;
export const SELECTION_MAX = 2_000;
export const PILL_HEIGHT = 30;
export const PILL_GAP = 8;

/** 选中文本是否值得出浮条：去掉首尾空白后 4–2000 字，且不是纯空白。 */
export function isActionableSelection(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length >= SELECTION_MIN && trimmed.length <= SELECTION_MAX;
}

/** 规范化后的选区文本（浮条动作与后续写入都用它）。 */
export function cleanSelection(text: string): string {
  return text.replace(/\s+/gu, " ").trim().slice(0, SELECTION_MAX);
}

/**
 * 把胶囊放在选区上方并夹在视口里：横向居中、距选区 PILL_GAP，
 * 顶部不够时翻到选区下方，避免贴着窗口边。
 */
export function placePill(rect: SelectionRect, viewport: { width: number; height: number }, pillWidth = 168): PillPlacement {
  const left = Math.max(8, Math.min(rect.left + rect.width / 2 - pillWidth / 2, viewport.width - pillWidth - 8));
  const above = rect.top - PILL_HEIGHT - PILL_GAP;
  const top = above < 8 ? Math.min(rect.top + PILL_GAP, viewport.height - PILL_HEIGHT - 8) : above;
  return { left: Math.round(left), top: Math.round(top) };
}

export type SelectionActionId = "todo" | "task" | "memory";

export interface SelectionActionPlan {
  id: SelectionActionId;
  label: string;
  /** 落点渠道，测试直接断言这一串。 */
  channel: "dotsTodo.create" | "fillComposer" | "memory.create";
  /** 是否会直接产生外部可见结果（派任务只预填草稿，不自动发送）。 */
  immediate: boolean;
}

export const selectionActions: readonly SelectionActionPlan[] = [
  { id: "todo", label: "转待办", channel: "dotsTodo.create", immediate: true },
  { id: "task", label: "派任务", channel: "fillComposer", immediate: false },
  { id: "memory", label: "记入记忆", channel: "memory.create", immediate: true },
];

/** 选中一段话后要执行的动作计划；文本不合格时返回空数组。 */
export function planActions(text: string): readonly SelectionActionPlan[] {
  return isActionableSelection(text) ? selectionActions : [];
}

/** 待办标题：选区首句，最长 60 字；正文保留完整选区。 */
export function todoFromSelection(text: string): { title: string; body: string } {
  const clean = cleanSelection(text);
  const firstSentence = clean.split(/[。！？.!?\n]/u)[0]?.trim() || clean;
  return { title: firstSentence.slice(0, 60), body: clean };
}
