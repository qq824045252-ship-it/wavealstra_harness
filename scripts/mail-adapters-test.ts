import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  buildImapOptions,
  buildSmtpOptions,
  collectAttachmentMeta,
  decodeImapText,
  decodeQuotedPrintable,
  envelopeToMessageWrite,
  findBodyPartIds,
  findBodyParts,
  folderKindOf,
  friendlyImapError,
  nextFetchStart,
  pickSyncFolders,
  snippetFromBytes,
  structureHasAttachments,
  attachImapErrorGuard,
} from "../src/main/mail/adapters/ImapSmtpAdapter";
import { MAIL_BODY_CHAR_LIMIT, nextBackoffMs, snippetOf, truncateBody } from "../src/main/mail/adapters/MailAdapter";
import { MAIL_DRAFT_SYSTEM_PROMPT, renderMailDraftContext } from "../src/main/mail/MailDraftPrompt";
import { EMPTY_OAUTH_CONFIG, mergeOAuthConfig, readMailOAuthConfig, saveMailOAuthConfig } from "../src/main/mail/MailOAuthConfig";
import { createGwsRequester, gwsArgsForRequest } from "../src/main/mail/adapters/gwsTransport";
import { GoogleMailAdapter } from "../src/main/mail/adapters/GoogleMailAdapter";
import { discoverMailServer } from "../src/main/mail/MailServerDiscovery";
import type { MailAccount } from "../src/shared/mail-domain";

/**
 * IMAP/SMTP 适配器的纯逻辑：连接参数（含 163 的 ID 握手与 TLS 约束）、
 * 文件夹归类、增量起点、信封映射、错误话术与退避节奏。不联网。
 */

function account(patch: Partial<MailAccount> = {}): MailAccount {
  return {
    id: "acct-1",
    groupId: null,
    groupName: null,
    label: "公司邮箱",
    email: "me@company.com",
    username: "me@company.com",
    providerKey: "exmail.qq.com",
    providerLabel: "腾讯企业邮箱",
    protocol: "imap",
    imap: { host: "imap.exmail.qq.com", port: 993, secure: true },
    smtp: { host: "smtp.exmail.qq.com", port: 465, secure: true },
    oauth: null,
    color: null,
    allowDotsRead: false,
    syncEnabled: true,
    status: "idle",
    lastSyncAt: null,
    lastError: null,
    unread: 0,
    createdAt: 0,
    ...patch,
  };
}

// 1. IMAP 连接参数
const imap = buildImapOptions(account(), { password: "auth-code" });
assert.equal(imap.host, "imap.exmail.qq.com");
assert.equal(imap.port, 993);
assert.equal(imap.secure, true);
assert.equal(imap.auth.user, "me@company.com");
assert.ok(imap.clientInfo && imap.clientInfo.name === "MyBuddy", "必须带 RFC 2971 ID 的 clientInfo（163 的 Unsafe Login 就靠它）");
assert.equal(imap.doSTARTTLS, false, "993 直连 TLS 不需要 STARTTLS");
assert.equal(imap.disableAutoIdle, true, "轮询式同步不开 IDLE");

const starttls = buildImapOptions(account({ imap: { host: "imap.zju.edu.cn", port: 143, secure: false } }), { password: "x" });
assert.equal(starttls.doSTARTTLS, true, "非 993 端口一律走 STARTTLS，绝不明文 LOGIN");

assert.throws(() => buildImapOptions(account({ imap: null }), { password: "x" }), /IMAP 服务器/);
assert.throws(() => buildImapOptions(account(), {}), /授权码/);
assert.throws(
  () => buildImapOptions(account({ imap: { host: "h", port: 110, secure: false } }), { password: "x" }),
  /993/,
  "既非 TLS 也非 STARTTLS 的端口直接拒绝",
);
assert.equal(buildImapOptions(account({ username: "custom-login" }), { password: "x" }).auth.user, "custom-login", "企业邮别名优先于邮箱地址");

// 2. SMTP 参数
const smtp = buildSmtpOptions(account(), { password: "auth-code" });
assert.equal(smtp.port, 465);
assert.equal(smtp.secure, true);
assert.equal(smtp.requireTLS, false);

