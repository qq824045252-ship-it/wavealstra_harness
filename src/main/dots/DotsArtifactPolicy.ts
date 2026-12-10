import { DOTS_TASK_ID } from "../../shared/dots";
import { isDotsBriefPath } from "./DotsWorkspace";

/**
 * Dots 的「常驻能力」目录是后台巡检写下的归档（日报、天气、Todo/GitHub 简报等），
 * 属于 Dots 自己的内部状态，不是本轮交付物：不登记成任务产物。
 *
 * 少了这道排除，本轮工作区快照 diff 会把每一份简报都登记成产物，
 * 于是 Dots 对话里出现一堆「自己的产物」，历史累积后还会被挂到不相干的最新回复下面。
 * 只对 Dots 生效：普通任务里同名的业务目录照常登记。
 */
export function isDotsArtifactExcluded(taskId: string, taskRoot: string, filePath: string): boolean {
  return taskId === DOTS_TASK_ID && isDotsBriefPath(taskRoot, filePath);
}
