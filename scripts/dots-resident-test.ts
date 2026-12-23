/**
 * 阶段 0 · Part A：Dots 常驻能力解绑 / RSS 标题与摘要。
 *
 * 覆盖：
 * - 用户没说出 rss / dream 字眼也能查（死正则已移除），模型判断即可调用；
 * - 用户明确「先别查邮件」时仍被拦住（denial 是保留的唯一语义否决）；
 * - 后台自动输入（cron）不能递归触发常驻查询；
 * - dream 的 explore 直接信任模型的 input.view，不再二次正则否决；
 * - RSS 标题：CDATA 正常取、缺 <title> 时用摘要首行兜底（120 字）；
 * - 推送正文带标题 + 摘要，和 Dream 同口径。
 */
import assert from "node:assert/strict";
import { extractDotsCardFromMarkdown } from "../src/shared/dots-resident-card";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DotsResidentRegistry } from "../src/main/dots/DotsResidentRegistry";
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
interface CapturedTool {
  name: string;
  description?: string;
  execute: (id: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}
/** 带固定卡片的 RSS 回执：与真实 DotsDiscovery.readRss 同形状。 */
const rssCard = { kind: "rss" as const, totalNew: 1,
  entries: [{ title: "今日三条", source: "早报", url: "https://news.example.test/a", publishedLabel: "12月5日 08:30" }] };
function residentTool(reads: { rss?: number; mail?: number; explore?: number; dream?: number }) {
  let tool: CapturedTool | undefined;
  const services = {
    google: { read: async () => { reads.mail = (reads.mail ?? 0) + 1; return { accounts: [] }; } },
    discovery: {
      readRss: async () => { reads.rss = (reads.rss ?? 0) + 1; return { feeds: [{ name: "早报", items: [{ title: "今日三条" }] }], card: rssCard }; },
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

console.log("== 0) 回执卡片透传 ==");
{
  const result = await run("今天有什么新内容", { source: "rss", __reads: {} }) as { content?: Array<{ text?: string }>; details?: unknown };
  const text = result.content?.map(block => block.text ?? "").join("") ?? "";
  check("模型读的回执带隐藏卡片标记", text.includes("<!--dots-card:") && text.includes('"kind":"rss"'));
  check("卡片负载不重复塞进模型读的正文", !text.split("<!--dots-card:")[0]!.includes('"kind":"rss"'));
  check("工具 details 保留卡片给下游", Boolean((result.details as { card?: unknown } | undefined)?.card));
  check("隐藏标记可以被渲染层解析回卡片", Boolean(extractDotsCardFromMarkdown(text).card));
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

console.log("== 1b) 回执是素材，不是成品 ==");
{
  const tool = residentTool({});
  check("工具描述要求先提炼再回答",
    /原始素材/.test(tool.description ?? "") && /不要整段转述/.test(tool.description ?? ""));
  const result = await run("这两条推送具体讲了什么", { source: "rss", __reads: {} }) as {
    content: Array<{ text: string }>; details: unknown;
  };
  const text = result.content[0]!.text;
  check("回执带宿主注：只作素材，附该来源的默认答题重点",
    text.startsWith("（宿主注：RSS 订阅的原始回执，只作素材，不要整段转述。") && text.includes("默认先说哪条值得点开"));
  // 卡片是给渲染层的负载：正文放数据（不带 card），末尾只附隐藏标记。
  const { card: _card, ...payload } = result.details as Record<string, unknown>;
  check("宿主注不吞掉原始数据", text.includes(JSON.stringify(payload)));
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
  const longOverview = "要点".repeat(600);
  const fullSummary = parseDotsRss(`<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>长概览</title><link>https://example.com/d</link><description>${longOverview}</description></item>
  </channel></rss>`, "https://example.com/feed.xml");
  check("订阅摘要不再在 500 字处截断概览", fullSummary[0]?.summary === longOverview);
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

console.log("== 3b) 一条推送的正文预算 ==");
{
  const root = mkdtempSync(join(tmpdir(), "dots-rss-budget-"));
  try {
    const delivered: Array<{ items?: Array<{ summary?: string }> }> = [];
    const feed = {
      id: "feed-2", name: "全文订阅", url: "https://example.com/full.xml", enabled: true,
      schedule: { mode: "daily", time: "08:00" },
    } as RssSubscription;
    // 单条 2 万字（一整期早报的量级）：一条推送里应当按条均分合计预算，而不是整段堆进同一条消息。
    const body = "整期正文".repeat(5_000);
    const entry = (index: number) => ({ id: `full-${index}`, title: `第${index}期`, url: `https://example.com/full/${index}`, summary: body });
    let scans = 0;
    const discovery = new DotsDiscovery(root,
      () => ({ rss: [feed], dream: { enabled: false, tags: [], schedule: { mode: "daily", time: "09:00" } } as never, paused: false }),
      (notice) => delivered.push(notice as never),
      async () => [], async (_tag, items) => items, () => 0,
      async () => ({ entries: (scans += 1) === 1 ? [entry(1)] : [entry(1), entry(2), entry(3), entry(4)] }),
      () => Date.parse("2026-12-05T08:05:00+08:00"), () => 0.5);
    await discovery.run("rss", "feed-2", true);
    await discovery.run("rss", "feed-2", true);
    // 三条新条目 → 最新一条吃一半预算（16k），其余各分 8k。
    const lengths = delivered[0]?.items?.map(item => item.summary?.length) ?? [];
    check("多条推送里最新一条吃半份预算、其余均分", lengths.length === 3
      && lengths[0] === 16_000 && lengths[1] === 8_000 && lengths[2] === 8_000);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log("== 4) 常驻能力自检注册表 ==");
{
  const gmailItem = { subject: "一封真实邮件", from: "someone@example.com", receivedAt: "2026-12-05T08:00:00.000Z" };
  const registry = (overrides: {
    settings?: () => Record<string, unknown> | undefined;
    read?: (input: { source: string }, accounts: readonly string[], now: number, signal?: AbortSignal) => Promise<unknown>;
    readRss?: (subscription: string | undefined, signal: AbortSignal) => Promise<unknown>;
    exploreDream?: (signal: AbortSignal) => Promise<unknown>;
    timeoutMs?: number;
  } = {}) => new DotsResidentRegistry({
    settings: (overrides.settings ?? (() => ({}))) as never,
    google: { read: (overrides.read ?? (async () => ({ accounts: [] }))) as never },
    discovery: {
      readRss: (overrides.readRss ?? (async () => ({ feeds: [] }))) as never,
      readDream: (() => ({ items: [] })) as never,
      exploreDream: (overrides.exploreDream ?? (async () => ({ items: [] }))) as never,
    },
    ...(overrides.timeoutMs ? { timeoutMs: overrides.timeoutMs } : {}),
  });

  const gmailPass = await registry({
    read: async () => ({ accounts: [{ account: "personal", status: "ok", items: [gmailItem] }] }),
  }).test({ capabilityId: "gmail" });
  check("gmail 读回内容 → pass 且带样例", gmailPass.status === "pass" && gmailPass.samples[0]?.title === "一封真实邮件");
  check("回执带耗时与时间戳", gmailPass.latencyMs >= 0 && gmailPass.testedAt > 0);

  const unconnected = await registry({
    read: async () => ({ accounts: [{ account: "personal", status: "unavailable", message: "未连接" }] }),
  }).test({ capabilityId: "gmail" });
  check("gmail 未连接 → fail 且给修复建议", unconnected.status === "fail" && Boolean(unconnected.remediation?.includes("Google")));

  const calendar = await registry({
    read: async () => ({ accounts: [{ account: "personal", status: "ok", items: [{ title: "周会", startsAt: "2026-12-05T10:00:00+08:00" }] }] }),
  }).test({ capabilityId: "calendar" });
  check("calendar 读回日程 → pass", calendar.status === "pass" && calendar.samples[0]?.title === "周会");

  const emptyRss = await registry({ readRss: async () => ({ feeds: [{ name: "早报", items: [] }] }) }).test({ capabilityId: "rss" });
  check("rss 订阅可访问但没有条目 → warn", emptyRss.status === "warn");

  // RSS 自检回执带与对话同构的卡片：设置页内联预览就是用户之后会看到的那张。
  const rssCardReceipt = await registry({ readRss: async () => ({ feeds: [{ name: "早报", items: [
    { title: "今日三条", url: "https://news.example.test/a", publishedAt: "2026-12-05T08:30:00.000Z" }] }] }) })
    .test({ capabilityId: "rss" });
  check("rss 自检回执带固定卡片", rssCardReceipt.status === "pass" && rssCardReceipt.card?.kind === "rss"
    && /^12月5日 \d{2}:\d{2}$/.test(rssCardReceipt.card.entries[0]?.publishedLabel ?? ""));

  const brokenRss = await registry({ readRss: async () => { throw new Error("订阅 XML 无法解析。"); } }).test({ capabilityId: "rss" });
  check("rss 抛错被收敛成 fail（不向渲染层抛裸错）", brokenRss.status === "fail" && brokenRss.summary.includes("测试没有完成"));

  const dreamNoTags = await registry().test({ capabilityId: "dream" });
  check("dream 没有启用标签 → fail + 修复建议", dreamNoTags.status === "fail" && Boolean(dreamNoTags.remediation?.includes("标签")));

  const unknown = await registry().test({ capabilityId: "not-a-capability" });
  check("未知能力 → fail 而不是抛错", unknown.status === "fail");
  check("失败/无卡片的能力不带 card", unknown.card === undefined && brokenRss.card === undefined);

  const slow = registry({ timeoutMs: 40 });
  slow.register({ id: "slow", selfTest: () => new Promise(() => undefined) });
  const timedOut = await slow.test({ capabilityId: "slow" });
  check("超时收敛成 fail 并说明超时", timedOut.status === "fail" && timedOut.summary.includes("超过"));
}

console.log("== 5) 自检只读（dry-run 无副作用） ==");
{
  const root = mkdtempSync(join(tmpdir(), "dots-resident-dry-"));
  try {
    const feed = { id: "feed-dry", name: "早报", url: "https://example.com/dry.xml", enabled: true,
      schedule: { mode: "daily", time: "08:00" } };
    let deliveries = 0;
    const discovery = new DotsDiscovery(root,
      () => ({ rss: [feed] as never, dream: { enabled: false, tags: [], schedule: { mode: "daily", time: "09:00" } } as never, paused: false }),
      () => { deliveries += 1; throw new Error("自检不应投递通知"); },
      async () => [], async (_tag, items) => items, () => 0,
      async () => ({ entries: Array.from({ length: 10 }, (_, index) => ({ id: String(index),
        title: index === 0 ? "真实标题" : `条目 ${index}`, url: `https://example.com/${index}`,
        summary: index === 0 ? "完整摘要段落".repeat(60) : "摘要" })) }),
      () => Date.parse("2026-12-05T08:05:00+08:00"), () => 0.5);
    const registry = new DotsResidentRegistry({ settings: () => ({}), google: { read: async () => ({ accounts: [] }) } as never, discovery });
    const result = await registry.test({ capabilityId: "rss" });
    check("自检拿到真实条目", result.status === "pass" && result.samples[0]?.title === "真实标题");
    const rssCard = result.card?.kind === "rss" ? result.card : undefined;
    check("RSS 读取卡片保留全部条目与完整摘要", rssCard?.entries.length === 10
      && rssCard?.entries[0]?.summary === "完整摘要段落".repeat(60) && rssCard?.entries[9]?.title === "条目 9");
    check("自检不投递通知", deliveries === 0);
    check("自检不写 RSS 游标/状态文件", readdirSync(root).length === 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log("== 6) 统一邮箱：imap 来源改读侧栏邮箱 ==");
{
  const calls: Array<{ kind: "list" | "body"; options?: unknown }> = [];
  let tool: CapturedTool | undefined;
  const mailbox = {
    list: (options?: unknown) => {
      calls.push({ kind: "list", options });
      return [{ id: "m1", accountLabel: "公司邮箱", subject: "Q4 发票请确认", from: "财务部",
        receivedAt: 1_700_000_000_000, snippet: "附件是发票。", unread: true }];
    },
    readBody: async (query: unknown) => {
      calls.push({ kind: "body", options: query });
      return { id: "m1", subject: "Q4 发票请确认", text: "您好，本季度发票见附件。", truncated: false, attachments: ["invoice.pdf"] };
    },
  };
  const base = { google: { read: async () => ({}) },
    discovery: { readRss: async () => ({}), readDream: () => ({}), exploreDream: async () => ({}) } };
  const invoke = (target: CapturedTool | undefined, signal: AbortSignal, text: string, input: Record<string, unknown>) =>
    withDurableExecution({
      execution: { taskId: DOTS_TASK_ID, executionId: "exec", assistantMessageId: "assistant" },
      cwd: process.cwd(), runId: "run", native: {} as never,
      context: { abortSignal: signal } as never,
      foregroundInputs: [{ id: "user-message-1", text, entryId: 1 }],
    }, () => target!.execute("call", input, signal)) as Promise<{ details?: unknown }>;
  dotsResidentExtension({ ...base, mailbox } as never, () => ({}))({
    registerTool: (registered: CapturedTool) => { tool = registered; },
  } as never);
  const signal = new AbortController().signal;
  const listed = await invoke(tool, signal, "最近有什么邮件", { source: "imap" });
  check("默认按 limit=10 列统一邮箱最近邮件", calls.at(-1)?.kind === "list"
    && (calls.at(-1)?.options as { limit?: number } | undefined)?.limit === 10);
  check("列表结果原样回给模型", Array.isArray(listed.details) && (listed.details as unknown[]).length === 1);
  const body = await invoke(tool, signal, "把 Q4 发票那封的正文给我", { source: "imap", mail: "Q4 发票" });
  check("要正文时按 id/关键词追读", calls.at(-1)?.kind === "body"
    && (calls.at(-1)?.options as { id?: string } | undefined)?.id === "Q4 发票");
  check("正文回执带可读正文", Boolean((body.details as { text?: string } | undefined)?.text?.includes("发票")));
  // 邮箱端口没接上时给可读提示，不静默返回空
  let bare: CapturedTool | undefined;
  dotsResidentExtension(base as never, () => ({}))({ registerTool: (registered: CapturedTool) => { bare = registered; } } as never);
  const missing = await invoke(bare, signal, "看看我的邮件", { source: "imap" });
  check("统一邮箱未接入时如实说明", Boolean((missing.details as { message?: string } | undefined)?.message?.includes("尚未接入")));
}

console.log(`\ndots-resident: ${passed} checks PASS`);
