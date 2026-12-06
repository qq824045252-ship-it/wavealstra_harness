import type {
  MemorySearchHit,
  MemorySearchRequest,
  UnifiedSearchHit,
  UnifiedSearchMode,
  UnifiedSearchResult,
} from "../../shared/memory-kernel";
import type { MemoryService } from "./MemoryService";

const RRF_K = 60;

export interface UnifiedLibraryChunkHit {
  itemId: string;
  title: string;
  kind?: string;
  snippet: string;
  rank: number;
  spaceId?: string;
  spaceName?: string;
  sourcePath?: string;
}

export interface UnifiedContextSearchInput extends MemorySearchRequest {
  query: string;
  mode?: UnifiedSearchMode;
  memoryLimit?: number;
  libraryLimit?: number;
  /** Optional read-only Library retrieval hook (reuses LibraryService / SemanticWorkerHost). */
  searchLibrary?: (query: string, limit: number) => Promise<UnifiedLibraryChunkHit[]>;
}

/**
 * Read-only unified Memory + Library hybrid search (RRF fusion).
 * Preserves the strict `Memory != Library` storage boundary while allowing callers to retrieve
 * atomic distilled memories and raw document chunks in a single ranked query.
 */
export async function searchUnifiedContext(
  memory: MemoryService,
  input: UnifiedContextSearchInput,
): Promise<UnifiedSearchResult> {
  const mode: UnifiedSearchMode = input.mode ?? "hybrid";
  const query = input.query.trim();
  const limit = Math.max(1, Math.min(50, input.limit ?? 12));
  const memoryLimit = Math.max(1, Math.min(50, input.memoryLimit ?? limit));
  const libraryLimit = Math.max(1, Math.min(50, input.libraryLimit ?? limit));

  if (!query) {
    return { mode, query: "", hits: [], memoryCount: 0, libraryCount: 0 };
  }

  const runMemory = mode === "memories" || mode === "hybrid";
  const runLibrary = (mode === "chunks" || mode === "hybrid") && Boolean(input.searchLibrary);

  const [memoryHits, libraryHits] = await Promise.all([
    runMemory
      ? memory.searchHybrid({ ...input, query, limit: memoryLimit })
      : Promise.resolve<MemorySearchHit[]>([]),
    runLibrary
      ? input.searchLibrary!(query, libraryLimit).catch(() => [] as UnifiedLibraryChunkHit[])
      : Promise.resolve<UnifiedLibraryChunkHit[]>([]),
  ]);

  const fused: UnifiedSearchHit[] = [];

  memoryHits.forEach((hit, index) => {
    const rrfScore = (1 / (RRF_K + index + 1)) * 1000;
    const conflictBonus = hit.reasons.includes("conflict-warning") ? 2 : 0;
    fused.push({
      source: "memory",
      id: hit.memory.id,
      title: hit.memory.title,
      snippet: hit.memory.content,
      score: rrfScore + conflictBonus,
      reasons: [...hit.reasons, ...(mode === "hybrid" ? ["unified-rrf"] : [])],
      memory: hit.memory,
      relationContext: hit.relationContext,
    });
  });

  libraryHits.forEach((hit, index) => {
    const rrfScore = (1 / (RRF_K + index + 1)) * 1000;
    fused.push({
      source: "library",
      id: hit.itemId,
      title: hit.title,
      snippet: hit.snippet,
      score: rrfScore,
      reasons: ["library-chunk", ...(mode === "hybrid" ? ["unified-rrf"] : [])],
      library: {
        itemId: hit.itemId,
        kind: hit.kind,
        spaceId: hit.spaceId,
        spaceName: hit.spaceName,
        sourcePath: hit.sourcePath,
      },
    });
  });

  fused.sort((a, b) => b.score - a.score);
  const trimmed = fused.slice(0, limit);

  return {
    mode,
    query,
    hits: trimmed,
    memoryCount: trimmed.filter((hit) => hit.source === "memory").length,
    libraryCount: trimmed.filter((hit) => hit.source === "library").length,
  };
}
