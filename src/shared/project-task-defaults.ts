import { DEFAULT_WELCOME_MODE } from "./mode-profile";
import type { WelcomeMode } from "./agent-ipc";

export interface ProjectTaskDefaultCandidate {
  projectId?: string;
  spaceId?: string;
  welcomeMode?: WelcomeMode;
  modePresetId?: string | null;
  updatedAt: number;
}

export interface ProjectTaskDefaults {
  spaceId?: string;
  welcomeMode: WelcomeMode;
  modePresetId: string | null;
  source: "recent-task" | "system-default";
}

/**
 * 历史项目任务（tasks.project_id 仍保留）的默认值回落：
 * 最近任务 > 系统默认。项目概念已下线，不再读取项目模板推荐。
 */
export function resolveProjectTaskDefaults(args: {
  tasks: readonly ProjectTaskDefaultCandidate[];
  projectId: string;
  defaultSpaceId?: string;
}): ProjectTaskDefaults {
  const { tasks, projectId } = args;
  const recent = tasks
    .filter((task) => task.projectId === projectId)
    .sort((left, right) => right.updatedAt - left.updatedAt)[0];
  if (recent) {
    return {
      spaceId: args.defaultSpaceId ?? recent.spaceId,
      welcomeMode: recent.welcomeMode ?? DEFAULT_WELCOME_MODE,
      modePresetId: recent.modePresetId ?? null,
      source: "recent-task",
    };
  }
  return { ...(args.defaultSpaceId ? { spaceId: args.defaultSpaceId } : {}), welcomeMode: "working", modePresetId: null, source: "system-default" };
}
