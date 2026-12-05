/**
 * Wave 2-B：#3 Todo 倒计时与延后预设。
 *
 * 倒计时读起来要像人话（30 分钟后 / 明天 09:00 / 已逾期 2 小时），
 * 延后只给三个最常用落点，不把按钮平铺在卡片上。
 */
export interface Countdown {
  /** 展示文案。 */
  label: string;
  /** 是否已经逾期。 */
  overdue: boolean;
}

export type SnoozePresetId = "3h" | "tomorrow" | "nextMonday";

export interface SnoozePreset {
  id: SnoozePresetId;
  label: string;
  at: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const clock = (date: Date): string =>
  `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

const startOfDay = (now: number): Date => {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date;
};

const dayDiff = (target: number, now: number): number =>
  Math.round((startOfDay(target).getTime() - startOfDay(now).getTime()) / DAY);

/** 倒计时文案：今天内用「N 分钟后 / N 小时后」，其余用「明天 / 后天 / M月D日 + 时间」。 */
export function countdown(at: number | undefined, now = Date.now()): Countdown | undefined {
  if (at == null) return undefined;
  const diff = at - now;
  if (diff < 0) {
    const ago = -diff;
    if (ago < MINUTE) return { label: "已逾期不到 1 分钟", overdue: true };
    if (ago < HOUR) return { label: `已逾期 ${Math.floor(ago / MINUTE)} 分钟`, overdue: true };
    if (ago < DAY) return { label: `已逾期 ${Math.floor(ago / HOUR)} 小时`, overdue: true };
    return { label: `已逾期 ${Math.floor(ago / DAY)} 天`, overdue: true };
  }
  const target = new Date(at);
  const days = dayDiff(at, now);
  if (diff < HOUR) return { label: `${Math.max(1, Math.round(diff / MINUTE))} 分钟后`, overdue: false };
  if (days === 0) return { label: `今天 ${clock(target)}`, overdue: false };
  if (days === 1) return { label: `明天 ${clock(target)}`, overdue: false };
  if (days === 2) return { label: `后天 ${clock(target)}`, overdue: false };
  return { label: `${target.getMonth() + 1} 月 ${target.getDate()} 日 ${clock(target)}`, overdue: false };
}

/** 三个延后落点：3 小时后、明天 09:00、下周一 09:00。 */
export function snoozePresets(now = Date.now()): SnoozePreset[] {
  const later = new Date(now + 3 * HOUR);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const nextMonday = new Date(now);
  // 周一=1；今天就是周一时跳到下一周，避免「下周一」等于今天。
  const delta = ((8 - nextMonday.getDay()) % 7) || 7;
  nextMonday.setDate(nextMonday.getDate() + delta);
  nextMonday.setHours(9, 0, 0, 0);
  return [
    { id: "3h", label: "3 小时后", at: later.getTime() },
    { id: "tomorrow", label: "明天 09:00", at: tomorrow.getTime() },
    { id: "nextMonday", label: "下周一 09:00", at: nextMonday.getTime() },
  ];
}
