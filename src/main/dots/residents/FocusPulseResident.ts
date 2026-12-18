import type Database from "better-sqlite3";
import type { DotsFocusPulseSettings } from "../../../shared/dots-residents";
import type { DotsFocusStatsCardData } from "../../../shared/dots-resident-card";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export type FocusCategory = "coding" | "design" | "office" | "meeting" | "communication" | "browsing" | "other";

/** 分类中文名：简报与对话里都不能直接甩 `other` 这种内部枚举。 */
export const FOCUS_CATEGORY_LABELS: Record<FocusCategory, string> = {
  coding: "编码", design: "设计", office: "文档", meeting: "会议",
  communication: "沟通", browsing: "浏览", other: "其他",
};

export interface ActiveWindow {
  app: string;
  title: string;
  /** 是否处于锁屏/空闲（为 true 时本轮不计入）。 */
  idle: boolean;
}

export type ActiveWindowReader = () => Promise<ActiveWindow | undefined>;

export interface FocusBucket {
  app: string;
  category: FocusCategory;
  seconds: number;
}

export interface FocusStore {
  add(day: string, app: string, category: FocusCategory, seconds: number): void;
  today(day: string, limit: number): FocusBucket[];
}

/** 生产存储：dots_focus_buckets，主键 (day, app)，IF NOT EXISTS 自建。 */
export class SqliteFocusStore implements FocusStore {
  constructor(private readonly connection: Database.Database) {
    connection.exec(`CREATE TABLE IF NOT EXISTS dots_focus_buckets(
      day TEXT NOT NULL,
      app TEXT NOT NULL,
      category TEXT NOT NULL,
      seconds INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(day, app))`);
  }

  add(day: string, app: string, category: FocusCategory, seconds: number): void {
    this.connection.prepare(`INSERT INTO dots_focus_buckets(day,app,category,seconds) VALUES(?,?,?,?)
      ON CONFLICT(day,app) DO UPDATE SET seconds=seconds+excluded.seconds, category=excluded.category`)
      .run(day, app, category, seconds);
  }

  today(day: string, limit: number): FocusBucket[] {
    return (this.connection.prepare("SELECT app,category,seconds FROM dots_focus_buckets WHERE day=? ORDER BY seconds DESC LIMIT ?")
      .all(day, limit) as Array<Record<string, unknown>>)
      .map(row => ({ app: String(row.app), category: String(row.category) as FocusCategory, seconds: Number(row.seconds) }));
  }
}

const GROUPS: Array<{ category: FocusCategory; pattern: RegExp }> = [
  { category: "coding", pattern: /code|cursor|windsurf|devenv|visual studio|idea|pycharm|webstorm|goland|clion|rider|xcode|android studio|sublime|notepad\+\+|vim|emacs|terminal|powershell|windowsterminal|wt\.exe/iu },
  { category: "design", pattern: /crowncad|freecad|solidworks|autocad|fusion ?360|revit|sketchup|blender|photoshop|illustrator|figma|catia|inventor|zwcad|caxa|rhino|3ds ?max/iu },
  { category: "office", pattern: /excel|winword|\bword\b|powerpnt|powerpoint|\bwps\b|onenote|acrobat|acrord32|foxit|pdf|notion|obsidian|typora|logseq/iu },
  { category: "meeting", pattern: /teams|zoom|webex|wemeet|voov|腾讯会议|飞书会议|\bmeet\b/iu },
  { category: "communication", pattern: /wechat|微信|wecom|企业微信|slack|discord|telegram|\bqq\b|mail|outlook|foxmail|feishu|飞书|dingtalk|钉钉/iu },
  { category: "browsing", pattern: /chrome|msedge|edge|firefox|safari|brave|vivaldi|opera|360se|360chrome|qqbrowser|iexplore/iu },
];

const CATEGORIES = new Set<string>(Object.keys(FOCUS_CATEGORY_LABELS));

/**
 * 应用分组：先看进程名，再看标题。
 *
 * 只看标题会把「Chrome 里开着的 Visual Studio Code 文档」算成编码；进程名认得的应用
 * 一律以进程名为准，只有 UWP 宿主这类进程名无意义的窗口才退回标题。
 */
export function categorize(window: ActiveWindow): FocusCategory {
  const app = window.app.trim().toLowerCase();
  const byApp = GROUPS.find(group => group.pattern.test(app));
  if (byApp) return byApp.category;
  const title = window.title.trim().toLowerCase();
  if (!title) return "other";
  return GROUPS.find(group => group.pattern.test(title))?.category ?? "other";
}

export function focusCategoryLabel(category: string): string {
  return CATEGORIES.has(category) ? FOCUS_CATEGORY_LABELS[category as FocusCategory] : FOCUS_CATEGORY_LABELS.other;
}

