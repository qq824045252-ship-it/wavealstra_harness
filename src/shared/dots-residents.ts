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

export interface DotsMemoryGardenerSettings {
  enabled: boolean;
  /** 超过多少天没更新算「疑似过期」。 */
  staleDays: number;
  /** 相似度阈值（0–1），只用于生成建议，不动数据。 */
  duplicateThreshold: number;
  checkDays: number;
}

export type DotsGitHubWatch = "prs" | "issues" | "ci" | "mentions" | "releases";

export interface DotsGitHubRepo {
  id: string;
  /** owner/name。 */
  repo: string;
  watch: DotsGitHubWatch[];
}

export interface DotsGitHubSettings {
  enabled: boolean;
  repos: DotsGitHubRepo[];
  checkMinutes: number;
}

export interface DotsImapAccount {
  id: string;
  label: string;
  imap: { host: string; port: number; secure: boolean; user: string };
  /** 可选：同一个账号的 CalDAV 日历地址。 */
  caldav?: { url: string; user?: string };
}

export interface DotsImapSettings {
  enabled: boolean;
  accounts: DotsImapAccount[];
  checkMinutes: number;
}

export interface DotsMeetingPrepSettings {
  enabled: boolean;
  /** 提前多少分钟生成备忘。 */
  leadMinutes: number;
  includeMails: boolean;
  includeMemories: boolean;
  includeTodos: boolean;
  checkMinutes: number;
}

export interface DotsWaitingForSettings {
  enabled: boolean;
  /** 超过多少小时没回音就算超期。 */
  hours: number;
  /** 只回看最近多少天的发件；更早的事算沉没成本，不再跟进。 */
  lookbackDays: number;
  /** 额外排除的收件人：完整地址，或以 @ 开头的域名。 */
  ignoreRecipients: string[];
  trackMails: boolean;
  trackReviews: boolean;
  trackDelegations: boolean;
  checkMinutes: number;
}

export interface DotsRenewalSettings {
  enabled: boolean;
  /** 提前提醒梯度（天）。 */
  stages: number[];
  checkMinutes: number;
}

export interface DotsImDigestSettings {
  enabled: boolean;
  /** 关键词，命中任一即收进摘要。 */
  keywords: string[];
  /** 高优先级联系人（名字或 id）。 */
  contacts: string[];
  /** 汇总间隔（分钟）。 */
  digestMinutes: number;
  checkMinutes: number;
}

export interface DotsFocusPulseSettings {
  /** 默认关闭：窗口统计是敏感能力，必须显式开启。 */
  enabled: boolean;
  /** 采样间隔（秒）。 */
  sampleSeconds: number;
  /** 忽略的应用（进程名或标题包含即跳过）。 */
  ignore: string[];
}

