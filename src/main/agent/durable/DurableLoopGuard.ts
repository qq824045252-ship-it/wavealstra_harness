import { createHash } from "node:crypto";
import type { ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import { canonicalJson } from "../../../shared/bot-work-phase5";

export const NON_RETRYABLE_HOST_TAG = "[不可重试 · 宿主限制]";
export const LOOP_GUARD_TAG = "[LOOP_GUARD]";
export const TURN_BUDGET_TAG = "[TURN_BUDGET]";
export const PROGRESS_TAG = "[PROGRESS]";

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
 * A provider that keeps returning `stopReason: "error"` with no content executes zero tools, so it never
 * reaches the tool-round counters: it would retry silently until the turn budget. Three such generations
 * (40s each in the observed incident) is already two minutes of paying for nothing.
 */
const CONSECUTIVE_EMPTY_ERROR_GENERATIONS_LIMIT = 3;
/**
 * Cost is invisible until the run hits its limit, so fragmentation (one call per fact) is free. Report the
 * running totals on a fixed cadence instead: the model cannot follow a rule about "batch your calls" it has
 * no way to measure, but it can see a number.
 */
const PROGRESS_CADENCE = 10;
/** Text the runtime appends to the final answer; the model can neither remove nor fake it. */
const BUDGET_LEDGER_TAG = "本轮客观账单";
/**
 * Outward-facing, effectively irreversible actions. They are allowed only after the person speaks again
 * inside the same run, which is the one authorization signal the runtime can read without parsing intent.
 */
const OUTWARD_COMMAND_RULES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bgit\s+push\b(?![^;&|]*--dry-run)/u, label: "git push" },
  { pattern: /\bgit\s+tag\b(?![^;&|]*\s-(?:l|v)\b)(?![^;&|]*--list)/u, label: "git tag" },
  { pattern: /\bgh\s+release\b/u, label: "gh release" },
  { pattern: /\b(?:npm|pnpm|yarn)\s+publish\b/u, label: "package publish" },
  { pattern: /\bcargo\s+publish\b/u, label: "cargo publish" },
];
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
  // 子代理模型/角色配置错误是确定性的：同一调用重试多少次都得到同一个错误，只有改 pstack.json /
  // subagent.json / 模型设置才能恢复。只收录明确的配置或能力错误，不涵盖临时不可用与普通运行失败。
  {
    pattern: /Subagent\s+model\s+must\s+be\s+an\s+explicit\s+provider\/id\s+reference/iu,
    reason: "子代理模型引用不是 provider/id 形式（需修正 pstack.json/subagent.json 或模型配置），重试同一调用不会成功",
  },
  {
    pattern: /Subagent\s+model\s+(?:.+?\s+)?is\s+not\s+a\s+defined\s+role\s+alias/iu,
    reason: "子代理模型角色别名未定义（需修正 subagent.json 的角色映射或调用参数中的模型配置），重试同一调用不会成功",
  },
  {
    pattern: /Subagent\s+model\s+role\s+"[^"]+"\s+is\s+configured\s+with\s+no\s+candidate\s+models/iu,
    reason: "子代理模型角色未配置任何候选模型（需修正 subagent.json 的 roles），重试同一调用不会成功",
  },
  {
    pattern: /Subagent\s+model\s+role\s+"[^"]+"\s+has\s+no\s+available\s+model/iu,
    reason: "子代理模型角色的候选模型均不可用（需修正 subagent.json 角色候选或放宽可用模型范围），重试同一调用不会成功",
  },
  {
    pattern: /Subagent\s+model\s+is\s+unavailable/iu,
    reason: "子代理模型不可用（需修正 pstack.json/subagent.json 或模型配置），重试同一调用不会成功",
  },
  {
    pattern: /Subagent\s+reasoning\s+cannot\s+be\s+honored\s+losslessly/iu,
    reason: "子代理 reasoning 配置无法无损传递（需修正 subagent.json 或模型推理档位配置），重试同一调用不会成功",
  },
  {
    pattern: /Subagent\s+model\s+is\s+blocked\s+by\s+Settings\s*>\s*Models\s*>\s*Subagent\s+execution\s+limits/iu,
    reason: "子代理模型被执行上限设置阻止（需调整 Settings > Models > Subagent execution limits 或改用其他模型），重试同一调用不会成功",
  },
  {
    pattern: /No\s+usable\s+subagent\s+default\s+model/iu,
    reason: "没有可用的子代理默认模型（需修正 pstack.json/subagent.json 或模型配置），重试同一调用不会成功",
  },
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

/**
 * Shell writes the model performs without `edit`/`write` (in-place sed, redirects, tee). Not exhaustive —
 * a script that rewrites files from inside Python cannot be read from the command line — but it keeps the
 * common cases in the ledger instead of reporting "no files changed".
 */
