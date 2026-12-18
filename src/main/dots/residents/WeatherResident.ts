import type { DotsWeatherCity, DotsWeatherSettings } from "../../../shared/dots-residents";
import type { DotsWeatherCardData, DotsWeatherCondition } from "../../../shared/dots-resident-card";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

/** 一次城市天气快照（Open-Meteo 当前 + 逐时 + 当日极值）。 */
export interface WeatherSnapshot {
  city: DotsWeatherCity;
  currentC: number;
  apparentC: number;
  condition: string;
  precipitationChance: number;
  humidityPct: number;
  windKmh: number;
  highC: number;
  lowC: number;
  next24h: Array<{ at: string; temperatureC: number; precipitationChance: number; windKmh: number }>;
}

export type WeatherFetchJson = (url: string, signal?: AbortSignal) => Promise<unknown>;

export interface WeatherAlert {
  kind: "drop" | "rain" | "wind" | "high";
  headline: string;
  city: string;
}

const CACHE_MS = 30 * 60_000;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const numberOr = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/** WMO weather code → 中文短描述（只覆盖常用档位，未知码按「未知天气」）。 */
export function weatherLabel(code: number): string {
  if (code === 0) return "晴";
  if (code <= 3) return "多云";
  if (code <= 48) return "雾";
  if (code <= 57) return "毛毛雨";
  if (code <= 67) return "雨";
  if (code <= 77) return "雪";
  if (code <= 82) return "阵雨";
  if (code <= 86) return "阵雪";
  return "雷雨";
}

/** 真实 Open-Meteo 调用；测试注入替身，不联网。 */
export const openMeteoFetchJson: WeatherFetchJson = async (url, signal) => {
  const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`天气服务返回 HTTP ${response.status}。`);
  return response.json();
};

export class WeatherResident {
  private readonly cache = new Map<string, { at: number; snapshot: WeatherSnapshot }>();
  private readonly alerted = new Set<string>();

  constructor(private readonly dependencies: {
    settings: () => DotsWeatherSettings | undefined;
    fetchJson?: WeatherFetchJson;
    now?: () => number;
  }) {}