const zju = buildSmtpOptions(
  account({ smtp: { host: "smtp.zju.edu.cn", port: 994, secure: true } }),
  { password: "x" },
);
assert.equal(zju.port, 994, "浙大 994 直连 TLS");
assert.equal(zju.secure, true);

const office = buildSmtpOptions(
  account({ smtp: { host: "smtp.office365.com", port: 587, secure: false, requireTls: true } }),
  { password: "x" },
);
assert.equal(office.secure, false);
assert.equal(office.requireTLS, true, "587 必须 STARTTLS");

assert.throws(
  () => buildSmtpOptions(account({ smtp: { host: "h", port: 25, secure: false, requireTls: false } }), { password: "x" }),
  /465|587/,
);
assert.throws(() => buildSmtpOptions(account({ smtp: null }), { password: "x" }), /SMTP/);

// 3. 文件夹归类
assert.equal(folderKindOf({ path: "INBOX", specialUse: undefined, flags: new Set() } as never), "inbox");
assert.equal(folderKindOf({ path: "Sent Messages", specialUse: "\\Sent", flags: new Set() } as never), "sent");
assert.equal(folderKindOf({ path: "已发送", specialUse: undefined, flags: new Set(["\\Sent"]) } as never), "sent", "special-use 回退到 flags");
assert.equal(folderKindOf({ path: "Spam", specialUse: "\\Junk", flags: new Set() } as never), "junk");
assert.equal(folderKindOf({ path: "项目部", specialUse: undefined, flags: new Set() } as never), "folder");

const picked = pickSyncFolders([
  { path: "INBOX", specialUse: undefined, flags: new Set(), name: "收件箱" },
  { path: "Sent", specialUse: "\\Sent", flags: new Set(), name: "已发送" },
  { path: "Drafts", specialUse: "\\Drafts", flags: new Set(), name: "草稿" },
] as never);
assert.deepEqual(picked.map(mailbox => mailbox.path), ["INBOX", "Sent"], "只同步收件箱与已发送");

// 4. 增量起点
assert.equal(nextFetchStart({ exists: 1000, lastUid: 0, limit: 50 }), 951, "首次只取最近 50 封");
assert.equal(nextFetchStart({ exists: 1000, lastUid: 900, limit: 50 }), 901, "有游标从 lastUid + 1 开始");
assert.equal(nextFetchStart({ exists: 1000, lastUid: 900, limit: 50, full: true }), 951, "全量重扫忽略游标");
  assert.equal(nextFetchStart({ exists: 0, lastUid: 0, limit: 50 }), 1, "空邮箱不越界");

  // 4b. BODYSTRUCTURE：附件标记、正文 part 与摘要都从结构里拿，列表不下载正文
  const structure = {
    type: "multipart/mixed",
    childNodes: [
      {
        type: "multipart/alternative",
        childNodes: [
          { part: "1.1", type: "text/plain", size: 800 },
          { part: "1.2", type: "text/html", size: 1600 },
        ],
      },
      {
        part: "2",
        type: "application/pdf",
        disposition: "attachment",
        dispositionParameters: { filename: "发票.pdf" },
        size: 20480,
      },
    ],
  };
  assert.equal(structureHasAttachments(structure), true, "结构里有附件 disposition 就标附件");
  assert.deepEqual(findBodyPartIds(structure), { text: "1.1", html: "1.2" }, "纯文本与 HTML part 各取第一个");
  assert.deepEqual(collectAttachmentMeta(structure), [{
    filename: "发票.pdf",
    mimeType: "application/pdf",
    sizeBytes: 20480,
    contentId: null,
    partId: "2",
  }], "附件只留元数据与 part 号，内容等按需拉");
  assert.equal(snippetFromBytes(Buffer.from("  第一行\n\n第二行\t结尾"), 240), "第一行 第二行 结尾", "摘要压成一行并去空白");

  // 5. 信封 → 入库行
