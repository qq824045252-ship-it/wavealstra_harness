import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { discoverySchedule, isDotsDiscoveryScheduleStalled, normalizeDreamSettings, normalizeRssSubscriptions } from "../src/shared/dots-discovery";
import { DotsDiscovery, nextDiscoveryRun } from "../src/main/dots/DotsDiscovery";
import { parseDotsRss } from "../src/main/dots/DotsRss";

const at = (hours: number, minutes = 0) => new Date(2026, 10, 24, hours, minutes).getTime();
const base = "https://news.example.test/feed";
const rssDoc = (entries: string) => `<rss version="2.0"><channel><title>Updates</title>${entries}</channel></rss>`;
const item = (id: string, title: string) => `<item><title>${title}</title><guid>${id}</guid><link>/news/${id}</link>`
  + `<description><![CDATA[<p>摘要-${id}</p>]]></description><pubDate>Fri, 05 Dec 2026 08:30:00 GMT</pubDate></item>`;
assert.deepEqual(parseDotsRss(rssDoc(item("alpha", "Alpha &amp; Beta")), base).map(({ title, url }) => ({ title, url })),
  [{ title: "Alpha & Beta", url: "https://news.example.test/news/alpha" }]);
assert.deepEqual(parseDotsRss(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>new</id><title>Atom item</title><link href="/atom"/></entry></feed>`, base)
  .map(({ title, url }) => ({ title, url })), [{ title: "Atom item", url: "https://news.example.test/atom" }]);
assert.equal(parseDotsRss(rssDoc(item("alpha", "Alpha &amp; Beta")), base)[0]?.summary, "摘要-alpha");
const overview = Array.from({ length: 80 }, (_, index) => `第${index + 1}条概览要点`).join("；");
const overviewFeed = parseDotsRss(rssDoc(`<item><title>早报概览</title><guid>overview</guid><link>/news/overview</link>`
  + `<description><![CDATA[${overview}]]></description></item>`), base);
assert.equal(overviewFeed[0]?.summary, overview, "RSS 解析保留完整概览，不在 120/500 字处截断");
assert.equal(parseDotsRss(rssDoc('<item><title>HTML 摘要</title><link>/news/html</link><guid>html</guid>'
  + '<description><![CDATA[<p>正文 &amp; 说明</p><script>bad()</script>]]></description></item>'), base)[0]?.summary, "正文 & 说明");
assert.equal(parseDotsRss('<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item>'
  + '<title>完整正文</title><link>/news/full</link><guid>full</guid><content:encoded><![CDATA[<p>完整正文内容</p>]]></content:encoded>'
  + '</item></channel></rss>', base)[0]?.summary, "完整正文内容");
// 早报类源的 description 是站点自己截断的导语（结尾就是「…」），整期正文在 content:encoded 里。
const digestIssue = Array.from({ length: 400 }, (_, index) => `第${index + 1}条要闻正文`).join("；");
const teaserAndBody = parseDotsRss('<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item>'
  + '<title>2026-12-23</title><link>/news/day</link><guid>day</guid>'
  + '<description><![CDATA[Kimi 发布 Flash 模型；腾讯混元发布世界模型；Zyph…]]></description>'
  + `<content:encoded><![CDATA[<h1>AI 早报</h1><p>${digestIssue}</p>]]></content:encoded>`
  + '</item></channel></rss>', base)[0];
assert.equal(teaserAndBody?.summary, "AI 早报 " + digestIssue, "description 只是站点截断的导语，摘要取 content:encoded 的整期正文");
// 早报类源：summary 留全文给模型，headlines 抽成一条一条给卡片（卡片塞整期正文读不下去）。
const outlineFeed = parseDotsRss('<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item>'
  + '<title>早报</title><link>/news/s</link><guid>s</guid>'
  + '<content:encoded><![CDATA[<h2>概览</h2><ul>'
  + '<li>Kimi 发布首款 Flash 模型 <a href="/post/kimi">↗</a> <code>#1</code></li>'
  + '<li>Claude 推出保存登录信息功能 <a href="/post/claude">↗</a> <code>#2</code></li>'
  + '<li>OpenAI 为 Dot 推出会议笔记 <a href="/post/openai">↗</a> <code>#3</code></li>'
  + '</ul><h2>要闻</h2><h3><a href="/post/kimi">Kimi 发布首款 Flash 模型</a> <code>#1</code></h3>'
  + '<blockquote>支持 100 万 token 上下文。</blockquote><p>正文段落。</p>]]></content:encoded></item></channel></rss>', base)[0];
assert.deepEqual(outlineFeed?.headlines, [
  { title: "Kimi 发布首款 Flash 模型", url: "https://news.example.test/post/kimi", digest: "支持 100 万 token 上下文。" },
  { title: "Claude 推出保存登录信息功能", url: "https://news.example.test/post/claude" },
  { title: "OpenAI 为 Dot 推出会议笔记", url: "https://news.example.test/post/openai" },
], "清单抽成一条一条：去编号与箭头，带各自原文地址，详情区的引导句跟着条目走");
assert.equal(outlineFeed?.summary?.includes("正文段落"), true, "summary 仍是整段正文，供 dots_resident_read 答题");
assert.equal(parseDotsRss(rssDoc(item("plain", "纯文本源")), base)[0]?.headlines, undefined,
  "结构里没有列表就不编造要闻清单，卡片退回整条推送");
assert.equal(parseDotsRss(rssDoc(item("alpha", "Alpha")), base)[0]?.publishedAt, "2026-12-05T08:30:00.000Z",
  "RSS 的 pubDate 收敛成 ISO，卡片与对话的发布时间都从它派生");
assert.equal(parseDotsRss(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>p</id><title>Atom 时间</title>`
  + `<link href="/atom-time"/><updated>2026-12-04T21:15:00Z</updated></entry></feed>`, base)[0]?.publishedAt, "2026-12-04T21:15:00.000Z",
  "Atom 的 updated 同样收敛成 ISO");
