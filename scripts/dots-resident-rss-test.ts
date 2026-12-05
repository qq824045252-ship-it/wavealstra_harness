/**
 * 阶段 0 · Part A：Dots 常驻能力解绑 / RSS 标题与摘要。
 *
 * 覆盖：
 * - 用户没说出 rss / dream 字眼也能查（死正则已移除），模型判断即可调用；
 * - 用户明确「先别查邮件」时仍被拦住（denial 是保留的唯一语义否决）；
 * - 后台自动输入（cron / goal-continuation）不能递归触发常驻查询；
 * - dream 的 explore 直接信任模型的 input.view，不再二次正则否决；
 * - RSS 标题：CDATA 正常取、缺 <title> 时用摘要首行兜底（120 字）；
 * - 推送正文带标题 + 摘要，和 Dream 同口径。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOTS_TASK_ID } from "../src/shared/dots";
import { withDurableExecution } from "../src/main/agent/durable/DurableExecutionContext";
import { dotsResidentExtension } from "../src/main/dots/DotsResidentExtension";
import { parseDotsRss } from "../src/main/dots/DotsRss";
import { DotsDiscovery } from "../src/main/dots/DotsDiscovery";
import type { RssSubscription } from "../src/shared/dots-discovery";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1;
  console.log(`  ✓ ${label}`);
};

// ── 常驻工具：用真实扩展工厂拿到注册的工具 ───────────────────────────────────
interface CapturedTool { name: string; execute: (id: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown> }
function residentTool(reads: { rss?: number; mail?: number; explore?: number; dream?: number }) {
  let tool: CapturedTool | undefined;
  const services = {
    google: { read: async () => { reads.mail = (reads.mail ?? 0) + 1; return { accounts: [] }; } },
    discovery: {
      readRss: async () => { reads.rss = (reads.rss ?? 0) + 1; return { feeds: [{ name: "早报", items: [{ title: "今日三条" }] }] }; },
      exploreDream: async () => { reads.explore = (reads.explore ?? 0) + 1; return { items: [] }; },
      readDream: () => { reads.dream = (reads.dream ?? 0) + 1; return { items: [] }; },
    },
  };
  dotsResidentExtension(services as never, () => ({}))({
    registerTool: (registered: CapturedTool) => { tool = registered; },
  } as never);
  assert.ok(tool, "dots_resident_read 已注册");
  return tool!;
}

function run(text: string, input: Record<string, unknown>, inputId = "user-message-1") {
  const tool = residentTool(input.__reads as never ?? {});
  const signal = new AbortController().signal;
  return withDurableExecution({
    execution: { taskId: DOTS_TASK_ID, executionId: "exec", assistantMessageId: "assistant" },
    cwd: process.cwd(),
    runId: "run",
    native: {} as never,
    context: { abortSignal: signal } as never,
    foregroundInputs: [{ id: inputId, text, entryId: 1 }],
  }, () => tool.execute("call", input, signal));
}

console.log("== 1) 死正则解绑 ==");
{
  const reads: { rss?: number } = {};
  const result = await run("这两条推送具体讲了什么", { source: "rss", __reads: reads }) as { details?: unknown };
  check("不含 rss 字眼也能查 RSS（询问“这两条推送具体讲了什么”）", reads.rss === 1 && Boolean(result.details));
}
{
  const reads: { explore?: number } = {};
  await run("给我看看最近有什么新鲜事", { source: "dream", view: "explore", __reads: reads });
  check("dream explore 直接信任 input.view，不需要句子里出现“探索/搜索”", reads.explore === 1);
}
{
  const reads: { mail?: number } = {};
  await assert.rejects(run("先别查邮件，等会儿再说", { source: "gmail", __reads: reads }), /先不要查/);
  check("用户明确说先别查 → 仍然拦截", reads.mail === undefined);
}
{
  const reads: { rss?: number } = {};
  await assert.rejects(run("今天有什么新内容", { source: "rss", __reads: reads }, "cron-0123abcd-0123-0123-0123-0123456789ab-input"), /本对话/);
  check("后台自动输入不能递归触发常驻查询", reads.rss === undefined);
}
{
  // 关闭开关时给出柔和提示
  let tool: CapturedTool | undefined;
  dotsResidentExtension({ google: { read: async () => ({}) }, discovery: { readRss: async () => ({}), readDream: () => ({}), exploreDream: async () => ({}) } } as never,
    () => ({ operations: { "resident.rss": false } }))({ registerTool: (registered: CapturedTool) => { tool = registered; } } as never);
  const signal = new AbortController().signal;
  await assert.rejects(withDurableExecution({
    execution: { taskId: DOTS_TASK_ID, executionId: "exec", assistantMessageId: "assistant" }, cwd: process.cwd(), runId: "run",
    native: {} as never, context: { abortSignal: signal } as never,
    foregroundInputs: [{ id: "user-message-1", text: "看看订阅", entryId: 1 }],
  }, () => tool!.execute("call", { source: "rss" }, signal)), /当前未开启/);
  check("关闭时提示「这项常驻能力当前未开启」", true);
}

console.log("== 2) RSS 标题提取 ==");
{
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>早报</title>
    <item><title><![CDATA[  <b>今日要闻</b> 三条  ]]></title><link>https://example.com/a</link>
      <description><![CDATA[<p>第一段摘要</p>]]></description></item>
    <item><link>https://example.com/b</link><description><![CDATA[<p>没有标题的推送：首行就是这里。第二行不该进标题。</p>]]></description></item>
  </channel></rss>`;
  const entries = parseDotsRss(xml, "https://example.com/feed.xml");
  check("CDATA 且带 HTML 的标题被折叠成纯文本", entries[0]?.title === "今日要闻 三条");
  check("缺 <title> 的条目不再被丢弃", entries.length === 2);
  check("缺标题时用描述首行兜底", entries[1]?.title === "没有标题的推送：首行就是这里。第二行不该进标题。");
  check("摘要仍在", Boolean(entries[1]?.summary?.includes("没有标题的推送")));
  const long = parseDotsRss(`<?xml version="1.0"?><rss version="2.0"><channel>
    <item><link>https://example.com/c</link><description>${"很长".repeat(200)}</description></item>
  </channel></rss>`, "https://example.com/feed.xml");
  check("兜底标题截到 120 字以内", (long[0]?.title.length ?? 0) <= 120);
}

console.log("== 3) 推送正文带标题与摘要 ==");
{
  const root = mkdtempSync(join(tmpdir(), "dots-rss-"));
  try {
    const delivered: Array<{ body?: string; items?: Array<{ title: string; summary?: string }> }> = [];
    const feed: RssSubscription = {
      id: "feed-1", name: "早报", url: "https://example.com/feed.xml", enabled: true,
      schedule: { mode: "daily", time: "08:00" },
    } as RssSubscription;
    const entry = (index: number) => ({ id: `id-${index}`, title: `第${index}条推送标题`,
      url: `https://example.com/${index}`, summary: `第${index}条推送的摘要` });
    // 第一次扫描只建立 seen 基线（不推送），第二次多出两条新内容才会真正投递。
    let scans = 0;
    const discovery = new DotsDiscovery(root,
      () => ({ rss: [feed], dream: { enabled: false, tags: [], schedule: { mode: "daily", time: "09:00" } } as never, paused: false }),
      (notice) => delivered.push(notice as never),
      async () => [], async (_tag, items) => items, () => 0,
      async () => ({ entries: (scans += 1) === 1 ? [entry(1), entry(2)] : [entry(1), entry(2), entry(3), entry(4)] }),
      () => Date.parse("2026-12-05T08:05:00+08:00"), () => 0.5);
    await discovery.run("rss", "feed-1", true);
    await discovery.run("rss", "feed-1", true);
    const body = delivered[0]?.body ?? "";
    check("正文包含条目标题", body.includes("第3条推送标题") && body.includes("第4条推送标题"));
    check("正文包含摘要片段", body.includes("第3条推送的摘要"));
    check("正文仍说明发现条数", body.includes("发现 2 条新内容"));
    check("结构里保留 title/summary", delivered[0]?.items?.[0]?.title === "第3条推送标题"
      && delivered[0]?.items?.[0]?.summary === "第3条推送的摘要");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log(`\ndots-resident-rss: ${passed} checks PASS`);
