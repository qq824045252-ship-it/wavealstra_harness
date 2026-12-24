/**
 * 生成式 UI 声明式块回归：schema 解析、HTML 预览高度收敛/缓存、Dots/普通对话提示词分流。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHAT_REPLY_BASE_INSTRUCTIONS,
  DOTS_REPLY_UI_INSTRUCTIONS,
  parseReplyBlock,
  REPLY_ACTIONS_FENCE,
  REPLY_CHART_FENCE,
  REPLY_COMPARE_FENCE,
  REPLY_METRICS_FENCE,
  TASK_REPLY_UI_INSTRUCTIONS,
} from "../src/shared/chat-reply-content";
import {
  applyInlineHtmlResize,
  cachedInlineHtmlSize,
  htmlContentCacheKey,
  htmlHeightCache,
  htmlHeightCacheKey,
  rememberHtmlHeight,
  resolveInlineHtmlHeight,
} from "../src/renderer/src/lib/genuiInlineHeight";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label}`);
  }
}

const json = (value: unknown) => JSON.stringify(value);
const actions = {
  title: "下一步怎么处理？",
  items: [
    { label: "安排报价复核", prompt: "把这次客户报价单派给华东空间普通任务复核", tone: "primary" },
    { label: "先看明细", prompt: "把报价明细和折扣计算差异列出来" },
    { label: "先忽略", prompt: "这次先忽略，不用处理", tone: "muted" },
  ],
};
const metrics = {
  items: [
    { label: "运行中任务", value: "2", status: "ok" },
    { label: "待审批", value: "1", note: "SourceHarness", status: "warn" },
    { label: "今日到期", value: "0", status: "neutral" },
  ],
};
const compare = {
  title: "方案对比",
  items: [
    { name: "方案 A", tag: "稳妥", recommended: true, summary: "风险最低" },
    { name: "方案 B" },
    { name: "方案 C" },
  ],
  rows: [
    { label: "成本", values: ["低", "中", "高"], highlight: true },
    { label: "周期", values: ["2 天", "1 周", "2 周"] },
  ],
};
const oldChart = {
  title: "日调拨量",
  type: "line",
  unit: "件",
  points: [{ label: "周一", value: 8 }, { label: "周二", value: null }, { label: "周三", value: 17 }],
};
const multiChart = {
  title: "日调拨量",
  type: "bar",
  unit: "件",
  labels: ["周一", "周二", "周三"],
  series: [
    { name: "甲", values: [8, null, 17] },
    { name: "乙", values: [3, 5, 9] },
  ],
};

console.log("== 1) parseReplyBlock：新声明式块与旧格式兼容 ==");
{
  const parsedActions = parseReplyBlock(REPLY_ACTIONS_FENCE, json(actions));
  check("actions 合法解析", parsedActions?.kind === "actions" && parsedActions.data.items.length === 3);
  check("actions 允许省略 title", parseReplyBlock(REPLY_ACTIONS_FENCE, json({ items: actions.items }))?.kind === "actions");
  check("actions 少于 2 项回退", parseReplyBlock(REPLY_ACTIONS_FENCE, json({ items: actions.items.slice(0, 1) })) === undefined);
  check("actions 超过 4 项回退", parseReplyBlock(REPLY_ACTIONS_FENCE, json({
    items: [...actions.items, { label: "四", prompt: "p4" }, { label: "五", prompt: "p5" }],
  })) === undefined);
  check("actions label 超长回退", parseReplyBlock(REPLY_ACTIONS_FENCE, json({
    items: [{ label: "字".repeat(41), prompt: "p" }, actions.items[1]],
  })) === undefined);
  check("actions prompt 超长回退", parseReplyBlock(REPLY_ACTIONS_FENCE, json({
    items: [{ label: "a", prompt: "字".repeat(501) }, actions.items[1]],
  })) === undefined);
  check("actions 非法 tone 回退", parseReplyBlock(REPLY_ACTIONS_FENCE, json({
    items: [{ label: "a", prompt: "p", tone: "danger" }, actions.items[1]],
  })) === undefined);
  check("actions 缺字段回退", parseReplyBlock(REPLY_ACTIONS_FENCE, json({ items: [{ label: "a" }] })) === undefined);

  const parsedMetrics = parseReplyBlock(REPLY_METRICS_FENCE, json(metrics));
  check("metrics 合法解析", parsedMetrics?.kind === "metrics" && parsedMetrics.data.items[1].note === "SourceHarness");
  check("metrics 少于 2 项回退", parseReplyBlock(REPLY_METRICS_FENCE, json({ items: metrics.items.slice(0, 1) })) === undefined);
  check("metrics 超过 6 项回退", parseReplyBlock(REPLY_METRICS_FENCE, json({
    items: Array.from({ length: 7 }, (_, i) => ({ label: `项${i}`, value: "1" })),
  })) === undefined);
  check("metrics 非法 status 回退", parseReplyBlock(REPLY_METRICS_FENCE, json({
    items: [{ label: "a", value: "1", status: "blue" }, metrics.items[1]],
  })) === undefined);
  check("metrics note 超长回退", parseReplyBlock(REPLY_METRICS_FENCE, json({
    items: [{ label: "a", value: "1", note: "字".repeat(81) }, metrics.items[1]],
  })) === undefined);

  const parsedCompare = parseReplyBlock(REPLY_COMPARE_FENCE, json(compare));
  check("compare 合法解析", parsedCompare?.kind === "compare" && parsedCompare.data.items.length === 3
    && parsedCompare.data.rows[0].highlight === true);
  check("compare 列数不匹配回退", parseReplyBlock(REPLY_COMPARE_FENCE, json({
    ...compare,
    rows: [{ label: "成本", values: ["低", "高"] }],
  })) === undefined);
  check("compare 超过 3 列回退", parseReplyBlock(REPLY_COMPARE_FENCE, json({
    ...compare,
    items: [...compare.items, { name: "方案 D" }],
  })) === undefined);
  check("compare 少于 2 行回退", parseReplyBlock(REPLY_COMPARE_FENCE, json({
    ...compare,
    rows: compare.rows.slice(0, 1),
  })) === undefined);
  check("compare 缺 values 回退", parseReplyBlock(REPLY_COMPARE_FENCE, json({
    ...compare,
    rows: [{ label: "成本" }],
  })) === undefined);

  const parsedOldChart = parseReplyBlock(REPLY_CHART_FENCE, json(oldChart));
  check("旧单系列 chart 仍按原格式解析", parsedOldChart?.kind === "chart" && "points" in parsedOldChart.data
    && parsedOldChart.data.points.length === 3);
  check("旧 chart 已知值不足 2 个回退", parseReplyBlock(REPLY_CHART_FENCE, json({
    ...oldChart,
    points: [{ label: "周一", value: 1 }, { label: "周二", value: null }],
  })) === undefined);
  const parsedMulti = parseReplyBlock(REPLY_CHART_FENCE, json(multiChart));
  check("多系列 chart 解析", parsedMulti?.kind === "chart" && "series" in parsedMulti.data
    && parsedMulti.data.series.length === 2 && parsedMulti.data.labels.length === 3);
  check("多系列 values 长度不匹配回退", parseReplyBlock(REPLY_CHART_FENCE, json({
    ...multiChart,
    series: [{ name: "甲", values: [1, 2] }, { name: "乙", values: [3, 4, 5] }],
  })) === undefined);
  check("多系列只有 1 条回退", parseReplyBlock(REPLY_CHART_FENCE, json({
    ...multiChart,
    series: [multiChart.series[0]],
  })) === undefined);
  check("多系列超过 4 条回退", parseReplyBlock(REPLY_CHART_FENCE, json({
    ...multiChart,
    series: Array.from({ length: 5 }, (_, i) => ({ name: `系列${i}`, values: [1, 2, 3] })),
  })) === undefined);
  check("多系列全 null 的系列回退", parseReplyBlock(REPLY_CHART_FENCE, json({
    ...multiChart,
    series: [{ name: "甲", values: [null, null, null] }, { name: "乙", values: [1, 2, 3] }],
  })) === undefined);
  check("畸形 JSON 与非目标围栏回退", parseReplyBlock(REPLY_CHART_FENCE, "{") === undefined
    && parseReplyBlock("mybuddy-unknown", json(actions)) === undefined);
}

console.log("== 2) HTML 预览高度收敛与缓存 ==");
{
  check("低于 120 夹到 120", resolveInlineHtmlHeight(60).height === 120 && !resolveInlineHtmlHeight(60).overflow);
  check("120–720 原样取整", resolveInlineHtmlHeight(220.4).height === 221 && !resolveInlineHtmlHeight(220.4).overflow
    && resolveInlineHtmlHeight(720).height === 720 && !resolveInlineHtmlHeight(720).overflow);
  check("超过 720 落定 560 并标记 overflow", resolveInlineHtmlHeight(900).height === 560
    && resolveInlineHtmlHeight(900).overflow && resolveInlineHtmlHeight(721).overflow);
  check("非有限值兜底到最小高度", resolveInlineHtmlHeight(Number.NaN).height === 120);

  const initial = { height: 480, overflow: false, settled: false };
  const first = applyInlineHtmlResize(initial, { height: 240 });
  check("首次被动上报落定高度", first.changed && first.settled && first.height === 240 && !first.overflow);
  const passiveSecond = applyInlineHtmlResize(first, { height: 400, explicit: false });
  check("落定后被动二次上报不改高度", !passiveSecond.changed && passiveSecond.height === 240);
  const explicitUpdate = applyInlineHtmlResize(first, { height: 400, explicit: true });
  check("explicit: true 允许改高", explicitUpdate.changed && explicitUpdate.height === 400);
  const explicitOverflow = applyInlineHtmlResize(explicitUpdate, { height: 900, explicit: true });
  check("explicit: true 也能收敛到 overflow 高度", explicitOverflow.changed
    && explicitOverflow.height === 560 && explicitOverflow.overflow);

  const key = htmlHeightCacheKey("msg-1", "x".repeat(100));
  const contentKey = htmlContentCacheKey("x".repeat(100));
  rememberHtmlHeight(key, { height: 240, overflow: false }, contentKey);
  check("缓存按消息与内容首尾键存取", htmlHeightCache.get(key)?.height === 240
    && htmlHeightCache.get(key)?.overflow === false
    && htmlHeightCacheKey("msg-1", "x".repeat(100)) === key);
  check("内容别名键可在消息 id 变化后命中", htmlHeightCache.get(contentKey)?.height === 240
    && htmlContentCacheKey("x".repeat(100)) === contentKey);
  const passiveWithCache = applyInlineHtmlResize({ height: 240, overflow: false, settled: true }, { height: 500 });
  if (passiveWithCache.changed) rememberHtmlHeight(key, { height: passiveWithCache.height, overflow: passiveWithCache.overflow }, contentKey);
  check("被动上报不会写回缓存", htmlHeightCache.get(key)?.height === 240);
  const explicitWithCache = applyInlineHtmlResize({ height: 240, overflow: false, settled: true }, { height: 500, explicit: true });
  if (explicitWithCache.changed) rememberHtmlHeight(key, { height: explicitWithCache.height, overflow: explicitWithCache.overflow }, contentKey);
  check("explicit 上报更新缓存", htmlHeightCache.get(key)?.height === 500 && htmlHeightCache.get(contentKey)?.height === 500);

  const natural560Key = htmlHeightCacheKey("msg-natural-560", "y".repeat(100));
  rememberHtmlHeight(natural560Key, { height: 560, overflow: false });
  const restoredNatural = cachedInlineHtmlSize(natural560Key);
  check("自然高度 560px 恢复后不误判 overflow", restoredNatural?.height === 560
    && restoredNatural.overflow === false && restoredNatural.settled === true);
  const overflow560Key = htmlHeightCacheKey("msg-overflow-560", "z".repeat(100));
  rememberHtmlHeight(overflow560Key, { height: 560, overflow: true });
  const restoredOverflow = cachedInlineHtmlSize(overflow560Key);
  check("溢出 560px 恢复后保留 overflow", restoredOverflow?.height === 560 && restoredOverflow.overflow === true);
  const aliasFallback = cachedInlineHtmlSize("msg-missing", contentKey);
  check("缓存恢复支持内容别名键回退", aliasFallback?.height === 500 && aliasFallback.overflow === false);

  for (let index = 0; index < 300; index += 1) rememberHtmlHeight(`cap-${index}`, { height: 200 + (index % 100), overflow: false });
  check("缓存条数上限 256", htmlHeightCache.size <= 256);
  htmlHeightCache.clear();
}

console.log("== 3) Dots / 普通对话提示词分流 ==");
{
  const dotsPrompt = DOTS_REPLY_UI_INSTRUCTIONS;
  check("Dots 提示词含 actions / metrics 围栏", dotsPrompt.includes("mybuddy-actions") && dotsPrompt.includes("mybuddy-metrics"));
  check("Dots 明确默认不输出整页 HTML", /默认不输出整页 HTML/.test(dotsPrompt));
  check("Dots 不注入普通对话的 compare 引导", !dotsPrompt.includes("mybuddy-compare"));
  check("基础规范保留 table / chart / 引用", CHAT_REPLY_BASE_INSTRUCTIONS.includes("mybuddy-table")
    && CHAT_REPLY_BASE_INSTRUCTIONS.includes("mybuddy-chart") && CHAT_REPLY_BASE_INSTRUCTIONS.includes("mybuddy-cite: "));
  check("普通对话引导含多系列 chart 与 compare", TASK_REPLY_UI_INSTRUCTIONS.includes("mybuddy-chart")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("mybuddy-compare")
    && /多系列/.test(TASK_REPLY_UI_INSTRUCTIONS)
    && /genui-visual/.test(TASK_REPLY_UI_INSTRUCTIONS));
  check("TASK 主动触发 GenUI 并覆盖办公场景，不再用抑制性措辞",
    TASK_REPLY_UI_INSTRUCTIONS.includes("首轮回复就主动使用 GenUI 呈现")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("不要先甩一长段纯文本")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("文档审校/缺口复核清单")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("多指标看板/状态总览")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("报价/预算/毛利/工期试算")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("多方案对比")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("带下一步操作按钮的汇报卡片")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("window.mybuddy.sendPrompt")
    && !TASK_REPLY_UI_INSTRUCTIONS.includes("仅需要"));
  check("TASK 明确 openblocks 试算与 genui-visual 卡片的主动分工",
    TASK_REPLY_UI_INSTRUCTIONS.includes("参数联动试算")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("主动用 genui-visual 输出单文件 HTML 卡片"));
  check("BASE 与 TASK 都把展示块设为默认，不再用「用户没点名」「简单对比用 Markdown」压制",
    CHAT_REPLY_BASE_INSTRUCTIONS.includes("展示块是默认，纯文本是例外")
    && CHAT_REPLY_BASE_INSTRUCTIONS.includes("不得只丢纯文本罗列或纯 Markdown 列表")
    && !CHAT_REPLY_BASE_INSTRUCTIONS.includes("简单对比用 Markdown")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("不要把“用户没指名要卡片”当作不出展示块的理由")
    && !TASK_REPLY_UI_INSTRUCTIONS.includes("仍用标准 Markdown")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("不要把"));
  check("基础规范保留 table / chart / 引用且展示块为必选默认",
    CHAT_REPLY_BASE_INSTRUCTIONS.includes("mybuddy-table")
    && CHAT_REPLY_BASE_INSTRUCTIONS.includes("必须内嵌下面的展示块")
    && CHAT_REPLY_BASE_INSTRUCTIONS.includes("不得只丢纯文本罗列"));
  check("Dots 引导明确复杂交互委派普通任务", /委派普通任务/.test(DOTS_REPLY_UI_INSTRUCTIONS));
  check("TASK 注入 openblocks 标准规范与分工边界",
    TASK_REPLY_UI_INSTRUCTIONS.includes("[OpenBlocks v1]")
    && /useValue/.test(TASK_REPLY_UI_INSTRUCTIONS)
    && TASK_REPLY_UI_INSTRUCTIONS.includes("mybuddy-actions")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("genui-visual"));
  check("Dots 同样支持 openblocks 交互试算且不混入 compare 引导",
    DOTS_REPLY_UI_INSTRUCTIONS.includes("[OpenBlocks v1]")
    && /useValue/.test(DOTS_REPLY_UI_INSTRUCTIONS)
    && DOTS_REPLY_UI_INSTRUCTIONS.includes("mybuddy-actions"));
  check("Dots 使用 minimal openblocks 规范保持轻量，普通任务保留 standard",
    !DOTS_REPLY_UI_INSTRUCTIONS.includes("Grid min sets the minimum column width")
    && TASK_REPLY_UI_INSTRUCTIONS.includes("Grid min sets the minimum column width"));
  const markerCount = (value: string) => value.split("[OpenBlocks v1]").length - 1;
  check("BASE + TASK / BASE + DOTS 组合后 openblocks 规范只注入一次",
    markerCount(CHAT_REPLY_BASE_INSTRUCTIONS) === 0
    && markerCount(`${CHAT_REPLY_BASE_INSTRUCTIONS}\n\n${TASK_REPLY_UI_INSTRUCTIONS}`) === 1
    && markerCount(`${CHAT_REPLY_BASE_INSTRUCTIONS}\n\n${DOTS_REPLY_UI_INSTRUCTIONS}`) === 1);

  const genuiVisualSkill = readFileSync(join(process.cwd(), "builtin-skills", "mybuddy", "genui-visual.md"), "utf8");
  check("GenUI 技能禁止写死白/黑背景与文字色并要求主题变量",
    genuiVisualSkill.includes("禁止")
    && ["#fff", "#ffffff", "#000", "white", "black"].every((token) => genuiVisualSkill.includes(token))
    && ["--mb-bg", "--mb-surface", "--mb-elevated", "--mb-fg", "--mb-fg-secondary", "--mb-border", "--mb-accent", "--mb-accent-fg", "--mb-good", "--mb-warn", "--mb-bad"]
      .every((token) => genuiVisualSkill.includes(token)));
  const agentSource = readFileSync(join(process.cwd(), "src", "main", "agent", "AgentService.ts"), "utf8");
  const dotsSource = readFileSync(join(process.cwd(), "src", "main", "dots", "DotsExtension.ts"), "utf8");
  check("AgentService 注入 BASE + TASK 分流提示词", agentSource.includes("CHAT_REPLY_BASE_INSTRUCTIONS")
    && agentSource.includes("TASK_REPLY_UI_INSTRUCTIONS"));
  check("DotsExtension 注入 BASE + DOTS 分流提示词", dotsSource.includes("CHAT_REPLY_BASE_INSTRUCTIONS")
    && dotsSource.includes("DOTS_REPLY_UI_INSTRUCTIONS"));
}

console.log(`\nchat-reply-content: ${passed}/${passed + failed} checks PASS`);
if (failed > 0) process.exit(1);
