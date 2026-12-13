import { setImmediate as yieldThread } from "node:timers/promises";
import type { MemoryRecordDto, MemorySearchHit, MemorySearchRequest } from "../../shared/memory-kernel";
import type { MemoryRepository } from "./MemoryRepository";
import type { MemorySearchScope } from "./MemorySearchScope";
import { normalizeSearchText } from "./MemorySearchText";
import { extractMemoryEventTime, isMemoryTemporallyActive } from "./MemoryTemporal";

export function tokenSimilarity(a: string, b: string): number {
  const aa = normalizeSearchText(a);
  const bb = normalizeSearchText(b);
  if (!aa || !bb) return 0;
  if (aa === bb) return 1;
  if (aa.includes(bb) || bb.includes(aa)) return 0.86;
  const grams = (s: string): Set<string> => {
    const out = new Set<string>();
    for (let i = 0; i < Math.max(1, s.length - 1); i++) out.add(s.slice(i, i + 2));
    return out;
  };
  const ga = grams(aa); const gb = grams(bb);
  let hit = 0; for (const g of ga) if (gb.has(g)) hit++;
  return hit / Math.max(1, ga.size + gb.size - hit);
}

const CJK_QUERY_STOP_BIGRAMS = new Set([
  "什么", "怎么", "如何", "是否", "可以", "一下", "这个", "那个", "帮我", "请问",
  "关于", "现在", "目前", "记得", "之前", "以前", "哪里", "哪些", "为什",
]);

function extractQueryUnits(normalizedQuery: string): string[] {
  const units = new Set<string>();
  for (const match of normalizedQuery.matchAll(/[a-z0-9_.-]{2,}/g)) {
    units.add(match[0]);
  }
  for (const match of normalizedQuery.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0];
    for (let i = 0; i <= run.length - 2; i++) {
      const bigram = run.slice(i, i + 2);
      if (!CJK_QUERY_STOP_BIGRAMS.has(bigram)) units.add(bigram);
    }
  }
  return [...units];
}

function queryTokenCoverage(query: string, text: string): number {
  const aa = normalizeSearchText(query);
  const bb = normalizeSearchText(text);
  if (!aa || !bb) return 0;
  if (aa.length >= 2 && bb.includes(aa)) return 0.90;
  const units = extractQueryUnits(aa);
  if (!units.length) return 0;
  let matched = 0;
  let matchedLongAlnum = false;
  for (const unit of units) {
    if (!bb.includes(unit)) continue;
    matched++;
    if (unit.length >= 3 && /^[a-z0-9_.-]+$/.test(unit)) matchedLongAlnum = true;
  }
  if (!matched) return 0;
  if (units.length > 2 && matched < 2 && !matchedLongAlnum) return 0;
  return Math.min(0.85, (matched / units.length) * 0.85);
}

type RankingInput = {
  scoped: ReturnType<MemoryRepository["listByScopes"]>; ftsRank: ReadonlyMap<string, number>; query: string;
  request: MemorySearchRequest; scopes: Array<MemorySearchScope["scopes"][number] & { distance?: number }>;
  visible: (memory: MemoryRecordDto) => boolean;
};