export interface DotsDailyBriefingSettings {
  enabled: boolean;
  morningAt: string;
  eveningAt: string;
  /** 参与汇总的常驻能力 id；空数组表示全部已启用能力。 */
  sources: string[];
  /** 把「最近 24 小时未读、需要回复」的邮件也算进紧急待办。 */
  includeMailActions: boolean;
  checkMinutes: number;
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

export const dotsMemoryGardenerDefaults: DotsMemoryGardenerSettings = {
  enabled: false,
  staleDays: 90,
  duplicateThreshold: 0.8,
  checkDays: 7,
};

export const dotsGitHubDefaults: DotsGitHubSettings = { enabled: false, repos: [], checkMinutes: 30 };
export const dotsImapDefaults: DotsImapSettings = { enabled: false, accounts: [], checkMinutes: 30 };
export const dotsMeetingPrepDefaults: DotsMeetingPrepSettings = {
  enabled: false, leadMinutes: 30, includeMails: true, includeMemories: true, includeTodos: true, checkMinutes: 10,
};
export const dotsWaitingForDefaults: DotsWaitingForSettings = {
  // 目前只有「已发邮件无回复」有真实数据源；PR/委派来源待接入，默认不勾选，避免假装在追踪。
  enabled: false, hours: 48, lookbackDays: 30, ignoreRecipients: [],
  trackMails: true, trackReviews: false, trackDelegations: false, checkMinutes: 60,
};
export const dotsRenewalDefaults: DotsRenewalSettings = { enabled: false, stages: [30, 7, 1], checkMinutes: 60 };
export const dotsImDigestDefaults: DotsImDigestSettings = {
  enabled: false, keywords: [], contacts: [], digestMinutes: 120, checkMinutes: 30,
};
export const dotsFocusPulseDefaults: DotsFocusPulseSettings = { enabled: false, sampleSeconds: 30, ignore: [] };
export const dotsDailyBriefingDefaults: DotsDailyBriefingSettings = {
  enabled: false, morningAt: "08:30", eveningAt: "21:00", sources: [], includeMailActions: true, checkMinutes: 15,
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

const GITHUB_WATCH = new Set<string>(["prs", "issues", "ci", "mentions", "releases"]);

export function normalizeDotsGitHub(input: unknown, fallback?: DotsGitHubSettings): DotsGitHubSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsGitHubDefaults;
  const repos = (Array.isArray(source.repos) ? source.repos.slice(0, 20) : base.repos).flatMap(raw => {
    if (!isObject(raw)) return [];
    // 只接受 owner/name，避免把 URL、GitHub 页面链接或空白写进 API 路径。
    const repo = clean(raw.repo, 140);
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) return [];
    const watch = (Array.isArray(raw.watch) ? raw.watch : ["prs", "issues", "releases"])
      .map((value: unknown) => String(value)).filter(value => GITHUB_WATCH.has(value)) as DotsGitHubWatch[];
    return [{ id: clean(raw.id, 64) || `gh-${repo}`, repo, watch: [...new Set(watch)] }];
  });
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    repos,
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 10, 720)),
  };
}

export function normalizeDotsImap(input: unknown, fallback?: DotsImapSettings): DotsImapSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsImapDefaults;
  let index = 0;
  const accounts: DotsImapAccount[] = (Array.isArray(source.accounts) ? source.accounts.slice(0, 10) : base.accounts).flatMap(raw => {
    if (!isObject(raw)) return [];
    const imap = isObject(raw.imap) ? raw.imap : {};
    const host = clean(imap.host, 200);
    const user = clean(imap.user, 200);
    if (!host || !user) return [];
    index += 1;
    const caldav = isObject(raw.caldav) && clean(raw.caldav.url, 500)
      ? { url: clean(raw.caldav.url, 500), ...(clean(raw.caldav.user, 200) ? { user: clean(raw.caldav.user, 200) } : {}) }
      : undefined;
    return [{ id: clean(raw.id, 64) || `imap-${index}`, label: clean(raw.label, 80) || user,
      imap: { host, port: Math.round(finite(imap.port, 993, 1, 65_535)),
        secure: typeof imap.secure === "boolean" ? imap.secure : true, user },
      ...(caldav ? { caldav } : {}) }];
  });
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    accounts,
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 5, 720)),
  };
}

export function normalizeDotsMeetingPrep(input: unknown, fallback?: DotsMeetingPrepSettings): DotsMeetingPrepSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsMeetingPrepDefaults;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    leadMinutes: Math.round(finite(source.leadMinutes, base.leadMinutes, 5, 240)),
    includeMails: typeof source.includeMails === "boolean" ? source.includeMails : base.includeMails,
    includeMemories: typeof source.includeMemories === "boolean" ? source.includeMemories : base.includeMemories,
    includeTodos: typeof source.includeTodos === "boolean" ? source.includeTodos : base.includeTodos,
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 5, 120)),
  };
}

