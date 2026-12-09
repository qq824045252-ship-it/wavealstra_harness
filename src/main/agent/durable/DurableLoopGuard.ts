import { createHash } from "node:crypto";
import type { ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import { canonicalJson } from "../../../shared/bot-work-phase5";

export const NON_RETRYABLE_HOST_TAG = "[不可重试 · 宿主限制]";
export const LOOP_GUARD_TAG = "[LOOP_GUARD]";
export const TURN_BUDGET_TAG = "[TURN_BUDGET]";

const IDENTICAL_CALL_WARN_COUNT = 3;
// Slow builds and page loads legitimately poll the same unchanged result more often
// than a failing call; only give up on success-state polling after five identical outputs.
const IDENTICAL_SUCCESS_WARN_COUNT = 5;
const SAME_ERROR_WARN_COUNT = 3;
const SAME_ERROR_BLOCK_COUNT = 4;
const NON_RETRYABLE_BLOCK_COUNT = 2;
const CONSECUTIVE_ERROR_ROUNDS_LIMIT = 6;
/**
 * Sliding window over the last calls of a run: catches A → B → A → B alternation, which never
 * grows a consecutive streak (each switch resets it) but still burns the whole turn budget.
 */
const CALL_WINDOW_SIZE = 10;
const WINDOW_ERROR_COUNT = 3;
const WINDOW_UNCHANGED_COUNT = 5;
/**
 * A person speaking while the run is executing is the one loop signal that needs no interpretation of
 * the words: whatever they said, the run has to hand control back. One closing call is allowed so a
 * half-written edit can be finished; the next call is blocked and the block after that ends the run.
 * Deterministic counter, never a keyword match on the message text.
 */
const MID_RUN_INPUT_TOOL_ALLOWANCE = 1;

interface NonRetryableRule {
  readonly pattern: RegExp;
  readonly reason: string;
}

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

export function classifyNonRetryableHostError(text: string): string | undefined {
  if (!text) return undefined;
  for (const rule of NON_RETRYABLE_HOST_RULES) {
    if (rule.pattern.test(text)) return rule.reason;
  }
  return undefined;
}

export function extractToolResultText(result: ToolExecutionResult): string {
  const parts: string[] = [];
  for (const block of result.output ?? []) {
    if (block.type === "text" && block.text) parts.push(block.text);
  }
  for (const diag of result.diagnostics ?? []) {
    if (diag.message) parts.push(diag.message);
  }
  return parts.join("\n").trim();
}

export function normalizeToolErrorSignature(text: string): string {
  const normalized = text
    .replace(/\[(?:不可重试 · 宿主限制|LOOP_GUARD|TURN_BUDGET)\][^\n]*/gu, "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b\d{10,13}\b/g, "<epoch>")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.slice(0, 140) || "unknown_error";
}

function shortDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function turnBudgetNotice(turns: number, maxTurns: number | undefined): string | undefined {
  if (!maxTurns || !Number.isInteger(maxTurns) || maxTurns < 4) return undefined;
  const remaining = maxTurns - turns;
  if (remaining <= 0) return undefined;
  if (remaining === 1) {
    return `${TURN_BUDGET_TAG} 本轮已到达工具轮次上限（${turns}/${maxTurns}），这是最后一次生成机会。请勿再调用任何工具（否则本轮会被直接终止且无法输出答复），请立即直接向用户汇报已完成内容、验证结论及未完待办。`;
  }
  const softThreshold = Math.min(8, Math.max(2, Math.floor(maxTurns * 0.1)));
  const urgentThreshold = softThreshold > 3 ? 3 : -1;
  if (remaining === urgentThreshold) {
    return `${TURN_BUDGET_TAG} 本轮工具轮次预算仅剩 ${remaining - 1} 轮（当前 ${turns}/${maxTurns}）。请停止新探索，只做最必要的收尾验证，尽快向用户汇报结果。`;
  }
  if (remaining === softThreshold) {
    return `${TURN_BUDGET_TAG} 本轮工具轮次预算剩余 ${remaining - 1} 轮（当前 ${turns}/${maxTurns}）。请开始收敛范围，避免继续零散探索，准备阶段性总结。`;
  }
  return undefined;
}

interface RunLoopState {
  runKey: string;
  /** The last calls of this run, oldest first: the alternation window. */
  recentCalls: Array<{ key: string; errored: boolean; digest: string }>;
  sameCallKey?: string;
  sameCallCount: number;
  sameCallOutputDigest?: string;
  /** The current identical-call streak is a repeated error, not a no-change success poll. */
  sameCallErrored: boolean;
  toolErrorStreaks: Map<string, { sig: string; count: number }>;
  blockedNonRetryableTools: Set<string>;
  /**
   * Exact calls (`name::canonicalArgs`), never bare tool names: a failed `edit` or `bash`
   * command must not lock the whole generic tool for the rest of the run.
   */
  blockedErrorCalls: Set<string>;
  consecutiveErrorRounds: number;
  /**
   * Calls the model pushed after the guard already blocked one in this run. The first block asks
   * for a text-only wrap-up; the second one ends the run instead of burning the turn budget.
   */
  blockedAfterTripCount: number;
  /**
   * One model round is charged at most one block: a round that emits several calls at once is one act, not
   * several, and it must still get its text wrap-up before `afterTool` may end the run.
   */
  roundBlockCharged: boolean;
  /** Inputs the run carries; a steer appends to it. The first value observed is the run's baseline. */
  runInputBaseline?: number;
  /** Tool calls charged against the closing budget since the user spoke mid-run; `undefined` until then. */
  callsSinceMidRunInput?: number;
}

function appendResultNote(result: ToolExecutionResult, note: string): ToolExecutionResult {
  const existing = result.output ?? [];
  if (existing.some(block => block.type === "text" && block.text.includes(note))) return result;
  return { ...result, output: [...existing, { type: "text", text: note }] };
}

function identicalCallWarnCount(state: RunLoopState): number {
  return state.sameCallErrored ? IDENTICAL_CALL_WARN_COUNT : IDENTICAL_SUCCESS_WARN_COUNT;
}

/**
 * Repetition of one exact call inside the sliding window, whatever else was called in between:
 * the same call failing `WINDOW_ERROR_COUNT` times, or returning the same output
 * `WINDOW_UNCHANGED_COUNT` times, is a loop rather than progress.
 */
function windowTrip(state: RunLoopState, callKey: string): "error" | "unchanged" | undefined {
  const matches = state.recentCalls.filter(entry => entry.key === callKey);
  if (matches.filter(entry => entry.errored).length >= WINDOW_ERROR_COUNT) return "error";
  const successes = matches.filter(entry => !entry.errored);
  if (successes.length >= WINDOW_UNCHANGED_COUNT && new Set(successes.map(entry => entry.digest)).size === 1) return "unchanged";
  return undefined;
}

/**
 * `runInputs` is how many inputs the run carries. A steer joins the live run as one more input, so growth
 * after the baseline means the person typed into a run that was already executing: the one "stop
 * expanding" signal the runtime can read without parsing what they wrote. Counting run inputs rather than
 * transcript messages keeps compaction and runtime-appended notices out of it.
 */
function trackRunInputs(state: RunLoopState, turns: number, runInputs: number | undefined): string | undefined {
  if (runInputs === undefined || !Number.isFinite(runInputs)) return undefined;
  const count = Math.max(0, Math.trunc(runInputs));
  // First request of the run: record the baseline.
  if (state.runInputBaseline === undefined || count < state.runInputBaseline) {
    state.runInputBaseline = count;
    return undefined;
  }
  if (count === state.runInputBaseline) return undefined;
  state.runInputBaseline = count;
  // Only the first interrupt opens the budget. A second message from the person must not refill it: by then
  // the model already had its closing call, and the answer is overdue.
  state.callsSinceMidRunInput ??= 0;
  return `${LOOP_GUARD_TAG} 用户在第 ${turns} 轮工具执行期间发来了新消息。请把它当作当前任务的最终指令：先直接用已有证据回答，不要再扩展新的验证；插话后只保留 ${MID_RUN_INPUT_TOOL_ALLOWANCE} 次收尾调用额度。`;
}

/**
 * Per-conversation, per-run tool loop-breaking guard and non-retryable host-error tagger.
 * Tracks top-level model tool calls (nested Code Mode leaf calls are skipped so scripts can iterate).
 * Non-retryable host limits may disable one tool by name; ordinary repeated errors only block
 * the exact call that keeps failing, so a new argument or command is still allowed.
 */
export class DurableToolLoopGuard {
  private readonly states = new Map<string, RunLoopState>();

  private stateFor(conversationId: string, runKey: string): RunLoopState {
    const existing = this.states.get(conversationId);
    if (existing && existing.runKey === runKey) return existing;
    const fresh: RunLoopState = {
      runKey,
      recentCalls: [],
      sameCallCount: 0,
      sameCallErrored: false,
      toolErrorStreaks: new Map(),
      blockedNonRetryableTools: new Set(),
      blockedErrorCalls: new Set(),
      consecutiveErrorRounds: 0,
      blockedAfterTripCount: 0,
      roundBlockCharged: false,
    };
    this.states.set(conversationId, fresh);
    return fresh;
  }

  beforeTool(conversationId: string, runKey: string, call: Pick<ToolHookCall, "name" | "arguments" | "parent">): { block: string } | undefined {
    if (call.parent) return undefined;
    const state = this.stateFor(conversationId, runKey);
    if (state.callsSinceMidRunInput !== undefined) {
      if (state.callsSinceMidRunInput >= MID_RUN_INPUT_TOOL_ALLOWANCE) {
        return this.trip(state, `${LOOP_GUARD_TAG} 用户已在本轮执行中途发来新消息，插话后仅保留 ${MID_RUN_INPUT_TOOL_ALLOWANCE} 次收尾调用额度，现已用完。工具调用已被禁止：请直接用已有证据回答用户的最新消息，并如实说明哪部分还没做完。`);
      }
      // Charge the slot here, not in afterTool: every beforeTool of a parallel round runs before the
      // first afterTool, so a round of N calls would otherwise slip past the budget entirely.
      state.callsSinceMidRunInput += 1;
    }
    if (state.consecutiveErrorRounds >= CONSECUTIVE_ERROR_ROUNDS_LIMIT) {
      return this.trip(state, `${LOOP_GUARD_TAG} 本轮已连续 ${state.consecutiveErrorRounds} 轮所有工具调用全部失败，已熔断本轮工具执行。请立即停止调用工具，直接向用户总结已完成进度与遇到的阻碍并结束回复。`);
    }
    if (state.blockedNonRetryableTools.has(call.name)) {
      return this.trip(state, `${LOOP_GUARD_TAG} 工具 ${call.name} 此前已连续命中不可重试的宿主限制，已阻止继续重试。请不要再调用此工具，改用其他方式或直接向用户说明该限制。`);
    }
    const callKey = `${call.name}::${canonicalJson(call.arguments)}`;
    if (state.blockedErrorCalls.has(callKey)) {
      return this.trip(state, `${LOOP_GUARD_TAG} 已阻止重复调用：工具 ${call.name} 使用相同参数已连续返回相同错误且无进展。请修改参数或输入、更换方案，或直接向用户说明阻碍并结束。`);
    }
    const warnCount = identicalCallWarnCount(state);
    if (state.sameCallKey === callKey && state.sameCallCount >= warnCount) {
      return this.trip(state, `${LOOP_GUARD_TAG} 已阻止第 ${state.sameCallCount + 1} 次重复调用：工具 ${call.name} 使用相同参数已连续重复或无变化 ${state.sameCallCount} 次。请停止重复调用，更换方案或直接向用户汇报结果。`);
    }
    // A → B → A → B never grows a consecutive streak; count per key inside the window instead.
    const alternation = windowTrip(state, callKey);
    if (alternation) {
      const detail = alternation === "error"
        ? `最近 ${CALL_WINDOW_SIZE} 次工具调用中已重复失败 ${WINDOW_ERROR_COUNT} 次`
        : `最近 ${CALL_WINDOW_SIZE} 次工具调用中已无变化地返回同一结果 ${WINDOW_UNCHANGED_COUNT} 次`;
      return this.trip(state, `${LOOP_GUARD_TAG} 已阻止再次调用：工具 ${call.name} 在${detail}（中间还穿插了其他调用，属于来回打转）。请换一种做法，或直接向用户说明结果并结束回复。`);
    }
    return undefined;
  }

  /**
   * Charge one block per model round, not one per call: a parallel burst is a single act of defiance, and
   * charging each call in it would end the run before the model can answer in text. The second charged
   * round ends the run (see `afterTool`).
   */
  private trip(state: RunLoopState, block: string): { block: string } {
    if (!state.roundBlockCharged) {
      state.blockedAfterTripCount += 1;
      state.roundBlockCharged = true;
    }
    return { block };
  }

  afterTool(
    conversationId: string,
    runKey: string,
    call: Pick<ToolHookCall, "name" | "arguments" | "parent">,
    result: ToolExecutionResult,
    isError: boolean,
  ): ToolExecutionResult | undefined {
    if (call.parent) return undefined;
    const state = this.stateFor(conversationId, runKey);
    const text = extractToolResultText(result);
    const notes: string[] = [];

    const hostReason = isError ? classifyNonRetryableHostError(text) : undefined;
    if (hostReason && !text.includes(NON_RETRYABLE_HOST_TAG)) {
      notes.push(`${NON_RETRYABLE_HOST_TAG} ${hostReason}。重试同一工具不会成功，请立即停止重试，改用其他可行方式或直接向用户说明该限制。`);
    }

    const callKey = `${call.name}::${canonicalJson(call.arguments)}`;
    const outputDigest = shortDigest(text);
    // Only executed calls enter the window: a call the guard itself blocked says nothing new about
    // the tool, and counting it would make the window trip on its own blocks.
    const blockedCall = (result.diagnostics ?? []).some(item => item.code === "blocked");
    if (!blockedCall) {
      state.recentCalls.push({ key: callKey, errored: isError, digest: outputDigest });
      if (state.recentCalls.length > CALL_WINDOW_SIZE) state.recentCalls.splice(0, state.recentCalls.length - CALL_WINDOW_SIZE);
    }
    if (isError) {
      if (state.sameCallKey === callKey) state.sameCallCount += 1;
      else {
        state.sameCallKey = callKey;
        state.sameCallCount = 1;
        state.sameCallOutputDigest = undefined;
      }
      state.sameCallErrored = true;
    } else if (state.sameCallKey === callKey && state.sameCallOutputDigest === outputDigest) {
      state.sameCallCount += 1;
      state.sameCallErrored = false;
    } else {
      state.sameCallKey = callKey;
      state.sameCallCount = 1;
      state.sameCallOutputDigest = outputDigest;
      state.sameCallErrored = false;
    }

    const warnCount = identicalCallWarnCount(state);
    if (state.sameCallCount === warnCount) {
      notes.push(`${LOOP_GUARD_TAG} 该调用（${call.name}）已连续重复/无变化 ${warnCount} 次，禁止继续重复；下一次相同调用将被直接拦截，请更换方案或直接向用户说明结果并结束。`);
    }

    if (!isError) {
      state.toolErrorStreaks.delete(call.name);
      state.blockedErrorCalls.delete(callKey);
      state.blockedNonRetryableTools.delete(call.name);
    } else {
      const errSig = normalizeToolErrorSignature(text);
      const prev = state.toolErrorStreaks.get(call.name);
      const count = prev && prev.sig === errSig ? prev.count + 1 : 1;
      state.toolErrorStreaks.set(call.name, { sig: errSig, count });
      if (hostReason) {
        if (count >= NON_RETRYABLE_BLOCK_COUNT) {
          state.blockedNonRetryableTools.add(call.name);
          notes.push(`${LOOP_GUARD_TAG} 工具 ${call.name} 已连续 ${count} 次命中不可重试宿主限制，后续调用将被直接拦截，请立即停止重试。`);
        }
      } else if (count === SAME_ERROR_WARN_COUNT) {
        notes.push(`${LOOP_GUARD_TAG} 工具 ${call.name} 已连续 ${SAME_ERROR_WARN_COUNT} 次返回相同错误，禁止继续盲目重试；请核查前置条件/参数、改换其他方案，或直接向用户说明阻碍并结束。`);
      } else if (count >= SAME_ERROR_BLOCK_COUNT) {
        state.blockedErrorCalls.add(callKey);
        notes.push(`${LOOP_GUARD_TAG} 工具 ${call.name} 已连续 ${count} 次返回相同错误且无进展；本次调用（相同参数）后续将被直接拦截。请修改参数或输入、改换方案，或向用户说明阻碍并结束。`);
      }
    }

    const next = notes.length ? appendResultNote(result, notes.join("\n")) : result;
    // 熔断后再被拦一次就物理刹车：给这一轮所有结果打上 terminate，由 Pi 原生结束本轮，
    // 不再陪着模型空转到轮次上限。首次熔断只给提示，模型仍有一次纯文本收尾的机会。
    if (state.blockedAfterTripCount >= 2) return { ...next, control: { ...next.control, terminate: true } };
    return notes.length ? next : undefined;
  }

  recordRoundOutcome(conversationId: string, runKey: string, totalTools: number, errorTools: number): void {
    if (totalTools <= 0) return;
    const state = this.stateFor(conversationId, runKey);
    if (errorTools === totalTools) state.consecutiveErrorRounds += 1;
    else state.consecutiveErrorRounds = 0;
  }

  /**
   * `runInputs` is the run's input count (`run.inputs.length`), not a transcript count: only a steer that
   * joins this run grows it. Subagent conversations pass `undefined` — `subagent_steer` is the caller
   * handing work over, not the person ending the turn.
   */
  beforeRequestNotice(
    conversationId: string,
    runKey: string,
    turns: number,
    maxTurns: number | undefined,
    runInputs?: number,
  ): string | undefined {
    const state = this.stateFor(conversationId, runKey);
    const notices: string[] = [];
    // A model request opens a round: blocks are charged once per round, never once per call.
    state.roundBlockCharged = false;
    const inputNotice = trackRunInputs(state, turns, runInputs);
    if (inputNotice) notices.push(inputNotice);
    if (state.consecutiveErrorRounds >= CONSECUTIVE_ERROR_ROUNDS_LIMIT) {
      notices.push(`${LOOP_GUARD_TAG} 本轮已连续 ${state.consecutiveErrorRounds} 轮所有工具调用全部失败且无进展。禁止继续调用工具，请立即向用户总结已排查情况、遇到的问题与后续建议并结束回复。`);
    }
    const budget = turnBudgetNotice(turns, maxTurns);
    if (budget) notices.push(budget);
    return notices.length ? notices.join("\n") : undefined;
  }

  clearConversation(conversationId: string): void {
    this.states.delete(conversationId);
  }

  /** True once a mid-run user input put this run into closing mode: `onYield` must not restart it. */
  midRunHandoffActive(conversationId: string, runKey: string): boolean {
    const state = this.states.get(conversationId);
    return state !== undefined && state.runKey === runKey && state.callsSinceMidRunInput !== undefined;
  }
}
