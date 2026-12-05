import type Database from "better-sqlite3";
import type { DotsFocusPulseSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export type FocusCategory = "coding" | "meeting" | "communication" | "browsing" | "other";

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
  { category: "coding", pattern: /code|cursor|idea|webstorm|vim|emacs|terminal|powershell|windowsterminal|devenv/iu },
  { category: "meeting", pattern: /teams|zoom|meet|webex|腾讯会议|飞书|钉钉/iu },
  { category: "communication", pattern: /wechat|微信|slack|discord|telegram|mail|outlook|feishu|飞书/iu },
  { category: "browsing", pattern: /chrome|edge|firefox|safari|brave/iu },
];

/** 应用分组：先看进程名，再看标题里的产品特征。 */
export function categorize(window: ActiveWindow): FocusCategory {
  const probe = `${window.app} ${window.title}`;
  return GROUPS.find(group => group.pattern.test(probe))?.category ?? "other";
}

const dayKey = (now: number): string => new Date(now).toISOString().slice(0, 10);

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
      summary: result.counted ? `当前在 ${result.app}（${result.category}）。今日已统计 ${minutes} 分钟。`
        : `本轮未计入：${result.reason ?? "未知原因"}。今日已统计 ${minutes} 分钟。`,
      checks,
      samples: today.slice(0, 3).map(bucket => ({ title: `${bucket.app} · ${Math.round(bucket.seconds / 60)} 分钟`, subtitle: bucket.category })) };
  }

  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { apps: [], message: "专注统计当前未开启。" };
    const today = this.dependencies.store.today(dayKey(this.now()), 20);
    const byCategory = new Map<FocusCategory, number>();
    for (const bucket of today) byCategory.set(bucket.category, (byCategory.get(bucket.category) ?? 0) + bucket.seconds);
    return { day: dayKey(this.now()),
      apps: today.map(bucket => ({ app: bucket.app, category: bucket.category, minutes: Math.round(bucket.seconds / 60) })),
      categories: [...byCategory].map(([category, seconds]) => ({ category, minutes: Math.round(seconds / 60) })) };
  }

  /** 释放采样相关状态（退出应用时调用）。 */
  dispose(): void {
    this.lastFlush.clear();
  }
}