export function normalizeDotsWaitingFor(input: unknown, fallback?: DotsWaitingForSettings): DotsWaitingForSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsWaitingForDefaults;
  const ignored: string[] = [];
  for (const raw of Array.isArray(source.ignoreRecipients) ? source.ignoreRecipients : base.ignoreRecipients) {
    const value = clean(raw, 120).toLowerCase();
    if (!value || ignored.includes(value)) continue;
    // 允许 `someone@x.com` 与 `@x.com`；其它写法（如带空格的昵称）直接丢掉，避免存进去却不生效。
    if (!/^(?:[\w.+-]+@[\w.-]+|@[\w.-]+)$/u.test(value)) continue;
    ignored.push(value);
  }
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    hours: Math.round(finite(source.hours, base.hours, 1, 720)),
    lookbackDays: Math.round(finite(source.lookbackDays, base.lookbackDays, 1, 365)),
    ignoreRecipients: ignored.slice(0, 20),
    trackMails: typeof source.trackMails === "boolean" ? source.trackMails : base.trackMails,
    trackReviews: typeof source.trackReviews === "boolean" ? source.trackReviews : base.trackReviews,
    trackDelegations: typeof source.trackDelegations === "boolean" ? source.trackDelegations : base.trackDelegations,
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 10, 720)),
  };
}

export function normalizeDotsRenewal(input: unknown, fallback?: DotsRenewalSettings): DotsRenewalSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsRenewalDefaults;
  const stages = (Array.isArray(source.stages) ? source.stages : base.stages)
    .map((value: unknown) => Math.round(finite(value, 0, 1, 365))).filter((value: number) => value > 0)
    .sort((left: number, right: number) => right - left).slice(0, 4);
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    stages: stages.length ? [...new Set(stages)] : [...base.stages],
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 15, 720)),
  };
}

export function normalizeDotsImDigest(input: unknown, fallback?: DotsImDigestSettings): DotsImDigestSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsImDigestDefaults;
  const list = (input: unknown, fallbackList: string[]): string[] =>
    (Array.isArray(input) ? input : fallbackList).map((value: unknown) => clean(value, 80)).filter(Boolean).slice(0, 30);
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    keywords: list(source.keywords, base.keywords),
    contacts: list(source.contacts, base.contacts),
    digestMinutes: Math.round(finite(source.digestMinutes, base.digestMinutes, 15, 1_440)),
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 5, 240)),
  };
}

export function normalizeDotsFocusPulse(input: unknown, fallback?: DotsFocusPulseSettings): DotsFocusPulseSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsFocusPulseDefaults;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    sampleSeconds: Math.round(finite(source.sampleSeconds, base.sampleSeconds, 10, 300)),
    ignore: (Array.isArray(source.ignore) ? source.ignore : base.ignore)
      .map((value: unknown) => clean(value, 80)).filter(Boolean).slice(0, 40),
  };
}

export function normalizeDotsDailyBriefing(input: unknown, fallback?: DotsDailyBriefingSettings): DotsDailyBriefingSettings {
  const source = isObject(input) ? input : {};
  const base = fallback ?? dotsDailyBriefingDefaults;
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled,
    morningAt: clock(source.morningAt, base.morningAt),
    eveningAt: clock(source.eveningAt, base.eveningAt),
    sources: (Array.isArray(source.sources) ? source.sources : base.sources)
      .map((value: unknown) => clean(value, 64)).filter(Boolean).slice(0, 30),
    includeMailActions: typeof source.includeMailActions === "boolean" ? source.includeMailActions : base.includeMailActions,
    checkMinutes: Math.round(finite(source.checkMinutes, base.checkMinutes, 5, 120)),
  };
}


/** 发信服务器参数；与 IMAP 预设同表维护，避免两份预设漂移。 */
export interface ImapSmtpPreset {
  host: string;
  port: number;
  /** true = 直连 TLS（465 / 浙大 994）；false = STARTTLS 或明文端口。 */
  secure: boolean;
  /** STARTTLS（587）必须为 true，否则拒绝明文提交。 */
  requireTls?: boolean;
}

export interface ImapProviderPreset {
  provider: string;
  host: string;
  port: number;
  secure: boolean;
  smtp?: ImapSmtpPreset;
  caldavUrl?: string;
  authGuide: string;
}