function bashTouchedPaths(command: string): string[] {
  const paths = new Set<string>();
  const file = String.raw`([^\s;|&'"]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|json|md|css|html|py|toml|yml|yaml))`;
  for (const pattern of [
    new RegExp(String.raw`\bsed\s+-i[^\n|;&]*?\s${file}`, "g"),
    new RegExp(String.raw`>>?\s*${file}`, "g"),
    new RegExp(String.raw`\btee\s+(?:-a\s+)?${file}`, "g"),
  ]) {
    for (const match of command.matchAll(pattern)) paths.add(match[1]);
  }
  return [...paths];
}

/** The label of the outward action a tool call would perform, if any. */
function detectOutwardCommand(name: string, args: unknown): string | undefined {
  if (name !== "bash" && name !== "terminal_exec") return undefined;
  const command = (args as { command?: unknown } | null)?.command;
  if (typeof command !== "string") return undefined;
  return OUTWARD_COMMAND_RULES.find(rule => rule.pattern.test(command))?.label;
}

/** Runtime-authored facts about the run, appended where the model cannot rewrite them. */
function formatRunLedger(state: RunLoopState): string {
  const elapsedMin = Math.max(0.1, (Date.now() - state.startedAt) / 60_000);
  const tools = [...state.toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, count]) => `${name}×${count}`)
    .join("、") || "无";
  const files = [...state.modifiedPaths];
  const fileSummary = files.length === 0
    ? "无"
    : files.length <= 6 ? files.join("、") : `${files.slice(0, 6).join("、")} 等 ${files.length} 个文件`;
  return `${BUDGET_LEDGER_TAG}：耗时约 ${elapsedMin.toFixed(1)} 分钟 / ${state.turns} 轮｜工具：${tools}｜已改文件：${fileSummary}`;
}

/**
 * A cheap, periodic statement of what the run has spent so far. It is a measurement, not a stop signal:
 * the point is to make one-call-per-fact cost something the model can see while it still has budget.
 */
