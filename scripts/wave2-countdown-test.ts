/**
 * W2-B：#3 倒计时文案与三个延后预设（含跨日、跨周、周一自身边界）。
 */
import { countdown, snoozePresets } from "../src/renderer/src/lib/todoCountdown";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// 2026-12-05 14:00 本地时间（周五）
const now = new Date(2026, 11, 5, 14, 0, 0, 0).getTime();

check("没有截止时间就没有倒计时", countdown(undefined, now) === undefined);
check("不到 1 小时按分钟", countdown(now + 30 * MINUTE, now)?.label === "30 分钟后");
check("1 分钟边界不回退成 0", countdown(now + 20_000, now)?.label === "1 分钟后");
check("今天晚些时候显示今天+时间", countdown(now + 3 * HOUR, now)?.label === "今天 17:00");
check("深夜到次日清晨算明天", countdown(new Date(2026, 11, 5, 23, 30).getTime(), new Date(2026, 11, 5, 22, 0).getTime())?.label === "今天 23:30");
check("跨到明天显示明天+时间", countdown(new Date(2026, 11, 6, 9, 0).getTime(), now)?.label === "明天 09:00");
check("后天", countdown(new Date(2026, 11, 7, 9, 0).getTime(), now)?.label === "后天 09:00");
check("更远显示月日", countdown(new Date(2026, 11, 20, 9, 30).getTime(), now)?.label === "12 月 20 日 09:30");
check("当天晚些时候用今天", countdown(new Date(2026, 11, 5, 20, 0).getTime(), now)?.label === "今天 20:00");

check("逾期 30 分钟", countdown(now - 30 * MINUTE, now)?.label === "已逾期 30 分钟");
check("逾期标记为 overdue", countdown(now - 30 * MINUTE, now)?.overdue === true);
check("逾期几小时", countdown(now - 2 * HOUR, now)?.label === "已逾期 2 小时");
check("逾期几天", countdown(now - 50 * HOUR, now)?.label === "已逾期 2 天");
check("刚逾期不到 1 分钟", countdown(now - 5_000, now)?.label === "已逾期不到 1 分钟");

const presets = snoozePresets(now);
check("三个预设", presets.map(item => item.id).join(",") === "3h,tomorrow,nextMonday");
check("3 小时后精确到毫秒", presets[0]!.at === now + 3 * HOUR);
const tomorrow = new Date(presets[1]!.at);
check("明天 09:00", tomorrow.getDate() === 6 && tomorrow.getHours() === 9 && tomorrow.getMinutes() === 0);
const monday = new Date(presets[2]!.at);
check("下周一 09:00", monday.getDay() === 1 && monday.getHours() === 9);
check("周六看到的下一周一是 2 天后", Math.round((monday.getTime() - now) / (24 * HOUR)) === 2);

// 边界：周一当天，「下周一」必须跳到下一周而不是今天。
const mondayNow = new Date(2026, 11, 7, 10, 0).getTime();
const mondayNext = new Date(snoozePresets(mondayNow)[2]!.at);
check("周一当天指向下一周", mondayNext.getDate() === 14 && mondayNext.getDay() === 1);
// 边界：跨月（12/31 → 1/1）。
const yearEnd = new Date(2026, 11, 31, 22, 0).getTime();
check("跨年顺延到 1 月 1 日", new Date(snoozePresets(yearEnd)[1]!.at).getMonth() === 0);
const sundayNext = new Date(snoozePresets(new Date(2026, 11, 6, 10, 0).getTime())[2]!.at);
check("周日看到的下一周一是明天", sundayNext.getDate() === 7 && sundayNext.getDay() === 1);

console.log(`\nwave2-countdown: ${passed} checks PASS`);