const mapped = envelopeToMessageWrite("INBOX", "inbox", {
  uid: 42,
  size: 2048,
  flags: new Set(["\\Seen", "\\Flagged"]),
  envelope: {
    subject: "Q4 发票",
    date: new Date("2026-12-01T08:00:00Z"),
    messageId: "<abc@company.com>",
    inReplyTo: "<parent@company.com>",
    from: [{ name: "财务部", address: "finance@company.com" }],
    to: [{ name: "我", address: "me@company.com" }],
    cc: [],
  },
});
assert.ok(mapped);
assert.equal(mapped.uid, "42");
assert.equal(mapped.subject, "Q4 发票");
assert.equal(mapped.fromName, "财务部");
assert.equal(mapped.fromAddress, "finance@company.com");
assert.equal(mapped.isRead, true, "\\Seen → 已读");
assert.equal(mapped.isStarred, true, "\\Flagged → 星标");
assert.equal(mapped.receivedAt, Date.parse("2026-12-01T08:00:00Z"));
assert.equal(mapped.messageId, "<abc@company.com>");
assert.deepEqual(mapped.to, [{ name: "我", address: "me@company.com" }]);
assert.equal(envelopeToMessageWrite("INBOX", "inbox", { uid: 0 }), null, "没有 UID 的消息不入库");

// 6. 错误话术
assert.match(friendlyImapError("NO [AUTHENTICATIONFAILED] Unsafe Login"), /IMAP ID/);
assert.match(friendlyImapError("Error: Invalid credentials (Failure)"), /授权码/);
assert.match(friendlyImapError("self signed certificate in certificate chain"), /证书/);
assert.match(friendlyImapError("connect ETIMEDOUT 1.2.3.4:993"), /网络|代理/);
assert.match(
  friendlyImapError("Client network socket disconnected before secure TLS connection was established"),
  /TLS 握手/,
  "TLS 被重置要给出「端口/代理/DNS」的排查方向，而不是当成密码错误",
);
assert.match(friendlyImapError("getaddrinfo ENOTFOUND imap.example.com"), /解析不到|DNS/);

// 7. 正文截断与摘要
const long = "第一行内容\n" + "字".repeat(5000);
const body = truncateBody(long, "<p>html</p>");
assert.equal(body.truncated, false, "普通长邮件不再截断");
assert.equal(body.text.length, long.length, "正文完整返回");
assert.equal(body.html, "<p>html</p>", "完整正文同时保留 HTML");
const pathological = truncateBody("字".repeat(MAIL_BODY_CHAR_LIMIT + 10), "<p>x</p>");
assert.equal(pathological.truncated, true, "只有病态超长正文才兜底截断");
assert.equal(truncateBody("短正文", "<b>ok</b>").html, "<b>ok</b>");
assert.equal(snippetOf("\n  \n  今天下午三点开会\n第二行"), "今天下午三点开会");

// 8. 退避节奏
assert.equal(nextBackoffMs(0), 30_000);
assert.equal(nextBackoffMs(1), 60_000);
assert.equal(nextBackoffMs(20), 60 * 60_000, "退避 1 小时封顶");

// 9. AI 起草的提示词上下文
const draftContext = renderMailDraftContext({
  subject: "Q4 发票请确认",
  from: "finance@company.com",
  body: "本季度发票见附件，请确认后回复。",
  intent: "确认已收到并说明周五前反馈",
  tone: "formal",
});
assert.match(draftContext, /发件人：finance@company\.com/);
assert.match(draftContext, /主题：Q4 发票请确认/);
assert.match(draftContext, /语气：正式商务/);
assert.match(draftContext, /用户希望回复的要点：确认已收到并说明周五前反馈/);
assert.match(draftContext, /原始正文：\n本季度发票见附件/);
const longDraft = renderMailDraftContext({ subject: "s", from: "f", body: "字".repeat(3_000), tone: "concise" });
assert.ok(longDraft.length < 1_400, "长邮件正文会截断，不把整封塞进提示词");
assert.equal(renderMailDraftContext({ subject: "", from: "", body: "", tone: "friendly" }).includes("（正文为空，只有主题）"), true);
assert.match(MAIL_DRAFT_SYSTEM_PROMPT, /只输出邮件正文/);
assert.match(MAIL_DRAFT_SYSTEM_PROMPT, /不要编造/);

