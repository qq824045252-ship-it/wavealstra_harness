/**
 * #3 IMAP/CalDAV：真实 IMAP 协议（假服务端）、只读 EXAMINE/BODY.PEEK、CalDAV REPORT 解析、
 * 认证失败给应用专用密码提示。
 */
import { createServer, type Server } from "node:net";
import { ImapClient, decodeMailBody } from "../src/main/dots/residents/imap/ImapClient";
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
let mode: "normal" | "uid-last" | "no-search" | "empty" = "normal";
const server: Server = createServer(socket => {
  socket.setEncoding("utf8");
  socket.write("* OK fake imap ready\r\n");
  // 字面量长度必须与真实字节数一致：客户端按 `{N}` 精确读取字节。
  const literal = (head: string, block: string, tail = ""): void => {
    socket.write(`${head} {${Buffer.byteLength(block, "utf8")}}\r\n`);
    socket.write(block);
    if (tail) socket.write(tail);
  };
  const headerBlock = (subject: string, from: string, date: string): string =>
    `Subject: ${subject}\r\nFrom: ${from}\r\nDate: ${date}\r\n`;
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
        const exists = mode === "no-search" ? 3 : mode === "empty" ? 0 : 12;
        socket.write(`* ${exists} EXISTS\r\n* OK [READ-ONLY] EXAMINE completed\r\n`);
        socket.write(`${tag} OK EXAMINE done\r\n`);
      } else if (/\bUID SEARCH\b/iu.test(line)) {
        socket.write(mode === "no-search" || mode === "empty" ? "* SEARCH\r\n" : "* SEARCH 7 8 9\r\n");
        socket.write(`${tag} OK SEARCH done\r\n`);
      } else if (/BODY\.PEEK\[\]<0\.\d+>/iu.test(line)) {
        // 按需正文：uid 9 是 multipart + base64 的 UTF-8；uid 8 是 GBK + quoted-printable 的 HTML。
        const uid = /\bUID FETCH (\d+)\b/u.exec(line)?.[1] ?? "9";
        if (uid === "8") {
          literal("* 1 FETCH (UID 8 BODY[]<0>",
            "Content-Type: text/html; charset=\"gbk\"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>=B5=DA=D2=BB=B7=E2=D3=CA=BC=FE=D5=FD=CE=C4</p>\r\n", ")\r\n");
        } else {
          const text = "这封是汤洁萍转来的项目跟进邮件，正文包含项目编号 ZP260923CG214。";
          const base64 = Buffer.from(text, "utf8").toString("base64").replace(/(.{76})/gu, "$1\r\n");
          literal(`* 1 FETCH (UID 9 BODY[]<0>`,
            `Content-Type: multipart/alternative; boundary="B1"\r\n\r\n--B1\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64}\r\n--B1--\r\n`, ")\r\n");
        }
        socket.write(`${tag} OK FETCH done\r\n`);
      } else if (/\bUID FETCH\b/iu.test(line)) {
        if (mode === "uid-last") {
          literal("* 1 FETCH (BODY[HEADER.FIELDS (SUBJECT FROM DATE)]",
            headerBlock("周报确认", "boss@example.com", "Tue, 02 Dec 2026 10:00:00 +0800"), " UID 8)\r\n");
        } else {
          // 真实服务端只回请求到的 UID；测试按请求逐个回，UID 9 模拟「UID 在字面量之后」。
          const requested = (/(?:^|\s)UID FETCH ([\d,]+)/u.exec(line)?.[1] ?? "8,9").split(",").filter(Boolean);
          let seq = 0;
          for (const uid of requested) {
            seq += 1;
            if (uid === "9") {
              literal(`* ${seq} FETCH (BODY[HEADER.FIELDS (SUBJECT FROM DATE)]`,
                headerBlock("=?UTF-8?B?6Zi/6YeM5LqR5LyB5Lia6YKu566x?=", "hr@company.com", "Wed, 03 Dec 2026 09:00:00 +0800"), " UID 9)\r\n");
            } else {
              literal(`* ${seq} FETCH (UID ${uid} BODY[HEADER.FIELDS (SUBJECT FROM DATE)]`,
                headerBlock("周报确认", "boss@example.com", "Tue, 02 Dec 2026 10:00:00 +0800"), ")\r\n");
            }
          }
        }
        socket.write(`${tag} OK FETCH done\r\n`);
      } else if (/\bFETCH\b/iu.test(line)) {
        literal("* 2 FETCH (UID 7 BODY[HEADER.FIELDS (SUBJECT FROM DATE)]",
          headerBlock("第一封", "a@example.com", "Mon, 01 Dec 2026 09:00:00 +0800"), ")\r\n");
        literal("* 3 FETCH (UID 8 BODY[HEADER.FIELDS (SUBJECT FROM DATE)]",
          headerBlock("第二封", "b@example.com", "Tue, 02 Dec 2026 09:00:00 +0800"), ")\r\n");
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
  const box = await client.examine("INBOX");
  const uids = await client.searchRecent(2);
  const headers = await client.headers(uids);
  await client.logout();
  check("真实 IMAP 握手与登录", headers.length === 2 && headers[0]!.subject === "周报确认");
  check("RFC 2047 中文主题解码且尾部 UID 可用", headers[1]!.subject === "阿里云企业邮箱" && headers[1]!.uid === "9");
  check("EXAMINE 带回 INBOX 邮件数", box.exists === 12);
  check("只拉最近 N 封 UID", uids.join(",") === "8,9");
  check("只读：只用 EXAMINE 打开邮箱", seen.some(line => /\bEXAMINE\b/iu.test(line)));
  check("只读：取头部用 BODY.PEEK", seen.some(line => /BODY\.PEEK/iu.test(line)));
  check("没有 SELECT（会改已读状态）", !seen.some(line => /\bSELECT INBOX\b/iu.test(line)));

  mode = "uid-last";
  const lateClient = await ImapClient.open({ host: "127.0.0.1", port, secure: false, user: "me@example.com", password: "app-password" });
  await lateClient.login({ host: "127.0.0.1", port, secure: false, user: "me@example.com", password: "app-password" });
  await lateClient.examine("INBOX");
  const lateHeaders = await lateClient.headers(await lateClient.searchRecent(2));
  await lateClient.logout();
  check("UID 出现在字面量之后也能解析", lateHeaders.length === 1 && lateHeaders[0]!.uid === "8" && lateHeaders[0]!.subject === "周报确认");

  mode = "no-search";
  const noSearchClient = await ImapClient.open({ host: "127.0.0.1", port, secure: false, user: "me@example.com", password: "app-password" });
  await noSearchClient.login({ host: "127.0.0.1", port, secure: false, user: "me@example.com", password: "app-password" });
  const noSearchBox = await noSearchClient.examine("INBOX");
  const noSearchUids = await noSearchClient.searchRecent(2);
  const seqHeaders = await noSearchClient.headersBySequence(Math.max(1, noSearchBox.exists - 2 + 1), noSearchBox.exists);
  await noSearchClient.logout();
  check("SEARCH 为空时用 FETCH (UID) 兜底拿到 UID", noSearchUids.join(",") === "7,8" && noSearchBox.exists === 3);
  check("按序号直接取头部兜底", seqHeaders.length === 2 && seqHeaders[0]!.subject === "第一封");
  mode = "normal";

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
check("自检说明 INBOX 总封数", selfTest.checks.some(item => item.detail.includes("INBOX 共 12 封")));

mode = "no-search";
const fallbackResident = new ImapCaldavResident({
  settings: () => normalizeDotsImap({ enabled: true, accounts: [{ id: "a3", label: "只禁 SEARCH",
    imap: { host: "127.0.0.1", port, secure: false, user: "me@example.com" } }] }),
  secrets: async () => ({ a3: { password: "app-password" } }),
});
const fallbackTest = await fallbackResident.selfTest({ targetId: "a3" });
check("SEARCH 不可用时按序号兜底拉到邮件", fallbackTest.status === "pass" && fallbackTest.summary.includes("2 封邮件")
  && fallbackTest.checks.some(item => item.detail.includes("INBOX 共 3 封")));

mode = "empty";
const emptyResident = new ImapCaldavResident({
  settings: () => normalizeDotsImap({ enabled: true, accounts: [{ id: "a4", label: "空邮箱",
    imap: { host: "127.0.0.1", port, secure: false, user: "me@example.com" } }] }),
  secrets: async () => ({ a4: { password: "app-password" } }),
});
const emptyTest = await emptyResident.selfTest({ targetId: "a4" });
check("INBOX 为空时不再谎报 0 封可用，如实说明", emptyTest.status === "pass"
  && emptyTest.checks.some(item => item.detail.includes("INBOX 为空")));
mode = "normal";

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

// 按需读正文：主题关键词 → multipart + base64 的 UTF-8 正文。
const listing = await resident.read(new AbortController().signal) as {
  hint?: string; accounts: Array<{ mails?: Array<{ uid?: string }> }> };
check("列表回执带 UID 与正文读取提示", Boolean(listing.hint?.includes("mail")) && Boolean(listing.accounts[0]?.mails?.[0]?.uid));
const bodyBySubject = await resident.read(new AbortController().signal, { subject: "阿里云" }) as {
  accounts: Array<{ mail?: { uid: string; text: string } }> };
check("按主题关键词追读正文（multipart + base64）",
  bodyBySubject.accounts[0]?.mail?.uid === "9" && bodyBySubject.accounts[0]?.mail?.text.includes("ZP260923CG214") === true);

// 按 UID 追读正文：GBK + quoted-printable + HTML 去标签。
const bodyByUid = await resident.read(new AbortController().signal, { uid: "8" }) as {
  accounts: Array<{ mail?: { text: string } }> };
check("按 UID 追读正文（GBK + quoted-printable + HTML）", bodyByUid.accounts[0]?.mail?.text === "第一封邮件正文");

check("正文只读：用 BODY.PEEK[] 拉取", seen.some(line => /BODY\.PEEK\[\]<0\.\d+>/iu.test(line)));
check("正文读取不会标已读（没有 STORE）", !seen.some(line => /\bSTORE\b/iu.test(line)));

// 用户只说要正文、没给 UID 时，按话里点名的主题自动挑一封并取正文。
const autoBody = await resident.read(new AbortController().signal, { ask: "读一下阿里云那封邮件的正文，贴前两段" }) as {
  accounts: Array<{ mail?: { text: string } }> };
check("按用户原话自动挑邮件并取正文", autoBody.accounts[0]?.mail?.text.includes("ZP260923CG214") === true);

const longText = decodeMailBody(Buffer.from(`Content-Type: text/plain; charset=utf-8\r\n\r\n${"字".repeat(5000)}`, "utf8"), 100);
check("超长正文会截断并标记 truncated", longText.truncated && longText.text.length === 100);


await new Promise<void>(resolve => server.close(() => resolve()));

console.log(`\ndots-resident-imap: ${passed} checks PASS`);