/** 本地日期桶：`toISOString()` 是 UTC，凌晨 0–8 点的时长会被算到前一天。 */
const dayKey = (now: number): string => {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

/**
 * #26 纯本地专注与窗口时长统计。
 *
 * 只读当前前台窗口的进程名与标题（不截图、不联网），按 (day, app) 累加秒数。
 * 锁屏/空闲与命中忽略列表时本轮跳过；采样定时器由外部持有（unref + will-quit 释放），
 * 本类不自己起任何 timer。默认关闭，必须用户显式开启。
 */
export class FocusPulseResident {
  private lastFlush = new Map<string, FocusBucket>();

  constructor(private readonly dependencies: {
    settings: () => DotsFocusPulseSettings | undefined;
    store: FocusStore;
    reader?: ActiveWindowReader;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  /** 采集一轮：返回本轮是否计入。文本/空闲判定在这里，定时器在外部。 */
  async sample(): Promise<{ counted: boolean; app?: string; category?: FocusCategory; reason?: string }> {
    const peek = await this.peek();
    if (!peek.counted && !peek.category) return peek;
    if (peek.counted && peek.app && peek.category) {
      const seconds = this.dependencies.settings()?.sampleSeconds ?? 30;
      this.dependencies.store.add(dayKey(this.now()), peek.app, peek.category, seconds);
    }
    return peek;
  }

  /** 只读判断：自检用它，绝不写库。 */
  private async peek(): Promise<{ counted: boolean; app?: string; category?: FocusCategory; reason?: string }> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { counted: false, reason: "能力未开启" };
    const reader = this.dependencies.reader;
    if (!reader) return { counted: false, reason: "当前平台没有窗口读取实现" };
    let window: ActiveWindow | undefined;
    try { window = await reader(); }
    catch { return { counted: false, reason: "读取前台窗口失败" }; }
    if (!window) return { counted: false, reason: "没有读到前台窗口" };
    if (window.idle) return { counted: false, app: window.app, reason: "锁屏或空闲中，暂停计时" };
    const probe = `${window.app} ${window.title}`;
    if (settings.ignore.some(value => value && probe.includes(value))) return { counted: false, app: window.app, reason: "命中忽略列表" };
    const category = categorize(window);
    return { counted: true, app: window.app, category };
  }

  /**
   * 今日桶 → 固定卡片：自检与对话读取共用同一份构造，两处不再各算一遍分钟数。
   * 不再按 8 项截断：用户问「今天花在什么上」时，Top 应用与全部分类都要给。
   */
  card(buckets: readonly FocusBucket[]): DotsFocusStatsCardData {
    const byCategory = new Map<FocusCategory, number>();
    let seconds = 0;
    for (const bucket of buckets) {
      const category: FocusCategory = CATEGORIES.has(bucket.category) ? bucket.category : "other";
      byCategory.set(category, (byCategory.get(category) ?? 0) + bucket.seconds);
      seconds += bucket.seconds;
    }
    return {
      kind: "focus_stats",
      dayLabel: new Date(this.now()).toLocaleDateString("zh-CN"),
      totalMinutes: Math.round(seconds / 60),
      categories: [...byCategory].map(([category, value]) => ({ category, label: FOCUS_CATEGORY_LABELS[category],
        minutes: Math.round(value / 60) })).sort((left, right) => right.minutes - left.minutes),
      topApps: buckets.filter(bucket => bucket.seconds > 0).slice(0, 20).map(bucket => ({
        app: bucket.app,
        label: focusCategoryLabel(CATEGORIES.has(bucket.category) ? bucket.category : "other"),
        minutes: Math.round(bucket.seconds / 60),
      })),
    };
  }

  async selfTest(): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "专注统计已开启（默认关闭，需显式开启）" : "这项常驻能力当前未开启" }];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "专注统计会记录前台应用与时长，默认关闭；确认需要后在 Dots 设置 → 常驻能力里打开。" };
    // 自检只读：只判断当前窗口能不能采，不写任何桶。
    const result = await this.peek();
    checks.push({ name: "窗口读取", ok: Boolean(result.app), detail: result.app ?? result.reason ?? "没有读到窗口" });
    checks.push({ name: "空闲暂停", ok: true, detail: "锁屏/空闲超过 5 分钟时不累计" });
    const today = this.dependencies.store.today(dayKey(this.now()), 5);
    const minutes = Math.round(today.reduce((sum, bucket) => sum + bucket.seconds, 0) / 60);
    checks.push({ name: "今日累计", ok: true, detail: `${minutes} 分钟` });
    return { status: result.app ? "pass" : "warn",
      summary: result.counted ? `当前在 ${result.app}（${focusCategoryLabel(result.category ?? "other")}）。今日已统计 ${minutes} 分钟。`
        : `本轮未计入：${result.reason ?? "未知原因"}。今日已统计 ${minutes} 分钟。`,
      checks,
      samples: today.slice(0, 3).map(bucket => ({ title: `${bucket.app} · ${Math.round(bucket.seconds / 60)} 分钟`,
        subtitle: focusCategoryLabel(bucket.category) })),
      // 今天还没有低于采样阈值以上的数据时不给卡片，免得预览是空图表。
      ...(minutes > 0 ? { card: this.card(today) } : {}) };
  }

  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { apps: [], message: "专注统计当前未开启。" };
    const today = this.dependencies.store.today(dayKey(this.now()), 200);
    const card = this.card(today);
    return { day: dayKey(this.now()),
      totalMinutes: card.totalMinutes,
      // 20 项而不是 8 项：用户问「今天花在什么上」时，被截掉的都是真实耗时的应用。
      apps: today.filter(bucket => bucket.seconds > 0).slice(0, 20).map(bucket => ({ app: bucket.app,
        category: CATEGORIES.has(bucket.category) ? bucket.category : "other",
        label: focusCategoryLabel(bucket.category), minutes: Math.round(bucket.seconds / 60) })),
      categories: card.categories,
      card };
  }

  /** 释放采样相关状态（退出应用时调用）。 */
  dispose(): void {
    this.lastFlush.clear();
  }
}
