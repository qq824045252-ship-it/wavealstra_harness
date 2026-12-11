/**
 * 「回音」判据：自己/自动地址/列表不进列表，线程与同主题回信销号，自动回复与退信不销号。
 * 设计见 docs/dots-waiting-for.md；这里把 3.1 / 3.2 的每一行都跑一遍。
 */
import {
  classifyRecipients, findEcho, normalizeSubject, sameThreadSubject,
  type IncomingMail, type OutgoingMail,
} from "../src/main/dots/waiting-for/EchoPolicy";
import { scanMailWaiting } from "../src/main/dots/waiting-for/MailWaiting";
import { normalizeDotsWaitingFor } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1;
  console.log(`  ✓ ${label}`);
};

const now = Date.parse("2026-12-11T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const self = ["me@work.com", "me@home.com"];

const outgoing = (overrides: Partial<OutgoingMail> = {}): OutgoingMail => ({
  id: "sent-1", accountId: "acc-work", subject: "周报确认", sentAt: now - 3 * DAY,
  messageId: "<m-1@work.com>", recipients: ["zhang@x.com"], ...overrides,
});
const incoming = (overrides: Partial<IncomingMail> = {}): IncomingMail => ({
  id: "in-1", accountId: "acc-work", subject: "Re: 周报确认", fromAddress: "zhang@x.com",
  receivedAt: now - 2 * DAY, messageId: "<r-1@x.com>", inReplyTo: "<m-1@work.com>", references: [], ...overrides,
});

// ---------------------------------------------------------------- 主题归一
check("Re:/回复: 前缀不算新信息", normalizeSubject("RE: 回复: 周报确认") === "周报确认");
check("空主题归一后为空", sameThreadSubject("", "") === false);

// ---------------------------------------------------------------- 收件人分类
check("发给真人 → 在等回音", classifyRecipients(["zhang@x.com"], self).eligible);
check("发给自己 → 不算", classifyRecipients(["me@home.com"], self).reason === "self-only");
check("发给 no-reply → 不算", classifyRecipients(["no-reply@shop.com"], self).reason === "automated-only");
check("发给 notifications → 不算", classifyRecipients(["notifications@github.com"], self).reason === "automated-only");
check("没有收件人 → 不算", classifyRecipients([], self).reason === "no-recipient");
check("自己 + no-reply 混着 → 也不算", classifyRecipients(["me@work.com", "no-reply@shop.com"], self).reason === "automated-only");
check("真人和 no-reply 混着 → 算", classifyRecipients(["zhang@x.com", "no-reply@shop.com"], self).eligible);
check("排除名单里的地址 → 不算", classifyRecipients(["zhang@x.com"], self, ["zhang@x.com"]).reason === "automated-only");
check("排除整个域名 → 不算", classifyRecipients(["news@mailer.x.com"], self, ["@mailer.x.com"]).reason === "automated-only");

// ---------------------------------------------------------------- 回音判定
const replied = findEcho(outgoing(), [incoming()]);
check("同线程回信（In-Reply-To）→ 已回音", replied.kind === "replied" && replied.via === "thread");
check("References 里带我方 Message-ID → 已回音",
  findEcho(outgoing(), [incoming({ inReplyTo: null, references: ["<m-1@work.com>"], subject: "换个主题" })]).kind === "replied");
check("原收件人回同主题（无线程头）→ 已回音",
  findEcho(outgoing(), [incoming({ inReplyTo: null, references: [] })]).kind === "replied");
check("别人回同主题 → 仍算没回音",
  findEcho(outgoing(), [incoming({ fromAddress: "lisi@x.com", inReplyTo: null })]).kind === "waiting");
check("回信早于发出 → 不算",
  findEcho(outgoing(), [incoming({ receivedAt: now - 10 * DAY })]).kind === "waiting");
check("别的账号收到同主题 → 不算",
  findEcho(outgoing(), [incoming({ accountId: "acc-home" })]).kind === "waiting");
check("自动回复不销号",
  findEcho(outgoing(), [incoming({ subject: "自动回复: 周报确认", inReplyTo: null })]).kind === "auto-replied");
check("Outlook 的 automatic reply 不销号",
  findEcho(outgoing(), [incoming({ subject: "Automatic reply: 周报确认", inReplyTo: null })]).kind === "auto-replied");
check("自动回复之后真人回了 → 仍算已回音",
  findEcho(outgoing(), [incoming({ subject: "自动回复: 周报确认", inReplyTo: null }),
    incoming({ id: "in-2", receivedAt: now - DAY })]).kind === "replied");
check("退信 → 投递失败，不算回音",
  findEcho(outgoing(), [incoming({ fromAddress: "MAILER-DAEMON@x.com", subject: "Undelivered Mail Returned to Sender",
    inReplyTo: "<m-1@work.com>" })]).kind === "bounced");
check("带尖括号/不带尖括号都认",
  findEcho(outgoing({ messageId: "m-1@work.com" }), [incoming({ inReplyTo: "<m-1@work.com>" })]).kind === "replied");

// ---------------------------------------------------------------- 扫一轮：为什么会误报
const sent: OutgoingMail[] = [
  outgoing({ id: "s-hello", messageId: "<s-hello@work.com>", subject: "你好，校友",
    recipients: ["alumni@zuaa.zju.edu.cn"], sentAt: now - 3 * DAY }),
  outgoing({ id: "s-self", messageId: "<s-self@work.com>", subject: "test",
    recipients: ["me@home.com"], sentAt: now - 3 * DAY }),
  outgoing({ id: "s-noreply", messageId: "<s-noreply@work.com>", subject: "test",
    recipients: ["no-reply@shop.com"], sentAt: now - 2 * DAY }),
  outgoing({ id: "s-lcd3", messageId: "<s-lcd3@work.com>", subject: "lcd3",
    recipients: ["li@x.com"], sentAt: now - 4 * DAY }),
  outgoing({ id: "s-old", messageId: "<s-old@work.com>", subject: "旧邮件",
    recipients: ["wang@x.com"], sentAt: now - 60 * DAY }),
  outgoing({ id: "s-done", messageId: "<s-done@work.com>", subject: "合同盖章",
    recipients: ["sun@x.com"], sentAt: now - 5 * DAY }),
];
const inbox: IncomingMail[] = [incoming({ id: "in-contract", subject: "Re: 合同盖章", fromAddress: "sun@x.com",
  messageId: "<r-9@x.com>", inReplyTo: "<s-done@work.com>", receivedAt: now - 2 * DAY })];
const scan = scanMailWaiting({ now, lookbackMs: 30 * DAY, sent, inbox, selfAddresses: self });
const keys = scan.items.map(item => item.key);
check("发给自己 / no-reply / 超窗 / 已回音都不进列表",
  keys.length === 2 && keys.includes("mail-sent:s-hello") && keys.includes("mail-sent:s-lcd3"));
check("排除账能解释每一条", scan.notes.sent === 6 && scan.notes.skippedSelf === 1
  && scan.notes.skippedAutomated === 1 && scan.notes.skippedStale === 1 && scan.notes.replied === 1);
check("进列表的事项带上收件人", scan.items.every(item => Boolean(item.to)) && scan.items[0]!.to === "alumni@zuaa.zju.edu.cn");
check("切换回看窗口会按窗口裁剪",
  scanMailWaiting({ now, lookbackMs: 1 * DAY, sent, inbox, selfAddresses: self }).items.length === 0);

// ---------------------------------------------------------------- 配置归一
const setting = normalizeDotsWaitingFor({ enabled: true, lookbackDays: 9999, ignoreRecipients: ["@x.com", "bad rule", "A@B.com", "@x.com"] });
check("回看天数被夹到 365 天", setting.lookbackDays === 365);
check("排除名单只留地址/域名并去重", setting.ignoreRecipients.join(",") === "@x.com,a@b.com");

console.log(`\ndots-waiting-echo: ${passed} checks PASS`);
