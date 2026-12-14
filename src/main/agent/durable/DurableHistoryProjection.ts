import { basename } from "node:path";
import { dotsReplyTimestamp, readDotsReply } from "./DurableDotsReply";
import { readDotsProactive } from "./DurableDotsProactive";
import { DOTS_TASK_END, readDotsTerminalReceipt } from "./DurableDotsTerminal";
import { readDotsWorkerOutcome } from "../../dots/DotsWorkerOutcome";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { EntryRecord, TaskId } from "@earendil-works/pi-durable";
import type { ChatMessageDto } from "../../../shared/agent-ipc";
import { summarizeToolInput } from "../../../shared/pi-event-mapper";
import type { DurableBotSnapshot } from "../../../shared/durable-bot";
import { deepseekCitationMarkdown, deepseekHostedToolRows } from "../../../shared/deepseek";
import { capabilityResultFromDetails } from "../../../shared/capability-result";
import { searchReportFromDetails } from "../../../shared/web-search";
import { consultReportFromDetails } from "../../../shared/multi-model-consult";
import { latestActivityTime } from "../../../../shared/src/activity-time";
import { formatStoredPstackReply } from "../pstack/PstackBlockReport";
import { matchingNativeExecutionReceipt, nativeExecutionSucceeded, type NativeExecutionReceipt } from "../../../shared/native-execution-receipt";
import { selectionLabelsFromPrompt } from "../../../shared/selection-display";

export type DurableInputMetadata = { gatewayOrigin?: Omit<import("../../gateway/GatewayAgentTurn").GatewayBotTurnRequest["gatewayOrigin"], "workTarget">; dotsMemoryRefs?: import("../../../shared/agent-ipc").AgentPromptRequest["dotsMemoryRefs"]; text: string; displayText: string; attachments: Array<{ name: string; path: string }>; botRequestId?: string; inputRequestId?: string; goalContinuation?: import("../../../shared/conversation-goal").GoalContinuationOrigin; audit?: import("./DurableSkillProjection").DurableInputAudit };
/** 完成态实测速度（由 `DurableBotRuntime.recordResponse()` 用 host 侧生成计时算出）。 */
export type DurableResponseSpeed = { readonly tps?: number | null; readonly ttftMs?: number | null };
type ToolRow = NonNullable<ChatMessageDto["tools"]>[number];
type ToolResult = Extract<Message, { role: "toolResult" }>;
export function toolMessageReceipt(message: ToolResult, entry: EntryRecord): NativeExecutionReceipt | undefined {
  if (entry.byTaskId === undefined || entry.conversationId === undefined) return undefined;
  return matchingNativeExecutionReceipt(message, { conversationId: entry.conversationId, toolTaskId: entry.byTaskId,
    callId: message.toolCallId, toolName: message.toolName });
}
export function durableToolStatus(...args: Parameters<typeof nativeExecutionSucceeded>): "error" | "success" {
  return nativeExecutionSucceeded(...args) ? "success" : "error";
}
const ownedResultKey = (owner: string, callId: string) => JSON.stringify([owner, callId]);
export type InterruptedNested = { ownerId: string; message: ToolResult; toolTaskId: TaskId };
export const DURABLE_HISTORY_ENTRY_LIMIT = 200;

export function durableContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(part => part?.type === "text").map(part => part.text).join("");
}

