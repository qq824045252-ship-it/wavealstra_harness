/**
 * Dots 常驻卡片负载：标记往返、摘除正文、畸形负载回退。
 *
 * 卡片是随消息正文落库的隐藏标记，渲染层必须保证：好看出卡片、坏退回 Markdown、
 * 任何情况下都不把裸 JSON 露给用户。
 */
import { extractDotsCardFromMarkdown, encodeDotsCardMarker, hasDotsCardMarker, normalizeDotsResidentCard,
  stripDotsCardMarker, type DotsResidentCard } from "../src/shared/dots-resident-card";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const weather: DotsResidentCard = {
  kind: "weather", city: "杭州", condition: "rain", conditionLabel: "阵雨", tempC: 21.4, feelsLikeC: 20.2,
  humidityPct: 78, windKmh: 12, updatedAt: "更新于 08:30",
  hourlyTempsC: [20, 21, 22, 23], hourlyLabels: ["现在", "+6h"],
  alerts: [{ kind: "rain_prob", label: "未来 24 小时降雨概率最高 85%", thresholdLabel: "阈值 ≥ 70%" }],
};

const body = "**Dots · 天气 · 杭州**\n\n· 未来 24 小时降雨概率最高 85%。";
const message = body + encodeDotsCardMarker(weather);
check("标记带在正文末尾", splitMarkerEndsWithSuffix(message));
check("带标记的消息可被识别", hasDotsCardMarker(message));
check("历史消息（无标记）原样返回", (() => {
  const plain = extractDotsCardFromMarkdown("**Dots · 天气 · 杭州**\n\n今天有雨。");
  return plain.card === null && plain.cleanMarkdown === "**Dots · 天气 · 杭州**\n\n今天有雨。";
})());

const parsed = extractDotsCardFromMarkdown(message);
check("往返后拿到完整卡片", Boolean(parsed.card) && parsed.card!.kind === "weather"
  && parsed.card!.city === "杭州" && (parsed.card as Extract<DotsResidentCard, { kind: "weather" }>).alerts.length === 1);
check("正文里不再残留标记", !parsed.cleanMarkdown.includes("dots-card") && parsed.cleanMarkdown === body);
check("落盘正文可以用同一套逻辑摘干净", stripDotsCardMarker(message) === body);

// JSON 里出现 `-->` 时必须转义，否则注释会提前闭合。
const arrow: DotsResidentCard = { kind: "github", repo: "a-->b/c", intro: "1 个新版本", items: [] };
const arrowMessage = "**Dots · GitHub · a-->b/c**" + encodeDotsCardMarker(arrow);
const arrowParsed = extractDotsCardFromMarkdown(arrowMessage);
check("负载内的 --> 不会提前闭合标记", arrowParsed.card?.kind === "github"
  && (arrowParsed.card as Extract<DotsResidentCard, { kind: "github" }>).repo === "a-->b/c"
  && arrowParsed.cleanMarkdown === "**Dots · GitHub · a-->b/c**");

const garbage = "正文" + "\n\n<!--dots-card:{not json}-->";
const garbageParsed = extractDotsCardFromMarkdown(garbage);
check("坏 JSON 不渲染卡片", garbageParsed.card === null);
check("坏 JSON 也不把原始负载留在正文", garbageParsed.cleanMarkdown === "正文" && !garbageParsed.cleanMarkdown.includes("dots-card"));

const unknown = "正文" + "\n\n<!--dots-card:{\"kind\":\"mail\"}-->";
check("不在 7 项之列的 kind 直接回退", extractDotsCardFromMarkdown(unknown).card === null);

const streaming = "正文" + "\n\n<!--dots-card:{\"kind\":\"weather\",\"city\":\"杭";
const streamingParsed = extractDotsCardFromMarkdown(streaming);
check("流式输出中断时摘掉半截标记", streamingParsed.card === null && streamingParsed.cleanMarkdown === "正文");

check("缺字段的卡片按默认值收敛", (() => {
  const card = normalizeDotsResidentCard({ kind: "focus_stats", dayLabel: "2026-05-01", categories: [{ label: "编码", minutes: 90 }] });
  return card?.kind === "focus_stats" && card.totalMinutes === 0 && card.topApps.length === 0 && card.categories.length === 1;
})());
check("坏条目被剔除，好条目保留", (() => {
  const card = normalizeDotsResidentCard({ kind: "github", repo: "o/r", items: [
    { title: "", status: "bad" }, { title: "CI 失败", kind: "ci", status: "bad" }, { title: "v1.2.0", kind: "release", status: "ok" }] });
  return card?.kind === "github" && card.items.length === 2 && card.items[0]!.kind === "pr"
    && card.items[0]!.status === "bad" && card.items[1]!.kind === "release";
})());
check("不认识的 kind 值不算卡片", normalizeDotsResidentCard({ kind: "calendar" }) === null);
check("待办卡与任务派发卡可通过归一化", (() => {
  const todo = normalizeDotsResidentCard({ kind: "todo", sourceKind: "digest", title: "RSS 更新", body: "两条新内容" });
  const dispatch = normalizeDotsResidentCard({ kind: "task_dispatch", workspace: "空间", title: "任务", tracked: true });
  return todo?.kind === "todo" && todo.sourceLabel === "待办" && todo.sourceKind === "digest" && todo.body === "两条新内容"
    && dispatch?.kind === "task_dispatch" && dispatch.tracked === true && dispatch.workspace === "空间" && dispatch.title === "任务";
})());

console.log(`\ndots-resident-card: ${passed} checks PASS`);

function splitMarkerEndsWithSuffix(text: string): boolean {
  return text.endsWith("-->") && text.startsWith(body);
}
