import type { Message } from "@earendil-works/pi-ai";
import { LiveDoc, type HookApi, type Storage } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { answerRoutingIntroduction, type AnswerRoutingService } from "../AnswerRoutingService";
import { defaultAnswerRuleId } from "../../../shared/answer-routing";

export interface TurnAnswerRouting {
  enabled(): boolean;
  prepare(inputId: string, query: string, appended: boolean): ReturnType<AnswerRoutingService["prepare"]>;
}

export interface AnswerRuleProjection {
  /** 会话级静态调度策略：由运行时放进系统提示词，不随用户消息落库。 */
  staticText?: string;
  /** 仅本轮生效的动态路由指令/证据说明：只用于当前请求，不写入历史。 */
  note?: string;
  /** 当前输入的原始 user 消息，用于把临时提示插到本轮用户输入之后。 */
  anchor?: Extract<Message, { role: "user" }>;
  validate: () => void;
  record: () => void;
}

/**
 * Evaluate the current turn's answer rule and return prompt fragments.
 *
 * History is never rewritten:
 * - the default scheduling policy is static for the conversation and is applied to the
 *   system prompt by DurableBotRuntime;
 * - only the matched user rule's dynamic instruction/evidence note is returned, and the
 *   runtime attaches it to the current request without persisting it.
 *
 * Legacy `mybuddy.answer-rule-projection` entries in existing sessions are simply never read.
 */
export async function projectAnswerRule(
  routing: TurnAnswerRouting,
  storage: Storage,
  api: HookApi,
  context: Context,
  findInstruction?: (instruction: string, sourceId: string | null) => { id: string; revision: number } | undefined,
): Promise<AnswerRuleProjection | undefined> {
  if (!routing.enabled()) return undefined;
  const inputs = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs;
  const input = inputs?.at(-1);
  const receipt = input === undefined || !inputs ? undefined : await storage.submission(input, context);
  const currentEntryId = receipt?.type === "input" && receipt.entry && receipt.requestId && receipt.conversationId === api.conversationId
    ? receipt.entry : undefined;
  if (currentEntryId === undefined || receipt?.type !== "input" || !receipt.requestId || !inputs) return undefined;
  const entry = await api.entry(currentEntryId, context);
  const data = entry?.data;
  const meta = data && typeof data === "object" && !Array.isArray(data) ? data.mybuddyInput : undefined;
  if (entry?.kind !== "mybuddy.user" || !meta || typeof meta !== "object" || Array.isArray(meta) || "goalContinuation" in meta
    || typeof meta.displayText !== "string" || (typeof meta.text === "string" && meta.text.trimStart().startsWith("/"))) return undefined;
  const anchor = entry.model?.find((message): message is Extract<Message, { role: "user" }> => message.role === "user");
  if (!anchor) return undefined;

  const applied = await routing.prepare(receipt.requestId, meta.displayText, inputs.length > 1);
  if (!applied) return undefined;

  const isDefaultRule = applied.rule.id === defaultAnswerRuleId;
  // The default scheduling policy is conversation-static. For a matched user rule, only the
  // shared policy introduction moves to the system prompt; the rule body stays dynamic.
  const staticText = isDefaultRule
    ? applied.text.trim()
    : answerRoutingIntroduction({ ...applied.rule, id: defaultAnswerRuleId });
  let rendered = applied.text;
  if (!isDefaultRule) {
    const { sourcePrefixLength, instruction: fullText, sourceMemoryId } = applied.rule;
    const memoryText = sourcePrefixLength ? fullText.slice(0, sourcePrefixLength) : fullText;
    const memory = findInstruction?.(memoryText, sourceMemoryId);
    if (memory) {
      rendered = applied.render(`本轮规则采用记忆 [L1 ${memory.id}@${memory.revision}] 中的做法。${fullText.slice(memoryText.length)}`);
    }
  }
  const note = isDefaultRule
    ? ""
    : (rendered.startsWith(staticText) ? rendered.slice(staticText.length).trimStart() : rendered.trim());
  return {
    staticText,
    ...(note ? { note } : {}),
    anchor,
    validate: applied.validate,
    record: applied.record,
  };
}
