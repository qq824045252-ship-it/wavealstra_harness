import type { DotsQuickDropSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export type QuickDropKind = "text" | "image" | "voice";

export interface QuickDropInput {
  kind: QuickDropKind;
  /** 文本内容 / 图片本地路径 / 语音本地路径。 */
  content: string;
  channel?: string;
  at?: number;
}

export interface QuickDropResult {
  /** 归类结果：进待办还是进笔记。 */
  target: "todo" | "note";
  title: string;
  body: string;
  /** 图片 / 语音管道的处理结果，未接入时说明原因。 */
  handled: "text" | "ocr" | "transcript" | "unsupported";
  note?: string;
}

export interface QuickDropPorts {
  /** 图片走 OCR / 视觉（未接入时抛错，由本模块转成 note）。 */
  ocrImage?(path: string): Promise<string>;
  /** 语音转写（未接入时抛错）。 */
  transcribe?(path: string): Promise<string>;
}

const CODE = /(?:^|\s)(?:[a-z]+:\/\/|https?:\/\/)/iu;

/** 文本随手记的归类启发：带链接/长文本进笔记，短句与「记得/待办/XX 之前」进待办。 */
export function classifyText(text: string, fallback: "todo" | "note"): { target: "todo" | "note"; title: string; body: string } {
  const trimmed = text.replace(/\s+/gu, " ").trim();
  const looksLikeTask = /(?:记得|待办|要做|提醒我|别忘了|before|todo)/iu.test(trimmed)
    || (trimmed.length <= 40 && !CODE.test(trimmed));
  const target = looksLikeTask ? "todo" : fallback === "note" ? "note" : "note";
  return { target, title: trimmed.slice(0, 80) || "随手记", body: trimmed };
}

/**
 * #25 移动端随手记自动消化。
 *
 * 文本随手记完整可用（自动归类成待办或笔记并回执）；图片 OCR 与语音转写需要 pi-images /
 * 转写服务接线，未接入时如实标注「跳过」，绝不假装识别过。
 */
export class QuickDropResident {
  constructor(private readonly dependencies: {
    settings: () => DotsQuickDropSettings | undefined;
    ports?: QuickDropPorts;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  /** 一条随手记 → 归类结果。图片/语音在未接入时降级成笔记并说明原因。 */
  async digest(input: QuickDropInput): Promise<QuickDropResult> {
    const settings = this.dependencies.settings();
    const fallback = settings?.defaultKind ?? "todo";
    if (input.kind === "text") {
      const classified = classifyText(input.content, fallback);
      return { ...classified, handled: "text" };
    }
    if (input.kind === "image") {
      if (settings?.enableImage && this.dependencies.ports?.ocrImage) {
        try {
          const text = await this.dependencies.ports.ocrImage(input.content);
          if (text.trim()) return { ...classifyText(text, fallback), handled: "ocr" };
        } catch { /* 落到下面的降级路径 */ }
      }
      return { target: "note", title: `图片：${input.content.split(/[\\/]/u).pop() ?? "截图"}`, body: input.content,
        handled: "unsupported", note: "图片识别尚未接入（需要 pi-images / 视觉模型），已按原样存为笔记。" };
    }
    if (settings?.enableVoice && this.dependencies.ports?.transcribe) {
      try {
        const text = await this.dependencies.ports.transcribe(input.content);
        if (text.trim()) return { ...classifyText(text, fallback), handled: "transcript" };
      } catch { /* 降级 */ }
    }
    return { target: "note", title: `语音：${input.content.split(/[\\/]/u).pop() ?? "录音"}`, body: input.content,
      handled: "unsupported", note: "语音转写尚未接入（需要转写服务），已按原样存为笔记。" };
  }

  async selfTest(): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "随手记已开启" : "这项常驻能力当前未开启" },
      { name: "文本管道", ok: true, detail: "可用（自动归类待办/笔记）" },
      { name: "图片管道", ok: Boolean(settings?.enableImage), detail: settings?.enableImage ? "已启用" : "未接入（需要 pi-images / 视觉模型）" },
      { name: "语音管道", ok: Boolean(settings?.enableVoice), detail: settings?.enableVoice ? "已启用" : "未接入（需要转写服务）" },
    ];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const started = performance.now();
    const sample = await this.digest({ kind: "text", content: "记得周五把合同寄出去", channel: "self-test", at: this.now() });
    const latency = Math.round(performance.now() - started);
    checks.push({ name: "样例归类", ok: sample.target === "todo", detail: `归到 ${sample.target}，耗时 ${latency} ms` });
    const degraded = checks.filter(check => check.name.endsWith("管道") && !check.ok).length;
    return { status: degraded ? "warn" : "pass",
      summary: degraded ? `文本管道可用；${degraded} 条管道未接入（会按原样存为笔记）。` : "三条管道都可用。",
      checks, samples: [{ title: sample.title, subtitle: `${sample.target} · ${latency} ms` }],
      ...(degraded ? { remediation: "图片/语音需要在设置里启用对应管道并接入识别服务后才会真正识别内容。" } : {}) };
  }

  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { message: "随手记当前未开启。" };
    return { defaultKind: settings.defaultKind, image: settings.enableImage, voice: settings.enableVoice,
      note: "最近写入的随手记会出现在待办收件箱或资料库里。" };
  }
}
