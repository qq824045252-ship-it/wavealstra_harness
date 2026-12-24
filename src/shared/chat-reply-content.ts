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

export const CHAT_REPLY_BASE_INSTRUCTIONS = `## 对话回复展示
先正文说清结论，再在对应段落内嵌展示块。长回复用有意义的小节标题，操作用编号列表，检查项用复选框。限制可用 > [!WARNING]，补充用 > [!NOTE]。确实有流程或状态变化时可用小型 mermaid（flowchart / sequenceDiagram / stateDiagram）。
【硬性规则 · 展示块是默认，纯文本是例外】只要回复内容具备下列任一形态，即默认必须出展示块，不需要用户点名、不靠“用户没要求”作为理由：2 项及以上并列比较 → 表格或对比；逐项核对/清单/步骤进度 → 表格、metrics 或 genui-visual 卡片；多指标/状态/计数 → metrics；数据与趋势 → chart；报价/预算/试算/参数推演 → openblocks；需要用户拍板或选下一步 → actions。必须内嵌下面的展示块，不得只丢纯文本罗列或纯 Markdown 列表。只有单一结论、纯解释、寒暄或纯文案起草才用纯文本。只用真实数据；大表或需文件时落盘。
- 多行比较需排序时用 \`\`\`${REPLY_TABLE_FENCE} 围栏（JSON，如 {"title":"月度费用明细","columns":[{"label":"部门","type":"text"},{"label":"预算","type":"number","unit":"元"}],"rows":[["销售部",128000],["产品部",96000]]}）。最多 8 列、40 行；数字用 JSON 数值，单位单列定义，缺失用 null。
- 比较差异用 bar，等间隔趋势用 line，用 \`\`\`${REPLY_CHART_FENCE} 围栏（JSON，如 {"title":"月度支出","type":"line","unit":"元","points":[{"label":"1月","value":148000},{"label":"2月","value":157000}]}）。至少 2 个已知值，最多 60 点；明确缺失用 null。
- 结论旁标引用：[来源](<原始URL> "${REPLY_CITATION_TITLE}来源中的一小段连续原文")。URL 与摘录须来自本轮已读取材料，摘录用原话、避免换行、推荐 15–120 字，仅在确实支撑结论时标注；普通链接仍用 Markdown。`;

/** 旧名字保留给外部调用方；新代码按场景分别注入 BASE + DOTS/TASK。 */
export const CHAT_REPLY_INSTRUCTIONS = CHAT_REPLY_BASE_INSTRUCTIONS;

/**
 * openblocks 交互试算与现有展示块的分工边界。
 * 普通对话与 Dots 都允许轻量交互试算，但 Dots 不注入 mybuddy-compare（保持原有分流）。
 */
const OPENBLOCKS_TASK_DIVISION = `## GenUI 主动选择与展示块分工
- 参数联动试算、滑块/开关/筛选推演（报价、预算、毛利、工期/人天排期、权重打分、方案勾选）→ 主动用 \`\`\`openblocks 围栏（内置 Slider/Switch/Tabs/Input/Metric/Chart/Table，支持 useState 与跨块 useValue）。
- 文档审校/缺口复核清单（标书、合同、需求分级问题清单）、多指标看板/状态总览、可视化汇报卡、带一键触发下一步（\`window.mybuddy.sendPrompt\`）的操作面板 → 主动用 genui-visual 输出单文件 HTML 卡片。
- 需要点击按钮直接向 MyBuddy 回发指令执行下一步 → 仍用 \`\`\`${REPLY_ACTIONS_FENCE}（openblocks 沙箱不触发外部动作）。
- 普通数据表/对比/汇总/待办清单 → 同样优先用展示块（${REPLY_TABLE_FENCE} / ${REPLY_METRICS_FENCE} / ${REPLY_COMPARE_FENCE}），不要退回纯文字罗列；完整独立 HTML 页面或可下载报告 → 用 genui-visual；仅简单问答、短解释、纯文案起草可用普通 Markdown。`;

const OPENBLOCKS_DOTS_DIVISION = `## openblocks 交互试算与现有展示块的分工
- 需要调参试算、实时联动（报价、预算、毛利、人天排期、权重打分、方案勾选）→ 用 \`\`\`openblocks 围栏（内置 Slider/Switch/Tabs/Input/Metric/Chart/Table，支持 useState 与跨块 useValue）。
- 需要点击按钮直接向 MyBuddy 回发指令执行下一步 → 仍用 \`\`\`${REPLY_ACTIONS_FENCE}（openblocks 沙箱不触发外部动作）。
- 普通数据表/汇总/待办清单 → 同样优先用 ${REPLY_TABLE_FENCE} / ${REPLY_METRICS_FENCE} 等展示块，不要退回纯文字罗列；完整独立 HTML 页面、可下载报告或复杂界面原型 → 仍用 genui-visual 或委派普通任务。`;