function progressNotice(state: RunLoopState, turns: number, maxTurns: number | undefined): string | undefined {
  if (turns <= 0 || turns % PROGRESS_CADENCE !== 0) return undefined;
  // One model request normally means one round, but a retried attempt asks again for the same turn.
  if (state.progressReportedAtTurn === turns) return undefined;
  state.progressReportedAtTurn = turns;
  const calls = [...state.toolCounts.values()].reduce((total, count) => total + count, 0);
  const top = [...state.toolCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([name, count]) => `${name}×${count}`).join("、");
  const budget = maxTurns === undefined ? `第 ${turns} 轮（本轮无轮次上限）` : `第 ${turns}/${maxTurns} 轮`;
  return `${PROGRESS_TAG} 进度计数：${budget}｜工具调用 ${calls} 次${top ? `（${top}）` : ""}｜已改文件 ${state.modifiedPaths.size} 个。这不是停止信号；若最近几步都在一次只取一个事实，把剩下的合成一次调用（整个文件一次读完、多个文件一条 grep）。`;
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
  /** Consecutive `stopReason === "error"` generations with no tool call and no text. */
  consecutiveEmptyErrorGenerations: number;
  /** Run start time and objective counters for the runtime-authored budget ledger. */
  startedAt: number;
  turns: number;
  maxTurns?: number;
  toolCounts: Map<string, number>;
  modifiedPaths: Set<string>;
  /** The final-turn budget notice was emitted: the next answer ends the run and carries the ledger. */
  budgetBoundary: boolean;
  /** Latest run input count the guard observed, and the count when an outward action was last refused. */
  lastRunInputs?: number;
  outwardBlockedAtInputs?: number;
  /** Last turn a periodic progress count was emitted, so one retried attempt does not report twice. */
  progressReportedAtTurn?: number;
  /** Last turn a turn-budget notice was emitted into a committed toolResult, avoiding ephemeral prefix breaks. */
  budgetReportedAtTurn?: number;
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
 *
 * `callerInput` excludes orchestrated steers (a Dots delegation, a caller handing work over): those grow the
 * run too, but the latest input is the caller's new instruction, not the person interrupting a conversation
 * they are watching. The worker must keep working on it instead of wrapping up after one closing call.
 */
function trackRunInputs(state: RunLoopState, turns: number, runInputs: number | undefined,
  callerInput = false): string | undefined {
  if (runInputs === undefined || !Number.isFinite(runInputs)) return undefined;
  const count = Math.max(0, Math.trunc(runInputs));
  state.lastRunInputs = count;
  // First request of the run: record the baseline.
  if (state.runInputBaseline === undefined || count < state.runInputBaseline) {
    state.runInputBaseline = count;
    return undefined;
  }
  if (count === state.runInputBaseline) return undefined;
  state.runInputBaseline = count;
  if (callerInput) return undefined;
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
      consecutiveEmptyErrorGenerations: 0,
      startedAt: Date.now(),
      turns: 0,
      toolCounts: new Map(),
      modifiedPaths: new Set(),
      budgetBoundary: false,
      blockedAfterTripCount: 0,
      roundBlockCharged: false,
    };
    this.states.set(conversationId, fresh);
    return fresh;
  }

  beforeTool(conversationId: string, runKey: string, call: Pick<ToolHookCall, "name" | "arguments" | "parent">): { block: string } | undefined {
    if (call.parent) return undefined;
    const state = this.stateFor(conversationId, runKey);
    // Outward, irreversible actions need the person to speak inside this run. The durable path runs with a
    // stub approval that always says yes, so this is a hard block that only a fresh user input lifts.
    const outward = detectOutwardCommand(call.name, call.arguments);
    let outwardAuthorized = false;
    if (outward) {
      const inputs = state.lastRunInputs ?? 0;
      if (state.outwardBlockedAtInputs === undefined || inputs <= state.outwardBlockedAtInputs) {
        state.outwardBlockedAtInputs ??= inputs;
        return { block: `${LOOP_GUARD_TAG} ${outward} 是对外且基本不可逆的发布动作，用户本轮还没有为它开口，已阻止执行。请先向用户说明要发布什么（仓库、版本号、对外可见的内容），等他明确回复后再原样重试；在此之前不要再调用。` };
      }
      // 这次发布正是用户刚刚确认的那件事：它不占用收尾额度，否则确认完只够再打一条命令。
      outwardAuthorized = true;
    }
    if (!outwardAuthorized && state.callsSinceMidRunInput !== undefined) {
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
    if (state.consecutiveEmptyErrorGenerations >= CONSECUTIVE_EMPTY_ERROR_GENERATIONS_LIMIT) {
      return this.trip(state, `${LOOP_GUARD_TAG} 本轮已连续 ${state.consecutiveEmptyErrorGenerations} 次模型生成失败且无任何输出，已熔断工具执行。请直接向用户报告底层错误并结束回复，不要再尝试恢复。`);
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
    turnContext?: { turns: number; maxTurns?: number },
  ): ToolExecutionResult | undefined {
    if (call.parent) return undefined;
    const state = this.stateFor(conversationId, runKey);
    // 恢复运行（进程重启或跳过 beforeRequestNotice 的重试路径）时内存状态可能是空的：
    // 直接用当前回合号与轮次上限补齐，否则这一步的进度计数与预算提示会整段丢失。
    if (turnContext) {
      if (Number.isFinite(turnContext.turns)) state.turns = Math.max(state.turns, turnContext.turns);
      if (turnContext.maxTurns !== undefined) state.maxTurns = turnContext.maxTurns;
    }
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
      state.toolCounts.set(call.name, (state.toolCounts.get(call.name) ?? 0) + 1);
      const args = call.arguments as { path?: unknown; file_path?: unknown; command?: unknown };
      const target = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
      if (target && (call.name === "write" || call.name === "edit")) state.modifiedPaths.add(target);
      if (!isError && call.name === "bash" && typeof args.command === "string") {
        for (const path of bashTouchedPaths(args.command)) state.modifiedPaths.add(path);
      }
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

    // 进度计数与轮次预算提示必须随 toolResult 一起落盘，不能走 beforeRequest 的临时 user 注入：
    // 临时消息下一轮会蒸发，导致每 10 轮及接近轮次上限时主动打断 prompt cache 前缀。
    if (!blockedCall) {
      // 进度报的是「已完成的第 turns 轮」，预算报的是「下一轮（nextTurn）还剩多少」；
      // 两个口径不同是有意的：progress 描述刚结束的这一轮，budget 预告即将到来的那一轮。
      const progress = progressNotice(state, state.turns, state.maxTurns);
      if (progress) notes.push(progress);
      const nextTurn = state.turns + 1;
      if (state.budgetReportedAtTurn !== nextTurn) {
        const budget = turnBudgetNotice(nextTurn, state.maxTurns);
        if (budget) {
          state.budgetReportedAtTurn = nextTurn;
          if (state.maxTurns !== undefined && state.maxTurns - nextTurn === 1) state.budgetBoundary = true;
          notes.push(budget);
        }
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
   * Track generations that carried neither text nor a tool call (a provider error such as HTTP 503). They
   * execute zero tools, so `recordRoundOutcome` never sees them and the run would otherwise retry in
   * silence until the turn budget. Never rebuilds the run's state: a stale scope must not reset it.
   */
  recordGenerationOutcome(
    conversationId: string,
    runKey: string,
    message: { stopReason?: string; content?: ReadonlyArray<{ type: string; text?: string }> },
  ): boolean {
    const state = this.liveState(conversationId, runKey);
    if (!state) return false;
    const meaningful = (message.content ?? []).some(block => block.type === "toolCall"
      || (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0));
    if (message.stopReason === "error" && !meaningful) state.consecutiveEmptyErrorGenerations += 1;
    else state.consecutiveEmptyErrorGenerations = 0;
    return state.consecutiveEmptyErrorGenerations >= CONSECUTIVE_EMPTY_ERROR_GENERATIONS_LIMIT;
  }

  /**
   * Append the runtime-authored ledger to the answer that ends a run at its budget boundary. The model
   * writes the summary; these numbers are appended afterwards and cannot be replaced by it.
   */
  appendBudgetLedger(
    conversationId: string,
    runKey: string,
    message: { stopReason?: string; content?: Array<{ type: string; text?: string }> },
  ): boolean {
    const state = this.liveState(conversationId, runKey);
    if (!state?.budgetBoundary || message.stopReason === "toolUse" || !Array.isArray(message.content)) return false;
    if (message.content.some(block => block.type === "text" && block.text?.includes(BUDGET_LEDGER_TAG))) return false;
    message.content.push({ type: "text", text: formatRunLedger(state) });
    return true;
  }

  /** The run state only when the key matches: a stale scope must never rebuild (and reset) it. */
  private liveState(conversationId: string, runKey: string): RunLoopState | undefined {
    const state = this.states.get(conversationId);
    return state && state.runKey === runKey ? state : undefined;
  }

  /**
   * `runInputs` is the run's input count (`run.inputs.length`), not a transcript count: only a steer that
   * joins this run grows it. Subagent conversations pass `undefined` — `subagent_steer` is the caller
   * handing work over, not the person ending the turn.
   *
   * `callerInput` marks the growth as a caller's steer (a Dots delegation input). It still moves the
   * baseline, but it does not open the closing budget: the worker was told what to do next, not to stop.
   */
  beforeRequestNotice(
    conversationId: string,
    runKey: string,
    turns: number,
    maxTurns: number | undefined,
    runInputs?: number,
    callerInput?: boolean,
  ): string | undefined {
    const state = this.stateFor(conversationId, runKey);
    const notices: string[] = [];
    // A model request opens a round: blocks are charged once per round, never once per call.
    state.roundBlockCharged = false;
    state.turns = turns;
    state.maxTurns = maxTurns;
    const inputNotice = trackRunInputs(state, turns, runInputs, callerInput);
    if (inputNotice) notices.push(inputNotice);
    if (state.consecutiveErrorRounds >= CONSECUTIVE_ERROR_ROUNDS_LIMIT) {
      notices.push(`${LOOP_GUARD_TAG} 本轮已连续 ${state.consecutiveErrorRounds} 轮所有工具调用全部失败且无进展。禁止继续调用工具，请立即向用户总结已排查情况、遇到的问题与后续建议并结束回复。`);
    }
    if (state.consecutiveEmptyErrorGenerations >= CONSECUTIVE_EMPTY_ERROR_GENERATIONS_LIMIT) {
      notices.push(`${LOOP_GUARD_TAG} 本轮已连续 ${state.consecutiveEmptyErrorGenerations} 次模型生成失败且无任何输出，已熔断。请不要再调用工具，直接向用户说明生成异常并结束回复。`);
    }
    // 轮次预算提示已在上一轮 afterTool 持久化进 toolResult；仅当未经过 tool（如纯错误重试）
    // 抵达最后 1 轮时兜底注入，保证账单与收尾仍生效且常规长任务零前缀断裂。
    if (maxTurns !== undefined && maxTurns - turns === 1) {
      state.budgetBoundary = true;
      if (state.budgetReportedAtTurn !== turns) {
        const budget = turnBudgetNotice(turns, maxTurns);
        if (budget) notices.push(budget);
      }
    }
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

  /** True when `onYield` must hand control back instead of letting a hook restart the run. */
  shouldSkipContinuation(conversationId: string, runKey: string): boolean {
    const state = this.liveState(conversationId, runKey);
    if (!state) return false;
    // 除了插话与连续空错误，以下三种状态同样要求本轮收尾而不是被钩子重新推回循环：
    // 连续全错轮次已被熔断、循环守卫已经拦截过调用、最后一轮预算边界已到（账单已随答复落盘）。
    return state.callsSinceMidRunInput !== undefined
      || state.consecutiveEmptyErrorGenerations >= CONSECUTIVE_EMPTY_ERROR_GENERATIONS_LIMIT
      || state.consecutiveErrorRounds >= CONSECUTIVE_ERROR_ROUNDS_LIMIT
      || state.blockedAfterTripCount > 0
      || state.budgetBoundary === true;
  }
}
