import {
  MAIL_SYNC_DEFAULT_INTERVAL_MINUTES,
  normalizeMailSyncSettings,
  type MailSyncSettings,
} from "../../shared/mail-domain";

/** 界面与 `MailService` 需要的调度器视图；注入成接口，方便测试用替身。 */
export interface MailAutoSyncControl {
  status(): { autoSyncEnabled: boolean; intervalMinutes: number; nextSyncAt: number | null; running: boolean };
  /** 设置改了：按新间隔重新排下一次。 */
  reschedule(): void;
  /** 手动刷新完成后调用：把下一次自动刷新从此刻重新计时，避免刚刷完又自动刷。 */
  noteManualRun(): void;
}

export interface MailAutoSyncDeps {
  settings: () => MailSyncSettings;
  /** 真正执行一轮刷新；调度器只负责时机，异常由 run 自己消化。 */
  run: () => Promise<void>;
  /** 下一次时间 / 运行中 状态变了就通知，界面据此更新。 */
  onStateChange?: () => void;
  now?: () => number;
  /** 启动后第一次自动获取的延迟：30 秒足够等账号与网络就绪，又让人一进来就能看到新邮件。 */
  firstRunDelayMs?: number;
  /** 检查间隔，默认 15 秒；决定「到点」的精度，不决定刷新频率。 */
  tickMs?: number;
}

const MINUTE = 60_000;

/**
 * 自动刷新调度器。
 *
 * 不用「一次 setTimeout 定死间隔」：那样改了设置就得重建定时器，还容易漏掉
 * 「关闭自动刷新」这条路径。这里改成固定节拍检查 `nextSyncAt`，设置永远在
 * 下一拍生效，关闭时把 `nextSyncAt` 清空即可。
 *
 * `tick()` 是公开的：测试直接驱动时间，不依赖真实定时器。
 */
export class MailAutoSync implements MailAutoSyncControl {
  private timer: NodeJS.Timeout | null = null;
  private nextSyncAt: number | null = null;
  private running = false;

  constructor(private readonly deps: MailAutoSyncDeps) {}

  start(): void {
    if (this.timer) return;
    const settings = normalizeMailSyncSettings(this.deps.settings());
    this.nextSyncAt = settings.autoSyncEnabled
      ? this.now() + Math.max(1_000, this.deps.firstRunDelayMs ?? 30_000)
      : null;
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, Math.max(1_000, this.deps.tickMs ?? 15_000));
    this.timer.unref?.();
    this.deps.onStateChange?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): { autoSyncEnabled: boolean; intervalMinutes: number; nextSyncAt: number | null; running: boolean } {
    const settings = normalizeMailSyncSettings(this.deps.settings());
    return {
      autoSyncEnabled: settings.autoSyncEnabled,
      intervalMinutes: settings.intervalMinutes,
      // 关闭时明确回 null：界面显示「自动刷新已关闭」，而不是一个永不到期的倒计时。
      nextSyncAt: settings.autoSyncEnabled ? this.nextSyncAt : null,
      running: this.running,
    };
  }

  reschedule(): void {
    const settings = normalizeMailSyncSettings(this.deps.settings());
    this.nextSyncAt = settings.autoSyncEnabled ? this.now() + this.intervalMs(settings) : null;
    this.deps.onStateChange?.();
  }

  noteManualRun(): void {
    const settings = normalizeMailSyncSettings(this.deps.settings());
    // 正在跑的自动轮结束后会自己重排，这里不要抢它的时间点。
    if (this.running) return;
    this.nextSyncAt = settings.autoSyncEnabled ? this.now() + this.intervalMs(settings) : null;
    this.deps.onStateChange?.();
  }

  /** 到点就跑一轮；同一时刻只允许一轮。 */
  async tick(): Promise<void> {
    if (this.running) return;
    const settings = normalizeMailSyncSettings(this.deps.settings());
    if (!settings.autoSyncEnabled) {
      if (this.nextSyncAt !== null) {
        this.nextSyncAt = null;
        this.deps.onStateChange?.();
      }
      return;
    }
    const now = this.now();
    if (this.nextSyncAt === null) {
      // 刚打开自动刷新（或启动时被跳过）：从现在开始排第一次。
      this.nextSyncAt = now + this.intervalMs(settings);
      this.deps.onStateChange?.();
      return;
    }
    if (now < this.nextSyncAt) return;
    this.running = true;
    this.nextSyncAt = null;
    this.deps.onStateChange?.();
    try {
      await this.deps.run();
    } catch (error) {
      // 单轮失败不终止调度：账号级错误已经落在快照里，下一轮继续试。
      console.warn("[mail] 自动刷新这一轮失败，下一轮继续：", error);
    } finally {
      this.running = false;
      // 这一轮跑的时候用户可能已经关掉自动刷新：结束后再读一次设置，别又排一轮。
      const latest = normalizeMailSyncSettings(this.deps.settings());
      this.nextSyncAt = latest.autoSyncEnabled ? this.now() + this.intervalMs(latest) : null;
      this.deps.onStateChange?.();
    }
  }

  private intervalMs(settings: MailSyncSettings): number {
    const minutes = Number.isFinite(settings.intervalMinutes) && settings.intervalMinutes > 0
      ? settings.intervalMinutes
      : MAIL_SYNC_DEFAULT_INTERVAL_MINUTES;
    return Math.max(minutes, 1) * MINUTE;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
