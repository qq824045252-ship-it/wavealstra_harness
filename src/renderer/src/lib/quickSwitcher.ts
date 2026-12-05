/** Ctrl+K 快捷切换的匹配与排序（纯函数，便于单测）。 */
export type QuickEntryKind = "task" | "space" | "dots" | "star";

export interface QuickEntry {
  id: string;
  label: string;
  kind: QuickEntryKind;
  hint?: string;
  /** kind=star 时用于直达：任务 id + 消息 id。 */
  taskId?: string;
  messageId?: string;
}

/**
 * 子序列匹配：query 的字符必须按顺序出现在 text 里。
 * 分数越低越靠前：命中位置越靠前、越连续、越短越好；整串以 query 开头额外加分。
 * 没有命中返回 null。
 */
export function fuzzyScore(query: string, text: string): number | null {
  const needle = query.trim().toLowerCase();
  const haystack = text.toLowerCase();
  if (!needle) return 0;
  let index = 0;
  let score = 0;
  let previous = -1;
  for (const character of needle) {
    const found = haystack.indexOf(character, index);
    if (found < 0) return null;
    score += found - index + (previous >= 0 && found === previous + 1 ? 0 : 1);
    previous = found;
    index = found + 1;
  }
  return score + (haystack.startsWith(needle) ? -1 : 0) + Math.floor(text.length / 50);
}

/** 空查询给出前 8 条（按传入顺序），否则按分数取前 8 条。 */
export function rankEntries<T extends QuickEntry>(entries: readonly T[], query: string, limit = 8): T[] {
  if (!query.trim()) return entries.slice(0, limit);
  return entries
    .map(entry => ({ entry, score: fuzzyScore(query, `${entry.label} ${entry.hint ?? ""}`) }))
    .filter((item): item is { entry: T; score: number } => item.score !== null)
    .sort((left, right) => left.score - right.score)
    .slice(0, limit)
    .map(item => item.entry);
}
