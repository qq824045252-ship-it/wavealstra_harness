import type {
  MemoryKind,
  MemoryRecordDto,
  MemoryRelationType,
  MemoryScopeType,
  MemorySearchHit,
  MemoryStatus,
} from "../../shared/memory-kernel";
import { isMemoryTemporallyActive } from "./MemoryTemporal";

const EXPANDABLE_RELATIONS = new Set<MemoryRelationType>(["SUPPORTS", "DERIVED_FROM", "CONTRADICTS"]);
const DEFAULT_SEED_COUNT = 8;
const DEFAULT_MAX_EXPANDED = 8;
const SUPPORT_DECAY = 0.72;
const CONTRADICTION_DECAY = 0.92;

export interface MemoryGraphExpansionInput {
  seedHits: readonly MemorySearchHit[];
  getRecord: (id: string) => MemoryRecordDto | undefined;
  visible: (record: MemoryRecordDto) => boolean;
  resolveScope: (record: MemoryRecordDto) => { scopeType: MemoryScopeType; scopeId?: string; distance: number };
  statuses: ReadonlySet<MemoryStatus>;
  kinds?: readonly MemoryKind[];
  asOf: number;
  seedCount?: number;
  maxExpanded?: number;
}

/**
 * 1-hop graph expansion over `memory_relations` (SUPPORTS / DERIVED_FROM / CONTRADICTS).
 * Keeps complementary facts and active contradictions visible alongside seed hits without
 * requiring an external graph database.
 */
export function expandMemoryRelations(input: MemoryGraphExpansionInput): MemorySearchHit[] {
  const seedLimit = Math.max(1, input.seedCount ?? DEFAULT_SEED_COUNT);
  const maxExpanded = Math.max(0, input.maxExpanded ?? DEFAULT_MAX_EXPANDED);
  if (!input.seedHits.length || maxExpanded === 0) return [...input.seedHits];

  const byId = new Map<string, MemorySearchHit>();
  for (const hit of input.seedHits) byId.set(hit.memory.id, hit);

  const expanded: MemorySearchHit[] = [];
  const seeds = input.seedHits.slice(0, seedLimit);

  for (const seed of seeds) {
    if (!seed.memory.relations.length) continue;
    for (const rel of seed.memory.relations) {
      if (!EXPANDABLE_RELATIONS.has(rel.relation)) continue;
      const isOutbound = rel.fromMemoryId === seed.memory.id;
      const neighborId = isOutbound ? rel.toMemoryId : rel.fromMemoryId;
      if (!neighborId || neighborId === seed.memory.id) continue;

      const neighbor = input.getRecord(neighborId);
      if (!neighbor) continue;
      if (!input.statuses.has(neighbor.status)) continue;
      if (input.kinds?.length && !input.kinds.includes(neighbor.kind)) continue;
      if (!isMemoryTemporallyActive(neighbor, input.asOf)) continue;
      if (!input.visible(neighbor)) continue;

      const isConflict = rel.relation === "CONTRADICTS";
      const decay = isConflict ? CONTRADICTION_DECAY : SUPPORT_DECAY;
      const score = seed.score * decay;
      const scope = input.resolveScope(neighbor);
      const relationReason = `relation:${rel.relation}`;
      const existing = byId.get(neighborId);

      if (existing) {
        // Annotate already-matched conflict hits so prompt projection highlights the contradiction.
        if (isConflict && !existing.reasons.includes("conflict-warning")) {
          existing.reasons = [...existing.reasons, relationReason, "conflict-warning"];
          existing.relationContext = {
            via: rel.relation,
            seedId: seed.memory.id,
            direction: isOutbound ? "outbound" : "inbound",
          };
        }
        continue;
      }

      const candidate: MemorySearchHit = {
        memory: neighbor,
        score,
        reasons: [
          relationReason,
          ...(isConflict ? ["conflict-warning"] : []),
          `scope:${scope.scopeType}${scope.distance ? `/${scope.distance}` : ""}`,
        ],
        scopeDistance: scope.distance,
        relationContext: {
          via: rel.relation,
          seedId: seed.memory.id,
          direction: isOutbound ? "outbound" : "inbound",
        },
      };
      byId.set(neighborId, candidate);
      expanded.push(candidate);
      if (expanded.length >= maxExpanded) break;
    }
    if (expanded.length >= maxExpanded) break;
  }

  return [...byId.values()].sort((a, b) => b.score - a.score || b.memory.updatedAt - a.memory.updatedAt);
}