export const IMAP_PROVIDER_PRESETS: Record<string, ImapProviderPreset> = {
  "qq.com": { provider: "QQ 邮箱", host: "imap.qq.com", port: 993, secure: true, smtp: { host: "smtp.qq.com", port: 465, secure: true }, authGuide: "登录 QQ 邮箱网页版 → 设置 → 账号 → 开启 IMAP/SMTP 服务，生成 16 位授权码。" },
  "vip.qq.com": { provider: "QQ 邮箱", host: "imap.qq.com", port: 993, secure: true, smtp: { host: "smtp.qq.com", port: 465, secure: true }, authGuide: "登录 QQ 邮箱网页版 → 设置 → 账号 → 开启 IMAP/SMTP 服务，生成 16 位授权码。" },
  "foxmail.com": { provider: "Foxmail / QQ 邮箱", host: "imap.qq.com", port: 993, secure: true, smtp: { host: "smtp.qq.com", port: 465, secure: true }, authGuide: "登录 QQ 邮箱网页版 → 设置 → 账号 → 开启 IMAP/SMTP 服务，生成 16 位授权码。" },
  "exmail.qq.com": { provider: "腾讯企业邮箱", host: "imap.exmail.qq.com", port: 993, secure: true, smtp: { host: "smtp.exmail.qq.com", port: 465, secure: true }, authGuide: "登录腾讯企业邮 → 设置 → 客户端设置 → 生成客户端专用密码。" },
  "163.com": { provider: "网易 163 邮箱", host: "imap.163.com", port: 993, secure: true, smtp: { host: "smtp.163.com", port: 465, secure: true }, authGuide: "登录 163 邮箱网页版 → 设置 → POP3/SMTP/IMAP → 开启 IMAP 服务，新增授权密码。" },
  "126.com": { provider: "网易 126 邮箱", host: "imap.126.com", port: 993, secure: true, smtp: { host: "smtp.126.com", port: 465, secure: true }, authGuide: "登录 126 邮箱网页版 → 设置 → POP3/SMTP/IMAP → 开启 IMAP 服务，新增授权密码。" },
  "yeah.net": { provider: "网易 yeah.net 邮箱", host: "imap.yeah.net", port: 993, secure: true, smtp: { host: "smtp.yeah.net", port: 465, secure: true }, authGuide: "登录 yeah.net 邮箱网页版 → 设置 → POP3/SMTP/IMAP → 开启 IMAP 服务，新增授权密码。" },
  "qiye.163.com": { provider: "网易企业邮箱", host: "imap.qiye.163.com", port: 993, secure: true, smtp: { host: "smtp.qiye.163.com", port: 465, secure: true }, authGuide: "登录网易企业邮 → 设置 → 客户端授权密码 → 生成专用密码。" },
  "gmail.com": { provider: "Gmail", host: "imap.gmail.com", port: 993, secure: true, smtp: { host: "smtp.gmail.com", port: 465, secure: true }, authGuide: "在 Google 账号开启两步验证后，前往「应用专用密码」生成 16 位密码（也可直接用 Dots 的 Google OAuth 连接）。" },
  "googlemail.com": { provider: "Gmail", host: "imap.gmail.com", port: 993, secure: true, smtp: { host: "smtp.gmail.com", port: 465, secure: true }, authGuide: "在 Google 账号开启两步验证后，前往「应用专用密码」生成 16 位密码。" },
  "outlook.com": { provider: "Outlook", host: "outlook.office365.com", port: 993, secure: true, smtp: { host: "smtp.office365.com", port: 587, secure: false, requireTls: true }, authGuide: "Microsoft 个人/企业邮箱需使用应用密码或 OAuth；若个人版已停用基本认证，请确认账号允许应用密码。" },
  "hotmail.com": { provider: "Outlook / Hotmail", host: "outlook.office365.com", port: 993, secure: true, smtp: { host: "smtp.office365.com", port: 587, secure: false, requireTls: true }, authGuide: "前往 Microsoft 账号安全设置生成应用密码。" },
  "live.com": { provider: "Outlook / Live", host: "outlook.office365.com", port: 993, secure: true, smtp: { host: "smtp.office365.com", port: 587, secure: false, requireTls: true }, authGuide: "前往 Microsoft 账号安全设置生成应用密码。" },
  "icloud.com": { provider: "iCloud 邮件", host: "imap.mail.me.com", port: 993, secure: true, smtp: { host: "smtp.mail.me.com", port: 587, secure: false, requireTls: true }, caldavUrl: "https://caldav.icloud.com/", authGuide: "登录 account.apple.com → 登录与安全性 → App 专用密码，生成一个专用密码。" },
  "me.com": { provider: "iCloud 邮件", host: "imap.mail.me.com", port: 993, secure: true, smtp: { host: "smtp.mail.me.com", port: 587, secure: false, requireTls: true }, caldavUrl: "https://caldav.icloud.com/", authGuide: "登录 account.apple.com → 登录与安全性 → App 专用密码，生成一个专用密码。" },
  "feishu.cn": { provider: "飞书邮箱", host: "imap.feishu.cn", port: 993, secure: true, smtp: { host: "smtp.feishu.cn", port: 465, secure: true }, authGuide: "在飞书邮箱设置 → 第三方客户端 → 生成专用密码。" },
  "dingtalk.com": { provider: "钉钉邮箱", host: "imap.dingtalk.com", port: 993, secure: true, smtp: { host: "smtp.dingtalk.com", port: 465, secure: true }, authGuide: "在钉钉邮箱设置 → 客户端授权密码中生成。" },
  "aliyun.com": { provider: "阿里云邮箱", host: "imap.aliyun.com", port: 993, secure: true, smtp: { host: "smtp.aliyun.com", port: 465, secure: true }, authGuide: "在阿里云邮箱设置 → 安全设置中开启 IMAP 并生成客户端密码。" },
  "qiye.aliyun.com": { provider: "阿里企业邮箱", host: "imap.qiye.aliyun.com", port: 993, secure: true, smtp: { host: "smtp.qiye.aliyun.com", port: 465, secure: true }, authGuide: "登录网页版 → 设置 → 邮箱设置 →「POP和IMAP」→ 开启 IMAP → 保存；再到「账号与安全 → 专用密码」生成客户端专用密码。IMAP imap.qiye.aliyun.com:993（SSL）/ SMTP smtp.qiye.aliyun.com:465（SSL），登录名填完整邮箱，密码填专用密码（不是登录密码）。" },
  "sina.com": { provider: "新浪邮箱", host: "imap.sina.com", port: 993, secure: true, smtp: { host: "smtp.sina.com", port: 465, secure: true }, authGuide: "在新浪邮箱设置 → 客户端 POP/IMAP/SMTP 中开启 IMAP 并生成授权码。" },
  "sohu.com": { provider: "搜狐邮箱", host: "imap.sohu.com", port: 993, secure: true, smtp: { host: "smtp.sohu.com", port: 465, secure: true }, authGuide: "在搜狐邮箱设置中开启 IMAP 并获取独立授权密码。" },
  "yahoo.com": { provider: "Yahoo Mail", host: "imap.mail.yahoo.com", port: 993, secure: true, smtp: { host: "smtp.mail.yahoo.com", port: 465, secure: true }, caldavUrl: "https://caldav.calendar.yahoo.com/", authGuide: "在 Yahoo Account Security 中生成 App Password。" },
  "zju.edu.cn": { provider: "浙江大学邮箱", host: "imap.zju.edu.cn", port: 993, secure: true, smtp: { host: "smtp.zju.edu.cn", port: 994, secure: true }, authGuide: "登录 mail.zju.edu.cn → 设置 → 客户端/IMAP 服务，开启 IMAP 并获取客户端专用密码（SMTP 走 994 端口直连 TLS）。" },
  // 参数取自校友邮箱「专用密码生成」页：IMAP 993 / SMTP 994（均为 SSL）。
  // 若本机代理或 DNS 劫持导致 993 握手被重置，可在高级设置改用 imap.zju.edu.cn:993 / smtp.zju.edu.cn:994。
  "zuaa.zju.edu.cn": { provider: "浙大校友邮箱", host: "imap.zuaa.zju.edu.cn", port: 993, secure: true, smtp: { host: "smtp.zuaa.zju.edu.cn", port: 994, secure: true }, authGuide: "登录 https://mail.zuaa.zju.edu.cn → 设置 → 客户端服务 → 生成「专用密码」（即授权码，不是网页登录密码）。IMAP imap.zuaa.zju.edu.cn:993（SSL）/ SMTP smtp.zuaa.zju.edu.cn:994（SSL），登录名填完整邮箱。若提示 TLS 握手被断开，多半是本机代理/DNS 劫持，可在高级设置改用 imap.zju.edu.cn:993 / smtp.zju.edu.cn:994。" },
  "fastmail.com": { provider: "Fastmail", host: "imap.fastmail.com", port: 993, secure: true, smtp: { host: "smtp.fastmail.com", port: 465, secure: true }, caldavUrl: "https://caldav.fastmail.com/", authGuide: "在 Fastmail Settings → Privacy & Security → App Passwords 生成专用密码。" },
};

