/**
 * Dots 常驻能力「固定卡片」负载。
 *
 * 7 项常驻能力（天气、GitHub、工作区卫生、RSS、到期台账、专注统计、晨报与复盘）
 * 之外，还有 Dots 自身的「待办」跟催卡与「任务派发」回执卡。邮件 / 日历不在其中。
 *
 * 零 DB Schema 变更：卡片刻在一个隐藏的 Markdown 标记里随消息正文一起落库，
 * 历史消息没有标记时自然回退到原来的 ChatMarkdown 渲染。
 */

export type DotsWeatherCondition = "sunny" | "cloudy" | "rain" | "storm" | "snow";

export interface DotsWeatherAlertItem {
  kind: "temp_drop" | "rain_prob" | "wind_gust" | "high_temp";
  label: string;
  thresholdLabel: string;
}

export interface DotsWeatherCardData {
  kind: "weather";
  city: string;
  condition: DotsWeatherCondition;
  conditionLabel: string;
  tempC: number;
  feelsLikeC: number;
  humidityPct: number;
  windKmh: number;
  updatedAt: string;
  /** 24 小时温度预测点（建议 8~12 个均匀采样点） */
  hourlyTempsC: number[];
  hourlyLabels?: string[];
  alerts: DotsWeatherAlertItem[];
  suggestion?: string;
}

export type DotsGitHubItemKind = "ci_failed" | "ci_passed" | "pr" | "issue" | "mention" | "release";

export interface DotsGitHubItem {
  kind: DotsGitHubItemKind;
  title: string;
  subtitle?: string;
  status: "ok" | "warn" | "bad";
  url?: string;
}

export interface DotsGitHubCardData {
  kind: "github";
  repo: string;
  branch?: string;
  intro?: string;
  recheckCommand?: string;
  items: DotsGitHubItem[];
}

export interface DotsHygieneProblem {
  label: string;
  detail: string;
  severity: "warn" | "bad";
}

export interface DotsWorkspaceHygieneCardData {
  kind: "workspace_hygiene";
  repoName: string;
  branch: string;
  dirtyCount?: number;
  aheadCount?: number;
  behindCount?: number;
  problems: DotsHygieneProblem[];
  cleanupCommand?: string;
}

export interface DotsRssEntry {
  title: string;
  source: string;
  url: string;
  publishedLabel?: string;
  summary?: string;
}

export interface DotsRssCardData {
  kind: "rss";
  totalNew: number;
  entries: DotsRssEntry[];
}

export interface DotsExpiryItem {
  id: string;
  title: string;
  categoryLabel: string;
  dueDateLabel: string;
  daysLeft: number;
  amountCny?: number;
  cycleLabel?: string;
}

export interface DotsExpiryLedgerCardData {
  kind: "expiry_ledger";
  items: DotsExpiryItem[];
}

export interface DotsFocusCategoryBar {
  category: string;
  label: string;
  minutes: number;
}

export interface DotsFocusStatsCardData {
  kind: "focus_stats";
  dayLabel: string;
  totalMinutes: number;
  categories: DotsFocusCategoryBar[];
  topApps: Array<{ app: string; label: string; minutes: number }>;
}

export interface DotsBriefingSection {
  heading: string;
  lines: string[];
}

export interface DotsBriefingCardData {
  kind: "briefing";
  period: "morning" | "evening";
  title: string;
  dayLabel: string;
  highlights: string[];
  sections: DotsBriefingSection[];
}

export interface DotsTodoCardData {
  kind: "todo";
  sourceKind: "reminder" | "digest" | "task" | "manual";
  sourceLabel: string;
  title: string;
  /** 待办正文（跟催消息里的完整内容，不是摘要）。 */
  body?: string;
  dueLabel?: string;
  mergedCount?: number;
  /** 卡片底部的操作引导（如「打开待办可以直接处理」）。 */
  hint?: string;
}

export interface DotsTaskDispatchCardData {
  kind: "task_dispatch";
  workspace: string;
  title: string;
  taskId: string;
  operationId?: string;
  /** 任务实际落点（空间目录或子目录）。 */
  path?: string;
  tracked: boolean;
}

export type DotsResidentCard =
  | DotsWeatherCardData
  | DotsGitHubCardData
  | DotsWorkspaceHygieneCardData
  | DotsRssCardData
  | DotsExpiryLedgerCardData
  | DotsFocusStatsCardData
  | DotsBriefingCardData
  | DotsTodoCardData
  | DotsTaskDispatchCardData;

export type DotsResidentCardKind = DotsResidentCard["kind"];

export const dotsResidentCardKinds: readonly DotsResidentCardKind[] = [
  "weather",
  "github",
  "workspace_hygiene",
  "rss",
  "expiry_ledger",
  "focus_stats",
  "briefing",
  "todo",
  "task_dispatch",
];

const CARD_MARKER_PREFIX = "<!--dots-card:";
const CARD_MARKER_SUFFIX = "-->";

