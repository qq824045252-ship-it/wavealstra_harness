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

/** #12 / #13 共用的本地仓库条目。 */
export interface DotsRepoEntry {
  id: string;
  /** 绝对路径；空串会被归一化丢弃。 */
  path: string;
  name?: string;
}

export interface DotsWorkspaceHygieneSettings {
  enabled: boolean;
  repos: DotsRepoEntry[];
  /** 下班提醒时间（本地时区 HH:mm）；空串表示只按间隔检查。 */
  remindAt: string;
  /** 磁盘剩余低于多少 GB 时提醒。 */
  diskFreeGb: number;
  checkMinutes: number;
}

export interface DotsMultiRepoPulseSettings {
  enabled: boolean;
  repos: DotsRepoEntry[];
  /** 只统计这个作者；空串表示不过滤。 */
  author: string;
  /** 日报推送时间（本地时区 HH:mm）。 */
  dailyAt: string;
  checkMinutes: number;
}

export interface DotsMemoryGardenerSettings {
  enabled: boolean;
  /** 超过多少天没更新算「疑似过期」。 */
  staleDays: number;
  /** 相似度阈值（0–1），只用于生成建议，不动数据。 */
  duplicateThreshold: number;
  checkDays: number;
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

export const dotsWorkspaceHygieneDefaults: DotsWorkspaceHygieneSettings = {
  enabled: false,
  repos: [],
  remindAt: "",
  diskFreeGb: 5,
  checkMinutes: 120,
};

export const dotsMultiRepoPulseDefaults: DotsMultiRepoPulseSettings = {
  enabled: false,
  repos: [],
  author: "",
  dailyAt: "18:00",
  checkMinutes: 60,
};

export const dotsMemoryGardenerDefaults: DotsMemoryGardenerSettings = {
  enabled: false,
  staleDays: 90,
  duplicateThreshold: 0.8,
  checkDays: 7,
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

function repos(input: unknown, max: number): DotsRepoEntry[] {
  const result: DotsRepoEntry[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(input) ? input.slice(0, max) : []) {
    if (!isObject(raw)) continue;
    const path = clean(raw.path, 500);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const name = clean(raw.name, 80);
    const id = clean(raw.id, 64) || `repo-${result.length + 1}`;
    result.push({ id, path, ...(name ? { name } : {}) });
  }
  return result;
}

const clock = (value: unknown, fallback: string): string =>
  typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/u.test(value) ? value : fallback;

export function normalizeDotsWorkspaceHygiene(input: unknown, fallback?: DotsWorkspaceHygieneSettings): DotsWorkspaceHygieneSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsWorkspaceHygieneDefaults;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    repos: repos(source.repos ?? base.repos, 20),
    remindAt: source.remindAt === "" ? "" : clock(source.remindAt, base.remindAt),
    diskFreeGb: finite(source.diskFreeGb, base.diskFreeGb, 0.5, 500),
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 15, 720)),
  };
}

export function normalizeDotsMultiRepoPulse(input: unknown, fallback?: DotsMultiRepoPulseSettings): DotsMultiRepoPulseSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsMultiRepoPulseDefaults;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    repos: repos(source.repos ?? base.repos, 20),
    author: clean(source.author, 120) || base.author,
    dailyAt: clock(source.dailyAt, base.dailyAt),
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 15, 720)),
  };
}

export function normalizeDotsMemoryGardener(input: unknown, fallback?: DotsMemoryGardenerSettings): DotsMemoryGardenerSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsMemoryGardenerDefaults;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    staleDays: Math.round(finite(source.staleDays, base.staleDays, 7, 3650)),
    duplicateThreshold: finite(source.duplicateThreshold, base.duplicateThreshold, 0.5, 0.99),
    checkDays: Math.round(finite(source.checkDays, base.checkDays, 1, 90)),
  };
}
