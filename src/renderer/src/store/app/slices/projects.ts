import type { ProjectDto } from "../../../../../shared/project-domain";
import type { AppActions } from "../actions";
import type { AppContext } from "../context";

/**
 * 「项目」模块已下线，这里只保留历史数据需要的项目名列表：
 * 记忆、笔记与原生扩展设置仍用 projectId 标注旧归属，侧栏任务也会显示所属项目名。
 */
export interface ProjectsState {
  projects: ProjectDto[];
}

export function createProjectsState(): ProjectsState {
  return { projects: [] };
}

export function createProjectsActions(
  storeContext: AppContext,
): Pick<AppActions, "refreshProjects"> {
  const { set } = storeContext;
  return {
    refreshProjects: async (includeArchived = false) => {
      const projects =
        (await storeContext.getApi()?.db?.listProjects?.(includeArchived)) ??
        [];
      set({ projects });
    },
  };
}
