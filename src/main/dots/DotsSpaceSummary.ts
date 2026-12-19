import type { AppDatabase } from "../db/AppDatabase";
import type { SpaceDto } from "../../shared/agent-ipc";
import { dotsLocalSpacePath, type DotsSpaceSummary } from "../../shared/dots";

/** Describe a local space's sidebar breadcrumb and effective directory binding. */
export function describeDotsSpace(db: AppDatabase, space: SpaceDto, allSpaces?: readonly SpaceDto[]): DotsSpaceSummary {
  const parent = (id: string) => allSpaces?.find(item => item.id === id) ?? db.getSpace(id);
  const names = dotsLocalSpacePath(space, parent) ?? [space.name];
  const breadcrumb = names.join(" / ");
  let effectivePath: string | null = null;
  try { effectivePath = db.resolveWorkspaceExecutionPath(space.id); } catch { effectivePath = null; }
  const own = Boolean(space.path?.trim());
  let bindingKind: DotsSpaceSummary["bindingKind"] = own ? "own" : "unbound";
  let inheritedFromSpaceId: string | undefined;
  if (!own) {
    const seen = new Set<string>();
    let cursor = space.parentId ?? null;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const ancestor = parent(cursor);
      if (!ancestor) break;
      if (ancestor.path?.trim()) {
        bindingKind = "inherited";
        inheritedFromSpaceId = ancestor.id;
        break;
      }
      cursor = ancestor.parentId ?? null;
    }
  }
  return {
    id: space.id,
    name: space.name,
    parentId: space.parentId ?? null,
    breadcrumb,
    effectivePath,
    bindingKind,
    ...(inheritedFromSpaceId ? { inheritedFromSpaceId } : {}),
  };
}

export function describeDotsSpaces(db: AppDatabase, allowed?: (space: SpaceDto) => boolean): DotsSpaceSummary[] {
  const spaces = db.listSpaces();
  return spaces
    .filter(space => !space.effectiveArchived && dotsLocalSpacePath(space, id => spaces.find(item => item.id === id)) && (!allowed || allowed(space)))
    .map(space => describeDotsSpace(db, space, spaces));
}
