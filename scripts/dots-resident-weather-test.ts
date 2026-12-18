/**
 * #19 天气常驻能力：城市解析、快照解析、阈值触发、去重推送、失败收敛。
 * 全部走注入的 fetchJson 替身，不联网。
 */
import { WeatherResident } from "../src/main/dots/residents/WeatherResident";
import { normalizeDotsWeather } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const hourly = Array.from({ length: 24 }, (_, index) => ({
  at: `2026-12-05T${String(index).padStart(2, "0")}:00`,
  temperatureC: index === 6 ? 4 : 20,
  precipitationChance: index === 8 ? 85 : 10,
  windKmh: index === 10 ? 62 : 5,
}));

const payload = {
  current: { temperature_2m: 22, apparent_temperature: 21, weather_code: 1, wind_speed_10m: 8, precipitation_probability: 12, relative_humidity_2m: 46 },
  hourly: { time: hourly.map(item => item.at), temperature_2m: hourly.map(item => item.temperatureC),
    precipitation_probability: hourly.map(item => item.precipitationChance), wind_speed_10m: hourly.map(item => item.windKmh) },
  daily: { temperature_2m_max: [36], temperature_2m_min: [4] },
};

const requests: string[] = [];
const fetchJson = async (url: string) => {
  requests.push(url);
  return url.includes("geocoding") ? { results: [{ latitude: 30.27, longitude: 120.15 }] } : payload;
};

const settings = normalizeDotsWeather({ enabled: true, cities: [{ id: "hz", name: "杭州" }],
  thresholds: { enabled: true, dropC: 6, rainChance: 70, windKmh: 50, highC: 35 } });
const resident = () => new WeatherResident({ settings: () => settings, fetchJson, now: () => Date.parse("2026-12-05T00:00:00Z") });

const snapshot = await resident().snapshot(settings.cities[0]!, new AbortController().signal);
check("地理编码 + 预报两次请求", requests.length === 2 && requests[0]!.includes("geocoding"));
check("解析当前温度与天气", snapshot.currentC === 22 && snapshot.condition === "多云");
check("解析 24 小时预报", snapshot.next24h.length === 24 && snapshot.next24h[6]!.temperatureC === 4);

const alerts = resident().alertsFor(snapshot).map(alert => alert.kind);
check("降温阈值命中", alerts.includes("drop"));
check("降雨概率命中", alerts.includes("rain"));
check("大风阈值命中", alerts.includes("wind"));
check("高温阈值命中", alerts.includes("high"));

const delivered: Array<{ key: string; title: string; body: string; source: string }> = [];
const cycleResident = resident();
await cycleResident.runCycle(new AbortController().signal, notice => delivered.push(notice));
await cycleResident.runCycle(new AbortController().signal, notice => delivered.push(notice));
check("同一次巡检的多个预警合并为一条且不重复推送", delivered.length === 1 && new Set(delivered.map(item => item.key)).size === 1);
check("推送带城市与数据", delivered[0]!.title.includes("杭州") && delivered[0]!.body.includes("°C"));
check("合并消息包含四项预警与实况概览", ["降温", "降雨", "阵风", "今日最高"].every(text => delivered[0]!.body.includes(text))
  && delivered[0]!.body.includes("当前") && delivered[0]!.body.includes("今日"));
check("降雨预警附带峰值时段", /\d{2}:\d{2}/.test(delivered[0]!.body));

const read = await resident().read("hz", new AbortController().signal) as { cities: Array<{ current?: number; alerts?: string[] }> };
check("对话读取返回城市快照与预警", read.cities[0]?.current === 22 && (read.cities[0]?.alerts?.length ?? 0) === 4);
const readByName = await resident().read(" 杭州 ", new AbortController().signal) as { cities: Array<{ city?: string; current?: number }> };
check("对话读取支持按城市名称匹配", readByName.cities.length === 1 && readByName.cities[0]?.city === "杭州" && readByName.cities[0]?.current === 22);

// 明细要够用：湿度、完整 24 小时逐时数组，以及给渲染层的同一张天气卡。
const detail = await resident().read("hz", new AbortController().signal) as { cities: Array<{ humidityPct?: number;
  next24h?: Array<{ at: string; c: number; rain: number; wind: number }> }>; card?: { kind: string; humidityPct?: number; hourlyTempsC?: number[] } };
check("对话读取带湿度", detail.cities[0]?.humidityPct === 46);
check("对话读取返回完整 24 小时逐时数组", detail.cities[0]?.next24h?.length === 24);
check("逐时数组带风力，不只温度与降水", detail.cities[0]?.next24h?.[10]?.wind === 62);
check("对话读取回执带天气卡（含湿度）", detail.card?.kind === "weather" && detail.card.humidityPct === 46);
check("卡片逐时曲线是 8 个采样点", detail.card?.hourlyTempsC?.length === 8);

// 设置页「立即测试」复用同一张卡，不另外投递。
const selfTestCard = await resident().selfTest({ targetId: "hz" });
check("自检回执带同一张天气卡", selfTestCard.card?.kind === "weather" && selfTestCard.card.city === "杭州");

const offline = new WeatherResident({ settings: () => settings,
  fetchJson: async () => { throw new Error("天气服务返回 HTTP 503。"); } });
const failure = await offline.selfTest({ targetId: "hz" });
check("取数失败 → fail 且给修复建议", failure.status === "fail" && Boolean(failure.remediation?.includes("网络")));

const disabled = new WeatherResident({ settings: () => ({ ...settings, enabled: false }), fetchJson });
const closed = await disabled.selfTest({});
check("能力关闭 → fail 并提示去设置里打开", closed.status === "fail" && closed.checks[0]!.detail.includes("未开启"));

console.log(`\ndots-resident-weather: ${passed} checks PASS`);