/** Immutable entries are converted once. A result replaces only its owning assistant row. */
export class DurableHistoryProjection {
  private readonly entries = new Map<number, EntryRecord>();
  private readonly rows = new Map<string, ChatMessageDto>();
  private readonly owners = new Map<string, string>();
  private readonly presentationRows = new Map<string, string>();
  private readonly rowIndices = new Map<string, number>();
  private readonly results = new Map<string, ToolResult>();
  /** 结果条目自己的 entry id：调用行可能在窗口外，扫描要一个起点。 */
  private readonly resultEntries = new Map<string, number>();
  private readonly resultOwners = new Map<string, NativeExecutionReceipt>();
  private ordered: ChatMessageDto[] = [];
  private dirty = false;
  private latestStatusEntry = 0;
  private newestEntry?: number;
  private oldestEntry?: number;
  readonly children = new Map<string, number>();
  readonly interrupted: InterruptedNested[] = [];
  error?: string;
  outcome?: DurableBotSnapshot["outcome"];
  /** 当前轮的输入时间（由本类见过的用户条目推出；窗口外要看 DurableBotRuntime 的 run.first）。 */
  turnStartedAt?: number;
  /**
   * 本投影**见过**的最新真实消息时间，与行、与窗口都无关：
   * 行会被 trim 掉、窗口只有最新 50~100 条，但「最后一次活动发生在什么时候」必须一直记得。
   * 侧栏时间只能取这个值，不能从 `messages.at(-1)` 反推。
   */
  observedAt?: number;

  get newest(): number | undefined { return this.newestEntry; }
  get oldest(): number | undefined { return this.oldestEntry; }
  has(entryId: number): boolean { return this.entries.has(entryId); }
  priorUser(entryId: number): EntryRecord | undefined {
    let nearest: EntryRecord | undefined;
    for (const entry of this.entries.values()) {
      if ((entry.kind === "pi.user" || entry.kind === "mybuddy.user") && entry.id < entryId && entry.id > (nearest?.id ?? 0))
        nearest = entry;
    }
    return nearest;
  }
  ownerId(callId: string): string | undefined { return this.owners.get(callId); }
  row(id: string): ChatMessageDto | undefined { return this.rows.get(id); }
  presentationId(key: string): string | undefined { return this.presentationRows.get(key); }
  index(id: string): number | undefined { return this.rowIndices.get(id); }
  /**
   * 有结果、却没有对应调用行的工具调用（连同结果的 entry id，供调用方向前找 owner）。
   *
   * 为什么会出现：窗口按 entry 条数保留（默认最新 50 条），一次长耗时工具调用（子代理、
   * 长 bash）的调用行可能落在窗口外，而结果行落在窗口内—— `applyResult` 找不到 owner 就
   * 静默丢弃，这次调用的输出与 details（比如八个子代理的结果）从此在界面上不存在。
   * 调用方拿这个列表去把 owner 行补回来，结果就能落到位。
   */
  orphanToolCalls(): Array<{ callId: string; entryId: number; ownerId?: string }> {
    const out: Array<{ callId: string; entryId: number; ownerId?: string }> = [];
    for (const [key, message] of this.results) {
      const entryId = this.resultEntries.get(key);
      const owner = this.resultOwners.get(key);
      if (entryId === undefined || (owner ? this.rows.has(owner.assistantMessageId) : this.owners.has(key))) continue;
      out.push({ callId: message.toolCallId, entryId, ...(owner && { ownerId: owner.assistantMessageId }) });
    }
    return out;
  }
  get messages(): ChatMessageDto[] {
    if (this.dirty) {
      this.ordered = [...this.rows.values()].sort((a, b) => Number(a.id.slice(8)) - Number(b.id.slice(8)));
      this.rowIndices.clear();
      this.ordered.forEach((row, index) => this.rowIndices.set(row.id, index));
      this.dirty = false;
    }
    return this.ordered;
  }

