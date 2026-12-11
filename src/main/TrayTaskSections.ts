import type { SpaceDto, TaskDto } from "../shared/agent-ipc";

/** 托盘菜单里的一行任务（只保留点击需要的 id 与展示用 label）。 */
export interface TrayTaskMenuItem {
  taskId: string;
  /** `标题 - 空间名`，已按菜单宽度截断。 */
  label: string;
}

export interface TrayTaskSections {
  running: TrayTaskMenuItem[];
  recent: TrayTaskMenuItem[];
  /** 「更多」子菜单：最近任务之后继续列出的会话。 */
  more: TrayTaskMenuItem[];
}

export interface TrayTaskSectionsInput {
  /** 通常是 listNonTrashedTasks()；顺序不重要，这里按 updatedAt 重新排序。 */
  tasks: readonly Pick<TaskDto, "id" | "title" | "spaceId" | "updatedAt" | "archived">[];
  spaces: readonly Pick<SpaceDto, "id" | "name" | "effectiveArchived">[];
  /** 主进程内存里的运行中任务 id（见 AgentService.listRunningTaskIds）。 */
  runningTaskIds: readonly string[];
  runningLimit?: number;
  recentLimit?: number;
  moreLimit?: number;
}

export const TRAY_RUNNING_LIMIT = 3;
export const TRAY_RECENT_LIMIT = 3;
export const TRAY_MORE_LIMIT = 5;
/** 整行预算：菜单不能设最大宽度，只能把文字压进这个长度（当前约为原来 2/3）。 */
const MAX_LABEL_LENGTH = 23;
/** 空间名最多占 8 字；更长的空间名截断后只剩日期前缀，索性不显示后缀，把宽度让给标题。 */
const MAX_SPACE_LENGTH = 8;
const MIN_TITLE_LENGTH = 12;

/**
 * 组装托盘菜单的「正在运行 / 最近任务 / 更多」三段。
 *
 * - 运行中按运行集合过滤，最近任务排除运行中的行，避免同一条会话出现两次；
 * - 最近任务只取前 3 条，其余 5 条进「更多」子菜单，菜单不会越用越长；
 * - 已归档任务、已归档空间（含祖先归档）里的任务不进菜单：它们已从侧栏隐藏；
 * - 标题压成单行并截断：Windows 菜单不会自动换行，超长标题会把菜单撑到屏幕外；
 * - 空间名从 spaces 解析，任务未绑定空间时只显示标题。
 */
export function buildTrayTaskSections(input: TrayTaskSectionsInput): TrayTaskSections {
  const runningIds = new Set(input.runningTaskIds);
  const spaceById = new Map(input.spaces.map((space) => [space.id, space] as const));
  const spaceNames = new Map<string, string>();
  for (const space of input.spaces) {
    const name = normalizeMenuText(space.name);
    if (name) spaceNames.set(space.id, name);
  }
  const ordered = input.tasks
    .filter((task) => task.archived !== true)
    .filter((task) => !task.spaceId || spaceById.get(task.spaceId)?.effectiveArchived !== true)
    .sort((left, right) => right.updatedAt - left.updatedAt);
  const toItem = (task: TrayTaskSectionsInput["tasks"][number]): TrayTaskMenuItem => ({
    taskId: task.id,
    label: trayTaskLabel(task.title, task.spaceId ? spaceNames.get(task.spaceId) : undefined),
  });
  const recent = ordered.filter((task) => !runningIds.has(task.id));
  const recentLimit = input.recentLimit ?? TRAY_RECENT_LIMIT;
  return {
    running: ordered
      .filter((task) => runningIds.has(task.id))
      .slice(0, input.runningLimit ?? TRAY_RUNNING_LIMIT)
      .map(toItem),
    recent: recent.slice(0, recentLimit).map(toItem),
    more: recent
      .slice(recentLimit, recentLimit + (input.moreLimit ?? TRAY_MORE_LIMIT))
      .map(toItem),
  };
}

/** 单行菜单文案：`标题 - 空间名`，按总预算给标题和空间名分配长度。 */
export function trayTaskLabel(title: string | undefined, spaceName?: string): string {
  const safeTitle = normalizeMenuText(title) || "未命名任务";
  const safeSpace = normalizeMenuText(spaceName);
  if (!safeSpace || codePointLength(safeSpace) > MAX_SPACE_LENGTH) {
    return truncateMenuText(safeTitle, MAX_LABEL_LENGTH);
  }
  const titleBudget = Math.max(
    MIN_TITLE_LENGTH,
    MAX_LABEL_LENGTH - 3 - codePointLength(safeSpace),
  );
  return `${truncateMenuText(safeTitle, titleBudget)} - ${safeSpace}`;
}

/** 多行/多空白的会话标题压成菜单能显示的一行。 */
export function normalizeMenuText(text: string | undefined): string {
  return (text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** 按码点截断，避免把代理对切成半个字符。 */
export function truncateMenuText(text: string, maxLength: number): string {
  const characters = Array.from(text);
  if (characters.length <= maxLength) return text;
  return `${characters.slice(0, Math.max(1, maxLength - 1)).join("")}…`;
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}
