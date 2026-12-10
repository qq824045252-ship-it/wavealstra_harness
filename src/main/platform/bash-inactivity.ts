import { DEFAULT_SHELL_INACTIVITY_MS } from "../../shared/shell-inactivity";

/** 默认 120 秒时的完整文案（既有诊断/测试按此文本断言）。 */
export const BASH_INACTIVITY_MESSAGE = bashInactivityMessage(DEFAULT_SHELL_INACTIVITY_MS);

const BASH_INACTIVITY_PATTERN = /^Bash produced no stdout or stderr for \d+(?:\.\d+)? seconds$/u;

/** 「静默 N 秒」文案；N 由设置决定，默认 120。 */
export function bashInactivityMessage(timeoutMs: number): string {
  return `Bash produced no stdout or stderr for ${Math.max(1, Math.round(timeoutMs / 1000))} seconds`;
}

/**
 * 判断一条诊断/工具结果消息是否是静默超时。
 *
 * 超时时长可配置，所以不能再用字符串全等比较（历史实现就是全等，改文案会静默失效）。
 */
export function isBashInactivityMessage(text: string): boolean {
  return BASH_INACTIVITY_PATTERN.test(text);
}

export class BashInactivityError extends Error {
  constructor(readonly timeoutMs: number = DEFAULT_SHELL_INACTIVITY_MS) {
    super(bashInactivityMessage(timeoutMs));
    this.name = "BashInactivityError";
  }
}

/**
 * The runner owns its process tree. This deadline owns the caller's wait for it.
 *
 * `timeoutMs <= 0`（设置里选「不限制」）时不布置任何 deadline：只转发调用方自己的取消信号。
 * 第三参数保留默认值，历史两参数调用点语义不变。
 */
export async function runBashWithInactivityTimeout<T>(parentSignal: AbortSignal | undefined,
  execute: (signal: AbortSignal, onOutput: () => void) => Promise<T>,
  timeoutMs: number = DEFAULT_SHELL_INACTIVITY_MS): Promise<T> {
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  if (!(timeoutMs > 0)) return execute(signal, () => {});
  const expired = Promise.withResolvers<never>();
  const deadline = setTimeout(() => {
    if (signal.aborted) return;
    const error = new BashInactivityError(timeoutMs);
    expired.reject(error);
    controller.abort(error);
  }, timeoutMs);
  try {
    return await Promise.race([expired.promise, execute(signal, () => {
      if (!signal.aborted) deadline.refresh();
    })]);
  } finally {
    clearTimeout(deadline);
  }
}