export const DOTS_REPLY_UI_INSTRUCTIONS = withOpenBlocks(`## Dots 回复里的轻量块
- 需要用户从 2–4 个具体方案里拍板或确认下一步时，在回复末尾附 \`\`\`${REPLY_ACTIONS_FENCE} 围栏（JSON），如 {"title":"下一步怎么处理？","items":[{"label":"安排报价复核","prompt":"把这次客户报价单派给华东空间普通任务复核","tone":"primary"},{"label":"先看明细","prompt":"把报价明细和折扣计算差异列出来"},{"label":"先搁置","prompt":"这次先搁置，不用处理","tone":"muted"}]}。items 2–4 项，label ≤40 字，prompt ≤500 字完整指令，tone 可选 primary/default/muted。
- 汇总 2–6 项关键计数、任务状态或查询读数时用 \`\`\`${REPLY_METRICS_FENCE} 围栏，如 {"items":[{"label":"待审批","value":"2","status":"warn"},{"label":"今日到期待办","value":"3","note":"含续约","status":"ok"},{"label":"待回复邮件","value":"5","status":"neutral"}]}。value ≤48 字，note ≤80 字，status 可选 ok/warn/bad/neutral。问各空间状态、待审批、日程待办汇总时优先用此围栏列出关键计数；需要拍板下一步再附 mybuddy-actions。
- Dots 时间线默认不输出整页 HTML 交互卡片；需要复杂交互界面或原型时，建议委派普通任务用 genui-visual 输出单文件 HTML。

${OPENBLOCKS_DOTS_DIVISION}`, "minimal");

export const TASK_REPLY_UI_INSTRUCTIONS = withOpenBlocks(`## 普通对话的进阶展示块
- 多系列数据对比（2–4 条曲线或分组柱状）用 \`\`\`${REPLY_CHART_FENCE} 围栏，内放 JSON，如 {"title":"月度预算执行","type":"line","unit":"元","labels":["1月","2月"],"series":[{"name":"市场部","values":[148000,57000]},{"name":"研发部","values":[96000,null]}]}。labels 与每个 series 的 values 等长，2–60 点，series 2–4 条，缺失用 null。
- 2–3 个方案、供应商报价或参数选型的并排对比用 \`\`\`${REPLY_COMPARE_FENCE} 围栏，内放 JSON，如 {"title":"供应商报价对比","items":[{"name":"方案 A","tag":"推荐","recommended":true,"summary":"总价最低且交付稳定"},{"name":"方案 B"}],"rows":[{"label":"报价","values":["12 万元","14 万元"],"highlight":true}]}。items 2–3 列，rows 2–12 行，每行 values 数与 items 一致；关键差异行可标 highlight。
- 遇到文档审校/缺口复核清单、多指标看板/状态总览、报价/预算/毛利/工期试算、多方案对比、带下一步操作按钮的汇报卡片等办公场景时，首轮回复就主动使用 GenUI 呈现（openblocks 或 genui-visual），不要先甩一长段纯文本等用户追问再补。
- 只要回复内容里出现「≥2 项并列比较 / 逐项核对清单 / 多指标状态汇总 / 步骤或进度 / 需要用户拍板或选下一步」，默认直接出展示块，不需要用户点名要卡片：多行比较与需排序 → \`\`\`${REPLY_TABLE_FENCE}，2–3 个方案并排 → \`\`\`${REPLY_COMPARE_FENCE}，计数或读数 → \`\`\`${REPLY_METRICS_FENCE}，趋势与差异 → \`\`\`${REPLY_CHART_FENCE}，拍板下一步 → \`\`\`${REPLY_ACTIONS_FENCE}，参数联动试算 → openblocks，审校清单/看板/汇报卡 → genui-visual。能用展示块却只写纯 Markdown 列表或段落，视为未完成格式要求。
- 与小节上方“简单问答用普通 Markdown”类语气冲突时，以本段为准；不要把“用户没指名要卡片”当作不出展示块的理由。

${OPENBLOCKS_TASK_DIVISION}`, "standard");