  private fetchJson(): WeatherFetchJson {
    return this.dependencies.fetchJson ?? openMeteoFetchJson;
  }

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  /** 解析坐标：配置里给了就用，否则走 Open-Meteo 地理编码（同名城市取最相关的一条）。 */
  private async coordinates(city: DotsWeatherCity, signal?: AbortSignal): Promise<{ latitude: number; longitude: number }> {
    if (city.latitude !== undefined && city.longitude !== undefined)
      return { latitude: city.latitude, longitude: city.longitude };
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city.name)}&count=1&language=zh&format=json`;
    const found = list(object(await this.fetchJson()(url, signal)).results)[0];
    if (!found) throw new Error(`找不到城市「${city.name}」的坐标。`);
    const point = object(found);
    const latitude = numberOr(point.latitude, Number.NaN);
    const longitude = numberOr(point.longitude, Number.NaN);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new Error(`城市「${city.name}」的坐标无效。`);
    return { latitude, longitude };
  }

  async snapshot(city: DotsWeatherCity, signal?: AbortSignal): Promise<WeatherSnapshot> {
    const cached = this.cache.get(city.id);
    if (cached && this.now() - cached.at < CACHE_MS) return cached.snapshot;
    const { latitude, longitude } = await this.coordinates(city, signal);
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}`
      + "&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation_probability,relative_humidity_2m"
      + "&hourly=temperature_2m,precipitation_probability,wind_speed_10m"
      + "&daily=temperature_2m_max,temperature_2m_min&forecast_days=2&timezone=auto";
    const body = object(await this.fetchJson()(url, signal));
    const current = object(body.current);
    const hourly = object(body.hourly);
    const times = list(hourly.time).map(String);
    const temperatures = list(hourly.temperature_2m);
    const precipitation = list(hourly.precipitation_probability);
    const winds = list(hourly.wind_speed_10m);
    const daily = object(body.daily);
    const snapshot: WeatherSnapshot = {
      city,
      currentC: numberOr(current.temperature_2m, numberOr(temperatures[0], 0)),
      apparentC: numberOr(current.apparent_temperature, numberOr(current.temperature_2m, 0)),
      condition: weatherLabel(numberOr(current.weather_code, -1)),
      precipitationChance: numberOr(current.precipitation_probability, numberOr(precipitation[0], 0)),
      humidityPct: numberOr(current.relative_humidity_2m, 0),
      windKmh: numberOr(current.wind_speed_10m, numberOr(winds[0], 0)),
      highC: numberOr(list(daily.temperature_2m_max)[0], numberOr(temperatures[0], 0)),
      lowC: numberOr(list(daily.temperature_2m_min)[0], numberOr(temperatures[0], 0)),
      next24h: times.slice(0, 24).map((at, index) => ({ at,
        temperatureC: numberOr(temperatures[index], numberOr(current.temperature_2m, 0)),
        precipitationChance: numberOr(precipitation[index], 0),
        windKmh: numberOr(winds[index], 0) })),
    };
    this.cache.set(city.id, { at: this.now(), snapshot });
    return snapshot;
  }

  /** 阈值判定：只读、纯函数，便于在推送前与自检里复用。 */
  alertsFor(snapshot: WeatherSnapshot): WeatherAlert[] {
    const thresholds = this.dependencies.settings()?.thresholds;
    if (!thresholds?.enabled) return [];
    const next = snapshot.next24h;
    const lowest = next.length ? Math.min(...next.map(item => item.temperatureC)) : snapshot.lowC;
    const rainiest = next.length ? Math.max(...next.map(item => item.precipitationChance)) : snapshot.precipitationChance;
    const windiest = next.length ? Math.max(...next.map(item => item.windKmh)) : snapshot.windKmh;
    const alerts: WeatherAlert[] = [];
    if (snapshot.currentC - lowest >= thresholds.dropC)
      alerts.push({ kind: "drop", city: snapshot.city.name,
        headline: `未来 24 小时降温约 ${Math.round(snapshot.currentC - lowest)}°C（当前 ${Math.round(snapshot.currentC)}°C，最低 ${Math.round(lowest)}°C）` });
    if (rainiest >= thresholds.rainChance) {
      const peak = next.find(item => item.precipitationChance === rainiest);
      const start = next.find(item => item.precipitationChance >= thresholds.rainChance);
      const clock = (at?: string) => (at && at.length >= 16 ? at.slice(11, 16) : "");
      const peakClock = clock(peak?.at);
      const startClock = clock(start?.at);
      const timing = peakClock
        ? (startClock && startClock !== peakClock ? `（预计 ${startClock} 起降水，峰值 ${peakClock}）` : `（预计 ${peakClock} 前后）`)
        : "";
      alerts.push({ kind: "rain", city: snapshot.city.name, headline: `未来 24 小时降雨概率最高 ${Math.round(rainiest)}%${timing}` });
    }
    if (windiest >= thresholds.windKmh)
      alerts.push({ kind: "wind", city: snapshot.city.name, headline: `阵风最高约 ${Math.round(windiest)} km/h` });
    if (snapshot.highC >= thresholds.highC)
      alerts.push({ kind: "high", city: snapshot.city.name, headline: `今日最高 ${Math.round(snapshot.highC)}°C` });
    return alerts;
  }

  /**
   * 一次快照的固定卡片：推送、自检、对话读取共用同一份构造，避免三处各写一套字段。
   * 逐时曲线每 3 小时取一点（8 个点够看清 24 小时走势，卡片不会被拉宽）。
   */
  card(snapshot: WeatherSnapshot, alerts: WeatherAlert[] = this.alertsFor(snapshot)): DotsWeatherCardData {
    const thresholds = this.dependencies.settings()?.thresholds;
    const clock = new Date(this.now()).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    return {
      kind: "weather",
      city: snapshot.city.name,
      condition: weatherConditionKey(snapshot.condition),
      conditionLabel: snapshot.condition,
      tempC: snapshot.currentC,
      feelsLikeC: snapshot.apparentC,
      humidityPct: snapshot.humidityPct,
      windKmh: snapshot.windKmh,
      updatedAt: `更新于 ${clock}`,
      hourlyTempsC: snapshot.next24h.filter((_item, index) => index % 3 === 0).map(item => item.temperatureC),
      alerts: alerts.map(alert => ({
        kind: weatherAlertKind(alert.kind),
        // 小标签只放结论，长句留在正文与通知里。
        label: alert.headline.split("（")[0] ?? alert.headline,
        thresholdLabel: weatherThresholdLabel(alert.kind, thresholds),
      })),
    };
  }

  private configuredCities(): DotsWeatherCity[] {
    return this.dependencies.settings()?.cities ?? [];
  }

  /** dots_resident_read(source: "weather")：对话里随时可查。 */
  async read(cityId: string | undefined, signal?: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { cities: [], message: "天气常驻能力当前未开启。" };
    const needle = cityId?.trim().toLowerCase();
    const targets = needle
      ? this.configuredCities().filter(city => city.id.toLowerCase() === needle || city.name.trim().toLowerCase() === needle)
      : this.configuredCities();
    if (!targets.length) return { cities: [], message: cityId ? "找不到这座城市。" : "还没有配置城市。" };
    const cards: DotsWeatherCardData[] = [];
    const results = await Promise.all(targets.map(async city => {
      try {
        const snapshot = await this.snapshot(city, signal);
        const alerts = this.alertsFor(snapshot);
        cards.push(this.card(snapshot, alerts));
        return { city: city.name, current: snapshot.currentC, feelsLike: snapshot.apparentC, condition: snapshot.condition,
          precipitationChance: snapshot.precipitationChance, humidityPct: snapshot.humidityPct, windKmh: snapshot.windKmh,
          high: snapshot.highC, low: snapshot.lowC, alerts: alerts.map(alert => alert.headline),
          // 完整 24 小时逐时数组：用户问「几点最冷」「什么时候下雨」时不能再靠 8 点概览猜。
          next24h: snapshot.next24h.map(item => ({ at: item.at, c: item.temperatureC, rain: item.precipitationChance, wind: item.windKmh })) };
      } catch (error) {
        return { city: city.name, message: error instanceof Error ? error.message : "读取天气失败。" };
      }
    }));
    return { cities: results, ...(cards.length ? { card: cards[0]! } : {}) };
  }

  async selfTest(request: { targetId?: string }, signal?: AbortSignal): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const targets = request.targetId ? this.configuredCities().filter(city => city.id === request.targetId) : this.configuredCities().slice(0, 1);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "天气常驻能力已开启" : "这项常驻能力当前未开启" },
      { name: "城市配置", ok: targets.length > 0, detail: targets.length ? targets.map(city => city.name).join("、") : "还没有配置城市" },
    ];
    if (!enabled || !targets.length) return { status: "fail", summary: enabled ? "还没有配置城市。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 天气里添加城市后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    try {
      const snapshot = await this.snapshot(targets[0]!, signal);
      const samples = snapshot.next24h.filter((_item, index) => index % 8 === 0).slice(0, 3)
        .map(item => ({ title: `${item.at.slice(5, 16).replace("T", " ")} · ${Math.round(item.temperatureC)}°C`,
          subtitle: `降雨 ${Math.round(item.precipitationChance)}% · 风 ${Math.round(item.windKmh)} km/h` }));
      checks.push({ name: "城市解析", ok: true, detail: `${targets[0]!.name} 解析成功` });
      checks.push({ name: "预报拉取", ok: samples.length > 0, detail: samples.length ? `拿到 ${snapshot.next24h.length} 小时预报` : "没有拿到预报" });
      return { status: samples.length ? "pass" : "warn",
        summary: samples.length ? `${targets[0]!.name} 当前 ${Math.round(snapshot.currentC)}°C ${snapshot.condition}。` : "城市解析成功，但预报为空。",
        checks, samples, card: this.card(snapshot) };
    } catch (error) {
      return { status: "fail", summary: "天气服务没有返回可用数据。",
        checks: [...checks, { name: "预报拉取", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "检查网络或代理后重试；城市名写不准时可以改成「城市 + 省份」或直接填经纬度。" };
    }
  }

  /** 后台巡检：命中阈值且当天未推过的，交给 DotsProactiveDelivery。 */
  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "Weather";
    card?: DotsWeatherCardData }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.cities.length) return;
    const nowDate = new Date(this.now());
    const day = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
    for (const city of settings.cities) {
      signal.throwIfAborted();
      let snapshot: WeatherSnapshot;
      try { snapshot = await this.snapshot(city, signal); }
      catch { continue; }
      const alerts = this.alertsFor(snapshot);
      const summary = `当前 ${Math.round(snapshot.currentC)}°C（体感 ${Math.round(snapshot.apparentC)}°C）${snapshot.condition} · 今日 ${Math.round(snapshot.lowC)}–${Math.round(snapshot.highC)}°C · 风 ${Math.round(snapshot.windKmh)} km/h`;
      // Combine every newly triggered alert for this city into one message. Sending one
      // message per alert used to produce two near-identical cards for the same snapshot.
      const fresh = alerts.filter(alert => !this.alerted.has(`weather:${city.id}:${alert.kind}:${day}`));
      if (!fresh.length) continue;
      for (const alert of fresh) this.alerted.add(`weather:${city.id}:${alert.kind}:${day}`);
      const kinds = fresh.map(alert => alert.kind).sort().join("+");
      deliver({
        key: `weather:${city.id}:${kinds}:${day}`,
        source: "Weather",
        title: `Dots · 天气 · ${city.name}`,
        body: `${fresh.map(alert => `· ${alert.headline}`).join("\n")}。\n${summary}`,
        card: this.card(snapshot, fresh),
      });
    }
  }
}

