import {
  GENUI_INLINE_MAX_HEIGHT,
  GENUI_INLINE_MIN_HEIGHT,
  GENUI_OVERFLOW_HEIGHT,
} from "./genuiBridge";

/** 首次渲染（未命中缓存）时的占位高度；收到第一次 ui:resize 后收敛到最终高度。 */
export const HTML_PREVIEW_HEIGHT = 480;
export const HTML_HEIGHT_CACHE_LIMIT = 256;

export interface CachedHtmlHeight {
  height: number;
  overflow: boolean;
}

/** 模块级高度缓存：切任务回看历史消息时首帧直接使用上次落定高度与溢出态，避免滚动区抖动。 */
export const htmlHeightCache = new Map<string, CachedHtmlHeight>();

export function htmlHeightCacheKey(messageId: string | undefined, content: string): string {
  return `${messageId ?? "anon"}:${content.length}:${content.slice(0, 64)}:${content.slice(-32)}`;
}

/** 流式临时消息 id 与落库后的 durable id 可能不同；按内容再存一份别名键，切回任务仍能命中缓存。 */
export function htmlContentCacheKey(content: string): string {
  return `content:${content.length}:${content.slice(0, 64)}:${content.slice(-32)}`;
}

export function rememberHtmlHeight(key: string, entry: CachedHtmlHeight, aliasKey?: string): void {
  const write = (target: string): void => {
    if (htmlHeightCache.has(target)) htmlHeightCache.delete(target);
    htmlHeightCache.set(target, entry);
  };
  write(key);
  if (aliasKey && aliasKey !== key) write(aliasKey);
  while (htmlHeightCache.size > HTML_HEIGHT_CACHE_LIMIT) {
    const oldest = htmlHeightCache.keys().next();
    if (oldest.done) break;
    htmlHeightCache.delete(oldest.value);
  }
}

export interface InlineHtmlSize {
  height: number;
  overflow: boolean;
  settled: boolean;
}

/** 从缓存恢复首帧状态；高度与 overflow 分开存，避免自然高度恰好 560px 的卡片被误判为溢出。 */
export function cachedInlineHtmlSize(key: string, aliasKey?: string): InlineHtmlSize | null {
  const cached = htmlHeightCache.get(key) ?? (aliasKey ? htmlHeightCache.get(aliasKey) : undefined);
  return cached ? { height: cached.height, overflow: cached.overflow, settled: true } : null;
}

/** 把 iframe 上报的原始高度收敛到聊天预览区间；超过上限落定为内部滚动。 */
export function resolveInlineHtmlHeight(rawHeight: number): { height: number; overflow: boolean } {
  const raw = Number.isFinite(rawHeight) ? Math.ceil(rawHeight) : GENUI_INLINE_MIN_HEIGHT;
  if (raw > GENUI_INLINE_MAX_HEIGHT) return { height: GENUI_OVERFLOW_HEIGHT, overflow: true };
  return {
    height: Math.max(GENUI_INLINE_MIN_HEIGHT, Math.min(GENUI_INLINE_MAX_HEIGHT, raw)),
    overflow: false,
  };
}

/** 首次被动上报只落定一次；落定后只有用户交互触发的 explicit 上报才允许改高。 */
export function applyInlineHtmlResize(
  state: InlineHtmlSize,
  msg: { height: number; explicit?: boolean },
): InlineHtmlSize & { changed: boolean } {
  if (!state.settled) {
    const next = resolveInlineHtmlHeight(msg.height);
    return { height: next.height, overflow: next.overflow, settled: true, changed: true };
  }
  if (!msg.explicit) return { ...state, changed: false };
  const next = resolveInlineHtmlHeight(msg.height);
  return {
    height: next.height,
    overflow: next.overflow,
    settled: true,
    changed: next.height !== state.height || next.overflow !== state.overflow,
  };
}
