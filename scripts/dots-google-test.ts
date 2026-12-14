import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DotsGoogleAccounts, dotsGoogleReceipt, type runDotsGoogle } from "../src/main/dots/DotsGoogleAccounts";
import { DotsGoogleMonitor } from "../src/main/dots/DotsGoogleMonitor";
import { renderDotsProactiveNotice } from "../src/main/dots/DotsProactiveDelivery";
import { isDotsGoogleScheduleStalled } from "../src/shared/dots-google";
import { normalizeDotsSettings } from "../src/shared/dots-settings";

// gws 回执：空结果是空 stdout（公司邮箱没有未读时实测 0 字节、exit 0），
// 代理登录时前面多一行浏览器链接，个别版本在后面补日志。
assert.deepEqual(dotsGoogleReceipt(""), {});
assert.deepEqual(dotsGoogleReceipt(" \r\n"), {});
assert.deepEqual(dotsGoogleReceipt('{\n  "messages": []\n}\n'), { messages: [] });
assert.deepEqual(
  dotsGoogleReceipt('https://accounts.google.com/o/oauth2/auth?state=fixture\n{"kind":"calendar#events"}'),
  { kind: "calendar#events" },
);
assert.deepEqual(
  dotsGoogleReceipt('{"kind":"calendar#events"}\nfetched 1 event in 240ms'),
  { kind: "calendar#events" },
);
// 噪声里的花括号不能把正确回执一起带偏。
assert.deepEqual(
  dotsGoogleReceipt('progress {2/3}\n{"kind":"calendar#events"}'),
  { kind: "calendar#events" },
);
assert.equal(dotsGoogleReceipt("Using keyring backend: keyring"), undefined);
assert.equal(dotsGoogleReceipt("[1,2,3]"), undefined);

// 提醒正文里的站内去向：只放行自己的 mybuddy:// 路由，其余 scheme 一律不成链接。
const rendered = renderDotsProactiveNotice({ key: "k", source: "Google", title: "Dots · 公司邮箱 · hi@wavealstra.com",
  body: "收件箱有 1 封新邮件。", link: { label: "打开收件箱查看 →", href: "mybuddy://mailbox/hi%40wavealstra.com" } });
assert.match(rendered, /\[打开收件箱查看 →\]\(<mybuddy:\/\/mailbox\/hi%40wavealstra\.com>\)/, "站内去向渲染成可点链接");
assert.match(rendered, /收件箱有 1 封新邮件。/, "正文原样保留");
assert.doesNotMatch(renderDotsProactiveNotice({ key: "k", source: "Google", title: "t", body: "b",
  link: { label: "坏链接", href: "javascript:alert(1)" } }), /javascript:/, "非站内 scheme 不成链接");
assert.doesNotMatch(renderDotsProactiveNotice({ key: "k", source: "Google", title: "t", body: "b",
  link: { label: "坏链接", href: "mybuddy://elsewhere/x" } }), /elsewhere/, "未实现的站内路由同样不放行");

const root = await mkdtemp(join(tmpdir(), "mybuddy-dots-google-"));
const clientDirectory = join(root, "client");
const authRoot = join(root, "accounts");
await mkdir(clientDirectory);
await writeFile(join(clientDirectory, "client_secret.json"), JSON.stringify({
  installed: { client_id: "fixture.apps.googleusercontent.com", client_secret: "fixture-oauth-client" },
}));

