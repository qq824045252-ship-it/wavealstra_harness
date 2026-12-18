import { computeEffectiveArchived as computeEffectiveArchivedShared } from "../../../../../shared/workspace-tree";
import type { Space } from "../../../types";

/** 归一化路径：去掉尾部斜杠 */
export function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, "");
}

/** 生成一个与现有空间不撞名（忽略大小写）的名称：base → base 2 → base 3 ...；按 parentId 作用域计算（NOCASE）。 */
export function nextAvailableSpaceName(
  spaces: Array<{ name: string; parentId?: string | null }>,
  base: string,
  parentId: string | null = null,
): string {
  const names = new Set(
    spaces
      .filter((s) => (s.parentId ?? null) === (parentId ?? null))
      .map((s) => s.name.trim().toLowerCase()),
  );
  const trimmed = base.trim();
  if (!trimmed) return "工作空间";
  if (!names.has(trimmed.toLowerCase())) return trimmed;
  for (let n = 2; n < 10000; n += 1) {
    const candidate = `${trimmed} ${n}`;
    if (!names.has(candidate.toLowerCase())) return candidate;
  }
  return `${trimmed} ${Date.now()}`;
}

/** Phase 2：统一 effectiveArchived 计算，复用 shared/workspace-tree 单算法源（带环防御），UI 不各自写一套 */
export function recomputeEffectiveArchived(spaces: Space[]): Space[] {
  const m = computeEffectiveArchivedShared(
    spaces.map((s) => ({
      id: s.id,
      parentId: s.parentId ?? null,
      archived: Boolean(s.archived),
    })),
  );
  return spaces.map((s) => ({ ...s, effectiveArchived: m.get(s.id) ?? false }));
}

export function expandSpacePath(spaces: Space[], spaceId: string, expandedIds: string[]): string[] {
  const byId = new Map(spaces.map((space) => [space.id, space]));
  const path = new Set<string>();
  let id: string | null = spaceId;
  while (id !== null) {
    const space = byId.get(id);
    if (!space || space.archived || path.has(id)) return expandedIds;
    path.add(id);
    id = space.parentId ?? null;
  }
  const missing = [...path].filter((id) => !expandedIds.includes(id));
  return missing.length ? [...expandedIds, ...missing] : expandedIds;
}

/**
 * 运行中任务所在的空间及其祖先链。
 *
 * 纯派生：调用方只把它并进本次渲染用的集合，绝不写回 expandedSpaceIds 或 localStorage。
 * 任务结束后这份结果自动消失，用户原本的折叠偏好原样保留，也不会因为一次运行把老空间钻开。
 * 归档 / 缺失 / 成环的空间由 expandSpacePath 统一返回空，这里自然也不会展开它们。
 */
export function runningSpacePathIds(
  spaces: Space[],
  taskSpaceIds: readonly (string | null | undefined)[],
): string[] {
  const ids = new Set<string>();
  for (const spaceId of taskSpaceIds) {
    if (!spaceId) continue;
    for (const id of expandSpacePath(spaces, spaceId, [])) ids.add(id);
  }
  return [...ids];
}