assert.throws(() => parseDotsRss('<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///fixture">]><rss/>', base), /XML 声明/);
assert.deepEqual(parseDotsRss(rssDoc('<item><title>Unsafe</title><link>javascript:alert(1)</link></item>'), base), []);

const overnight = discoverySchedule({ mode: "random", windowStart: "22:00", windowEnd: "02:00" }, "dream");
const overnightSlot = nextDiscoveryRun(overnight, at(1), () => 0.5);
assert.equal(overnightSlot.windowEnd, at(2));
assert(overnightSlot.nextAt > at(1) && overnightSlot.nextAt < at(2));

const root = await mkdtemp(join(tmpdir(), "mybuddy-discovery-"));
const notices: { key: string; title: string; body: string; items?: { title: string; summary?: string }[] }[] = [];
const terms: string[] = [];
const running: DotsDiscovery[] = [];
let clock = at(8);
let feedVersion = 1;
const rss = normalizeRssSubscriptions([
  { id: "daily", name: "日读", url: base, enabled: true, schedule: { mode: "daily", time: "08:30" } },
  { id: "instant", name: "即时", url: base + "/instant", enabled: true, schedule: { mode: "new", minutes: 5 } },
]);
let paused = false;
const dream = normalizeDreamSettings({
  enabled: true, useMemory: true, schedule: discoverySchedule({ mode: "random", windowStart: "09:00", windowEnd: "11:00" }, "dream"),
  tags: [{ id: "woods", name: "徒步", query: "公开徒步路线资讯", enabled: true },
    { id: "electronics", name: "电子", query: "公开电子设计资讯", enabled: true }],
});
const instance = () => {
  const host = new DotsDiscovery(root, () => ({ rss, dream, paused }), notice => notices.push(notice),
    async query => {
      terms.push(query);
      return [{ title: "公开资料", url: "https://article.example.test/new?utm_source=a", snippet: "公开摘要" },
        { title: "不可点击", url: "javascript:alert(1)", snippet: "" }];
    },
    async (_topic, sources) => sources.map(source => ({ ...source, summary: "精选解读" })),
    tag => tag.id === "electronics" ? 2 : 0,
    async (url, validators) => {
      if (validators.etag === String(feedVersion)) return validators;
      const entry = item("old", "既有内容") + (feedVersion > 1 ? item("new", "更新标题") : "");
      return { etag: String(feedVersion), entries: parseDotsRss(rssDoc(entry), url) };
    },
    () => clock,
    () => 0.5,
  );
  running.push(host);
  return host;
};

