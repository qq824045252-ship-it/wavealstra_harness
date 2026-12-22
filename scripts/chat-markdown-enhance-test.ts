/** Chat Markdown 渲染增强：纯函数回归。 */
import { detectInlineColor, detectStatusBadge } from "../src/renderer/src/components/chat/ChatMarkdown";
import {
  parseCsvRows,
  parseNumericCell,
  tableToReplyChart,
} from "../src/renderer/src/components/chat/ChatMarkdownTable";
import {
  classifyDiffLine,
  classifyLogLine,
  jsonTreeAvailable,
} from "../src/renderer/src/components/chat/ChatMarkdownCodeExtras";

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

console.log("== 1) parseNumericCell ==");
{
  check("货币与千分位", parseNumericCell("¥1,280.5")?.value === 1280.5 && parseNumericCell("¥1,280.5")?.unit === undefined);
  check("百分比单位", parseNumericCell("42.3%")?.value === 42.3 && parseNumericCell("42.3%")?.unit === "%");
  check("毫秒单位", parseNumericCell("150ms")?.value === 150 && parseNumericCell("150ms")?.unit === "ms");
  check("负数", parseNumericCell("-12")?.value === -12);
  check("破折号与空值返回 null", parseNumericCell("—") === null && parseNumericCell("") === null && parseNumericCell("N/A") === null);
  check("混合文本不误判", parseNumericCell("约 12 件") === null && parseNumericCell("12abc") === null && parseNumericCell("hello") === null);
  check("中文单位", parseNumericCell("3 件")?.value === 3 && parseNumericCell("3 件")?.unit === "件");
}

console.log("== 2) tableToReplyChart ==");
{
  const single = tableToReplyChart(
    ["项目", "耗时 (ms)"],
    [["构建", "120ms"], ["测试", "80ms"], ["部署", "—"]],
    "阶段耗时",
  );
  check("单系列转换", single !== undefined && !("series" in single) && single.points.length === 3
    && single.points[0]?.value === 120 && single.points[2]?.value === null && single.unit === "ms");
  const multi = tableToReplyChart(
    ["日期", "甲", "乙"],
    [["周一", "12", "8"], ["周二", "18", ""], ["周三", "20", "21"]],
    "调用量",
  );
  check("多系列转换与 null 缺口", multi !== undefined && "series" in multi && multi.series.length === 2
    && multi.series[0].values[1] === 18 && multi.series[1].values[1] === null);
  check("首列必须是文本标签", tableToReplyChart(["甲", "乙"], [["1", "2"], ["3", "4"]]) === undefined);
  check("行数不足不转换", tableToReplyChart(["项目", "值"], [["甲", "1"]]) === undefined);
  check("无数值列不转换", tableToReplyChart(["项目", "说明"], [["甲", "很慢"], ["乙", "很快"]]) === undefined);
  check("数值列超过 4 个不转换", tableToReplyChart(
    ["标签", "a", "b", "c", "d", "e"],
    [["x", "1", "2", "3", "4", "5"], ["y", "2", "3", "4", "5", "6"]],
  ) === undefined);
  check("行数超过 30 不转换", tableToReplyChart(
    ["标签", "值"],
    Array.from({ length: 31 }, (_, index) => [`r${index}`, String(index)]),
  ) === undefined);
}

console.log("== 3) parseCsvRows ==");
{
  const rows = parseCsvRows('name,note\n"甲, 一","第一行\n第二行"\n"乙","他说""好"""\n\n');
  check("带引号逗号与引号内换行", rows.length === 3 && rows[1]?.[0] === "甲, 一" && rows[1]?.[1] === "第一行\n第二行");
  check("转义双引号", rows[2]?.[1] === '他说"好"');
  check("忽略空行", parseCsvRows("a,b\n\n1,2\n").length === 2);
  check("TSV 分隔符", parseCsvRows("a\tb\n1\t2", "\t")[1]?.[1] === "2");
}

console.log("== 4) diff / log 分类 ==");
{
  check("diff 行类型", classifyDiffLine("+++ b/a.ts") === "meta"
    && classifyDiffLine("@@ -1,2 +1,2 @@") === "hunk"
    && classifyDiffLine("+added") === "add"
    && classifyDiffLine("-removed") === "delete"
    && classifyDiffLine(" unchanged") === "context");
  check("日志错误/警告/命令行", classifyLogLine("TypeError: boom") === "error"
    && classifyLogLine("warning: deprecated") === "warn"
    && classifyLogLine("$ npm test") === "command"
    && classifyLogLine("all good") === "context");
}

console.log("== 5) 行内色点 / 状态微标 / JSON 树门槛 ==");
{
  check("hex 颜色", detectInlineColor("#fff") === "#fff" && detectInlineColor("#1f242b") === "#1f242b");
  check("rgb 颜色与非法值", detectInlineColor("rgb(31, 36, 43)") === "rgb(31, 36, 43)"
    && detectInlineColor("rgb(300, 0, 0)") === null && detectInlineColor("#12345") === null);
  check("状态徽标", detectStatusBadge("[PASS]") === "pass" && detectStatusBadge("[FAIL]") === "fail"
    && detectStatusBadge("[warn]") === "warn" && detectStatusBadge("[TODO]") === "todo"
    && detectStatusBadge("[DONE]") === null);
  const bigJson = JSON.stringify({ items: Array.from({ length: 12 }, (_, index) => ({ index, ok: true })) }, null, 2);
  check("JSON 树仅在 >20 行合法 JSON 且非流式时启用", jsonTreeAvailable(bigJson, "json", false)
    && !jsonTreeAvailable(bigJson, "json", true)
    && !jsonTreeAvailable("{\"a\":1}", "json", false)
    && !jsonTreeAvailable("{bad", "json", false));
}

console.log(`\nchat-markdown-enhance: ${passed}/${passed + failed} checks PASS`);
if (failed > 0) process.exit(1);