function scoreMemoryItem(item: RankingInput["scoped"][number], { ftsRank, query, request, scopes, visible }: RankingInput, now: number, similarities: Map<string, number>): MemorySearchHit | undefined {
  const distance = scopes.find((scope) => scope.scopeType === item.scopeType && (scope.scopeId ?? "") === (item.scopeId ?? ""))?.distance ?? 10;
  const memory = item.memory;
  if (!visible(memory)) return;
  const asOf = request.asOf ?? now;
  if (!isMemoryTemporallyActive(memory, asOf)) return;
  const reasons: string[] = [];
  let score = 0;
  if (query) {
    // Ranking candidates can share a source passage or have several readable bindings.
    // The query is fixed for this call; reuse pure text scores, never authorization.
    const similarity = (text: string) => {
      let value = similarities.get(text);
      if (value === undefined) { value = tokenSimilarity(query, text); similarities.set(text, value); }
      return value;
    };
    const titleSim = similarity(memory.title);
    const contentSim = similarity(memory.content);
    const sim = Math.max(titleSim * 1.15, contentSim);
    const titleCov = queryTokenCoverage(query, memory.title);
    const contentCov = queryTokenCoverage(query, memory.content);
    const textSim = Math.max(sim, titleCov * 1.15, contentCov);
    const rank = ftsRank.get(memory.id);
    if (rank !== undefined) {
      score += 80 / (1 + Math.log2(rank + 1));
      reasons.push("bm25");
    }
    if (textSim > 0) score += textSim * 60;
    if (textSim > 0.8) reasons.push("lexical-exact");
    else if (textSim > 0.20) reasons.push("lexical-related");
    // Query mode must not return unrelated recent memories merely because they are in scope.
    if (rank === undefined && textSim < 0.10) return;
  } else {
    score += 12;
  }
  score += Math.max(0, 10 - distance * 1.5);
  reasons.push(`scope:${item.scopeType}${distance ? `/${distance}` : ""}`);
  score += memory.importance * 4;
  if (memory.importance >= 2) reasons.push(`importance:${memory.importance}`);
  score += memory.confidence * 4;
  if (memory.explicit) { score += 5; reasons.push("explicit"); }
  if (memory.kind === "identity" || memory.kind === "preference") score += item.scopeType === "global" ? 4 : 1;
  const eventTime = extractMemoryEventTime(memory);
  const ageDays = Math.max(0, (asOf - eventTime) / 86_400_000);
  score += Math.max(0, 3 - Math.log2(ageDays + 1) * 0.6);
  if (item.binding === "promoted") reasons.push("promoted");
  return { memory, score, reasons, scopeDistance: distance };
}

function* scoreMemorySearch(input: RankingInput): Generator<MemorySearchHit | undefined> {
  const now = Date.now();
  const similarities = new Map<string, number>();
  for (const item of input.scoped) yield scoreMemoryItem(item, input, now, similarities);
}

function collect(hits: Iterable<MemorySearchHit | undefined>): MemorySearchHit[] {
  const byId = new Map<string, MemorySearchHit>();
  for (const hit of hits) {
    if (!hit) continue;
    const previous = byId.get(hit.memory.id);
    if (!previous || hit.score > previous.score) byId.set(hit.memory.id, hit);
  }
  return [...byId.values()].sort((a, b) => b.score - a.score || b.memory.updatedAt - a.memory.updatedAt);
}

export function rankMemorySearch(input: RankingInput): MemorySearchHit[] {
  return collect(scoreMemorySearch(input)).slice(0, Math.max(1, Math.min(100, input.request.limit ?? 20)));
}

export async function rankMemorySearchAsync(input: RankingInput & { current: (id: string) => MemoryRecordDto | undefined }): Promise<MemorySearchHit[]> {
  const scored: MemorySearchHit[] = [];
  let started = performance.now();
  for (const hit of scoreMemorySearch(input)) {
    if (hit) scored.push(hit);
    if (performance.now() - started >= 4) { await yieldThread(); started = performance.now(); }
  }
  const result: MemorySearchHit[] = [];
  const statuses = input.request.statuses?.length ? input.request.statuses : ["active"];
  const asOf = input.request.asOf ?? Date.now();
  for (const hit of collect(scored)) {
    const memory = input.current(hit.memory.id);
    if (!memory || memory.contentHash !== hit.memory.contentHash || !statuses.includes(memory.status)
      || (input.request.kinds?.length && !input.request.kinds.includes(memory.kind))
      || !isMemoryTemporallyActive(memory, asOf) || !input.visible(memory)) continue;
    result.push({ ...hit, memory });
    if (result.length >= Math.max(1, Math.min(100, input.request.limit ?? 20))) break;
  }
  return result;
}
