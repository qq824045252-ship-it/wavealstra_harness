/**
 * 并行/链式回执的文本拼装（纯函数 + 可选溢写落盘）。
 *
 * 痛点：一次 tool result 只有 50KB（Pi 的 DEFAULT_MAX_BYTES，保留开头、丢弃尾部），
 * 而 8 路并行回来的报告能有 130KB 以上。旧的拼法是「按份截断后整块拼」，外层再把
 * 尾部整块砍掉 —— 3–8 号报告连标题都看不到。
 *
 * 现在的顺序：
 *   1. header（成功数/并发行）
 *   2. **索引表**：每份的 agent、状态、subagentId、模型与来源、完整字节数、nativeConversationId
 *      —— 这一步一定落在外层截断线之前，所以「谁跑过、跑成什么样」永不丢失。
 *   3. 分片正文：按剩余预算公平分配，超出的正文溢写到可回查位置。
 */
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIN_SHARD_BODY_BYTES, SUBAGENT_RESULT_TOTAL_BUDGET, truncateParallelOutput, type SubagentModelSource } from "./shared";

export interface ResultShard {
  agent: string;
  /** 已算好的状态词，如 `completed` / `failed (error)` / `blocked` / `rejected`。 */
  status: string;
  subagentId: string;
  displayName?: string;
  nativeConversationId?: number;
  resolvedModel?: string;
  modelSource?: SubagentModelSource;
  modelRole?: string;
  /** 链式 step 序号（1 起）；有值时标题用 `Step N:` 形式。 */
  step?: number;
  /** `getResultOutput()` 的结果：证据行 + 正文。 */
  body: string;
}

export interface AssembleResultOptions {
  header?: string;
  stopped?: string;
  /** 溢写目录归属；缺省时只留 nativeConversationId 回查，不落盘。 */
  taskId?: string;
  budget?: number;
  /** 测试注入点：写溢出正文，返回可回查路径（写失败返回 undefined）。 */
  writeOverflow?: (name: string, text: string) => string | undefined;
}

const SEPARATOR = "\n\n---\n\n";
const OMITTED_BODY = "(正文超出本次回执预算；全文见上方索引的 conv 与 tool details)";
/**
 * 截断通知 + 回查提示自身也要占字节（约 90 + 2 行 ≈ 220B）。
 * 分给某份的额度必须能装下「正文 + 通知」，否则加总还是会顶到外层上限。
 */
const NOTICE_RESERVE = 280;
const INDEX_HEAD = "| # | agent | status | subagent | model | source | bytes | conv |\n| - | - | - | - | - | - | - | - |";

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

function sourceLabel(shard: ResultShard): string {
  if (!shard.modelSource) return "-";
  return shard.modelRole ? `${shard.modelSource}:${shard.modelRole}` : shard.modelSource;
}

function shardHeading(shard: ResultShard): string {
  // 标题格式被 UI 的 subagent chip 与既有测试解析（`### [agent] status (id: …)`），保持不变。
  return shard.step
    ? `Step ${shard.step}: [${shard.agent}] ${shard.status} (id: ${shard.subagentId})`
    : `### [${shard.agent}] ${shard.status} (id: ${shard.subagentId})`;
}

function shardNameLine(shard: ResultShard): string {
  return shard.displayName && shard.subagentId ? `\n> subagent-name: ${shard.displayName}` : "";
}

/** 索引表：即使后面所有正文都被外层砍掉，这张表也说明了谁跑过、结果如何。 */
export function buildResultIndex(shards: ResultShard[]): string {
  const rows = shards.map((shard, index) => {
    const model = shard.resolvedModel ?? "-";
    const size = String(bytes(shard.body));
    const conv = shard.nativeConversationId === undefined ? "-" : String(shard.nativeConversationId);
    return `| ${index + 1} | ${shard.agent} | ${shard.status} | ${shard.subagentId} | ${model} | ${sourceLabel(shard)} | ${size} | ${conv} |`;
  });
  return [INDEX_HEAD, ...rows].join("\n");
}

/** 默认溢写位置：一次性临时目录，按任务分桶；同一分片重跑时覆盖同一份文件。 */
export function defaultOverflowWriter(taskId: string | undefined): ((name: string, text: string) => string | undefined) | undefined {
  if (!taskId) return undefined;
  return (name, text) => {
    try {
      const directory = join(tmpdir(), "mybuddy-subagent-output", taskId.replace(/[^a-zA-Z0-9_-]/g, "_"));
      fs.mkdirSync(directory, { recursive: true });
      const path = join(directory, name);
      fs.writeFileSync(path, text, "utf8");
      return path;
    } catch {
      // 只读环境/权限不足：不阻断回执，退回 nativeConversationId 提示。
      return undefined;
    }
  };
}

function overflowHint(write: AssembleResultOptions["writeOverflow"], shard: ResultShard, index: number, body: string): string[] {
  const name = `${String(index + 1).padStart(2, "0")}-${shard.agent}-${shard.subagentId}.md`.replace(/[^a-zA-Z0-9._-]/g, "_");
  const path = write?.(name, body);
  const hints = path ? [`Full text: ${path}`] : [];
  if (shard.nativeConversationId !== undefined) hints.push(`Reopen: nativeConversationId=${shard.nativeConversationId}`);
  return hints;
}

/**
 * 拼装一次 dispatch 的文本回执。总字节数（含 header/索引/标题/分隔符）不超过 `budget`。
 */
export function assembleSubagentResult(shards: ResultShard[], options: AssembleResultOptions = {}): string {
  if (!shards.length) return "";
  const budget = options.budget ?? SUBAGENT_RESULT_TOTAL_BUDGET;
  const header = options.header ?? "";
  const stopped = options.stopped ?? "";
  const indexTable = buildResultIndex(shards);
  const fixedBytes = bytes(header) + bytes(indexTable) + 2 + bytes(stopped) + SEPARATOR.length * Math.max(0, shards.length - 1);
  const headingsBytes = shards.reduce((sum, shard) => sum + bytes(shardHeading(shard)) + bytes(shardNameLine(shard)) + 2, 0);
  let bodyBudget = budget - fixedBytes - headingsBytes;
  const floor = Math.max(0, Math.min(MIN_SHARD_BODY_BYTES, Math.floor(bodyBudget / shards.length)));

  const write = options.writeOverflow ?? defaultOverflowWriter(options.taskId);
  const bodies = shards.map((shard, index) => {
    const left = shards.length - index;
    const fair = Math.floor(bodyBudget / left);
    if (fair < floor) {
      // 预算已经不够给每份都留正文：省略正文，但索引表保留身份与字节数。
      bodyBudget -= Math.min(bodyBudget, bytes(OMITTED_BODY));
      return OMITTED_BODY;
    }
    // 整份装得下（含通知余量）就原样返回，避免为预留额度白砍三百字节。
    if (bytes(shard.body) + NOTICE_RESERVE <= fair) {
      bodyBudget -= bytes(shard.body);
      return shard.body;
    }
    const hints = overflowHint(write, shard, index, shard.body);
    const body = truncateParallelOutput(shard.body, Math.max(0, fair - NOTICE_RESERVE), hints);
    bodyBudget -= bytes(body);
    return body;
  });

  const sections = shards.map((shard, index) => `${shardHeading(shard)}${shardNameLine(shard)}\n\n${bodies[index]}`);
  return `${header}${indexTable}\n\n${sections.join(SEPARATOR)}${stopped}`;
}
