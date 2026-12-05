/**
 * 剪贴板历史：托盘右键「剪贴板」子菜单的数据源。
 *
 * 设计取舍：
 * - 只保留在主进程内存里，不落盘、不进数据库：剪贴板经常承载一次性口令 /
 *   密钥，历史跨重启保留需要用户显式同意（真要持久化再加开关，别默认写盘）。
 * - Electron 44 的 clipboard 是异步 W3C 风格 API（`readText()` 返回 Promise），
 *   也没有跨平台的「剪贴板变化」事件，只能轮询；readText 很便宜，图片不在这里
 *   轮询（read() 要解码整张截图），粘贴图片仍走聊天输入框的 Ctrl+V。
 * - 去重按内容：重复复制同一段文本会把它提到最前面，不产生重复条目。
 * - Windows 上带「不要记录到剪贴板历史」标记的内容（密码管理器 / Chromium 的
 *   排除格式）直接跳过，不进入本历史。
 */
import { clipboard } from "electron";

/** 剪贴板读写端口。生产走 Electron clipboard，测试注入替身。 */
export interface ClipboardPort {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  /** 剪贴板内容是否带「不要记录」标记（Windows 专用格式；其它平台恒为 false）。 */
  isExcluded?(): Promise<boolean>;
}

export interface ClipboardHistoryOptions {
  /** 最多保留条目数（默认 10）。 */
  limit?: number;
  /** 超长文本直接丢弃，避免一条几十 MB 的日志吃满内存（默认 20 万字符）。 */
  maxTextChars?: number;
  /** 轮询间隔（默认 1s）。 */
  pollMs?: number;
}

export const CLIPBOARD_HISTORY_LIMIT = 10;
export const CLIPBOARD_MAX_TEXT_CHARS = 200_000;
export const CLIPBOARD_POLL_MS = 1_000;

export class ClipboardHistory {
  private readonly entries: string[] = [];
  /**
   * 最近一次看到的剪贴板内容（无论是否进入历史）。
   *
   * 它让「清空历史」真正生效：清空后下一次轮询还是同一段文本，不会把当前这条
   * 又加回来；只有用户复制了新内容才会重新记录。
   */
  private last: string | null = null;
  private capturing = false;
  private readonly limit: number;
  private readonly maxTextChars: number;
  private readonly pollMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 历史变化回调：托盘用它重建菜单（Linux 需要重新 setContextMenu 才生效）。 */
  onChange: (() => void) | null = null;

  constructor(private readonly port: ClipboardPort, options: ClipboardHistoryOptions = {}) {
    this.limit = Math.max(1, options.limit ?? CLIPBOARD_HISTORY_LIMIT);
    this.maxTextChars = Math.max(1, options.maxTextChars ?? CLIPBOARD_MAX_TEXT_CHARS);
    this.pollMs = Math.max(50, options.pollMs ?? CLIPBOARD_POLL_MS);
  }

  /** 当前历史，最新在最前。 */
  list(): readonly string[] {
    return this.entries;
  }

  /** 轮询是否在跑：常驻能力自检据此区分「历史为空」与「监听没启动」。 */
  isRunning(): boolean {
    return this.timer !== null;
  }

  /** 开始轮询：先抓一次当前剪贴板，再按 pollMs 检测变化。 */
  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.pollMs);
    // 后台轮询不单独撑住进程退出
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.stop();
    this.onChange = null;
    this.last = null;
    this.entries.length = 0;
  }

  /** 抓一次当前剪贴板。内容已经在最前时返回 false（没有变化）。 */
  async capture(): Promise<boolean> {
    if (this.capturing) return false;
    this.capturing = true;
    try {
      const text = await this.readTextSafe();
      return text ? this.record(text) : false;
    } finally {
      this.capturing = false;
    }
  }

  /** 把历史条目写回系统剪贴板，并提到最前面。 */
  async restore(text: string): Promise<boolean> {
    try {
      await this.port.writeText(text);
    } catch (error) {
      console.warn("[Clipboard] 写回剪贴板失败", error);
      return false;
    }
    if (this.record(text)) this.onChange?.();
    return true;
  }

  /** 清空历史（不动系统剪贴板本身）。 */
  clear(): void {
    if (this.entries.length === 0) return;
    this.entries.length = 0;
    this.onChange?.();
  }

  private async tick(): Promise<void> {
    try {
      if (await this.capture()) this.onChange?.();
    } catch (error) {
      console.warn("[Clipboard] 轮询剪贴板失败", error);
    }
  }

  private record(text: string): boolean {
    const unchanged = this.last === text;
    this.last = text;
    if (unchanged) return false;
    const index = this.entries.indexOf(text);
    if (index >= 0) this.entries.splice(index, 1);
    this.entries.unshift(text);
    if (this.entries.length > this.limit) this.entries.length = this.limit;
    return true;
  }

  private async readTextSafe(): Promise<string | null> {
    try {
      if (this.port.isExcluded && await this.port.isExcluded()) return null;
      const text = await this.port.readText();
      if (!text || !text.trim() || text.length > this.maxTextChars) return null;
      return text;
    } catch (error) {
      console.warn("[Clipboard] 读取剪贴板文本失败", error);
      return null;
    }
  }
}

/** 菜单项显示文本：压成一行并截断。 */
export function clipboardEntryLabel(text: string, maxChars = 48): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "空白文本";
  return compact.length > maxChars ? `${compact.slice(0, maxChars)}…` : compact;
}

/** 系统剪贴板端口（Electron clipboard，异步 W3C 风格 API）。 */
export function createElectronClipboardPort(): ClipboardPort {
  return {
    readText: () => clipboard.readText(),
    writeText: (text) => clipboard.writeText(text),
    isExcluded: async () => {
      try {
        return await clipboard.has(EXCLUDE_FORMAT);
      } catch {
        return false;
      }
    },
  };
}

/**
 * Windows 上「不要记录到剪贴板历史」的排除格式。
 *
 * 密码管理器和 Chromium 会附带它；Electron 44 把没有标准 MIME 映射的平台格式
 * 暴露成 `electron application/osclipboard;format="<原始格式名>"`。其它平台没有
 * 这个格式，`has` 返回 false（不会误伤正常内容）。
 */
const EXCLUDE_FORMAT = 'electron application/osclipboard;format="ExcludeClipboardContentFromMonitorProcessing"';
