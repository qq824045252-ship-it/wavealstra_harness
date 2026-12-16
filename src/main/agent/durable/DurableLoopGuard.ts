import type { ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import { canonicalJson } from "../../../shared/bot-work-phase5";
import { subagentConfigErrorCodeFromText, type SubagentConfigErrorCode } from "../../../shared/subagent-config-error";

export const NON_RETRYABLE_HOST_TAG = "[不可重试 · 宿主限制]";
export const LOOP_GUARD_TAG = "[LOOP_GUARD]";
const SAME_ERROR_WARN_COUNT = 3;
const SAME_ERROR_BLOCK_COUNT = 4;
const NON_RETRYABLE_BLOCK_COUNT = 2;

interface NonRetryableRule { readonly pattern: RegExp; readonly reason: string }
const NON_RETRYABLE_HOST_RULES: readonly NonRetryableRule[] = [
  { pattern: /Core 模式下请使用异步/u, reason: "宿主同步接口在 Core 模式下不可用" },
  { pattern: /此操作仍依赖本地 SQLite/u, reason: "宿主操作依赖本地 SQLite，Core 模式下不可用" },
  { pattern: /此操作需要对应的 Core Work 领域接口/u, reason: "宿主缺少对应 Core Work 领域接口" },
  { pattern: /执行失败记录需要通过 Rust Core 读取或写入/u, reason: "宿主失败记录通道要求通过 Rust Core 访问" },
  { pattern: /与 Rust Core 的协议不匹配/u, reason: "宿主与 Rust Core 协议不匹配" },
  { pattern: /Electron Main platform host is not registered|PLATFORM_OFFLINE/u, reason: "桌面端宿主平台通道未在线" },
  { pattern: /当前任务工具(?:已)?不可用/u, reason: "当前任务未开启或已禁用该工具" },
  { pattern: /独立 Bot 模式已移除/u, reason: "独立 Bot 执行模式已移除" },
  { pattern: /历史证据渲染版本或来源不匹配|历史 Memory 正文校验失败|无法验证历史资料的访问范围/u, reason: "历史上下文证据校验失败" },
];

const SUBAGENT_CONFIG_ERROR_REASONS: Readonly<Record<SubagentConfigErrorCode, string>> = {
  SUBAGENT_MODEL_REFERENCE_INVALID: "子代理模型引用不是 provider/id 形式（需修正 pstack.json/subagent.json 或模型配置），重试同一调用不会成功",
  SUBAGENT_MODEL_ROLE_UNDEFINED: "子代理模型角色别名未定义（需修正 pstack.json/subagent.json 的角色映射或调用参数中的模型配置），重试同一调用不会成功",
  SUBAGENT_MODEL_ROLE_NO_CANDIDATES: "子代理模型角色未配置任何候选模型（需修正 pstack.json/subagent.json 的 roles），重试同一调用不会成功",
  SUBAGENT_MODEL_ROLE_UNAVAILABLE: "子代理模型角色的候选模型均不可用（需修正 pstack.json 角色候选或放宽可用模型范围），重试同一调用不会成功",
  SUBAGENT_MODEL_UNAVAILABLE: "子代理模型不可用（需修正 pstack.json/subagent.json 或模型配置），重试同一调用不会成功",
  SUBAGENT_REASONING_UNREPRESENTABLE: "子代理 reasoning 配置无法无损传递（需修正 subagent.json 或模型推理档位配置），重试同一调用不会成功",
  SUBAGENT_MODEL_BLOCKED: "子代理模型被执行上限设置阻止（需调整 Settings > Models > Subagent execution limits 或改用其他模型），重试同一调用不会成功",
  SUBAGENT_DEFAULT_MODEL_MISSING: "没有可用的子代理默认模型（需修正 pstack.json/subagent.json 或模型配置），重试同一调用不会成功",
};

export function classifyNonRetryableHostError(text: string): string | undefined {
  if (!text) return undefined;
  const subagentCode = subagentConfigErrorCodeFromText(text);
  if (subagentCode) return SUBAGENT_CONFIG_ERROR_REASONS[subagentCode];
  return NON_RETRYABLE_HOST_RULES.find(rule => rule.pattern.test(text))?.reason;
}

export function extractToolResultText(result: ToolExecutionResult): string {
  const parts: string[] = [];
  for (const block of result.output ?? []) if (block.type === "text" && block.text) parts.push(block.text);
  for (const diagnostic of result.diagnostics ?? []) if (diagnostic.message) parts.push(diagnostic.message);
  return parts.join("\n").trim();
}

export function normalizeToolErrorSignature(text: string): string {
  return text
    .replace(/\[(?:不可重试 · 宿主限制|LOOP_GUARD)\][^\n]*/gu, "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b\d{10,13}\b/g, "<epoch>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140) || "unknown_error";
}

function appendResultNote(result: ToolExecutionResult, note: string): ToolExecutionResult {
  const existing = result.output ?? [];
  if (existing.some(block => block.type === "text" && block.text.includes(note))) return result;
  return { ...result, output: [...existing, { type: "text", text: note }] };
}

interface RunLoopState {
  runKey: string;
  sameCallKey?: string;
  sameCallCount: number;
  sameCallErrored: boolean;
  toolErrorStreaks: Map<string, { sig: string; count: number }>;
  blockedNonRetryableTools: Set<string>;
  blockedErrorCalls: Set<string>;
  /** Blocks charged per model round; the second charged block terminates the round. */
  blockedAfterTripCount: number;
  roundBlockCharged: boolean;
}

/**
 * Breaks repeated identical failing calls and stops retries of structurally
 * non-retryable host errors. It intentionally has no prompt, budget, or
 * input-freshness behavior: those belong to the native loop.
 */
export class DurableToolLoopGuard {
  private readonly states = new Map<string, RunLoopState>();

  private stateFor(conversationId: string, runKey: string): RunLoopState {
    const existing = this.states.get(conversationId);
    if (existing && existing.runKey === runKey) return existing;
    const fresh: RunLoopState = { runKey, sameCallCount: 0, sameCallErrored: false,
      toolErrorStreaks: new Map(), blockedNonRetryableTools: new Set(), blockedErrorCalls: new Set(),
      blockedAfterTripCount: 0, roundBlockCharged: false };
    this.states.set(conversationId, fresh);
    return fresh;
  }

  /** Called once per model request without injecting anything into the prompt. */
  beginRound(conversationId: string, runKey: string): void {
    const state = this.stateFor(conversationId, runKey);
    state.roundBlockCharged = false;
  }

  beforeTool(conversationId: string, runKey: string, call: Pick<ToolHookCall, "name" | "arguments" | "parent">): { block: string } | undefined {
    if (call.parent) return undefined;
    const state = this.stateFor(conversationId, runKey);
    const callKey = `${call.name}::${canonicalJson(call.arguments)}`;
    if (state.blockedNonRetryableTools.has(call.name)) {
      return this.trip(state, `${LOOP_GUARD_TAG} 工具 ${call.name} 已连续命中不可重试的宿主限制，已阻止继续重试。请改用其他方式或直接向用户说明该限制。`);
    }
    if (state.blockedErrorCalls.has(callKey)) {
      return this.trip(state, `${LOOP_GUARD_TAG} 已阻止重复调用：工具 ${call.name} 使用相同参数已连续返回相同错误且无进展。请修改参数或输入、更换方案，或直接向用户说明阻碍并结束。`);
    }
    if (state.sameCallErrored && state.sameCallKey === callKey && state.sameCallCount >= SAME_ERROR_WARN_COUNT) {
      return this.trip(state, `${LOOP_GUARD_TAG} 已阻止第 ${state.sameCallCount + 1} 次重复调用：工具 ${call.name} 使用相同参数已连续失败 ${state.sameCallCount} 次。请停止重复调用，更换方案或直接向用户汇报结果。`);
    }
    return undefined;
  }

  afterTool(conversationId: string, runKey: string, call: Pick<ToolHookCall, "name" | "arguments" | "parent">,
    result: ToolExecutionResult, isError: boolean): ToolExecutionResult | undefined {
    if (call.parent) return undefined;
    const state = this.stateFor(conversationId, runKey);
    const text = extractToolResultText(result);
    const notes: string[] = [];
    const hostReason = isError ? classifyNonRetryableHostError(text) : undefined;
    if (hostReason && !text.includes(NON_RETRYABLE_HOST_TAG)) {
      notes.push(`${NON_RETRYABLE_HOST_TAG} ${hostReason}。重试同一工具不会成功，请立即停止重试，改用其他可行方式或直接向用户说明该限制。`);
    }
    const callKey = `${call.name}::${canonicalJson(call.arguments)}`;
    const blockedCall = (result.diagnostics ?? []).some(item => item.code === "blocked");
    if (!blockedCall && isError) {
      if (state.sameCallKey === callKey) state.sameCallCount += 1;
      else { state.sameCallKey = callKey; state.sameCallCount = 1; }
      state.sameCallErrored = true;
      const signature = normalizeToolErrorSignature(text);
      const previous = state.toolErrorStreaks.get(call.name);
      const count = previous && previous.sig === signature ? previous.count + 1 : 1;
      state.toolErrorStreaks.set(call.name, { sig: signature, count });
      if (hostReason) {
        if (count >= NON_RETRYABLE_BLOCK_COUNT) {
          state.blockedNonRetryableTools.add(call.name);
          notes.push(`${LOOP_GUARD_TAG} 工具 ${call.name} 已连续 ${count} 次命中不可重试宿主限制，后续调用将被直接拦截，请立即停止重试。`);
        }
      } else if (count === SAME_ERROR_WARN_COUNT) {
        notes.push(`${LOOP_GUARD_TAG} 工具 ${call.name} 已连续 ${SAME_ERROR_WARN_COUNT} 次返回相同错误，禁止继续盲目重试；请核查前置条件/参数、改换其他方案，或直接向用户说明阻碍并结束。`);
      } else if (count >= SAME_ERROR_BLOCK_COUNT) {
        state.blockedErrorCalls.add(callKey);
        notes.push(`${LOOP_GUARD_TAG} 工具 ${call.name} 已连续 ${count} 次返回相同错误且无进展；本次调用（相同参数）后续将被直接拦截。请修改参数或输入、换方案，或向用户说明阻碍并结束。`);
      }
      if (state.sameCallCount === SAME_ERROR_WARN_COUNT) {
        notes.push(`${LOOP_GUARD_TAG} 该调用（${call.name}）已连续失败 ${SAME_ERROR_WARN_COUNT} 次，下一次相同调用将被直接拦截，请更换方案或直接向用户说明结果并结束。`);
      }
    } else if (!isError) {
      state.toolErrorStreaks.delete(call.name);
      state.blockedErrorCalls.delete(callKey);
      state.blockedNonRetryableTools.delete(call.name);
      state.sameCallKey = undefined;
      state.sameCallCount = 0;
      state.sameCallErrored = false;
    }
    const next = notes.length ? appendResultNote(result, notes.join("\n")) : result;
    if (state.blockedAfterTripCount >= 2) return { ...next, control: { ...next.control, terminate: true } };
    return notes.length ? next : undefined;
  }

  /** The second charged block ends the run; any trip also stops host continuation. */
  shouldSkipContinuation(conversationId: string, runKey: string): boolean {
    const state = this.liveState(conversationId, runKey);
    return Boolean(state && (state.blockedAfterTripCount > 0 || state.blockedNonRetryableTools.size > 0 || state.blockedErrorCalls.size > 0));
  }

  private liveState(conversationId: string, runKey: string): RunLoopState | undefined {
    const state = this.states.get(conversationId);
    return state && state.runKey === runKey ? state : undefined;
  }

  private trip(state: RunLoopState, block: string): { block: string } {
    if (!state.roundBlockCharged) { state.blockedAfterTripCount += 1; state.roundBlockCharged = true; }
    return { block };
  }

  clearConversation(conversationId: string): void {
    this.states.delete(conversationId);
  }
}
