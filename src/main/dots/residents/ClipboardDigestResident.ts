import type { DotsClipboardSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export type ClipboardDigestKind = "url" | "error_stack" | "tracking_code" | "code" | "note";

export interface ClipboardDigestEntry {
  kind: ClipboardDigestKind;
  /** 一句话摘要（已截断，不含密钥）。 */
  summary: string;
  raw: string;
}

export interface ClipboardDigestSource {
  /** 最近的剪贴板文本，最新在前（沿用托盘剪贴板历史的轮询结果）。 */
  list(): readonly string[];
  /** 托盘剪贴板轮询是否在线。 */
  running(): boolean;
}

const MAX_RAW = 2_000;
const label: Record<ClipboardDigestKind, string> = {
  url: "链接", error_stack: "报错栈", tracking_code: "单号", code: "代码片段", note: "文本",
};

/**
 * 剪贴板静默收纳。
 *
 * 只对主进程内存里的剪贴板历史做分类与检索，不落盘、不进数据库：现有 ClipboardHistory 明确
 * 「剪贴板常带一次性口令与密钥，跨重启保留需要用户显式同意」，所以在拿到持久化开关前不加表。
 * 含密钥特征的内容在分类前就被跳过，连摘要都不产生。
 */
export class ClipboardDigestResident {
  constructor(private readonly dependencies: {
    settings: () => DotsClipboardSettings | undefined;
    source: ClipboardDigestSource;
  }) {}

  private secretPatterns(): string[] {
    const configured = this.dependencies.settings()?.ignorePatterns ?? [];
    return [...configured, "-----BEGIN"].filter(pattern => pattern.trim().length > 0);
  }

  /** 命中密钥特征直接返回 undefined（不分类、不摘要、不带原文）。 */
  isSensitive(text: string): boolean {
    return this.secretPatterns().some(pattern => text.includes(pattern));
  }

  classify(text: string): ClipboardDigestEntry | undefined {
    const trimmed = text.trim();
    if (!trimmed || this.isSensitive(trimmed)) return undefined;
    const raw = trimmed.slice(0, MAX_RAW);
    const firstLine = trimmed.split(/\r?\n/).find(line => line.trim())?.trim() ?? "";
    const summary = firstLine.slice(0, 160);
    if (/^https?:\/\/\S+$/iu.test(firstLine)) return { kind: "url", summary, raw };
    if (/\b(?:Error|Exception|Traceback|panic:)\b/u.test(trimmed) && /(?:\n\s+at\s|\n\s+File "|goroutine \d+|^#\d+\s)/u.test(trimmed))
      return { kind: "error_stack", summary, raw };
    if (/^(?:[A-Z]{2}\d{9,}|[A-Z]{3}\d{6,}|\d{12,})$/u.test(firstLine)) return { kind: "tracking_code", summary, raw };
    if (/(?:=>|function\s+\w+\(|const\s+\w+\s*=|class\s+\w+|#include\s*<|def\s+\w+\(|SELECT\s+.+\s+FROM)/u.test(trimmed))
      return { kind: "code", summary, raw };
    return { kind: "note", summary, raw };
  }

  /** 当前历史里可收纳的条目（跳过敏感内容），最新在前。 */
  digests(): ClipboardDigestEntry[] {
    const settings = this.dependencies.settings();
    const limit = Math.max(1, Math.min(settings?.limit ?? 20, 100));
    const entries: ClipboardDigestEntry[] = [];
    for (const text of this.dependencies.source.list()) {
      const digest = this.classify(text);
      if (digest) entries.push(digest);
      if (entries.length >= limit) break;
    }
    return entries;
  }

  /** dots_resident_read(source: "clipboard", query?)：按类别或关键字检索，只回摘要。 */
  read(query: string | undefined) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { items: [], message: "剪贴板常驻能力当前未开启。" };
    const term = query?.trim().toLowerCase();
    const items = this.digests()
      .filter(entry => !term || entry.kind === term || entry.summary.toLowerCase().includes(term) || label[entry.kind].includes(term))
      .slice(0, 8)
      .map(entry => ({ kind: entry.kind, kindLabel: label[entry.kind], summary: entry.summary }));
    return { items, ...(items.length ? {} : { message: term ? "没有匹配的剪贴板记录。" : "剪贴板历史还是空的。" }) };
  }

  async selfTest(): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const running = this.dependencies.source.running();
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "剪贴板常驻能力已开启" : "这项常驻能力当前未开启" },
      { name: "监听在线", ok: running, detail: running ? "托盘剪贴板轮询已启动" : "托盘剪贴板轮询未启动" },
    ];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const recent = this.dependencies.source.list().slice(0, 5);
    const kept = recent.map(text => this.classify(text)).filter((entry): entry is ClipboardDigestEntry => Boolean(entry));
    const skipped = recent.length - kept.length;
    checks.push({ name: "内容分类", ok: kept.length > 0, detail: kept.length ? `最近 5 条里分类出 ${kept.length} 条` : "最近 5 条没有可收纳内容" });
    checks.push({ name: "敏感内容跳过", ok: true, detail: skipped ? `已跳过 ${skipped} 条含密钥特征的内容` : "最近 5 条没有命中密钥特征" });
    if (!running) return { status: "fail", summary: "托盘剪贴板监听没有启动。", checks,
      remediation: "确认 MyBuddy 托盘在运行；Linux 需要可用的托盘宿主，重启 MyBuddy 后重试。" };
    const samples = kept.slice(0, 3).map(entry => ({ title: `${label[entry.kind]} · ${entry.summary}` }));
    return {
      status: kept.length ? "pass" : "warn",
      summary: kept.length ? `最近 5 条里有 ${kept.length} 条可收纳（已跳过 ${skipped} 条敏感内容）。` : "监听正常，最近 5 条都无需收纳。",
      checks, samples,
    };
  }
}
