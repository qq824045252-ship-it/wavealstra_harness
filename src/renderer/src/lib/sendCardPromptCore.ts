export const CARD_PROMPT_MAX_LENGTH = 1000;

export type SendCardPromptErrorCode = "empty" | "too_long" | "wrong_task" | "in_flight" | "cooldown" | "send_failed";

export type SendCardPromptResult =
  | { ok: true }
  | { ok: false; code: SendCardPromptErrorCode; reason: string };

/** 卡片把一句话送回当前对话所需的最小宿主能力；由 `sendCardPrompt` 绑定 store。 */
export interface CardPromptHost {
  activeTaskId?: string | null;
  sendMessage: (text: string) => void | Promise<void>;
}

export interface SendCardPromptOptions {
  /** 期望发往的任务；与当前激活任务不一致时拒绝，避免消息落到别的会话。 */
  expectedTaskId?: string;
  /** 冷却与防重入的隔离键，例如 `dots-retry:<messageId>` / `genui:<nonce>`。 */
  sourceKey?: string;
  /** 长度上限，默认 CARD_PROMPT_MAX_LENGTH。 */
  maxLength?: number;
  /** 超长时直接截断；默认拒绝，避免把授权原话静默截坏。 */
  truncate?: boolean;
  /** 冷却毫秒；默认 0（不冷却），需要节流的调用方自己传。 */
  cooldownMs?: number;
  now?: () => number;
}

const inFlight = new Set<string>();
const lastSentAt = new Map<string, number>();
/** 冷却表只用于少量卡片键；超出上限时丢最早的，避免长会话里无限增长。 */
const MAX_TRACKED_KEYS = 64;

/** 仅供测试清理模块级锁与冷却状态。 */
export function resetCardPromptState(): void {
  inFlight.clear();
  lastSentAt.clear();
}

/**
 * 卡片「一键发消息」的唯一通道：校验非空/长度/目标会话，按 `sourceKey` 防重入与可选冷却，
 * 并把失败原因交回调用方显示，而不是抛给渲染层。
 */
export async function sendCardPromptTo(
  host: CardPromptHost,
  rawText: string,
  options: SendCardPromptOptions = {},
): Promise<SendCardPromptResult> {
  const key = options.sourceKey ?? options.expectedTaskId ?? "__card__";
  const now = options.now ?? (() => Date.now());
  const maxLength = options.maxLength ?? CARD_PROMPT_MAX_LENGTH;
  const cooldownMs = options.cooldownMs ?? 0;

  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, code: "empty", reason: "消息内容不能为空。" };

  let text = trimmed;
  if (text.length > maxLength) {
    if (!options.truncate) {
      return { ok: false, code: "too_long", reason: `内容超过 ${maxLength} 字上限，请缩短后再发送。` };
    }
    text = text.slice(0, maxLength);
  }

  if (options.expectedTaskId && host.activeTaskId !== options.expectedTaskId) {
    return { ok: false, code: "wrong_task", reason: "请切回原会话后再操作这张卡片。" };
  }

  if (inFlight.has(key)) return { ok: false, code: "in_flight", reason: "正在发送，请稍候。" };

  const sentAt = lastSentAt.get(key);
  const current = now();
  if (cooldownMs > 0 && sentAt !== undefined && current - sentAt < cooldownMs) {
    return { ok: false, code: "cooldown", reason: "操作太快，请稍后再试。" };
  }

  inFlight.add(key);
  try {
    await host.sendMessage(text);
    if (cooldownMs > 0) {
      lastSentAt.set(key, now());
      while (lastSentAt.size > MAX_TRACKED_KEYS) {
        const oldest = lastSentAt.keys().next();
        if (oldest.done) break;
        lastSentAt.delete(oldest.value);
      }
    }
    return { ok: true };
  } catch (cause) {
    return { ok: false, code: "send_failed", reason: cause instanceof Error ? cause.message : String(cause) };
  } finally {
    inFlight.delete(key);
  }
}