  /** Keep the current window and active tool owners; persisted entries remain pageable. */
  trim(activeCallIds: ReadonlySet<string> = new Set()): number | undefined {
    if (this.entries.size <= DURABLE_HISTORY_ENTRY_LIMIT) return;
    const ids = [...this.entries.keys()].sort((a, b) => b - a);
    const keep = new Set(ids.slice(0, DURABLE_HISTORY_ENTRY_LIMIT));
    for (const call of activeCallIds) {
      const owner = this.owners.get(call);
      if (owner) keep.add(Number(owner.slice(8)));
    }
    // 有结果的调用行不能被驱逐：结果会跟着 `results` 一起失效，界面从此再也看不到这次调用。
    // 只对「结果本身还在窗口里」的调用生效——否则历史上每次工具调用都会把窗口无限撑大。
    for (const [call, resultEntryId] of this.resultEntries) {
      if (!keep.has(resultEntryId)) continue;
      const owner = this.resultOwners.get(call)?.assistantMessageId ?? this.owners.get(call);
      if (owner) keep.add(Number(owner.slice(8)));
    }
    let before: number | undefined;
    for (const id of ids) if (!keep.has(id)) {
      this.entries.delete(id); this.rows.delete(`durable-${id}`);
      before = Math.max(before ?? id, id); this.dirty = true;
    }
    for (const [call, owner] of this.owners) if (!this.rows.has(owner)) {
      this.owners.delete(call); this.children.delete(call);
    }
    for (const call of this.results.keys()) {
      const owner = this.resultOwners.get(call);
      if (owner ? this.rows.has(owner.assistantMessageId) && keep.has(this.resultEntries.get(call)!) : this.owners.has(call)) continue;
      this.results.delete(call); this.resultEntries.delete(call); this.resultOwners.delete(call);
    }
    for (const [key, id] of this.presentationRows) if (!this.rows.has(id)) this.presentationRows.delete(key);
    this.oldestEntry = this.entries.size ? Math.min(...this.entries.keys()) : undefined;
    return before;
  }