const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A34567";
const opened: string[] = [];
let loginFails = false;
let duplicate = false;
const events: { title: string; body: string; link?: { label: string; href: string } }[] = [];
let calendarApis = 0;
let clock = new Date(2026, 10, 24, 8, 0).getTime();
// 邮件 Date 头：正文里的时间是本地时区格式化的，期望值也按本地算，换机器不飘。
const mailDate = "Mon, 23 Nov 2026 20:31:00 +0800";
const stampOf = (value: string): string => {
  const date = new Date(value);
  const pad = (part: number): string => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const startsAt = new Date(2026, 10, 24, 8, 40).toISOString();
const endsAt = new Date(2026, 10, 24, 9, 10).toISOString();
const command: typeof runDotsGoogle = async (dir, args, options) => {
  const account = basename(dirname(dir));
  const email = (duplicate ? "personal" : account) + "@example.test";
  if (args[0] === "auth") {
    options?.onOutput?.("stderr", Buffer.from("https://elsewhere.test/oauth\n" + authUrl.slice(0, 30)));
    options?.onOutput?.("stderr", Buffer.from(authUrl.slice(30) + "\n"));
    if (loginFails) throw new Error("raw provider message");
    return { status: "success", account: email };
  }
  const params = JSON.parse(args.at(-1)!);
  if (args.includes("getProfile")) return params.fields === "emailAddress" ? { emailAddress: email } : { historyId: "100" };
  if (args.includes("history")) return params.pageToken ? {
    historyId: "102", history: [{ messagesAdded: [{ message: { id: "second" } }, { message: { id: "first" } }] }],
  } : {
    historyId: params.startHistoryId, ...(params.startHistoryId === "100"
      ? { history: [{ messagesAdded: [{ message: { id: "first" } }] }], nextPageToken: "page-2" } : {}),
  };
  // 新邮件摘要：提醒里要能点名「谁 · 什么主题」，否则用户不知道该看哪封。
  if (args.includes("get") && args.includes("messages")) {
    const subject = ({ first: "Q4 发票请确认", second: "周会改到周四", third: "发票复核" } as Record<string, string>)[params.id as string] ?? "";
    return { payload: { headers: [{ name: "From", value: "\"财务部\" <finance@example.test>" }, { name: "Subject", value: subject },
      { name: "Date", value: mailDate }] } };
  }
  if (params.fields === "kind") return { kind: "calendar#events" };
  calendarApis += 1;
  return { items: [{ id: "meeting", summary: "公司例会", start: { dateTime: startsAt }, end: { dateTime: endsAt } }] };
};
const openBrowser = async (url: string) => { opened.push(url); };
const pickClient = async () => undefined;
const accounts = new DotsGoogleAccounts(authRoot, openBrowser, pickClient, [clientDirectory], command);
const monitors: DotsGoogleMonitor[] = [];
let paused = false;

try {
  await accounts.login("personal");
  await accounts.login("company");
  assert.deepEqual(opened, [authUrl, authUrl]);
  assert.equal(accounts.status().personal.connection?.email, "personal@example.test");
  assert.deepEqual(accounts.status().company.connection?.access, { gmail: { ready: true }, calendar: { ready: true } });

  loginFails = true;
  await accounts.login("personal");
  assert.equal(accounts.status().personal.connection?.email, "personal@example.test");
  assert.equal(accounts.status().personal.message, "操作失败，请检查网络和 gws 安装后重试。");
  loginFails = false;
  duplicate = true;
  await accounts.login("company");
  assert.equal(accounts.status().company.connection?.email, "company@example.test");
  assert.match(accounts.status().company.message ?? "", /邮箱已连接/);
  duplicate = false;

  const restarted = new DotsGoogleAccounts(authRoot, openBrowser, pickClient, [clientDirectory], command);
  const rules = normalizeDotsSettings({ google: {
    gmail: { accounts: ["personal"], intervalMinutes: 5 },
    calendar: { accounts: ["company"], mode: "daily", dailyTime: "08:45" },
  } }).google;
  const createMonitor = () => {
    const monitor = new DotsGoogleMonitor(restarted, () => rules, () => paused,
      notice => events.push({ ...notice }), command, () => clock);
    monitors.push(monitor);
    return monitor;
  };
  // Fresh instance executes immediately on runCycle() with no start() gate or local timer.
  let monitor = createMonitor();
  await monitor.runCycle();
  assert.equal(monitor.status().gmail.personal?.checkedAt, clock);
  assert.equal(monitor.status().calendar.company?.checkedAt, clock);
  assert.equal(events.length, 0);
  assert.equal(monitor.status().gmail.personal?.nextAt, new Date(2026, 10, 24, 8, 5).getTime());
  assert.equal(monitor.status().calendar.company?.nextAt, new Date(2026, 10, 24, 8, 45).getTime());
  assert.equal(isDotsGoogleScheduleStalled(rules.gmail, monitor.status().gmail.personal, false, new Date(2026, 10, 24, 8, 15).getTime()), false);
  assert.equal(isDotsGoogleScheduleStalled(rules.gmail, monitor.status().gmail.personal, false, new Date(2026, 10, 24, 8, 15, 1).getTime()), true);
  assert.equal(isDotsGoogleScheduleStalled(rules.gmail, monitor.status().gmail.personal, true, new Date(2026, 10, 24, 12, 0).getTime()), false);

  clock = new Date(2026, 10, 24, 8, 5).getTime();
  await monitor.runCycle();
  assert.equal(monitor.status().gmail.personal?.checkedAt, clock);
  assert.equal(monitor.status().gmail.personal?.nextAt, new Date(2026, 10, 24, 8, 10).getTime());
  assert.equal(events.length, 1);
  assert.equal(events[0].title, "Dots · 个人邮箱 · personal@example.test", "标题写明是哪个邮箱地址");
  assert.match(events[0].body, /收件箱有 2 封新邮件/, "正文保留封数");
  assert.deepEqual(events[0].body.split("\n").filter(line => line.startsWith("- ")),
    [`- ${stampOf(mailDate)} · 财务部 · 周会改到周四`, `- ${stampOf(mailDate)} · 财务部 · Q4 发票请确认`],
    "点名最新几封：时间 · 发件人 · 主题");
  assert.deepEqual(events[0].link, { label: "打开收件箱查看 →", href: "mybuddy://mailbox/personal%40example.test" },
    "带一个站内落点，打开就是该账号的邮箱");
  assert.equal(calendarApis, 1);

  clock = new Date(2026, 10, 24, 8, 10).getTime();
  paused = true;
  await monitor.runCycle();
  assert.equal(events.length, 1);
  paused = false;
  await monitor.runCycle();
  assert.equal(monitor.status().gmail.personal?.checkedAt, clock);
  assert.equal(events.length, 2);
  assert.match(events[1].title, /公司日历/);
  assert.match(events[1].body, /08:40.*公司例会/);
  await monitor.close();
  await restarted.login("company");
  clock += 60_000;
  monitor = createMonitor();
  await monitor.runCycle();
  assert.equal(events.length, 2);
  assert.equal(calendarApis, 1);

  // Unexpected top-level delivery/host failure surfaces instead of being silently swallowed.
  const failingMonitor = new DotsGoogleMonitor(
    restarted,
    () => ({ ...rules, gmail: { ...rules.gmail, intervalMinutes: 3 } }),
    () => false,
    () => { throw new Error("deliver boom"); },
    async (dir, args, options) => {
      if (args.includes("history")) {
        return { historyId: "103", history: [{ messagesAdded: [{ message: { id: "third" } }] }] };
      }
      return command(dir, args, options);
    },
    () => clock + 60_000,
  );
  monitors.push(failingMonitor);
  await assert.rejects(() => failingMonitor.runCycle(), /deliver boom/);
  console.log("PASS Dots Google browser authorization, account isolation, failed replacement recovery, independent checks, stalled detection, and observable errors");
} finally {
  await Promise.all(monitors.map(monitor => monitor.close()));
  await accounts.close();
  await rm(root, { recursive: true, force: true });
}