/** WMO 描述 → 卡片动效档位：全用的四档，雾/毛毛雨这类都归到最近的档。 */
export function weatherConditionKey(condition: string): DotsWeatherCondition {
  if (condition.includes("雪")) return "snow";
  if (condition.includes("雷")) return "storm";
  if (condition.includes("雾")) return "cloudy";
  if (condition.includes("雨")) return "rain";
  if (condition.includes("多云")) return "cloudy";
  return "sunny";
}

const weatherAlertKind = (kind: WeatherAlert["kind"]): DotsWeatherCardData["alerts"][number]["kind"] =>
  kind === "drop" ? "temp_drop" : kind === "rain" ? "rain_prob" : kind === "wind" ? "wind_gust" : "high_temp";

/** 卡片上的阈值说明：与 alertsFor 用的是同一份阈值设置。 */
function weatherThresholdLabel(kind: WeatherAlert["kind"], thresholds: DotsWeatherSettings["thresholds"] | undefined): string {
  const value = kind === "drop" ? thresholds?.dropC : kind === "rain" ? thresholds?.rainChance
    : kind === "wind" ? thresholds?.windKmh : thresholds?.highC;
  if (typeof value !== "number") return "";
  const unit = kind === "rain" ? "%" : kind === "wind" ? " km/h" : "°C";
  return `阈值 ≥ ${value}${unit}`;
}
