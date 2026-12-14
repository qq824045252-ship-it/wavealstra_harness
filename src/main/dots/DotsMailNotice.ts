/**
 * 邮件类常驻推送的正文排版：几封、谁发的、什么时候、主题是什么。
 *
 * Gmail 监控与 IMAP 巡检共用这一份口径：以前正文只有「收件箱有 N 封新邮件」加主题，
 * 用户看不出哪封值得现在看，也分不清是今天的还是上周的。
 */

export interface MailNoticeHead {
  from?: string;
  subject?: string;
  /** Date 头或毫秒时间戳；解析不出来就不写时间，绝不编一个。 */
  date?: string | number;
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** `今天 09:12` / `12-11 20:30`；解析失败返回 undefined。 */
export function mailNoticeTime(value: string | number | undefined, now: number): string | undefined {
  if (value == null || value === "") return undefined;
  const at = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(at)) return undefined;
  const date = new Date(at);
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return sameDay ? `今天 ${clock}` : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

export interface MailNoticeBodyInput {
  total: number;
  heads: readonly MailNoticeHead[];
  /** 开场那句；默认「收件箱有 N 封新邮件。」 */
  headline?: string;
  /** 最多点名几封，默认 5。 */
  limit?: number;
  now?: number;
}

/** 一封一行：`- 今天 09:12 · 张工 · 主题`；没时间的就不占位。 */
export function mailNoticeBody(input: MailNoticeBodyInput): string {
  const now = input.now ?? Date.now();
  const limit = Math.max(1, Math.round(input.limit ?? 5));
  const lines = [input.headline ?? `收件箱有 ${input.total} 封新邮件。`];
  const shown = input.heads.slice(0, limit);
  if (shown.length) {
    lines.push("", ...shown.map(head => "- " + [mailNoticeTime(head.date, now), head.from, head.subject]
      .map(part => part?.trim()).filter(Boolean).join(" · ")));
    if (input.total > shown.length) lines.push("", `另有 ${input.total - shown.length} 封未列出。`);
  }
  return lines.join("\n");
}
