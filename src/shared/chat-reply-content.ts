import { z } from "zod";
import { withOpenBlocks } from "openblocks-ui/prompt";

export const REPLY_TABLE_FENCE = "mybuddy-table";
export const REPLY_CHART_FENCE = "mybuddy-chart";
export const REPLY_ACTIONS_FENCE = "mybuddy-actions";
export const REPLY_METRICS_FENCE = "mybuddy-metrics";
export const REPLY_COMPARE_FENCE = "mybuddy-compare";
export const REPLY_CITATION_TITLE = "mybuddy-cite: ";

const label = z.string().trim().min(1).max(120);
const unit = z.string().trim().min(1).max(32);
const number = z.number().finite().min(-1e100).max(1e100);
const tableColumn = z.discriminatedUnion("type", [
  z.object({ label, type: z.literal("text") }),
  z.object({ label, type: z.literal("number"), unit: unit.optional() }),
]);
const table = z.object({
  title: label,
  columns: z.array(tableColumn).min(2).max(8),
  rows: z.array(z.array(z.union([z.string().max(500), number, z.null()])).max(8)).min(2).max(40),
}).refine(({ columns, rows }) => rows.every(row => row.length === columns.length && row.every((cell, index) =>
  cell === null || typeof cell === (columns[index].type === "number" ? "number" : "string"))));

const chartPoint = z.object({ label, value: number.nullable() });
const singleSeriesChart = z.object({
  title: label,
  type: z.enum(["line", "bar"]),
  unit,
  points: z.array(chartPoint).min(2).max(60),
}).refine(({ points }) => points.filter(point => point.value !== null).length >= 2);
const chartSeries = z.object({
  name: z.string().trim().min(1).max(40),
  values: z.array(number.nullable()).min(2).max(60),
});
const multiSeriesChart = z.object({
  title: label,
  type: z.enum(["line", "bar"]),
  unit,
  labels: z.array(label).min(2).max(60),
  series: z.array(chartSeries).min(2).max(4),
}).refine(({ labels, series }) =>
  series.every(entry => entry.values.length === labels.length && entry.values.some(value => value !== null)));
const chart = z.union([singleSeriesChart, multiSeriesChart]);

const actionItem = z.object({
  label: z.string().trim().min(1).max(40),
  prompt: z.string().trim().min(1).max(500),
  tone: z.enum(["primary", "default", "muted"]).optional(),
});
const actions = z.object({
  title: label.optional(),
  items: z.array(actionItem).min(2).max(4),
});

const metricItem = z.object({
  label: z.string().trim().min(1).max(40),
  value: z.string().trim().min(1).max(48),
  note: z.string().trim().max(80).optional(),
  status: z.enum(["ok", "warn", "bad", "neutral"]).optional(),
});
const metrics = z.object({
  title: label.optional(),
  items: z.array(metricItem).min(2).max(6),
});

const compareItem = z.object({
  name: z.string().trim().min(1).max(60),
  tag: z.string().trim().max(32).optional(),
  recommended: z.boolean().optional(),
  summary: z.string().trim().max(160).optional(),
});
const compareRow = z.object({
  label: z.string().trim().min(1).max(40),
  values: z.array(z.string().trim().min(1).max(240)).min(2).max(3),
  highlight: z.boolean().optional(),
});
const compare = z.object({
  title: label,
  items: z.array(compareItem).min(2).max(3),
  rows: z.array(compareRow).min(2).max(12),
}).refine(({ items, rows }) => rows.every(row => row.values.length === items.length));

export type ReplyTable = z.infer<typeof table>;
export type ReplyChartSingle = z.infer<typeof singleSeriesChart>;
export type ReplyChartMulti = z.infer<typeof multiSeriesChart>;
export type ReplyChart = ReplyChartSingle | ReplyChartMulti;
export type ReplyActions = z.infer<typeof actions>;
export type ReplyMetrics = z.infer<typeof metrics>;
export type ReplyCompare = z.infer<typeof compare>;
const citation = z.object({
  url: z.string().max(2048), title: z.string().trim().min(1).max(600),
  excerpt: z.string().min(8).max(240), kind: z.enum(["page", "snippet", "provided"]),
});
export type ReplyCitation = z.infer<typeof citation>;