  /** `timing` 是 `${taskId}:${timestamp}` → completedAt；`speed` 是同一 key → 完成态实测速度。 */
  merge(entries: readonly EntryRecord[], metadata: ReadonlyMap<number, DurableInputMetadata>, timing: Readonly<Record<string, number>>,
    speed: Readonly<Record<string, DurableResponseSpeed>> = {}, dotsEntries?: ReadonlySet<number>, recoveredReplies?: ReadonlyMap<number, string>): EntryRecord[] {
    const fresh = entries.filter(entry => !this.entries.has(entry.id)).sort((a, b) => a.id - b.id);
    for (const entry of fresh) {
      this.entries.set(entry.id, entry);
      this.newestEntry = Math.max(this.newestEntry ?? entry.id, entry.id);
      this.oldestEntry = Math.min(this.oldestEntry ?? entry.id, entry.id);
      const id = `durable-${entry.id}`;
      const proactive = readDotsProactive(entry);
      if (proactive) {
        this.rows.set(id, { id, role: "assistant", entryId: String(entry.id), projectionVersion: 1,
          text: proactive.text, createdAt: proactive.deliveredAt, dotsProactive: true,
          ...(proactive.todo ? { dotsTodo: proactive.todo } : {}) });
        this.observedAt = latestActivityTime(this.observedAt, proactive.deliveredAt);
        this.dirty = true;
        continue;
      }
      const delivery = readDotsReply(entry);
      if (delivery) {
        const createdAt = dotsReplyTimestamp(entry);
        this.rows.set(id, { id, role: "assistant", entryId: String(entry.id), projectionVersion: 1,
          text: delivery.text, createdAt, dotsDelivery: delivery });
        this.observedAt = latestActivityTime(this.observedAt, createdAt);
        this.dirty = true;
        continue;
      }
      for (const message of entry.model ?? []) {
        this.observedAt = latestActivityTime(this.observedAt, message.timestamp);
        if (message.role === "user" && (entry.kind === "pi.user" || entry.kind === "mybuddy.user")) {
          const input = metadata.get(entry.id);
          const contentText = durableContentText(message.content);
          // 抓取元素只进 model content（displayText 是纯正文），气泡芯片从这里还原；
          // 缺了它「加入聊天」的元素在发送后就从气泡里消失。
          const selectionLabels = selectionLabelsFromPrompt(contentText);
          this.rows.set(id, { id, projectionVersion: 1, entryId: String(entry.id), role: "user", botRequestId: input?.botRequestId, inputRequestId: input?.inputRequestId, goalContinuation: input?.goalContinuation, text: input?.displayText ?? contentText, attachments: input?.attachments, ...(selectionLabels.length ? { selectionLabels } : {}), createdAt: message.timestamp });
          this.dirty = true;
          // 只认合法时刻：没有时间戳的用户条目不得把「本轮起点」清成 0。
          this.turnStartedAt = latestActivityTime(this.turnStartedAt, message.timestamp) ?? this.turnStartedAt;
          if (entry.id >= this.latestStatusEntry) { this.latestStatusEntry = entry.id; this.outcome = undefined; this.error = undefined; }
        } else if (message.role === "assistant") {
          const user = this.priorUser(entry.id);
          const startedAt = user?.model?.find(item => item.role === "user")?.timestamp ?? message.timestamp;
          const key = `${entry.byTaskId}:${message.timestamp}`;
          const row = assistantRow(id, entry.byTaskId, message, timing[key], startedAt, false, speed[key], dotsEntries?.has(entry.id), recoveredReplies?.get(entry.id));
          this.rows.set(id, row); this.dirty = true;
          if (row.presentationKey) this.presentationRows.set(row.presentationKey, id);
          for (const tool of row.tools ?? []) {
            this.owners.set(tool.id, id);
            const exactKey = ownedResultKey(id, tool.id);
            const resultKey = this.results.has(exactKey) ? exactKey : tool.id;
            const result = this.results.get(resultKey);
            const resultEntry = this.resultEntries.get(resultKey);
            if (result && resultEntry !== undefined) this.applyResult(result, this.resultOwners.get(resultKey), this.entries.get(resultEntry));
          }
          if (entry.id >= this.latestStatusEntry) {
            this.latestStatusEntry = entry.id;
            this.error = message.stopReason === "error" ? message.errorMessage : undefined;
            this.outcome = message.stopReason === "stop" ? "completed" : message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" || message.stopReason === "length" ? "failed" : undefined;
          }
        } else if (message.role === "toolResult") {
          const receipt = toolMessageReceipt(message, entry);
          const ownerId = receipt?.assistantMessageId ?? this.owners.get(message.toolCallId);
          const key = receipt ? ownedResultKey(receipt.assistantMessageId, message.toolCallId) : message.toolCallId;
          this.results.set(key, message);
          this.resultEntries.set(key, entry.id);
          if (receipt) this.resultOwners.set(key, receipt);
          this.applyResult(message, receipt, entry);
          if (ownerId && this.rows.has(ownerId) && message.toolName === "codemode" && !nativeExecutionSucceeded(message) && !resultDetails(message)?.calls?.length && entry.byTaskId !== undefined) {
            this.interrupted.push({ ownerId, message, toolTaskId: entry.byTaskId });
          }
        }
      }
    }
    return fresh;
  }

  replace(row: ChatMessageDto): ChatMessageDto {
    const next = { ...row, projectionVersion: (this.rows.get(row.id)?.projectionVersion ?? 0) + 1 };
    this.rows.set(row.id, next);
    this.dirty = true;
    return next;
  }

