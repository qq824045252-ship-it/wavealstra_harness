/**
 * Wave 1-B 的输入框能力：草稿持久化（50 条 LRU）+ ↑/↓ 回溯已发送输入。
 *
 * 草稿本身已经有内存版（taskComposerDraft），这里只补「关窗/重开还在」的落盘与上限；
 * 回溯是纯函数，交给 ChatInput 的 keydown 处理，方便单测边界。
 */
const STORAGE_KEY = "composer:drafts:v1";
export const DRAFT_LIMIT = 50;
export const RECALL_LIMIT = 20;

export interface StoredDraft {
  /** 序列化后的草稿（字段由调用方决定）。 */
  value: string;
  /** 最近一次写入时间，用于 LRU 淘汰。 */
  at: number;
}

const readAll = (): Record<string, StoredDraft> => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object") return {};
    const result: Record<string, StoredDraft> = {};
    for (const [scope, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Partial<StoredDraft>;
      if (typeof entry.value === "string" && typeof entry.at === "number") result[scope] = { value: entry.value, at: entry.at };
    }
    return result;
  } catch { return {}; }
};

const writeAll = (drafts: Record<string, StoredDraft>): void => {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(drafts)); } catch { /* 存储不可用就只保留内存版 */ }
};

/** 写一条草稿；超过 50 条时淘汰最久没碰过的那条。 */
export function persistDraft(scope: string, value: string, now = Date.now()): void {
  const drafts = readAll();
  if (!value.trim()) delete drafts[scope];
  else drafts[scope] = { value, at: now };
  const scopes = Object.keys(drafts);
  if (scopes.length > DRAFT_LIMIT) {
    scopes.sort((left, right) => (drafts[left]?.at ?? 0) - (drafts[right]?.at ?? 0))
      .slice(0, scopes.length - DRAFT_LIMIT)
      .forEach(scopeKey => delete drafts[scopeKey]);
  }
  writeAll(drafts);
}

export function restoreDraft(scope: string): string {
  return readAll()[scope]?.value ?? "";
}

export function dropDraft(scope: string): void {
  const drafts = readAll();
  if (!(scope in drafts)) return;
  delete drafts[scope];
  writeAll(drafts);
}

export function draftScopes(): string[] {
  return Object.keys(readAll());
}

/**
 * ↑/↓ 回溯一行。
 *
 * `index` 是当前停在第几条（-1 表示没在回溯、正在编辑草稿）；返回新的 index，
 * -1 就是「回到草稿」。已发送输入按时间倒序传入（最新在前），只回溯最近 20 条。
 */
export function recallStep(entries: readonly string[], index: number, direction: "up" | "down"): number {
  const list = entries.slice(0, RECALL_LIMIT);
  if (!list.length) return -1;
  if (direction === "up") return index >= list.length - 1 ? index : index + 1;
  return index <= 0 ? -1 : index - 1;
}
