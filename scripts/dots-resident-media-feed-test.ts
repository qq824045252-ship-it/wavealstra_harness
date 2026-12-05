/**
 * #7 视频/播客追更：Atom 解析、Show Notes 提炼、关键时间戳、无 Show Notes 回退。
 */
import { MediaFeedResident, parseFeedXml, threeLines, keyTimestamps } from "../src/main/dots/residents/MediaFeedResident";
import { normalizeDotsMediaFeed } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const atom = `<?xml version="1.0"?><feed><title>某播客</title>
<entry><title>第 42 期：为什么慢</title><link href="https://example.com/42"/>
<published>2026-12-04T08:00:00Z</published>
<summary><![CDATA[<p>00:00 开场</p><p>12:30 性能基线</p><p>48:10 结论</p>]]></summary></entry>
<entry><title>第 41 期</title><link href="https://example.com/41"/><summary>没有时间戳的一期。</summary></entry>
</feed>`;

const feed = parseFeedXml(atom);
check("解析 Atom 频道标题", feed.title === "某播客");
check("解析条目与链接", feed.items.length === 2 && feed.items[0]!.url === "https://example.com/42");
check("CDATA 摘要被还原为纯文本", (feed.items[0]!.summary ?? "").includes("12:30 性能基线"));
check("发布时间解析为时间戳", Boolean(feed.items[0]!.publishedAt));

check("提取关键时间戳", keyTimestamps(feed.items[0]!.summary ?? "").join("|") === "00:00|12:30|48:10");
check("三句话裁剪", threeLines("第一句。第二句。第三句。第四句。") === "第一句。 第二句。 第三句。");

const settings = normalizeDotsMediaFeed({ enabled: true,
  channels: [{ id: "c1", name: "某播客", url: "https://example.com/feed.xml", summarize: true }] });
const resident = () => new MediaFeedResident({ settings: () => settings, fetchFeed: async () => feed });

const selfTest = await resident().selfTest({ targetId: "c1" });
check("自检拿到最新一条并提取要点", selfTest.status === "pass" && Boolean(selfTest.samples?.[0]?.subtitle?.includes("00:00")));

const notices: Array<{ key: string; title: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("新条目录入后只推一次", notices.length === 1);
check("推送带要点与时间戳", notices[0]!.body.includes("00:00") && notices[0]!.body.includes("性能基线"));

const noNotes = new MediaFeedResident({ settings: () => normalizeDotsMediaFeed({ enabled: true,
  channels: [{ id: "c2", name: "空频道", url: "https://example.com/empty.xml", summarize: true }] }),
  fetchFeed: async () => ({ title: "空频道", items: [{ title: "第 1 期" }] }) });
const bare = await noNotes.selfTest({ targetId: "c2" });
check("没有 Show Notes 时仍可读并标注", bare.checks.some(item => item.name === "要点提取" && !item.ok));

const broken = new MediaFeedResident({ settings: () => settings,
  fetchFeed: async () => { throw new Error("频道返回 HTTP 403。"); } });
check("频道不可读时 fail 且给建议", (await broken.selfTest({ targetId: "c1" })).status === "fail");

console.log(`\ndots-resident-media-feed: ${passed} checks PASS`);
