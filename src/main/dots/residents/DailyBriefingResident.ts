import type { DotsDailyBriefingSettings } from "../../../shared/dots-residents";
import type { DotsBriefingCardData, DotsBriefingSection } from "../../../shared/dots-resident-card";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export type BriefingSection = "schedule" | "todos" | "mail" | "engineering" | "feeds" | "focus";

export interface BriefingSource {
  id: string;
  label: string;
  section: BriefingSection;
  /** 返回一句（或几行）当日增量；没有内容返回 undefined。 */
  read(signal: AbortSignal): Promise<string | undefined>;
}

export interface BriefingLine {
  sourceId: string;
  label: string;
  section: BriefingSection;
  text: string;
}

export interface BriefingResult {
  lines: BriefingLine[];
  /** 每个源的执行状态与耗时，用于「生成试看」与排障。 */
  status: Array<{ id: string; label: string; ok: boolean; ms: number; reason?: string }>;
  totalMs: number;
}

const sectionOrder: BriefingSection[] = ["schedule", "todos", "mail", "engineering", "feeds", "focus"];
const sectionTitle: Record<BriefingSection, string> = {
  schedule: "今日日程", todos: "紧急待办", mail: "邮箱", engineering: "工程与监控", feeds: "信息流精华", focus: "今日专注",
};

const PER_SOURCE_TIMEOUT_MS = 4_000;

/**
 * #9 统一晨报 / 晚间复盘（总装）。
 *
 * 并发拉取所有已启用常驻能力的当日增量：Promise.allSettled + 每个源 4 秒独立超时，
 * 单源超时或抛错只会在状态里留一条失败，绝不会拖垮整份简报；空源自动省略。
 */
export class DailyBriefingResident {
  private readonly sent = new Map<string, string>();

