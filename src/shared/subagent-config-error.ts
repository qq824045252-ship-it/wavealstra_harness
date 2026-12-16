/**
 * 子代理配置/能力错误的稳定机器码。
 *
 * DurableLoopGuard 只能看到工具结果文本，因此错误在序列化时必须保留机器码前缀；分类只看
 * `[NON_RETRYABLE_SUBAGENT_CONFIG:<code>]`，绝不匹配面向用户的英文/中文文案或设置页路径。
 * 文案可以自由翻译、改写，机器码保持不变。
 */
export const SUBAGENT_CONFIG_ERROR_PREFIX = "[NON_RETRYABLE_SUBAGENT_CONFIG:";

export const SUBAGENT_CONFIG_ERROR_CODES = [
  "SUBAGENT_MODEL_REFERENCE_INVALID",
  "SUBAGENT_MODEL_ROLE_UNDEFINED",
  "SUBAGENT_MODEL_ROLE_NO_CANDIDATES",
  "SUBAGENT_MODEL_ROLE_UNAVAILABLE",
  "SUBAGENT_MODEL_UNAVAILABLE",
  "SUBAGENT_REASONING_UNREPRESENTABLE",
  "SUBAGENT_MODEL_BLOCKED",
  "SUBAGENT_DEFAULT_MODEL_MISSING",
] as const;

export type SubagentConfigErrorCode = (typeof SUBAGENT_CONFIG_ERROR_CODES)[number];

const SUBAGENT_CONFIG_ERROR_CODE_SET: ReadonlySet<string> = new Set(SUBAGENT_CONFIG_ERROR_CODES);

function isSubagentConfigErrorCode(value: string): value is SubagentConfigErrorCode {
  return SUBAGENT_CONFIG_ERROR_CODE_SET.has(value);
}

export function subagentConfigErrorMarker(code: SubagentConfigErrorCode): string {
  return `${SUBAGENT_CONFIG_ERROR_PREFIX}${code}]`;
}

/** 从序列化后的错误文本中读取机器码；未知/缺失机器码返回 undefined。 */
export function subagentConfigErrorCodeFromText(text: string): SubagentConfigErrorCode | undefined {
  const start = text.indexOf(SUBAGENT_CONFIG_ERROR_PREFIX);
  if (start < 0) return undefined;
  const codeStart = start + SUBAGENT_CONFIG_ERROR_PREFIX.length;
  const end = text.indexOf("]", codeStart);
  if (end < 0) return undefined;
  const code = text.slice(codeStart, end);
  return isSubagentConfigErrorCode(code) ? code : undefined;
}

/**
 * 结构化子代理配置错误：`.code` 与文本里的机器码前缀同时存在，
 * 无论调用方直接读取字段还是只拿到序列化后的文本，都能稳定判定为不可重试。
 */
export class SubagentConfigError extends Error {
  readonly code: SubagentConfigErrorCode;
  readonly nonRetryable = true as const;

  constructor(code: SubagentConfigErrorCode, message: string, options?: ErrorOptions) {
    super(`${subagentConfigErrorMarker(code)} ${message}`, options);
    this.name = "SubagentConfigError";
    this.code = code;
  }
}
