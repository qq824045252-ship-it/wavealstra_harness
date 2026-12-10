/**
 * 命令静默超时（shell inactivity）—— 这个数字的唯一所有者。
 *
 * 语义是「连续多久没有任何 stdout/stderr 就判定卡死」，**不是**总运行时长上限：
 * 只要命令还在输出就一直续期（实现见 `src/main/platform/bash-inactivity.ts`）。
 *
 * 为什么需要这一层：Pi 的 `bash` / `powershell` 工具默认没有超时（`timeout` 参数可选、
 * 无默认值），一个静默挂死的命令会永久占住回合——界面上表现为任务一直 running，
 * 既没有输出也没有退出。宿主在 Pi 的执行环境（`DurableExecutionEnv`）外面加了这层看门狗。
 *
 * 取值：`0` = 不限制（连看门狗都不布置，命令可能一直挂住），其余按 10s–30min 钳制。
 * 默认 120 秒，与历史硬编码值一致，升级不改变行为。
 */

/** 默认 120 秒。 */
export const DEFAULT_SHELL_INACTIVITY_MS = 120_000;
/** 下限 10 秒：比这更短会把正常编译/下载误判为卡死。 */
export const MIN_SHELL_INACTIVITY_MS = 10_000;
/** 上限 30 分钟：再长就不如直接关掉看门狗。 */
export const MAX_SHELL_INACTIVITY_MS = 1_800_000;

/**
 * 规范化设置里的命令静默超时。
 *
 * - 非有限数字 → 默认值（旧 settings.json 没有该字段时也走这里）；
 * - `0` → `0`（显式关闭，保留原值而不是当成缺失）；
 * - 其余取整并钳制到 [MIN, MAX]。
 */
export function normalizeShellInactivityMs(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_SHELL_INACTIVITY_MS;
  if (raw === 0) return 0;
  return Math.min(MAX_SHELL_INACTIVITY_MS, Math.max(MIN_SHELL_INACTIVITY_MS, Math.round(raw)));
}

/** 秒 → 毫秒（UI 用秒输入，settings 存毫秒）。 */
export function shellInactivitySecondsToMs(seconds: number): number {
  return normalizeShellInactivityMs(seconds * 1000);
}

/** 毫秒 → 秒（UI 回显）。 */
export function shellInactivityMsToSeconds(ms: number): number {
  return normalizeShellInactivityMs(ms) / 1000;
}