export function replySourceUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch { return; }
}

export function readReplyCitations(value: unknown): ReplyCitation[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 32).flatMap(item => {
    const parsed = citation.safeParse(item);
    const url = parsed.success ? replySourceUrl(parsed.data.url) : undefined;
    return url && parsed.success ? [{ ...parsed.data, url }] : [];
  });
}

export function parseReplyBlock(language: string, text: string) {
  if (text.length > 48_000) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (language === REPLY_TABLE_FENCE) {
      const parsed = table.safeParse(value);
      return parsed.success ? { kind: "table" as const, data: parsed.data } : undefined;
    }
    if (language === REPLY_CHART_FENCE) {
      const parsed = chart.safeParse(value);
      return parsed.success ? { kind: "chart" as const, data: parsed.data } : undefined;
    }
    if (language === REPLY_ACTIONS_FENCE) {
      const parsed = actions.safeParse(value);
      return parsed.success ? { kind: "actions" as const, data: parsed.data } : undefined;
    }
    if (language === REPLY_METRICS_FENCE) {
      const parsed = metrics.safeParse(value);
      return parsed.success ? { kind: "metrics" as const, data: parsed.data } : undefined;
    }
    if (language === REPLY_COMPARE_FENCE) {
      const parsed = compare.safeParse(value);
      return parsed.success ? { kind: "compare" as const, data: parsed.data } : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export const CHAT_REPLY_BASE_INSTRUCTIONS = `## 回复格式
先正文说清结论。常规表格、清单、对比直接用标准 Markdown（大表或需交付文件时落盘）。
结论旁需标来源时用：[来源](<原始URL> "${REPLY_CITATION_TITLE}原文摘录")，摘录取自本轮已读材料、避免换行、15–120 字；普通链接仍用 Markdown。`;

/** 旧名字保留给外部调用方；新代码按场景分别注入 BASE + DOTS/TASK。 */
export const CHAT_REPLY_INSTRUCTIONS = CHAT_REPLY_BASE_INSTRUCTIONS;

export const DOTS_REPLY_UI_INSTRUCTIONS = `## Dots 轻量交互
- 需要用户从 2–4 个具体选项里拍板下一步时，文末附 \`\`\`${REPLY_ACTIONS_FENCE} 围栏（JSON）：{"title":"下一步？","items":[{"label":"选项","prompt":"完整指令","tone":"primary"}]}（2–4 项，tone 可选 primary/default/muted）。
- Dots 不输出整页 HTML 卡片；复杂看板或试算委派普通任务完成。`;

export const TASK_REPLY_UI_INSTRUCTIONS = withOpenBlocks(`## 办公交互卡片（按需选用）
- 报价、预算、毛利、工期/人天排期、权重打分等需要调参联动的试算 → 主动用 \`\`\`openblocks 围栏。
- 审校缺口复核清单、多指标看板或带一键操作按钮（\`window.mybuddy.sendPrompt("...")\`）的汇报 → 主动用单文件 HTML 卡片（genui-visual）；配色必须使用宿主变量 \`var(--mb-bg)\` / \`var(--mb-surface)\` / \`var(--mb-elevated)\` / \`var(--mb-fg)\` / \`var(--mb-fg-secondary)\` / \`var(--mb-border)\` / \`var(--mb-accent)\` / \`var(--mb-accent-fg)\` / \`var(--mb-good)\` / \`var(--mb-warn)\` / \`var(--mb-bad)\`，禁止写死 \`#fff\` / \`#ffffff\` / \`#000\` / \`white\` / \`black\`。
- 简单问答、常规表格/清单、纯文案起草 → 直接用标准 Markdown。`, "minimal");
