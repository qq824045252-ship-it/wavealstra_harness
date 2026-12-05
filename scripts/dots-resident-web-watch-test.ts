/**
 * #2 网页变更监控：内容未变不推、实质变更推送、时间戳变化不算变更、SSRF 内网地址拦截。
 * 用本地 HTTP 服务做真实抓取；SSRF 断言直接打真实守卫。
 */
import { createServer, type Server } from "node:http";
import { readableText, stabilize, contentHash, WebWatchResident, type PageFetch } from "../src/main/dots/residents/WebWatchResident";
import { validateRemoteUrl } from "../src/main/capabilities/web-access/ssrf-protection";
import { normalizeDotsWebWatch } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

let page = `<html><head><style>.a{}</style><script>var t=1;</script></head><body><h1>Pi 更新日志</h1>
<p>当前版本 v1.2.0</p><p>更新时间 2026-12-05 10:00</p><p>已浏览 1234 次</p></body></html>`;
const server: Server = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page);
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}/`;

const fetchPage: PageFetch = async (url, signal) => {
  const response = await fetch(url, { signal });
  const text = stabilize(readableText(await response.text()));
  return { status: response.status, text, chars: text.length };
};
const settings = normalizeDotsWebWatch({ enabled: true, items: [{ id: "w1", name: "更新日志", url: base }] });
const resident = () => new WebWatchResident({ settings: () => settings, fetchPage });

try {
  const first = readableText(page);
  check("剥离脚本与样式", !first.includes("var t") && !first.includes(".a{}"));
  check("稳定化日期与时间戳", stabilize(first).includes("{date}") && !stabilize(first).includes("10:00"));
  const stamp = stabilize(first);
  check("只改时间戳不改变 hash", contentHash(stamp) === contentHash(stabilize(`${first.replace("2026-12-05 10:00", "2026-12-09 22:31")}`)));
  check("浏览计数器被稳定化", contentHash(stabilize(first)) === contentHash(stabilize(first.replace("1234 次", "9999 次"))));

  const delivered: Array<{ key: string; body: string }> = [];
  const cycle = resident();
  await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
  check("首轮只建立基线、不推送", delivered.length === 0);

  page = page.replace("1234 次", "9999 次");
  await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
  check("只改计数器不推送", delivered.length === 0);

  page = page.replace("v1.2.0", "v1.3.0");
  await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
  check("实质变更推送一次", delivered.length === 1);
  check("推送带变化片段", delivered[0]!.body.includes("v1.3.0"));

  await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
  check("同一变更不重复推送", delivered.length === 1);

  const selfTest = await resident().selfTest({ targetId: "w1" }, new AbortController().signal);
  check("自检返回 HTTP 状态与正文长度", selfTest.checks.some(item => item.name === "抓取" && item.detail === "HTTP 200"));
  check("自检预览带前 150 字", (selfTest.samples?.[0]?.subtitle?.length ?? 0) > 0);

  let blocked = "";
  try { await validateRemoteUrl(base); } catch (error) { blocked = error instanceof Error ? error.message : String(error); }
  check("本机回环地址被 SSRF 守卫拒绝", blocked.length > 0 && /loopback|private|local|internal|not allowed|拒绝|地址/iu.test(blocked));
  let metadataBlocked = false;
  try { await validateRemoteUrl("http://169.254.169.254/latest/meta-data/"); } catch { metadataBlocked = true; }
  check("云厂商元数据地址被拒绝", metadataBlocked);
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

console.log(`\ndots-resident-web-watch: ${passed} checks PASS`);
