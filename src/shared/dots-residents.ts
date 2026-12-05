/**
 * R1 常驻能力的配置形状与归一化。
 *
 * 与 dots-discovery 同样放在 shared：主进程负责执行，渲染层设置页负责编辑，两边必须认同一份
 * 默认值、边界与字段名，否则「设置里能填、执行时被裁剪」这类问题会反复出现。
 */

export interface DotsWeatherCity {
  id: string;
  name: string;
  /** 可选显式坐标；缺省时由 Open-Meteo 的地理编码解析。 */
  latitude?: number;
  longitude?: number;
}

export interface DotsWeatherThresholds {
  enabled: boolean;
  /** 未来 24 小时比当前降温超过多少摄氏度提醒。 */
  dropC: number;
  /** 未来 24 小时降雨概率超过多少百分比提醒。 */
  rainChance: number;
  /** 阵风超过多少 km/h 提醒。 */
  windKmh: number;
  /** 当日最高温超过多少摄氏度提醒。 */
  highC: number;
}

export interface DotsWeatherSettings {
  enabled: boolean;
  cities: DotsWeatherCity[];
  checkMinutes: number;
  thresholds: DotsWeatherThresholds;
}

export interface DotsUsageBudgetSettings {
  enabled: boolean;
  /** 当日费用上限（美元），0 表示不设。 */
  dailyCostUsd: number;
  /** 近 7 日费用上限（美元），0 表示不设。 */
  weeklyCostUsd: number;
  /** 单任务在窗口内超出的费用（美元），0 表示不设。 */
  taskSurgeCostUsd: number;
  surgeWindowMinutes: number;
  checkMinutes: number;
}

export interface DotsClipboardSettings {
  enabled: boolean;
  /** 命中这些前缀/关键字的剪贴板内容直接跳过，不分类不保留。 */
  ignorePatterns: string[];
  /** 最多保留多少条内部分类记录（内存态）。 */
  limit: number;
}

export const dotsWeatherDefaults: DotsWeatherSettings = {
  enabled: false,
  cities: [],
  checkMinutes: 120,
  thresholds: { enabled: true, dropC: 6, rainChance: 70, windKmh: 50, highC: 35 },
};

export const dotsUsageBudgetDefaults: DotsUsageBudgetSettings = {
  enabled: false,
  dailyCostUsd: 5,
  weeklyCostUsd: 25,
  taskSurgeCostUsd: 2,
  surgeWindowMinutes: 30,
  checkMinutes: 10,
};

export const dotsClipboardDefaults: DotsClipboardSettings = {
  enabled: false,
  ignorePatterns: ["sk-", "PRIVATE KEY", "password=", "AKIA"],
  limit: 20,
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
const clean = (value: unknown, max: number): string => typeof value === "string" ? value.trim().slice(0, max) : "";

export function normalizeDotsWeather(input: unknown, fallback?: DotsWeatherSettings): DotsWeatherSettings {
  const source = isObject(input) ? input : {};
  const cities: DotsWeatherCity[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(source.cities) ? source.cities.slice(0, 8) : []) {
    if (!isObject(raw)) continue;
    const name = clean(raw.name, 80);
    if (!name) continue;
    const id = clean(raw.id, 64) || `city-${cities.length + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const latitude = typeof raw.latitude === "number" && Number.isFinite(raw.latitude) && Math.abs(raw.latitude) <= 90 ? raw.latitude : undefined;
    const longitude = typeof raw.longitude === "number" && Number.isFinite(raw.longitude) && Math.abs(raw.longitude) <= 180 ? raw.longitude : undefined;
    cities.push({ id, name, ...(latitude !== undefined && longitude !== undefined ? { latitude, longitude } : {}) });
  }
  const thresholds = isObject(source.thresholds) ? source.thresholds : {};
  const base = fallback?.thresholds ?? dotsWeatherDefaults.thresholds;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : fallback?.enabled ?? dotsWeatherDefaults.enabled,
    cities,
    checkMinutes: Math.round(finite(source.checkMinutes, fallback?.checkMinutes ?? dotsWeatherDefaults.checkMinutes, 15, 720)),
    thresholds: {
      enabled: typeof thresholds.enabled === "boolean" ? thresholds.enabled : base.enabled,
      dropC: finite(thresholds.dropC, base.dropC, 1, 30),
      rainChance: finite(thresholds.rainChance, base.rainChance, 10, 100),
      windKmh: finite(thresholds.windKmh, base.windKmh, 10, 200),
      highC: finite(thresholds.highC, base.highC, 10, 60),
    },
  };
}

export function normalizeDotsUsageBudget(input: unknown, fallback?: DotsUsageBudgetSettings): DotsUsageBudgetSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsUsageBudgetDefaults;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    dailyCostUsd: finite(source.dailyCostUsd, base.dailyCostUsd, 0, 1000),
    weeklyCostUsd: finite(source.weeklyCostUsd, base.weeklyCostUsd, 0, 10_000),
    taskSurgeCostUsd: finite(source.taskSurgeCostUsd, base.taskSurgeCostUsd, 0, 1000),
    surgeWindowMinutes: Math.round(finite(source.surgeWindowMinutes, base.surgeWindowMinutes, 5, 720)),
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 5, 180)),
  };
}

export function normalizeDotsClipboard(input: unknown, fallback?: DotsClipboardSettings): DotsClipboardSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsClipboardDefaults;
  const patterns = (Array.isArray(source.ignorePatterns) ? source.ignorePatterns : base.ignorePatterns)
    .map((value: unknown) => clean(value, 64)).filter(Boolean).slice(0, 20);
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    ignorePatterns: patterns,
    limit: Math.round(finite(source.limit, base.limit, 5, 100)),
  };
}
