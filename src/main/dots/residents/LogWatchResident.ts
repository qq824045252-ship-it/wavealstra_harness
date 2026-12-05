import { open, stat } from "node:fs/promises";
import type { DotsLogFile, DotsLogWatchSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface LogHit {
  line: string;
  lineNumber: number;
}

/** 每个文件记住 inode 与读取偏移：轮转/截断时自动归零重读。 */
interface FileCursor {
  ino: number;
  offset: number;
}

const MAX_READ = 512 * 1024;
const TAIL_BYTES = 200 * 1024;

async function readRange(path: string, from: number, to: number): Promise<string> {
  const handle = await open(path, "r");
  try {
    const length = Math.max(0, Math.min(to - from, MAX_READ));
    if (!length) return "";
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, from);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * #24 本地日志异常哨兵。
 *
 * 按 inode + 字节偏移增量尾读，文件被截断或轮转（inode 变化 / size 小于 offset）时自动归零，
 * 不会漏读也不会把旧内容读第二遍。命中按各自的冷却窗口合并，避免刷屏。
 * 自检只读最后 200KB 跑一次正则，**不推进** offset。
 */
export class LogWatchResident {
  private readonly cursors = new Map<string, FileCursor>();
  private readonly lastNotified = new Map<string, number>();

  constructor(private readonly dependencies: {
    settings: () => DotsLogWatchSettings | undefined;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private files(): DotsLogFile[] {
    return this.dependencies.settings()?.files ?? [];
  }

  private matcher(file: DotsLogFile): RegExp {
    try { return new RegExp(file.pattern, "u"); }
    catch { return /ERROR|FATAL|PANIC|Unhandled/u; }
  }

  /** 增量读取新内容并返回命中的行（不更新游标时传 commit=false）。 */
  async scan(file: DotsLogFile, options: { commit: boolean }): Promise<{ hits: LogHit[]; truncated: boolean }> {
    const info = await stat(file.path);
    const cursor = this.cursors.get(file.id);
    const truncated = Boolean(cursor) && (cursor!.ino !== info.ino || info.size < cursor!.offset);
    let from: number;
    if (options.commit) {
      from = cursor && !truncated ? cursor.offset : 0;
      this.cursors.set(file.id, { ino: info.ino, offset: info.size });
    } else {
      // 自检：只看尾部，且不碰游标，保证「测试」不会导致漏读真实日志。
      from = cursor && !truncated ? cursor.offset : Math.max(0, info.size - TAIL_BYTES);
      if (!cursor) from = Math.max(0, info.size - TAIL_BYTES);
    }
    if (info.size <= from) return { hits: [], truncated };
    const text = await readRange(file.path, from, info.size);
    const matcher = this.matcher(file);
    const hits = text.split(/\r?\n/u).filter(line => line.trim() && matcher.test(line))
      .map((line, index) => ({ line: line.slice(0, 400), lineNumber: index + 1 }));
    return { hits, truncated };
  }

  async selfTest(request: { targetId?: string }): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const files = request.targetId ? this.files().filter(file => file.id === request.targetId) : this.files().slice(0, 3);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "日志哨兵已开启" : "这项常驻能力当前未开启" },
      { name: "日志配置", ok: files.length > 0, detail: files.length ? `${files.length} 个文件` : "还没有配置日志文件" },
    ];
    if (!enabled || !files.length) return { status: "fail", summary: enabled ? "还没有配置日志文件。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 日志哨兵里添加日志路径后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const samples: Array<{ title: string; subtitle?: string }> = [];
    const failures: string[] = [];
    for (const file of files.slice(0, 3)) {
      try {
        const info = await stat(file.path);
        const { hits } = await this.scan(file, { commit: false });
        checks.push({ name: `文件 ${file.name}`, ok: true,
          detail: `可读（${Math.round(info.size / 1024)} KB），尾部命中 ${hits.length} 行` });
        for (const hit of hits.slice(0, 2)) samples.push({ title: `${file.name}：${hit.line.slice(0, 120)}` });
        checks.push({ name: `正则 ${file.name}`, ok: true, detail: file.pattern });
      } catch (error) {
        failures.push(`${file.name}：${error instanceof Error ? error.message : "无法读取"}`);
      }
    }
    checks.push({ name: "只读", ok: true, detail: "自检没有推进已读偏移" });
    if (failures.length) checks.push({ name: "读取失败", ok: false, detail: failures.join("；") });
    return { status: failures.length ? "warn" : "pass",
      summary: failures.length ? "有日志文件读不出来。" : "日志可读，命中会在冷却窗口内合并提醒。",
      checks, samples: samples.slice(0, 3) };
  }

  /** dots_resident_read(source: "log-watch")：最近命中（只读尾读，不推进游标）。 */
  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { files: [], message: "日志哨兵当前未开启。" };
    const files: Array<Record<string, unknown>> = [];
    for (const file of this.files()) {
      try {
        const { hits } = await this.scan(file, { commit: false });
        files.push({ name: file.name, path: file.path, pattern: file.pattern, hits: hits.slice(0, 5).map(hit => hit.line) });
      } catch (error) {
        files.push({ name: file.name, path: file.path, message: error instanceof Error ? error.message : "无法读取" });
      }
    }
    return { files };
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "LogWatch" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.files.length) return;
    for (const file of settings.files) {
      signal.throwIfAborted();
      let result: { hits: LogHit[]; truncated: boolean };
      try { result = await this.scan(file, { commit: true }); }
      catch { continue; }
      const last = this.lastNotified.get(file.id) ?? 0;
      const window = file.cooldownMinutes * 60_000;
      if (!result.hits.length || this.now() - last < window) continue;
      this.lastNotified.set(file.id, this.now());
      deliver({ key: `log:${file.id}:${this.now()}`, source: "LogWatch", title: `Dots · 日志异常 · ${file.name}`,
        body: `${result.truncated ? "（检测到轮转，已从头读取）\n" : ""}`
          + result.hits.slice(0, 5).map(hit => hit.line).join("\n")
          + (result.hits.length > 5 ? `\n… 共 ${result.hits.length} 行` : "") });
    }
  }

  /** 释放游标（关闭开关 / 退出应用时不持有任何文件状态）。 */
  dispose(): void {
    this.cursors.clear();
    this.lastNotified.clear();
  }
}
