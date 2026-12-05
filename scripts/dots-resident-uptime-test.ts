/**
 * #11 站点 / 证书巡检：200 正常不推、503 连续 2 次才告警、恢复补一条。
 * 探测走注入端口，不联网、不依赖真证书。
 */
import { UptimeCertResident, type UptimeProbe } from "../src/main/dots/residents/UptimeCertResident";
import { normalizeDotsUptime } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const settings = normalizeDotsUptime({ enabled: true, certDays: 14, endpoints: [
  { id: "api", name: "API", url: "https://api.example.com/health", expectStatus: 200, timeoutMs: 5_000 },
  { id: "web", name: "官网", url: "https://example.com/", expectStatus: 200, timeoutMs: 5_000 },
] });
let apiStatus = 200;
let certDays: number | undefined = 40;
const probe: UptimeProbe = async (endpoint) => {
  if (endpoint.id === "api") {
    if (apiStatus === 0) throw new Error("connect ECONNREFUSED");
    return { status: apiStatus, ttfbMs: 42, ...(certDays === undefined ? {} : { certDays }) };
  }
  return { status: 200, ttfbMs: 88, certDays: 90 };
};
const resident = () => new UptimeCertResident({ settings: () => settings, probe, now: () => Date.parse("2026-12-05T10:00:00Z") });

const healthy = await resident().selfTest({ targetId: "api" }, new AbortController().signal);
check("正常端点自检 pass", healthy.status === "pass");
check("样例带状态码、TTFB 与证书天数", Boolean(healthy.samples?.[0]?.subtitle?.includes("42 ms")) && Boolean(healthy.samples?.[0]?.subtitle?.includes("40 天")));

const delivered: Array<{ key: string; title: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("全部正常时不推送", delivered.length === 0);

apiStatus = 503;
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("第 1 次异常只记账、不推送（防抖）", delivered.length === 0);
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("连续 2 次异常才告警", delivered.length === 1 && delivered[0]!.title.includes("需要关注"));
check("告警说明状态码不符", delivered[0]!.body.includes("503"));

apiStatus = 200;
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("恢复时补一条恢复通知", delivered.length === 2 && delivered[1]!.title.includes("已恢复"));

apiStatus = 0;
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
await cycle.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("连接失败同样防抖后告警", delivered.length === 3 && delivered[2]!.body.includes("连续 2 次"));

certDays = 5;
const shortCert = new UptimeCertResident({ settings: () => settings, probe: async () => ({ status: 200, ttfbMs: 30, certDays: 5 }) });
const certResult = await shortCert.selfTest({ targetId: "api" }, new AbortController().signal);
check("证书低于阈值降级为 warn", certResult.status === "warn" && certResult.summary.includes("证书剩余 5 天"));

const httpOnly = new UptimeCertResident({ settings: () => settings, probe: async () => ({ status: 200, ttfbMs: 20 }) });
const noCert = await httpOnly.selfTest({ targetId: "api" }, new AbortController().signal);
check("HTTP 端点不报证书缺失", noCert.status === "pass" && noCert.checks.some(item => item.detail === "HTTP 端点，没有证书"));

console.log(`\ndots-resident-uptime: ${passed} checks PASS`);