/** JSON 里可能出现 `-->`（例如标题带箭头），转义成 `--\>` 以免提前闭合注释。 */
const escapeMarkerBody = (json: string): string => json.replace(/-->/g, "--\\>");
const unescapeMarkerBody = (raw: string): string => raw.replace(/--\\>/g, "-->");

export function encodeDotsCardMarker(card: DotsResidentCard): string {
  return `\n\n${CARD_MARKER_PREFIX}${escapeMarkerBody(JSON.stringify(card))}${CARD_MARKER_SUFFIX}`;
}

/** 消息里是否带卡片标记（渲染层用它跳过没必要的高亮/解析）。 */
export function hasDotsCardMarker(markdown: string): boolean {
  return markdown.includes(CARD_MARKER_PREFIX);
}

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const asText = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const asOptionalNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function asList<T>(value: unknown, read: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value) {
    const read1 = read(item);
    if (read1 !== null) out.push(read1);
  }
  return out;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

/**
 * 把外部数据收敛成可安全渲染的卡片。
 *
 * 消息正文是本地主进程写的，但仍要挡住手改/旧版本残留的畸形负载：渲染层拿到卡片的
 * 第一件事就是按这里的结果走，不认识的一律回退成 Markdown。
 */
export function normalizeDotsResidentCard(value: unknown): DotsResidentCard | null {
  const card = asObject(value);
  const kind = oneOf(card.kind, dotsResidentCardKinds);
  if (!kind) return null;
  switch (kind) {
    case "weather":
      return {
        kind,
        city: asText(card.city, "所在城市"),
        condition: oneOf(card.condition, ["sunny", "cloudy", "rain", "storm", "snow"] as const) ?? "sunny",
        conditionLabel: asText(card.conditionLabel),
        tempC: asNumber(card.tempC),
        feelsLikeC: asNumber(card.feelsLikeC, asNumber(card.tempC)),
        humidityPct: asNumber(card.humidityPct),
        windKmh: asNumber(card.windKmh),
        updatedAt: asText(card.updatedAt),
        hourlyTempsC: asList(card.hourlyTempsC, item => (typeof item === "number" && Number.isFinite(item) ? item : null)),
        hourlyLabels: asList(card.hourlyLabels, item => (typeof item === "string" && item ? item : null)),
        alerts: asList(card.alerts, item => {
          const alert = asObject(item);
          const alertKind = oneOf(alert.kind, ["temp_drop", "rain_prob", "wind_gust", "high_temp"] as const);
          const label = asText(alert.label).trim();
          if (!alertKind || !label) return null;
          return { kind: alertKind, label, thresholdLabel: asText(alert.thresholdLabel) };
        }),
        ...(asText(card.suggestion) ? { suggestion: asText(card.suggestion) } : {}),
      };
    case "github":
      return {
        kind,
        repo: asText(card.repo, "GitHub"),
        ...(asText(card.branch) ? { branch: asText(card.branch) } : {}),
        ...(asText(card.intro) ? { intro: asText(card.intro) } : {}),
        ...(asText(card.recheckCommand) ? { recheckCommand: asText(card.recheckCommand) } : {}),
        items: asList(card.items, item => {
          const row = asObject(item);
          const title = asText(row.title).trim();
          if (!title) return null;
          return {
            kind: oneOf(row.kind, ["ci_failed", "ci_passed", "pr", "issue", "mention", "release"] as const) ?? "pr",
            title,
            ...(asText(row.subtitle) ? { subtitle: asText(row.subtitle) } : {}),
            status: oneOf(row.status, ["ok", "warn", "bad"] as const) ?? "warn",
            ...(asText(row.url) ? { url: asText(row.url) } : {}),
          };
        }),
      };
    case "workspace_hygiene":
      return {
        kind,
        repoName: asText(card.repoName, "工作区"),
        branch: asText(card.branch),
        ...(asOptionalNumber(card.dirtyCount) !== undefined ? { dirtyCount: asOptionalNumber(card.dirtyCount) } : {}),
        ...(asOptionalNumber(card.aheadCount) !== undefined ? { aheadCount: asOptionalNumber(card.aheadCount) } : {}),
        ...(asOptionalNumber(card.behindCount) !== undefined ? { behindCount: asOptionalNumber(card.behindCount) } : {}),
        problems: asList(card.problems, item => {
          const problem = asObject(item);
          const label = asText(problem.label).trim();
          if (!label) return null;
          return { label, detail: asText(problem.detail), severity: oneOf(problem.severity, ["warn", "bad"] as const) ?? "warn" };
        }),
        ...(asText(card.cleanupCommand) ? { cleanupCommand: asText(card.cleanupCommand) } : {}),
      };
    case "rss":
      return {
        kind,
        totalNew: asNumber(card.totalNew),
        entries: asList(card.entries, item => {
          const entry = asObject(item);
          const title = asText(entry.title).trim();
          if (!title) return null;
          return {
            title,
            source: asText(entry.source),
            url: asText(entry.url),
            ...(asText(entry.publishedLabel) ? { publishedLabel: asText(entry.publishedLabel) } : {}),
            ...(asText(entry.summary) ? { summary: asText(entry.summary) } : {}),
          };
        }),
      };
    case "expiry_ledger":
      return {
        kind,
        items: asList(card.items, item => {
          const row = asObject(item);
          const title = asText(row.title).trim();
          if (!title) return null;
          return {
            id: asText(row.id, title),
            title,
            categoryLabel: asText(row.categoryLabel),
            dueDateLabel: asText(row.dueDateLabel),
            daysLeft: asNumber(row.daysLeft),
            ...(asOptionalNumber(row.amountCny) !== undefined ? { amountCny: asOptionalNumber(row.amountCny) } : {}),
            ...(asText(row.cycleLabel) ? { cycleLabel: asText(row.cycleLabel) } : {}),
          };
        }),
      };
    case "focus_stats":
      return {
        kind,
        dayLabel: asText(card.dayLabel),
        totalMinutes: asNumber(card.totalMinutes),
        categories: asList(card.categories, item => {
          const row = asObject(item);
          const label = asText(row.label).trim();
          if (!label) return null;
          return { category: asText(row.category, label), label, minutes: asNumber(row.minutes) };
        }),
        topApps: asList(card.topApps, item => {
          const row = asObject(item);
          const app = asText(row.app).trim();
          if (!app) return null;
          return { app, label: asText(row.label, app), minutes: asNumber(row.minutes) };
        }),
      };
    case "briefing":
      return {
        kind,
        period: oneOf(card.period, ["morning", "evening"] as const) ?? "morning",
        title: asText(card.title, "Dots · 晨报"),
        dayLabel: asText(card.dayLabel),
        highlights: asList(card.highlights, item => (typeof item === "string" && item.trim() ? item : null)),
        sections: asList(card.sections, item => {
          const section = asObject(item);
          const heading = asText(section.heading).trim();
          if (!heading) return null;
          return { heading, lines: asList(section.lines, line => (typeof line === "string" && line.trim() ? line : null)) };
        }),
        };
    case "todo":
      return {
        kind,
        sourceKind: oneOf(card.sourceKind, ["reminder", "digest", "task", "manual"] as const) ?? "reminder",
        sourceLabel: asText(card.sourceLabel, "待办"),
        title: asText(card.title, "待办"),
        ...(asText(card.body) ? { body: asText(card.body) } : {}),
        ...(asText(card.dueLabel) ? { dueLabel: asText(card.dueLabel) } : {}),
        ...(asOptionalNumber(card.mergedCount) !== undefined ? { mergedCount: asOptionalNumber(card.mergedCount) } : {}),
        ...(asText(card.hint) ? { hint: asText(card.hint) } : {}),
      };
    case "task_dispatch":
      return {
        kind,
        workspace: asText(card.workspace, "工作空间"),
        title: asText(card.title, "未命名任务"),
        taskId: asText(card.taskId),
        ...(asText(card.operationId) ? { operationId: asText(card.operationId) } : {}),
        ...(asText(card.path) ? { path: asText(card.path) } : {}),
        tracked: typeof card.tracked === "boolean" ? card.tracked : true,
      };
  }
}

