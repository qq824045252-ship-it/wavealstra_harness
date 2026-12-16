import type { Message } from "@earendil-works/pi-ai";
import { LiveDoc, type Cursor, type EntryId, type Harness, type HookApi, type Storage } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { AnswerRoutingService } from "../AnswerRoutingService";

export interface TurnAnswerRouting {
  enabled(): boolean;
  prepare(inputId: string, query: string, appended: boolean): ReturnType<AnswerRoutingService["prepare"]>;
}

const ANSWER_RULE_PROJECTION_KIND = "mybuddy.answer-rule-projection";

type ConversationRuleCache = {
  newest?: EntryId;
  rules: Map<number, string>;
  userMessages: Map<number, Message>;
};

const conversationCaches = new WeakMap<Storage, Map<string, ConversationRuleCache>>();

function cacheFor(storage: Storage, conversationId: string): ConversationRuleCache {
  let byConversation = conversationCaches.get(storage);
  if (!byConversation) {
    byConversation = new Map();
    conversationCaches.set(storage, byConversation);
  }
  let cache = byConversation.get(conversationId);
  if (!cache) {
    cache = { rules: new Map(), userMessages: new Map() };
    byConversation.set(conversationId, cache);
  }
  return cache;
}

async function syncRuleCache(storage: Storage, api: HookApi, context: Context): Promise<ConversationRuleCache> {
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
      if (entry.kind === "mybuddy.user") {
        const original = entry.model?.find(message => message.role === "user");
        if (original) cache.userMessages.set(entry.id, original);
      } else if (entry.kind === ANSWER_RULE_PROJECTION_KIND) {
        const data = entry.data as { entryId?: unknown; text?: unknown } | undefined;
        if (typeof data?.entryId === "number" && typeof data?.text === "string" && !cache.rules.has(data.entryId)) {
          cache.rules.set(data.entryId, data.text);
        }
      }
      cache.newest = entry.id;
    }
    cursor = page.next;
  } while (cursor);
  return cache;
}

// A memory capsule deliberately shares its source input's timestamp. Match the
// canonical body as well, preserving the capsule and multimodal input order.
function findUniqueUserMessageIndex(messages: readonly Message[], original: Message): number {
  let serialized: string | undefined;
  let matchIndex = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (message.role !== "user" || message.timestamp !== original.timestamp) continue;
    const same = message.content === original.content
      || (typeof message.content === typeof original.content
        && JSON.stringify(message.content) === (serialized ??= JSON.stringify(original.content)));
    if (!same) continue;
    if (matchIndex >= 0) return -1;
    matchIndex = i;
  }
  return matchIndex;
}

function appendRuleText(anchor: Extract<Message, { role: "user" }>, text: string): Extract<Message, { role: "user" }> {
  const content = typeof anchor.content === "string" ? [{ type: "text" as const, text: anchor.content }] : anchor.content;
  return { ...anchor, content: [...content, { type: "text", text: "\n\n" + text }] };
}

/**
 * Bind answer rules to each native input while keeping the prompt prefix immutable across turns.
 * Persisting non-revocable scheduling/routing text in the journal lets earlier user messages
 * replay byte-for-byte instead of losing 500+ bytes when the next turn arrives.
 */
export async function projectAnswerRule(routing: TurnAnswerRouting, storage: Storage, api: HookApi,
  context: Context, messages: readonly Message[],
  findInstruction?: (instruction: string, sourceId: string | null) => { id: string; revision: number } | undefined,
  commit?: Harness["commit"]) {
  if (!routing.enabled()) return;
  const cache = await syncRuleCache(storage, api, context);
  const projected = [...messages];
  let changed = false;

  const inputs = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs;
  const input = inputs?.at(-1);
  const receipt = input === undefined || !inputs ? undefined : await storage.submission(input, context);
  const currentEntryId = receipt?.type === "input" && receipt.entry && receipt.requestId && receipt.conversationId === api.conversationId
    ? receipt.entry : undefined;

  // Replay persisted rule text for all earlier user turns still in the active context
  // so historical user messages never mutate when a new turn begins.
  for (const [entryId, persistedText] of cache.rules) {
    if (entryId === currentEntryId) continue;
    const original = cache.userMessages.get(entryId);
    if (!original) continue;
    const index = findUniqueUserMessageIndex(projected, original);
    if (index < 0) continue;
    const anchor = projected[index];
    if (anchor.role !== "user") continue;
    projected[index] = appendRuleText(anchor, persistedText);
    changed = true;
  }

  let applied: Awaited<ReturnType<TurnAnswerRouting["prepare"]>>;
  if (currentEntryId !== undefined && receipt?.type === "input" && receipt.requestId && inputs) {
    const currentRequestId = receipt.requestId;
    const entry = await api.entry(currentEntryId, context);
    const data = entry?.data;
    const meta = data && typeof data === "object" && !Array.isArray(data) ? data.mybuddyInput : undefined;
    if (entry?.kind === "mybuddy.user" && meta && typeof meta === "object" && !Array.isArray(meta) && !meta.goalContinuation
      && typeof meta.displayText === "string" && !(typeof meta.text === "string" && meta.text.trimStart().startsWith("/"))) {
      const original = entry.model?.find(message => message.role === "user");
      if (original) {
        cache.userMessages.set(currentEntryId, original);
        const index = findUniqueUserMessageIndex(projected, original);
        if (index >= 0) {
          const anchor = projected[index];
          if (anchor.role === "user") {
            applied = await routing.prepare(currentRequestId, meta.displayText, inputs.length > 1);
            if (applied) {
              const { sourcePrefixLength, instruction: fullText, sourceMemoryId, evidenceFile, evidenceLibraryItemId } = applied.rule;
              const persisted = cache.rules.get(currentEntryId);
              let text: string;
              if (persisted !== undefined) {
                text = persisted;
              } else {
                const memoryText = sourcePrefixLength ? fullText.slice(0, sourcePrefixLength) : fullText;
                const memory = findInstruction?.(memoryText, sourceMemoryId);
                text = memory
                  ? applied.render(`本轮规则采用记忆 [L1 ${memory.id}@${memory.revision}] 中的做法。${fullText.slice(memoryText.length)}`)
                  : applied.text;
                // Only persist non-revocable scheduling/routing rules; rules carrying external file/library/memory
                // evidence keep per-turn validation without caching potentially revoked bodies across turns.
                if (!evidenceFile && !evidenceLibraryItemId && !sourceMemoryId && commit) {
                  await commit(
                    tx => tx.appendEntry(api.conversationId, {
                      kind: ANSWER_RULE_PROJECTION_KIND,
                      data: { entryId: currentEntryId, requestId: currentRequestId, text },
                    }),
                    context,
                  );
                  cache.rules.set(currentEntryId, text);
                  // Do NOT advance cache.newest past concurrent appends (e.g. steered user input) that
                  // landed between the scan cursor and this commit; the next sync re-reads it idempotently.
                }
              }
              projected[index] = appendRuleText(anchor, text);
              changed = true;
            }
          }
        }
      }
    }
  }

  if (!changed) return;
  return {
    messages: projected,
    validate: applied?.validate ?? (() => {}),
    record: applied?.record ?? (() => {}),
  };
}
