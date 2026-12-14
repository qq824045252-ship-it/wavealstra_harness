/** 邮箱渲染层的纯展示格式化：不发 IPC、不读全局状态。 */

import type { MailConnectionState } from "@shared/mail-domain";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const DAY_MS = 86_400_000;

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 列表时间：今天 HH:mm，最近一周 周X，更早 MM-DD（跨年补年份）。 */
export function formatMailTime(timestamp: number, now: number = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date(now);
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  if (sameDay) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  // 「本周」按最近七天理解：比自然周更稳定，周一打开时不会把昨天显示成「周一」。
  if (timestamp <= now && now - timestamp < 7 * DAY_MS) return WEEKDAYS[date.getDay()];
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return date.getFullYear() === today.getFullYear() ? monthDay : `${date.getFullYear()}-${monthDay}`;
}

/** 详情里的完整时间：YYYY-MM-DD HH:mm。 */
export function formatMailDateTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 「多久之前刷新过」：邮箱状态条与设置抽屉共用。
 * 状态条要能回答「是没到刷新时间，还是根本连不上」，所以永远不给空串。
 */
export function formatMailAge(timestamp: number | null, now: number = Date.now()): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "从未刷新";
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < DAY_MS) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return formatMailDateTime(timestamp).slice(0, 10);
}

/** 距离下一次自动刷新的倒计时；已到期时给「马上」。 */
export function formatMailCountdown(timestamp: number | null, now: number = Date.now()): string {
  if (!timestamp) return "";
  const remaining = timestamp - now;
  if (remaining <= 5_000) return "马上";
  if (remaining < 60_000) return `${Math.ceil(remaining / 1_000)} 秒后`;
  return `${Math.ceil(remaining / 60_000)} 分钟后`;
}

/** 连接状态话术：状态条、账号下拉、设置抽屉同一套口径。 */
export const MAIL_CONNECTION_TEXT: Record<MailConnectionState, string> = {
  ok: "连接正常",
  syncing: "正在刷新",
  error: "连接断开",
  "auth-required": "需要重新授权",
  paused: "已暂停同步",
  never: "还没刷新过",
};

/** 状态点语气：ok 绿 / busy 强调色 / warn 琥珀 / error 红 / muted 灰。 */
export function mailConnectionTone(state: MailConnectionState): "ok" | "busy" | "warn" | "error" | "muted" {
  if (state === "ok") return "ok";
  if (state === "syncing") return "busy";
  if (state === "auth-required") return "warn";
  if (state === "error") return "error";
  return "muted";
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** `名字 <地址>`；缺名字或地址时只显示存在的一项。 */
export function formatAddress(name: string, address: string): string {
  const trimmedName = name.trim();
  const trimmedAddress = address.trim();
  if (trimmedName && trimmedAddress) return `${trimmedName} <${trimmedAddress}>`;
  return trimmedName || trimmedAddress;
}

const EMAIL_PATTERN = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/;

export type AddressListResult = { ok: true; addresses: string[] } | { ok: false; error: string };

/** 收件人输入框：逗号/分号/换行分隔，逐项做基础校验并去重。 */
export function parseAddressList(value: string, emptyMessage = "请至少填写一个收件人。"): AddressListResult {
  const parts = value
    .split(/[,;\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) return { ok: false, error: emptyMessage };
  const invalid = parts.find((item) => !EMAIL_PATTERN.test(item));
  if (invalid) return { ok: false, error: `「${invalid}」不是有效的邮箱地址；多个地址请用逗号分隔。` };
  return { ok: true, addresses: [...new Set(parts)] };
}

/** 列表行底部来源胶囊：`分组名·账号label`，没有分组时只显示账号。 */
export function formatSourcePill(groupName: string | null, accountLabel: string): string {
  const label = accountLabel.trim();
  const group = groupName?.trim() ?? "";
  return group ? `${group}·${label}` : label;
}