/** Infer IMAP/CalDAV server settings from an email address or domain. */
export function inferImapPreset(emailOrDomain: string): ImapProviderPreset | undefined {
  const cleaned = emailOrDomain.trim().toLowerCase();
  if (!cleaned) return undefined;
  const at = cleaned.lastIndexOf("@");
  const domain = at >= 0 ? cleaned.slice(at + 1) : cleaned;
  return IMAP_PROVIDER_PRESETS[domain];
}

/** 添加账号弹窗用的供应商卡片：同一供应商只出现一次，保持上面的声明顺序。 */
export function listImapProviderPresets(): Array<{ key: string; preset: ImapProviderPreset }> {
  const seen = new Set<string>();
  const list: Array<{ key: string; preset: ImapProviderPreset }> = [];
  for (const [key, preset] of Object.entries(IMAP_PROVIDER_PRESETS)) {
    if (seen.has(preset.provider)) continue;
    seen.add(preset.provider);
    list.push({ key, preset });
  }
  return list;
}

/** Map a domain's MX hostname to a known enterprise mail host preset. */
export function matchMxToImapPreset(mxHost: string): ImapProviderPreset | undefined {
  const mx = mxHost.trim().toLowerCase().replace(/\.$/u, "");
  if (!mx) return undefined;
  if (mx.endsWith(".qq.com")) return IMAP_PROVIDER_PRESETS["exmail.qq.com"];
  if (mx.endsWith(".netease.com") || mx.endsWith(".163.com")) return IMAP_PROVIDER_PRESETS["qiye.163.com"];
  if (mx.endsWith(".mxhichina.com") || mx.endsWith(".aliyun.com")) {
    return { provider: "阿里企业邮箱", host: "imap.qiye.aliyun.com", port: 993, secure: true, smtp: { host: "smtp.qiye.aliyun.com", port: 465, secure: true }, authGuide: "在阿里企业邮箱设置 → 账号安全 → 客户端密码中生成专用密码。" };
  }
  if (mx.endsWith(".feishu.cn") || mx.endsWith(".larksuite.com")) return IMAP_PROVIDER_PRESETS["feishu.cn"];
  if (mx.endsWith(".dingtalk.com")) return IMAP_PROVIDER_PRESETS["dingtalk.com"];
  if (mx.endsWith(".google.com") || mx.endsWith(".googlemail.com")) return IMAP_PROVIDER_PRESETS["gmail.com"];
  if (mx.endsWith(".protection.outlook.com") || mx.endsWith(".outlook.com")) return IMAP_PROVIDER_PRESETS["outlook.com"];
  if (mx.endsWith(".zoho.com") || mx.endsWith(".zoho.com.cn")) {
    return { provider: "Zoho Mail", host: mx.endsWith(".zoho.com.cn") ? "imap.zoho.com.cn" : "imap.zoho.com", port: 993, secure: true, smtp: { host: mx.endsWith(".zoho.com.cn") ? "smtp.zoho.com.cn" : "smtp.zoho.com", port: 465, secure: true }, authGuide: "在 Zoho Accounts → Security → App Passwords 生成专用密码。" };
  }
  return undefined;
}