  constructor(private readonly dependencies: {
    settings: () => DotsDailyBriefingSettings | undefined;
    sources: () => BriefingSource[];
    now?: () => number;
    timeoutMs?: number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private selected(): BriefingSource[] {
    const settings = this.dependencies.settings();
    const all = this.dependencies.sources();
    const wanted = settings?.sources ?? [];
    if (!wanted.length) return all;
    return all.filter(source => wanted.includes(source.id));
  }

  /** 并发聚合；每个源独立超时，失败只记录不抛出。 */
  async collect(): Promise<BriefingResult> {
    const started = performance.now();
    const timeoutMs = this.dependencies.timeoutMs ?? PER_SOURCE_TIMEOUT_MS;
    const sources = this.selected();
    const settled = await Promise.allSettled(sources.map(async source => {
      const sourceStarted = performance.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const text = await source.read(controller.signal);
        return { source, text, ms: Math.round(performance.now() - sourceStarted) };
      } finally {
        clearTimeout(timer);
      }
    }));
    const lines: BriefingLine[] = [];
    const status: BriefingResult["status"] = [];
    settled.forEach((outcome, index) => {
      const source = sources[index]!;
      if (outcome.status === "rejected") {
        const error = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        const timedOut = /abort/iu.test(error);
        status.push({ id: source.id, label: source.label, ok: false, ms: Math.round(performance.now() - started),
          reason: timedOut ? `超时（${timeoutMs} ms）` : error.slice(0, 120) });
        return;
      }
      status.push({ id: source.id, label: source.label, ok: true, ms: outcome.value.ms });
      const text = outcome.value.text?.trim();
      // 空源自动省略：没有内容就不出现在简报里。
      if (text) lines.push({ sourceId: source.id, label: source.label, section: source.section, text });
    });
    lines.sort((left, right) => sectionOrder.indexOf(left.section) - sectionOrder.indexOf(right.section));
    return { lines, status, totalMs: Math.round(performance.now() - started) };
  }

  /** 固定版式的简报正文。 */
  render(result: BriefingResult, kind: "morning" | "evening"): string {
    const head = kind === "morning" ? "早报" : "晚间复盘";
    const blocks: string[] = [`${head} · ${new Date(this.now()).toLocaleDateString()}`];
    for (const section of sectionOrder) {
      const lines = result.lines.filter(line => line.section === section);
      if (!lines.length) continue;
      blocks.push(`【${sectionTitle[section]}】`);
      for (const line of lines) blocks.push(`${line.text}`);
    }
    if (blocks.length === 1) blocks.push("今天没有需要汇总的内容。");
    const failed = result.status.filter(item => !item.ok);
    if (failed.length) blocks.push(`（${failed.length} 个来源本次没取到：${failed.map(item => item.label).join("、")}）`);
    // 空行分节：聊天里的 Markdown 只认空行分段，单个换行会被折成空格，整份简报挤成一坨。
    return blocks.join("\n\n");
  }

  /** 当前时段：设置页自检与对话读取都按同一个时钟判晨报/复盘。 */
  private period(settings: { eveningAt: string; morningAt: string }): "morning" | "evening" {
    const time = new Date(this.now());
    const clock = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
    return clock >= settings.eveningAt ? "evening" : "morning";
  }

  /** 聚合结果 → 固定卡片：自检与对话读取共用，不重新取数。 */
  private card(result: BriefingResult, period: "morning" | "evening"): DotsBriefingCardData {
    return {
      kind: "briefing",
      period,
      title: period === "morning" ? "Dots · 早报" : "Dots · 晚间复盘",
      dayLabel: new Date(this.now()).toLocaleDateString("zh-CN"),
      ...briefingCardContent(result),
    };
  }

  async selfTest(): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "简报已开启" : "这项常驻能力当前未开启" },
      { name: "来源配置", ok: this.selected().length > 0,
        detail: this.selected().length ? `${this.selected().length} 个来源` : "没有可汇总的常驻源" }];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    if (!this.selected().length) return { status: "fail", summary: "没有可汇总的常驻源，先把其他能力打开。", checks,
      remediation: "至少启用一个常驻能力（日程、待办、GitHub、RSS 等）后再试。" };
    const result = await this.collect();
    const failed = result.status.filter(item => !item.ok);
    checks.push({ name: "并发聚合", ok: true, detail: `${result.status.length} 源，耗时 ${result.totalMs} ms` });
    checks.push({ name: "单源容错", ok: true, detail: failed.length ? `${failed.length} 源失败但简报仍生成` : "全部来源成功" });
    const preview = this.render(result, "morning");
    return { status: failed.length ? "warn" : "pass",
      summary: `聚合 ${result.lines.length} 条内容（${result.totalMs} ms）${failed.length ? `，${failed.length} 源失败` : ""}。`,
      checks,
      samples: result.status.slice(0, 3).map(item => ({ title: `${item.label} · ${item.ok ? "正常" : "失败"}`,
        subtitle: `${item.ms} ms${item.reason ? ` · ${item.reason}` : ""}` })),
      ...(failed.length ? {} : {}),
      remediation: failed.length ? "失败的来源会在下一次汇总重试；可以在各自设置里用「立即测试」排查。" : undefined,
      card: this.card(result, this.period(settings!)),
      ...{ preview } };
  }

  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { message: "简报当前未开启。" };
    const result = await this.collect();
    const kind = this.period(settings);
    return { briefing: this.render(result, kind), lines: result.lines, failed: result.status.filter(item => !item.ok), totalMs: result.totalMs,
      morningAt: settings.morningAt, eveningAt: settings.eveningAt, card: this.card(result, kind) };
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "Briefing";
    card?: DotsBriefingCardData }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    const time = new Date(this.now());
    const clock = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
    const day = `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, "0")}-${String(time.getDate()).padStart(2, "0")}`;
    const kind = clock >= settings.eveningAt ? "evening" : clock >= settings.morningAt ? "morning" : undefined;
    if (!kind) return;
    const key = `briefing:${day}:${kind}`;
    if (this.sent.has(key)) return;
    const result = await this.collect();
    this.sent.set(key, new Date(this.now()).toISOString());
    deliver({ key, source: "Briefing", title: kind === "morning" ? "Dots · 早报" : "Dots · 晚间复盘",
      body: this.render(result, kind),
      card: this.card(result, kind) });
  }
}

/** 简报正文 → 卡片的分节与摘要：同一份聚合结果，不重新取数。 */
function briefingCardContent(result: BriefingResult): Pick<DotsBriefingCardData, "highlights" | "sections"> {
  const failed = result.status.filter(item => !item.ok);
  const sections: DotsBriefingSection[] = sectionOrder
    .map(section => {
      const lines = result.lines
        .filter(line => line.section === section)
        // 一个源可能回多行；卡片一项一行，长句不折行。
        .flatMap(line => line.text.split("\n"))
        .map(line => line.trim())
        .filter(Boolean);
      return { heading: sectionTitle[section], lines };
    })
    .filter(section => section.lines.length > 0);
  const highlights = [
    `${result.status.length} 个来源 · ${failed.length ? `${failed.length} 个本次没取到` : "全部成功"}`,
    ...sections.slice(0, 3).map(section => `${section.heading}：${section.lines[0]!.slice(0, 60)}`),
  ];
  return { highlights, sections };
}