  private applyResult(message: ToolResult, receipt?: NativeExecutionReceipt, entry?: EntryRecord): void {
    const ownerId = receipt?.assistantMessageId ?? this.owners.get(message.toolCallId);
    const owner = ownerId && this.rows.get(ownerId);
    if (!owner) return;
    const details = resultDetails(message);
    const terminal = message.toolName === DOTS_TASK_END && receipt?.status === "passed" && !message.isError
      && owner.tools?.some(tool => tool.id === message.toolCallId && tool.tool === DOTS_TASK_END)
      ? readDotsTerminalReceipt(message.details)?.outcome : undefined;
    const completion = terminal?.action === "complete" ? terminal : undefined;
    const conclusion = completion && (completion.deliveryText.trim() ? completion.deliveryText : completion.result);
    const calls = (details?.calls ?? []).map((call, index) => nestedToolRow(message.toolCallId, call, index));
    const tools = (owner.tools ?? []).map(tool => tool.id === message.toolCallId && tool.tool === message.toolName
      ? { ...tool, status: durableToolStatus(message, { callId: message.toolCallId, toolName: message.toolName,
          conversationId: entry?.conversationId, toolTaskId: entry?.byTaskId }), output: completion?.result || durableContentText(message.content), detail: toolResultDetail(tool, message),
          capabilityResult: capabilityResultFromDetails(message.toolName, message.details),
          webSearch: searchReportFromDetails(message.details), consult: consultReportFromDetails(message.details) } : tool);
    for (const call of calls) if (!tools.some(tool => tool.id === call.id)) tools.push(call);
    if (details?.conversationId && message.toolName === "codemode") this.children.set(message.toolCallId, details.conversationId);
    const artifacts = details?.imagePaths?.map(path => ({ id: `${message.toolCallId}:${path}`, name: basename(path), kind: "image" as const, path, content: "" }));
    const foregroundNotice = dotsForegroundNotice(message);
    const text = conclusion ?? (foregroundNotice && !owner.text.includes(foregroundNotice)
      ? [owner.text, foregroundNotice].filter(Boolean).join("\n\n") : owner.text);
    this.replace({ ...owner, text, tools, ...(completion ? { finalAssistantReply: true } : {}),
      ...(artifacts?.length ? { artifacts: [...owner.artifacts ?? [], ...artifacts.filter(artifact => !owner.artifacts?.some(item => item.id === artifact.id))] } : {}) });
  }
}

function dotsForegroundNotice(message: ToolResult): string | undefined {
  if (message.toolName !== "dots_action" || message.isError || !message.details ||
      typeof message.details !== "object" || Array.isArray(message.details)) return undefined;
  const details = message.details as { foreground?: string; message?: string;
    handoff?: { receipt?: { taskId?: string; operationId?: string; submissionId?: number } } };
  if ((details.foreground === "limit" || details.foreground === "blocked") && typeof details.message === "string")
    return details.message;
  const receipt = details.handoff?.receipt;
  if (details.foreground === "delegated" && typeof receipt?.taskId === "string" &&
      typeof receipt.operationId === "string" && Number.isSafeInteger(receipt.submissionId))
    return "我会在[后台任务](mybuddy://task/" + encodeURIComponent(receipt.taskId) + ")继续处理，结果会回到这里。";
  return undefined;
}

function toolResultDetail(tool: ToolRow, message: ToolResult): string | undefined {
  if (message.details === undefined) return tool.detail;
  if (message.toolName === "pstack_delegate" && tool.detail && message.details && typeof message.details === "object" && !Array.isArray(message.details)) {
    // The display receipt adds measurements; keep the caller's public assignment alongside it.
    try {
      const args = JSON.parse(tool.detail);
      if (Array.isArray(args.tasks)) return JSON.stringify({ tasks: args.tasks, ...message.details });
    } catch { /* Some tool inputs have only a human-readable summary. */ }
  }
  return JSON.stringify(message.details);
}

/**
 * 一条 assistant 回复的 DTO。
 * `metrics` 只在完成态生效：`tps` / `ttftMs` 来自 host 侧实测（持久化在 `mybuddy.response-timing`），
 * 历史重载时如果那次调用没有被观测到计时，就是 null —— 不拿 0 冒充。
 * 流式行由 runtime 用实时估算覆盖，这里保持 tps=null。
 */
