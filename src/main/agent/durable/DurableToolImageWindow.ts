import type { Message } from "@earendil-works/pi-ai";
import type { Cursor, EntryId, Harness, HookApi, Storage } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

/**
 * Persisted hysteresis window for tool-read images (`role: "toolResult"`).
 *
 * Why hysteresis + persistence instead of a sliding window:
 * - Re-sending 15-20 historical PNGs (2-9 MB base64) on every bash/read step triggers
 *   a 10-20x TTFT cliff and upstream timeouts on multimodal endpoints.
 * - Dropping one image on every new image read (naive sliding window) would mutate the
 *   prefix and break prompt cache on every single turn.
 * - Batch-pruning only when active tool images cross the high watermark (count > 6 or
 *   base64 > 2 MB), down to the low watermark (most recent 2, always keeping the latest 1),
 *   and persisting pruned `toolCallId`s in the journal keeps multimodal vision working,
 *   keeps request size bounded, and preserves strict prefix stability between batches.
 * - User-uploaded images (`role: "user"`) and committed journal entries are never touched.
 */
export const TOOL_IMAGE_HIGH_COUNT = 6;
export const TOOL_IMAGE_HIGH_BYTES = 2 * 1024 * 1024;
export const TOOL_IMAGE_KEEP_COUNT = 2;
export const TOOL_IMAGE_PRUNE_KIND = "mybuddy.tool-image-prune";
export const TOOL_IMAGE_OMITTED_PLACEHOLDER =
  "[Earlier tool image omitted to keep request payload bounded; call read again if you need to re-inspect it.]";

type ToolImagePruneCache = {
  newest?: EntryId;
  prunedToolCallIds: Set<string>;
};

const pruneCaches = new WeakMap<Storage, Map<string, ToolImagePruneCache>>();

function cacheFor(storage: Storage, conversationId: string): ToolImagePruneCache {
  let byConversation = pruneCaches.get(storage);
  if (!byConversation) {
    byConversation = new Map();
    pruneCaches.set(storage, byConversation);
  }
  let cache = byConversation.get(conversationId);
  if (!cache) {
    cache = { prunedToolCallIds: new Set() };
    byConversation.set(conversationId, cache);
  }
  return cache;
}

async function syncPruneCache(storage: Storage, api: HookApi, context: Context): Promise<ToolImagePruneCache> {
  const cache = cacheFor(storage, String(api.conversationId));
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries(
      { ...(cache.newest === undefined ? {} : { minEntryId: (cache.newest + 1) as EntryId }), order: "ascending" },
      500,
      cursor,
      context,
    );
    for (const entry of page.items) {
      if (entry.kind === TOOL_IMAGE_PRUNE_KIND) {
        const ids = (entry.data as { toolCallIds?: unknown } | undefined)?.toolCallIds;
        if (Array.isArray(ids)) {
          for (const id of ids) {
            if (typeof id === "string" && id) cache.prunedToolCallIds.add(id);
          }
        }
      }
      cache.newest = entry.id;
    }
    cursor = page.next;
  } while (cursor);
  return cache;
}

function toolResultImageStats(message: Extract<Message, { role: "toolResult" }>): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const part of message.content) {
    if (part.type === "image") {
      count += 1;
      bytes += part.data.length;
    }
  }
  return { count, bytes };
}

function stripToolResultImages(message: Extract<Message, { role: "toolResult" }>): Extract<Message, { role: "toolResult" }> {
  let omitted = false;
  const content: Extract<Message, { role: "toolResult" }>["content"] = [];
  for (const part of message.content) {
    if (part.type === "image") {
      if (!omitted) {
        content.push({ type: "text", text: TOOL_IMAGE_OMITTED_PLACEHOLDER });
        omitted = true;
      }
    } else {
      content.push(part);
    }
  }
  return omitted ? { ...message, content } : message;
}

export interface ToolImageWindowLimits {
  highCount?: number;
  highBytes?: number;
  keepCount?: number;
}

export async function projectToolImageWindow(
  storage: Storage,
  api: HookApi,
  context: Context,
  messages: readonly Message[],
  commit?: Harness["commit"],
  limits?: ToolImageWindowLimits,
): Promise<readonly Message[] | undefined> {
  const highCount = limits?.highCount ?? TOOL_IMAGE_HIGH_COUNT;
  const highBytes = limits?.highBytes ?? TOOL_IMAGE_HIGH_BYTES;
  const keepCount = Math.max(1, limits?.keepCount ?? TOOL_IMAGE_KEEP_COUNT);

  const cache = await syncPruneCache(storage, api, context);
  const active: Array<{ toolCallId: string; count: number; bytes: number }> = [];
  let activeImageCount = 0;
  let activeBytes = 0;
  let hasAnyPrunedPresent = false;

  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    const stats = toolResultImageStats(message);
    if (stats.count === 0) continue;
    if (cache.prunedToolCallIds.has(message.toolCallId)) {
      hasAnyPrunedPresent = true;
      continue;
    }
    active.push({ toolCallId: message.toolCallId, count: stats.count, bytes: stats.bytes });
    activeImageCount += stats.count;
    activeBytes += stats.bytes;
  }

  if (active.length > 1 && (activeImageCount > highCount || activeBytes > highBytes)) {
    // Always keep the latest tool-read image; also retain up to `keepCount` recent
    // tool-read images as long as they fit inside the high-watermark budget.
    let kept = 1;
    let keptImages = active[active.length - 1].count;
    let keptBytes = active[active.length - 1].bytes;
    while (kept < Math.min(keepCount, active.length)) {
      const candidate = active[active.length - 1 - kept];
      if (keptImages + candidate.count > highCount || keptBytes + candidate.bytes > highBytes) break;
      kept += 1;
      keptImages += candidate.count;
      keptBytes += candidate.bytes;
    }
    const newlyPruned = active.slice(0, active.length - kept).map(item => item.toolCallId);
    if (newlyPruned.length > 0) {
      if (commit) {
        await commit(
          tx => tx.appendEntry(api.conversationId, {
            kind: TOOL_IMAGE_PRUNE_KIND,
            data: { toolCallIds: newlyPruned },
          }),
          context,
        );
      }
      // The set only grows, so an uncommitted prune stays consistent for the rest of this process
      // instead of silently skipping the bound entirely when no commit handle is wired.
      for (const id of newlyPruned) cache.prunedToolCallIds.add(id);
      // Do NOT advance cache.newest here: a concurrent append (e.g. a steered user input) may take
      // an id between the scan cursor and this commit, and jumping the cursor past it would skip
      // that entry forever. The next sync re-reads this prune entry idempotently.
      hasAnyPrunedPresent = true;
    }
  }

  if (!hasAnyPrunedPresent) return undefined;
  let changed = false;
  const projected = messages.map(message => {
    if (message.role !== "toolResult" || !cache.prunedToolCallIds.has(message.toolCallId)) return message;
    const stripped = stripToolResultImages(message);
    if (stripped !== message) changed = true;
    return stripped;
  });
  return changed ? projected : undefined;
}
