/**
 * 极简 CalDAV 读取：REPORT calendar-query 拿 VEVENT 的 DTSTART/DTEND/SUMMARY。
 * 只用 fetch（注入），不需要 tsdav；解析用正则，够读「最近几场会」。
 */
export interface CalDavEvent {
  title: string;
  start: string;
  end?: string;
}

export type CalDavHttp = (url: string, init: RequestInit) => Promise<{ status: number; text: string }>;

export const calDavHttp: CalDavHttp = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, text: await response.text() };
};

const unfold = (text: string): string => text.replace(/\r?\n[ \t]/gu, "");

/** 从 iCalendar 文本里取出事件（只认第一层 VEVENT，够用且不引依赖）。 */
export function parseVevents(ical: string, limit = 5): CalDavEvent[] {
  const events: CalDavEvent[] = [];
  const pattern = /BEGIN:VEVENT([\s\S]*?)END:VEVENT/gu;
  let match = pattern.exec(unfold(ical));
  while (match && events.length < limit) {
    const body = match[1] ?? "";
    const field = (name: string): string | undefined => {
      const found = new RegExp(`^${name}[^:\\r\\n]*:(.+)$`, "mu").exec(body);
      return found?.[1]?.trim();
    };
    const start = field("DTSTART");
    if (start) events.push({ title: field("SUMMARY") ?? "未命名日程", start, ...(field("DTEND") ? { end: field("DTEND") } : {}) });
    match = pattern.exec(unfold(ical));
  }
  return events;
}

export async function fetchCalDavEvents(input: {
  url: string; user?: string; password?: string; days?: number; http?: CalDavHttp; signal?: AbortSignal;
}): Promise<CalDavEvent[]> {
  const http = input.http ?? calDavHttp;
  const days = input.days ?? 14;
  const from = new Date();
  const to = new Date(from.getTime() + days * 86_400_000);
  const stamp = (date: Date): string => date.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}/u, "");
  const body = `<?xml version="1.0" encoding="utf-8" ?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
    <c:time-range start="${stamp(from)}Z" end="${stamp(to)}Z"/>
  </c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;
  const auth = input.user && input.password
    ? `Basic ${Buffer.from(`${input.user}:${input.password}`).toString("base64")}` : undefined;
  const response = await http(input.url, {
    method: "REPORT",
    headers: { "content-type": "application/xml; charset=utf-8", depth: "1", ...(auth ? { authorization: auth } : {}) },
    body, ...(input.signal ? { signal: input.signal } : {}),
  });
  if (response.status === 401) throw new Error("CalDAV 认证失败，请检查账号或应用专用密码。");
  if (response.status >= 400) throw new Error(`CalDAV 返回 HTTP ${response.status}。`);
  // calendar-data 是转义后的 XML 文本，先还原再解析。
  const decoded = response.text
    .replace(/&#13;/gu, "\r").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"').replace(/&amp;/gu, "&");
  return parseVevents(decoded, 5);
}