export function assistantRow(id: string, taskId: TaskId | undefined, message: AssistantMessage, completedAt?: number, startedAt = message.timestamp,
  streaming = false, metrics?: DurableResponseSpeed, dotsWorker = false, recoveredReply?: string): ChatMessageDto {
  const rawText = durableContentText(message.content);
  const outcome = dotsWorker ? readDotsWorkerOutcome(rawText) : undefined;
  const workerText = outcome && outcome.dotsState !== "progress" && outcome.delivery
    ? [...new Set([outcome.delivery.text, outcome.result].filter(Boolean))].join("\n\n")
    : outcome?.result;
  const text = recoveredReply ?? workerText ?? (dotsWorker && streaming && /^\s*(?:\{|\x60)/u.test(rawText) ? "" : rawText);
  return { id, ...(!streaming ? { entryId: id.slice(8), projectionVersion: 1, finalAssistantReply: message.stopReason === "stop" } : {}), role: "assistant", presentationKey: taskId ? `durable-generation-${taskId}${message.stopReason === "aborted" ? `-${id.slice(8)}` : ""}` : id,
    durationMs: completedAt !== undefined ? Math.max(0, completedAt - startedAt) : undefined,
    generationStats: { phase: streaming ? "generating" : "complete", startedAt, updatedAt: completedAt ?? message.timestamp,
      tps: streaming ? null : validSpeed(metrics?.tps), estimated: false, outputTokens: message.usage.output,
      ttftMs: streaming ? null : validDuration(metrics?.ttftMs),
      ...(!streaming ? { outcome: message.stopReason === "aborted" ? "aborted" as const : message.stopReason === "error" || message.stopReason === "length" ? "error" as const : "completed" as const } : {}) },
    text: formatStoredPstackReply(text) + deepseekCitationMarkdown(message) + (message.errorMessage ? `\n${message.errorMessage}` : ""),
    ...(outcome?.dotsState === "progress" && message.stopReason === "toolUse" && !streaming ? { dotsWorkerProgress: true } : {}),
    thinking: message.content.filter(item => item.type === "thinking").map(item => item.thinking).join(""),
    tools: [...deepseekHostedToolRows(message, streaming), ...message.content.filter(item => item.type === "toolCall").map(call => {
      const text = summarizeToolInput(call.name, call.arguments);
      return { id: call.id, tool: call.name, summary: text.summary, ...(text.detail === undefined ? {} : { detail: text.detail }), status: "running" as const };
    })],
    modelName: message.model, createdAt: message.timestamp, streaming,
  };
}

/** 持久化/外部时间数据不可信：非正、非有限的速度一律折算成 null（界面据此显示「已完成」而不是 NaN）。 */
function validSpeed(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** 时长同理：负值（时钟回拨）与 NaN 都不进 UI。 */
function validDuration(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export type NestedCallDetail = { readonly id?: string | number; readonly name: string; readonly args?: unknown; readonly status?: string; readonly output?: string; readonly durationMs?: number; readonly error?: string;
  readonly executionReceipt?: NativeExecutionReceipt;
  readonly capabilityResult?: ToolRow["capabilityResult"]; readonly webSearch?: ToolRow["webSearch"]; readonly consult?: ToolRow["consult"] };
export function nestedToolRow(parentCallId: string, call: NestedCallDetail, index: number): ToolRow {
  // 嵌套调用的 args 可能是字符串（已成形文本）或对象；字符串保持原样，对象走统一摘要。
  const text = summarizeToolInput(call.name, call.args);
  return { id: typeof call.id === "number" ? `${parentCallId}/c${call.id}` : `${parentCallId}:nested:${call.id ?? String(index)}`, parentToolCallId: parentCallId, tool: call.name,
    summary: typeof call.args === "string" ? call.args : text.summary,
    capabilityResult: call.capabilityResult, webSearch: call.webSearch, consult: call.consult,
    ...(typeof call.args === "string" || text.detail === undefined ? {} : { detail: text.detail }),
    status: call.status === "running" || call.status === "pending" ? "running"
      : durableToolStatus({ details: call, isError: call.status === "error" || call.status === "cancelled" }, { toolName: call.name }),
    output: call.output ?? call.error ?? "" };
}
function resultDetails(message: ToolResult): { conversationId?: number; imagePaths?: string[]; calls?: readonly NestedCallDetail[] } | undefined {
  return message.details as { conversationId?: number; imagePaths?: string[]; calls?: readonly NestedCallDetail[] } | undefined;
}
