import type { ProjectDto } from "../../../../../shared/project-domain";

/**
 * 「项目」模块已下线：项目列表不再有数据源（无服务、无 IPC）。
 * 这里只保留始终为空的历史归属列表，让记忆/笔记/自动化里遗留的 projectId 标注
 * 在 UI 上安全降级为「无项目名」，而不是崩溃。
 */
export interface ProjectsState {
  projects: ProjectDto[];
}

export function createProjectsState(): ProjectsState {
  return { projects: [] };
}