try {
  let host = instance();
  await host.runCycle();
  assert.equal(host.status().rss.daily.checkedAt, clock);
  assert.equal(host.status().rss.instant.checkedAt, clock);
  assert.equal(host.status().dream.nextAt, at(10));
  assert.equal(notices.length, 0);
  assert.equal(terms.length, 0);
  // 模型看到的回执是 JSON 文本，按序列化后的形状断言。
  const receipt = JSON.parse(JSON.stringify(await host.readRss(undefined, new AbortController().signal)));
  assert.equal(receipt.feeds[0]?.items[0]?.summary, "摘要-old", "读取回执要带上订阅正文摘要");
  assert.equal(receipt.feeds[0]?.items[0]?.publishedAt, "2026-12-05T08:30:00.000Z", "读取回执带上发布时间戳");
  assert.equal(receipt.card?.kind, "rss", "对话读取回执带固定卡片");
  assert.ok(receipt.card?.entries?.[0]?.publishedLabel, "卡片带本地可读发布时间");
  assert.equal(receipt.feeds[0]?.items[0]?.title, "既有内容");
  assert.equal(isDotsDiscoveryScheduleStalled(rss[1].schedule, host.status().rss.instant, false, at(8, 15)), false);
  assert.equal(isDotsDiscoveryScheduleStalled(rss[1].schedule, host.status().rss.instant, false, at(8, 16)), true);
  assert.equal(isDotsDiscoveryScheduleStalled(rss[1].schedule, host.status().rss.instant, true, at(12, 0)), false);
  const cachedFeedPath = join(root, "rss-daily.json");
  const cachedFeed = JSON.parse(await readFile(cachedFeedPath, "utf8"));
  delete cachedFeed.recent;
  delete cachedFeed.newItems;
  await writeFile(cachedFeedPath, JSON.stringify(cachedFeed));
  await host.run("rss", "daily");
  assert.equal(host.status().rss.daily.recent?.[0]?.title, "既有内容", "没有新条目时，手动检查也能查看现有内容");
  assert.equal(host.status().rss.daily.recent?.[0]?.summary, "摘要-old");
  assert.equal(host.status().rss.daily.newItems, 0);
  assert.equal(notices.length, 0, "手动预览不会将基线内容作为新增推送");

  feedVersion = 2;
  clock = at(8, 10);
  await host.runCycle();
  assert.equal(notices.length, 1);
  assert.equal(host.status().rss.daily.pending, 1);
  assert.equal(notices[0].title, "Dots · RSS · 即时");
  assert.match(notices[0].body, /更新标题/);
  assert.equal(notices[0].items?.[0]?.summary, "摘要-new", "推送条目沿用订阅正文摘要");
  clock = at(8, 30);
  await host.runCycle();
  assert.equal(notices.length, 2);
  assert.equal(host.status().rss.daily.pending, 0);
  assert.equal(notices[1].title, "Dots · RSS · 日读");
  assert(host.status().rss.daily.recent?.some(entry => entry.url === "https://news.example.test/news/new"));

  await host.close();
  host = instance();
  await host.runCycle();
  assert.equal(host.status().dream.nextAt, at(10));
  assert.equal(host.status().dream.running, false);
  clock = at(10);
  await host.runCycle();
  assert.equal(notices.length, 3);
  assert.equal(host.status().dream.running, false);
  assert.deepEqual(terms, ["公开电子设计资讯"]);
  assert.equal(notices[2].title, "Dots · Dream · 电子");
  assert.equal(host.status().dream.recent?.[0].summary, "精选解读");
  assert.equal(host.status().dream.nextAt, at(34));
  await host.run("dream");
  assert.equal(notices.length, 3);
  paused = true;
  await assert.rejects(host.run("dream"), /已暂停/);
  paused = false;

  // Unexpected preferenceScore failure surfaces from runCycle() instead of silent swallow.
  const failingHost = new DotsDiscovery(
    root,
    () => ({ rss: [], dream, paused: false }),
    () => {},
    async () => [],
    async () => [],
    () => { throw new Error("memory score boom"); },
    undefined,
    () => at(34),
    () => 0.5,
  );
  running.push(failingHost);
  await assert.rejects(() => failingHost.runCycle(), /memory score boom/);
  console.log("PASS RSS and Atom parsing, timed and immediate delivery, Dream topic privacy, window persistence, stalled detection, and observable errors");
} finally {
  await Promise.all(running.map(host => host.close()));
  await rm(root, { recursive: true, force: true });
}