// 10. OAuth 默认值合并：账号级覆盖 > 全局默认
const oauthConfig = {
  google: { clientId: "global-google", clientSecret: "", tenantId: "", proxyUrl: "" },
  microsoft: { clientId: "global-ms", clientSecret: "", tenantId: "common", proxyUrl: "" },
};
assert.deepEqual(mergeOAuthConfig(oauthConfig, "google", undefined), {
  clientId: "global-google", clientSecret: "", tenantId: "", proxyUrl: "",
}, "没有覆盖项时用全局默认");
assert.equal(mergeOAuthConfig(oauthConfig, "google", { clientId: "mine" }).clientId, "mine", "账号级 Client ID 优先");
assert.equal(mergeOAuthConfig(oauthConfig, "google", { clientId: "   " }).clientId, "global-google", "空白覆盖视为未填");
assert.equal(mergeOAuthConfig(oauthConfig, "microsoft", { tenantId: "contoso" }).tenantId, "contoso");
assert.deepEqual(mergeOAuthConfig(EMPTY_OAUTH_CONFIG, "microsoft", undefined), {
  clientId: "", clientSecret: "", tenantId: "", proxyUrl: "",
}, "空配置不编造默认值");

async function gwsChecks(): Promise<void> {
  // 11. gws 通道：REST 路径 → CLI 命令、失败话术、免凭据判定
  const listArgs = gwsArgsForRequest({ path: "/messages", query: { q: "in:inbox", maxResults: 10 } });
  assert.deepEqual(listArgs.slice(0, 5), ["gmail", "users", "messages", "list", "--params"]);
  assert.deepEqual(JSON.parse(listArgs[5]), { userId: "me", q: "in:inbox", maxResults: 10 });

  const getArgs = gwsArgsForRequest({ path: "/messages/abc%2F1", query: { format: "metadata", metadataHeaders: ["Subject"] } });
  assert.deepEqual(getArgs.slice(0, 5), ["gmail", "users", "messages", "get", "--params"]);
  assert.equal(JSON.parse(getArgs[5]).id, "abc/1", "路径里的 id 会解码");

  const sendArgs = gwsArgsForRequest({ path: "/messages/send", method: "POST", body: '{"raw":"x"}' });
  assert.deepEqual(sendArgs.slice(0, 5), ["gmail", "users", "messages", "send", "--params"]);
  assert.equal(sendArgs.at(-2), "--json");
  assert.equal(sendArgs.at(-1), '{"raw":"x"}');

  const modifyArgs = gwsArgsForRequest({ path: "/messages/m1/modify", method: "POST", body: '{"addLabelIds":["UNREAD"]}' });
  assert.deepEqual(modifyArgs.slice(0, 5), ["gmail", "users", "messages", "modify", "--params"]);
  assert.equal(JSON.parse(modifyArgs[5]).id, "m1");

  const attachmentArgs = gwsArgsForRequest({ path: "/messages/m1/attachments/a1" });
  assert.deepEqual(attachmentArgs.slice(0, 6), ["gmail", "users", "messages", "attachments", "get", "--params"]);
  assert.deepEqual(JSON.parse(attachmentArgs[6]), { userId: "me", messageId: "m1", id: "a1" });

  assert.deepEqual(gwsArgsForRequest({ path: "/labels" }).slice(0, 5), ["gmail", "users", "labels", "list", "--params"]);
  assert.deepEqual(gwsArgsForRequest({ path: "/profile" }).slice(0, 4), ["gmail", "users", "getProfile", "--params"]);
  assert.throws(() => gwsArgsForRequest({ path: "/unknown/thing" }), /不支持/);

  const okRequester = createGwsRequester(async () => ({ code: 0, stdout: '{"messages":[]}', stderr: "" }));
  assert.deepEqual(await okRequester({ path: "/messages" }), { ok: true, status: 200, json: { messages: [] }, text: '{"messages":[]}' });

  const expiredRequester = createGwsRequester(async () => ({
    code: 1, stdout: "", stderr: "invalid_grant: Token has been expired or revoked.",
  }));
  const expired = await expiredRequester({ path: "/messages" });
  assert.equal(expired.ok, false);
  assert.match(expired.text, /授权已过期|重新/);

  const missingRequester = createGwsRequester(async () => ({ code: 1, stdout: "", stderr: "spawn gws ENOENT" }));
  assert.match((await missingRequester({ path: "/messages" })).text, /没有找到 gws/);

  // 12. gws 模式下的 Gmail 适配器：凭据判定 + 标签/邮件映射
  const gwsAccount = account({
    id: "gws-1", protocol: "google", providerKey: "gws", providerLabel: "Gmail · 本机 gws",
    imap: null, smtp: null, email: "me@gmail.com", username: "me@gmail.com",
  });
  const oauthAccount = account({ id: "oauth-1", protocol: "google", providerKey: "gmail.com", imap: null, smtp: null });
  const gwsAdapter = new GoogleMailAdapter({
    requester: async (request) => {
      if (request.path === "/labels") {
        return {
          ok: true, status: 200, text: "",
          json: { labels: [
            { id: "INBOX", name: "Inbox", type: "system", messagesUnread: 3, messagesTotal: 12 },
            { id: "SENT", name: "Sent", type: "system", messagesUnread: 0, messagesTotal: 4 },
          ] },
        };
      }
      if (request.path === "/messages") {
        return { ok: true, status: 200, text: "", json: { messages: [{ id: "m-1" }] } };
      }
      if (request.path === "/messages/m-1") {
        return {
          ok: true, status: 200, text: "",
          json: {
            id: "m-1", labelIds: ["INBOX", "UNREAD"], internalDate: "1796846312000",
            payload: { headers: [
              { name: "Subject", value: "Q4 发票请确认" },
              { name: "From", value: "财务部 <finance@company.com>" },
              { name: "Date", value: "Tue, 09 Dec 2026 10:00:00 +0800" },
            ] },
          },
        };
      }
      return { ok: true, status: 200, text: "", json: {} };
    },
  });
  assert.equal(gwsAdapter.requiresCredentials(gwsAccount), false, "gws 账号不需要 Token");
  assert.equal(gwsAdapter.requiresCredentials(oauthAccount), true, "OAuth 账号必须有 Token");
  const gwsFolders = await gwsAdapter.listFolders(gwsAccount, {});
  assert.equal(gwsFolders.find((folder) => folder.path === "INBOX")?.kind, "inbox");
  assert.equal(gwsFolders.find((folder) => folder.path === "SENT")?.kind, "sent");
  const gwsSynced = await gwsAdapter.sync(gwsAccount, {}, { limit: 5, cursors: [] });
  assert.ok(gwsSynced.messages.length >= 1, "gws 通道能产出邮件");
  assert.equal(gwsSynced.messages[0].subject, "Q4 发票请确认");
  assert.equal(gwsSynced.messages[0].fromAddress, "finance@company.com");
  assert.equal(gwsSynced.messages[0].isRead, false, "UNREAD 标签 → 未读");

  // 13. 服务器识别：预设优先，企业域名按 MX 反推（阿里企业邮走这条）
  const mxForCompany = async (domain: string) =>
    domain === "company.com" ? [{ exchange: "mx1.mxhichina.com", priority: 10 }] : [];
  const aliyun = await discoverMailServer("me@company.com", mxForCompany);
  assert.equal(aliyun?.provider, "阿里企业邮箱");
  assert.equal(aliyun?.host, "imap.qiye.aliyun.com");
  assert.equal(aliyun?.port, 993);
  assert.equal(aliyun?.smtp?.host, "smtp.qiye.aliyun.com");
  assert.equal(aliyun?.source, "mx", "自建域名标成 MX 反推");
  const qq = await discoverMailServer("me@qq.com", mxForCompany);
  assert.equal(qq?.source, "preset");
  assert.equal(qq?.host, "imap.qq.com");
  assert.equal(await discoverMailServer("me@nowhere.dev", async () => []), null, "查不到 MX 就老实返回 null");
  assert.equal(await discoverMailServer("me@broken.dev", async () => { throw new Error("ENOTFOUND"); }), null, "DNS 失败不抛错");
  assert.equal(await discoverMailServer("not-an-email", mxForCompany), null);

  // 浙大校友邮箱：按官方「专用密码生成」页的参数（IMAP 993 / SMTP 994，SSL）。
  const alumni = await discoverMailServer("someone@zuaa.zju.edu.cn", mxForCompany);
  assert.equal(alumni?.host, "imap.zuaa.zju.edu.cn");
  assert.equal(alumni?.port, 993);
  assert.equal(alumni?.smtp?.host, "smtp.zuaa.zju.edu.cn");
  assert.equal(alumni?.smtp?.port, 994);
  assert.equal(alumni?.smtp?.secure, true);
  assert.match(alumni?.authGuide ?? "", /授权码/, "校友邮箱必须用授权码登录");
  assert.match(alumni?.authGuide ?? "", /imap\.zju\.edu\.cn/, "说明里给出 TLS 被重置时的备用主机");
  const zju = await discoverMailServer("someone@zju.edu.cn", mxForCompany);
  assert.equal(zju?.host, "imap.zju.edu.cn", "浙大主邮箱仍是 imap.zju.edu.cn");
  assert.equal(zju?.smtp?.port, 994);

}