/**
 * 从消息正文里取出卡片负载，并把标记从正文里去掉。
 *
 * 没有标记（历史消息、普通 Markdown）时原样返回，渲染层继续走 ChatMarkdown。
 */
export function extractDotsCardFromMarkdown(markdown: string): {
  card: DotsResidentCard | null;
  cleanMarkdown: string;
} {
  const start = markdown.lastIndexOf(CARD_MARKER_PREFIX);
  if (start < 0) return { card: null, cleanMarkdown: markdown };
  const end = markdown.indexOf(CARD_MARKER_SUFFIX, start + CARD_MARKER_PREFIX.length);
  // 流式输出中途标记还没闭合：把半截标记摘掉，别让用户看到裸 JSON。
  if (end < 0) return { card: null, cleanMarkdown: markdown.slice(0, start).trim() };

  const cleanMarkdown = (markdown.slice(0, start) + markdown.slice(end + CARD_MARKER_SUFFIX.length)).trim();
  const raw = unescapeMarkerBody(markdown.slice(start + CARD_MARKER_PREFIX.length, end)).trim();
  if (!raw) return { card: null, cleanMarkdown };
  try {
    return { card: normalizeDotsResidentCard(JSON.parse(raw)), cleanMarkdown };
  } catch {
    return { card: null, cleanMarkdown };
  }
}

/** 只取正文：落盘简报、导出这类纯文本去处不该带隐藏卡片负载。 */
export function stripDotsCardMarker(markdown: string): string {
  return extractDotsCardFromMarkdown(markdown).cleanMarkdown;
}
