import { z } from "zod";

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
最终回复先用正文说清结论，然后在相应段落插入所需内容。长回复用有意义的小节标题，操作用编号列表，检查用复选框列表。具体限制可用 > [!WARNING]，补充说明可用 > [!NOTE]。确实有流程、交互顺序或状态变化时可用小型 mermaid 围栏，支持 flowchart、sequenceDiagram 和 stateDiagram。只使用真实数据。简单对比用 Markdown，大表或用户需要文件时走文件产物。适合下列格式的表和图直接内嵌在聊天正文。
- 多行比较确实需要排序时，单独用 \`\`\`${REPLY_TABLE_FENCE} 围栏，内放 JSON，如 {"title":"调拨明细","columns":[{"label":"货架","type":"text"},{"label":"数量","type":"number","unit":"件"}],"rows":[["甲",148],["乙",57]]}。表最多 8 列、40 行，数字用 JSON 数值，单位单列定义，缺失用 null。
- 比较差异用 bar，观察等间隔趋势用 line。单独用 \`\`\`${REPLY_CHART_FENCE} 围栏，内放 JSON，如 {"title":"日调拨量","type":"line","unit":"件","points":[{"label":"周一","value":148},{"label":"周二","value":57}]}。至少两个已知值，最多 60 个点。明确缺失用 null，保留折线缺口。
- 在具体结论旁标引用，格式为 [来源](<原始URL> "${REPLY_CITATION_TITLE}来源中的一小段连续原文")。URL 和摘录须来自同一条本轮已读取的材料（网页正文、已核验引文、搜索摘要或用户明确提供的带链接摘录）。摘录用来源的原话，避免换行，推荐 15–120 字。仅当摘录确实支撑该结论才标注。普通链接仍使用普通 Markdown。`;

/** 旧名字保留给外部调用方；新代码按场景分别注入 BASE + DOTS/TASK。 */
export const CHAT_REPLY_INSTRUCTIONS = CHAT_REPLY_BASE_INSTRUCTIONS;

export const DOTS_REPLY_UI_INSTRUCTIONS = `## Dots 回复里的轻量块
- 需要用户从 2–4 个具体方案里拍板或确认下一步时，在回复末尾附一个 \`\`\`${REPLY_ACTIONS_FENCE} 围栏，内放 JSON，如 {"title":"下一步怎么处理？","items":[{"label":"派给普通任务修 CI","prompt":"把这次 CI 失败派给 wavealstra_harness 空间的普通任务修复","tone":"primary"},{"label":"先看报错日志","prompt":"把失败的测试日志核心报错贴出来"},{"label":"先忽略","prompt":"这次先忽略，不用处理","tone":"muted"}]}。items 2–4 项；label 不超过 40 字，prompt 是不超过 500 字的完整指令；tone 可选 primary/default/muted。
- 汇总 2–6 项关键计数、任务状态或查询读数时，可用 \`\`\`${REPLY_METRICS_FENCE} 围栏，内放 JSON，如 {"items":[{"label":"运行中任务","value":"2","status":"ok"},{"label":"待审批","value":"1","note":"SourceHarness","status":"warn"},{"label":"今日到期","value":"0","status":"neutral"}]}。value 不超过 48 字，note 可选且不超过 80 字，status 可选 ok/warn/bad/neutral。当用户询问「各空间状态 / 当前有哪些任务在跑」这类汇总问题时，优先用这个围栏列出关键计数（进行中 / 待回复 / 已完成），需要用户拍板下一步操作时再附 mybuddy-actions。
- Dots 时间线默认不输出整页 HTML 交互卡片。确实需要复杂交互界面或原型时，建议委派普通任务，由普通任务用 genui-visual 输出单文件 HTML。`;

export const TASK_REPLY_UI_INSTRUCTIONS = `## 普通对话的进阶展示块
- 多系列数据对比（2–4 条曲线或分组柱状）用多系列 \`\`\`${REPLY_CHART_FENCE} 围栏，内放 JSON，如 {"title":"日调拨量","type":"line","unit":"件","labels":["周一","周二"],"series":[{"name":"甲","values":[148,57]},{"name":"乙","values":[96,null]}]}。labels 与每个 series 的 values 等长，2–60 个点，series 2–4 条，缺失用 null。
- 2–3 个技术方案、架构或参数选型的并排对比用 \`\`\`${REPLY_COMPARE_FENCE} 围栏，内放 JSON，如 {"title":"方案对比","items":[{"name":"方案 A","tag":"稳妥","recommended":true,"summary":"一句摘要"},{"name":"方案 B"}],"rows":[{"label":"成本","values":["低","高"],"highlight":true}]}。items 2–3 列，rows 2–12 行，每行 values 数量与 items 一致；关键差异行可标 highlight。
- 仅在确实需要自定义交互、计算器或界面原型时，才用 genui-visual 输出单文件 HTML 卡片。`;
