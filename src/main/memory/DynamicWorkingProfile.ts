import type {
  DynamicWorkingProfileDto,
  DynamicWorkingProfileItem,
  MemoryKind,
  MemoryScopeType,
  MemorySearchRequest,
} from "../../shared/memory-kernel";
import type { MemoryService } from "./MemoryService";
import { extractMemoryEventTime, isMemoryTemporallyActive } from "./MemoryTemporal";

export const DYNAMIC_PROFILE_WINDOW_DAYS = 14;
export const DYNAMIC_PROFILE_MAX_BYTES = 480;
export const DYNAMIC_PROFILE_MAX_ITEMS = 6;
const DAY_MS = 86_400_000;
const WORKING_STATE_KINDS: MemoryKind[] = ["progress", "decision", "open_question", "risk"];
const EXCLUDED_SCOPES = new Set<MemoryScopeType>(["global"]);

export interface BuildDynamicWorkingProfileInput {
  memory: MemoryService;
  request: MemorySearchRequest;
  chain: Array<{ scopeType: MemoryScopeType; scopeId?: string; distance: number }>;
  visible: (id: string) => boolean;
  now?: number;
  windowDays?: number;
  maxBytes?: number;
  maxItems?: number;
}

/**
 * Deterministic, zero-LLM-cost rolling short-term working profile.
 * Aggregates recent active working-state memories (progress/decision/open_question/risk)
 * in the current non-global scope chain so new sessions resume recent context immediately.
 */
export function buildDynamicWorkingProfile(
  input: BuildDynamicWorkingProfileInput,
): DynamicWorkingProfileDto | undefined {
  const now = input.now ?? Date.now();
  const windowDays = Math.max(1, input.windowDays ?? DYNAMIC_PROFILE_WINDOW_DAYS);
  const maxBytes = Math.max(120, input.maxBytes ?? DYNAMIC_PROFILE_MAX_BYTES);
  const maxItems = Math.max(1, input.maxItems ?? DYNAMIC_PROFILE_MAX_ITEMS);
  const cutoff = now - windowDays * DAY_MS;

  const workingScopes = input.chain
    .map((scope) => scope.scopeType)
    .filter((scopeType) => !EXCLUDED_SCOPES.has(scopeType));
  if (!workingScopes.length) return undefined;

  const kinds = input.request.kinds?.length
    ? WORKING_STATE_KINDS.filter((kind) => input.request.kinds!.includes(kind))
    : WORKING_STATE_KINDS;
  if (!kinds.length) return undefined;

  const hits = input.memory.search({
    ...input.request,
    query: undefined,
    scopeTypes: [...new Set(workingScopes)],
    kinds,
    statuses: ["active"],
    asOf: now,
    includeRelations: false,
    limit: 24,
  });

  const ranked = hits
    .filter((hit) => input.visible(hit.memory.id) && isMemoryTemporallyActive(hit.memory, now))
    .map((hit) => {
      const eventTime = extractMemoryEventTime(hit.memory);
      const activityTime = Math.max(eventTime, hit.memory.updatedAt);
      const scope = input.memory.bestMatchedScope(hit.memory, input.chain);
      const recencyDays = Math.max(0, (now - activityTime) / DAY_MS);
      const priority =
        Math.max(0, 14 - recencyDays) * 2
        + hit.memory.importance * 5
        + Math.min(4, hit.memory.recallCount)
        + (hit.memory.kind === "open_question" || hit.memory.kind === "risk" ? 2 : 0);
      return { hit, eventTime, activityTime, scope, priority };
    })
    .filter((entry) => entry.activityTime >= cutoff && !EXCLUDED_SCOPES.has(entry.scope.scopeType))
    .sort((a, b) => b.priority - a.priority || b.activityTime - a.activityTime);

  if (!ranked.length) return undefined;

  const items: DynamicWorkingProfileItem[] = [];
  const lines: string[] = [];
  let bytes = 0;

  for (const entry of ranked) {
    if (items.length >= maxItems) break;
    const { memory } = entry.hit;
    const dateTag = new Date(entry.eventTime).toISOString().slice(0, 10);
    const snippet = memory.content.replace(/\s+/g, " ").trim().slice(0, 100);
    const line = `- [Dynamic 近期动态][${entry.scope.scopeType}/${memory.kind}][${dateTag}] ${memory.title}${snippet ? ` — ${snippet}` : ""}`;
    const lineBytes = Buffer.byteLength(line + "\n", "utf8");
    if (bytes + lineBytes > maxBytes) {
      if (items.length === 0) {
        const compact = `- [Dynamic 近期动态][${entry.scope.scopeType}/${memory.kind}] ${memory.title.slice(0, 60)}`;
        if (Buffer.byteLength(compact + "\n", "utf8") <= maxBytes) {
          lines.push(compact);
          bytes += Buffer.byteLength(compact + "\n", "utf8");
          items.push({
            id: memory.id,
            kind: memory.kind,
            title: memory.title,
            scopeType: entry.scope.scopeType,
            eventTime: entry.eventTime,
          });
        }
      }
      break;
    }
    lines.push(line);
    bytes += lineBytes;
    items.push({
      id: memory.id,
      kind: memory.kind,
      title: memory.title,
      scopeType: entry.scope.scopeType,
      eventTime: entry.eventTime,
    });
  }

  if (!items.length) return undefined;

  return {
    windowDays,
    generatedAt: now,
    items,
    sourceIds: items.map((item) => item.id),
    text: lines.join("\n"),
  };
}