// ---- 正文解码 + 连接错误兜底（线上两个真实故障的回归） ----
{
  // 1. BODYSTRUCTURE 快路径拿到的是**未解码**段：QP 必须还原，软换行必须丢掉。
  const utf8Qp = Buffer.from("=E5=8F=B7 =E9=82=AE=E4=BB=B6=\r\n=E9=80=9A=E7=9F=A5", "latin1");
  assert.equal(decodeImapText(utf8Qp, "quoted-printable", "utf-8"), "号 邮件通知", "QP 还原中文并丢掉软换行");
  assert.equal(decodeImapText(Buffer.from("=D6=D0", "latin1"), "quoted-printable", "gb2312"), "中", "gb2312 走 gb18030 解码");
  assert.equal(decodeImapText(Buffer.from(Buffer.from("电子发票").toString("base64"), "ascii"), "base64", "utf-8"), "电子发票", "base64 段先解码再按 charset 转文本");
  assert.equal(decodeImapText(Buffer.from("plain text", "utf8"), "7bit", ""), "plain text", "7bit 原样返回");
  assert.equal(decodeQuotedPrintable(Buffer.from("a=3Db", "latin1")).toString("utf8"), "a=b", "=3D 还原成 =");
  assert.equal(decodeImapText(Buffer.alloc(0), "quoted-printable", "utf-8"), "", "空段不抛错");
  // 12306 / 银行账单常见「声明 utf-8、字节其实是 GBK」：靠替换字符比例自动纠正。
  const gbkBytes = Buffer.from([0xcd, 0xa8, 0xd6, 0xaa, 0xd3, 0xca, 0xbc, 0xfe]);
  assert.equal(decodeImapText(gbkBytes, "7bit", "utf-8"), "通知邮件", "声明 utf-8 实际 GBK 时自动按 gb18030 纠正");
  assert.equal(decodeImapText(Buffer.from("通知邮件", "utf8"), "7bit", "utf-8"), "通知邮件", "真 utf-8 不会被误换");

  // 2. part 引用要带编码与字符集，否则解码时无从下手。
  const parts = findBodyParts({ childNodes: [
    { part: "1", type: "text/plain", encoding: "quoted-printable", parameters: { charset: "gb2312" } },
    { part: "2", type: "text/html", encoding: "base64", parameters: { charset: "utf-8" } },
  ] });
  assert.deepEqual(parts, {
    text: { partId: "1", encoding: "quoted-printable", charset: "gb2312" },
    html: { partId: "2", encoding: "base64", charset: "utf-8" },
  }, "findBodyParts 带上传输编码与字符集");
  assert.deepEqual(findBodyPartIds({ childNodes: [{ part: "1.1", type: "text/plain" }, { part: "1.2", type: "text/html" }] }),
    { text: "1.1", html: "1.2" }, "旧接口仍只回 part 编号");

  // 3. imapflow 的 socket 超时走 'error'：没有监听者会抛成主进程未捕获异常（线上直接崩溃）。
  let captured: Error | null = null;
  const fake = attachImapErrorGuard(new EventEmitter(), (error) => { captured = error; });
  assert.doesNotThrow(() => fake.emit("error", new Error("Socket timeout")), "socket 超时不再抛到进程顶层");
  assert.equal((captured as Error | null)?.message, "Socket timeout", "错误被兜住，交给上层丢弃连接");
}

void gwsChecks()
  .then(() => console.log("PASS mail-adapters: IMAP ID 握手、TLS 约束、文件夹归类、增量起点、信封映射、正文解码与连接错误兜底符合预期"))
  .catch((error) => { console.error(error); process.exitCode = 1; });
