/**
 * #3 IMAP/CalDAV：真实 IMAP 协议（假服务端）、只读 EXAMINE/BODY.PEEK、CalDAV REPORT 解析、
 * 认证失败给应用专用密码提示。
 */
import { createServer, type Server } from "node:net";
import { ImapClient } from "../src/main/dots/residents/imap/ImapClient";
import { parseVevents, fetchCalDavEvents } from "../src/main/dots/residents/imap/CalDavClient";
import { ImapCaldavResident } from "../src/main/dots/residents/ImapCaldavResident";
import { normalizeDotsImap } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const seen: string[] = [];
let rejectLogin = false;
const server: Server = createServer(socket => {
  socket.setEncoding("utf8");
  socket.write("* OK fake imap ready\r\n");
  let buffer = "";
  socket.on("data", chunk => {
    buffer += String(chunk);
    let index = buffer.indexOf("\r\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      seen.push(line);
      const tag = line.split(" ")[0];
      if (/^\d* ?LOGIN/iu.test(line.replace(/^\S+ /u, "")) || /\bLOGIN\b/iu.test(line)) {
        socket.write(rejectLogin ? `${tag} NO [AUTHENTICATIONFAILED] invalid credentials\r\n` : `${tag} OK logged in\r\n`);
      } else if (/\bEXAMINE\b/iu.test(line)) {
        socket.write("* 12 EXISTS\r\n* OK [READ-ONLY] EXAMINE completed\r\n");
        socket.write(`${tag} OK EXAMINE done\r\n`);
      } else if (/\bUID SEARCH\b/iu.test(line)) {
        socket.write("* SEARCH 7 8 9\r\n");
        socket.write(`${tag} OK SEARCH done\r\n`);
      } else if (/\bUID FETCH\b/iu.test(line)) {
        socket.write("* 1 FETCH (UID 8 BODY[HEADER.FIELDS (SUBJECT FROM DATE)] {72}\r\n");
        socket.write("Subject: 周报确认\r\nFrom: boss@example.com\r\nDate: Tue, 02 Dec 2026 10:00:00 +0800\r\n)\r\n");
        socket.write(`${tag} OK FETCH done\r\n`);
      } else if (/\bLOGOUT\b/iu.test(line)) {
        socket.write(`* BYE bye\r\n${tag} OK LOGOUT done\r\n`);
        socket.end();
      } else {
        socket.write(`${tag} OK\r\n`);
      }
      index = buffer.indexOf("\r\n");
    }
  });
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

try {
  const client = await ImapClient.open({ host: "127.0.0.1", port, secure: false, user: "me@example.com", password: "app-password" });
  await client.login({ host: "127.0.0.1", port, secure: false, user: "me@example.com", password: "app-password" });
  await client.examine("INBOX");
  const uids = await client.searchRecent(2);
  const headers = await client.headers(uids);
  await client.logout();
  check("真实 IMAP 握手与登录", headers.length === 1 && headers[0]!.subject === "周报确认");
  check("只拉最近 N 封 UID", uids.join(",") === "8,9");
  check("只读：只用 EXAMINE 打开邮箱", seen.some(line => /\bEXAMINE\b/iu.test(line)));
  check("只读：取头部用 BODY.PEEK", seen.some(line => /BODY\.PEEK/iu.test(line)));
  check("没有 SELECT（会改已读状态）", !seen.some(line => /\bSELECT INBOX\b/iu.test(line)));

  rejectLogin = true;
  const bad = await ImapClient.open({ host: "127.0.0.1", port, secure: false, user: "me@example.com", password: "wrong" });
  let message = "";
  try { await bad.login({ host: "127.0.0.1", port, secure: false, user: "me@example.com", password: "wrong" }); }
  catch (error) { message = error instanceof Error ? error.message : String(error); }
  await bad.logout();
  check("登录被拒会明确报错", message.includes("IMAP 登录失败"));
  rejectLogin = false;
} finally {
  // 服务端保持开放到文件末尾的 resident 自检跑完，再关闭（见末尾）。
}

const ical = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20261205T100000Z\r\nDTEND:20261205T110000Z\r\nSUMMARY:周会\r\nEND:VEVENT\r\n"
  + "BEGIN:VEVENT\r\nDTSTART:20261206T140000Z\r\nSUMMARY:客户沟通\r\nEND:VEVENT\r\nEND:VCALENDAR";
const events = parseVevents(ical);
check("解析 iCalendar 事件", events.length === 2 && events[0]!.title === "周会" && events[0]!.start === "20261205T100000Z");

const resident = new ImapCaldavResident({
  settings: () => normalizeDotsImap({ enabled: true, accounts: [{ id: "a1", label: "工作邮箱",
    imap: { host: "127.0.0.1", port, secure: false, user: "me@example.com" }, caldav: { url: "https://cal.example.com/" } }] }),
  secrets: async () => ({ a1: { password: "app-password", caldavPassword: "cal-pass" } }),
  calDavHttp: async () => ({ status: 200, text: `<multistatus><calendar-data>${ical.replace(/</gu, "&lt;")}</calendar-data></multistatus>` }),
});
const selfTest = await resident.selfTest({ targetId: "a1" });
check("自检通过并说明只读", selfTest.status === "pass" && selfTest.checks.some(item => item.detail.includes("不会标记已读")));
check("自检带邮件与日程样例", (selfTest.samples?.length ?? 0) >= 2);

const noPassword = new ImapCaldavResident({
  settings: () => normalizeDotsImap({ enabled: true, accounts: [{ id: "a2", label: "没密码",
    imap: { host: "127.0.0.1", port, secure: false, user: "me@example.com" } }] }),
  secrets: async () => ({}),
});
const missing = await noPassword.selfTest({ targetId: "a2" });
check("没有保存密码时给明确提示", missing.status === "fail" && Boolean(missing.remediation?.includes("应用专用密码")));

const caldav = await fetchCalDavEvents({ url: "https://cal.example.com/", user: "me", password: "p",
  http: async (_url, init) => {
    check("CalDAV 用 REPORT 且带 Basic 认证", init.method === "REPORT" && String((init.headers as Record<string, string>).authorization).startsWith("Basic "));
    return { status: 200, text: `<calendar-data>${ical.replace(/</gu, "&lt;")}</calendar-data>` };
  } });
check("CalDAV 拉回日程", caldav.length === 2 && caldav[1]!.title === "客户沟通");

await new Promise<void>(resolve => server.close(() => resolve()));

console.log(`\ndots-resident-imap: ${passed} checks PASS`);
