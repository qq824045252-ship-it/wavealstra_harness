/**
 * 「这封邮件要不要我回」：只认未读、直接发给我、有明确请求词、且我还没回的。
 * 宁可漏报，不把通知/票据/已回复的邮件塞进紧急待办。
 */
import { findActionableMails, type ActionableMailCandidate, type SentMailRef } from "../src/main/dots/briefing/MailActions";
import { formatActionableMails } from "../src/main/dots/briefing/BriefingFormats";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = new Date(2026, 11, 11, 21, 30, 0, 0).getTime();
const HOUR = 3_600_000;
const self = ["me@work.com", "me@home.com"];

const mail = (id: string, overrides: Partial<ActionableMailCandidate> = {}): ActionableMailCandidate => ({
  id, accountId: "acc-work", folderKind: "inbox", subject: "请确认图纸", snippet: "",
  fromAddress: "zhang@x.com", to: ["me@work.com"], receivedAt: now - 2 * HOUR,
  unread: true, messageId: `<${id}@x.com>`, ...overrides,
});
const sent = (overrides: Partial<SentMailRef> = {}): SentMailRef => ({
  accountId: "acc-work", subject: "Re: 请确认图纸", sentAt: now - HOUR, messageId: "<s-1@work.com>",
  inReplyTo: null, references: [], recipients: ["zhang@x.com"], ...overrides,
});

const find = (mails: ActionableMailCandidate[], sents: SentMailRef[] = []) =>
  findActionableMails({ mails, sent: sents, selfAddresses: self, now });

check("有明确请求词、直接发给我 → 算", find([mail("m1")]).length === 1 && find([mail("m1")])[0]!.reason === "请确认");
check("摘要里的请求词也算", find([mail("m1", { subject: "HGS 处理进度", snippet: "请尽快回复确认交货期" })]).length === 1);
check("英文请求也算", find([mail("m1", { subject: "Drawing review", snippet: "Could you review the drawing?" })]).length === 1);
check("已读不算", find([mail("m1", { unread: false })]).length === 0);
check("超过 24 小时不算", find([mail("m1", { receivedAt: now - 30 * HOUR })]).length === 0);
check("只发给别人的不算", find([mail("m1", { to: ["boss@work.com"] })]).length === 0);
check("发给自己不算", find([mail("m1", { fromAddress: "me@home.com" })]).length === 0);
check("no-reply 不算", find([mail("m1", { fromAddress: "no-reply@shop.com" })]).length === 0);
check("验证码/发票类不算", find([mail("m1", { subject: "请确认：您的验证码 123456" })]).length === 0
  && find([mail("m2", { subject: "请确认发票抬头" })]).length === 0);
check("归档的不算", find([mail("m1", { folderKind: "archive" })]).length === 0);
check("没有请求词的不算", find([mail("m1", { subject: "周报已发送", snippet: "本周进度见附件" })]).length === 0);

check("已经同线程回过的算已回", find([mail("m1")], [sent({ inReplyTo: "<m1@x.com>" })]).length === 0);
check("同主题回到原发件人的算已回", find([mail("m1")], [sent({ subject: "回复：请确认图纸" })]).length === 0);
check("回给了别人不算替我回", find([mail("m1")], [sent({ recipients: ["li@x.com"] })]).length === 1);
check("回信早于收到时间不算替我回", find([mail("m1")], [sent({ sentAt: now - 5 * HOUR, inReplyTo: "<m1@x.com>" })]).length === 1);

const many = [mail("a", { receivedAt: now - 1 * HOUR }), mail("b", { receivedAt: now - 3 * HOUR }),
  mail("c", { receivedAt: now - 5 * HOUR }), mail("d", { receivedAt: now - 4 * HOUR })];
const sorted = find(many);
check("按收到时间倒序并最多 3 条", sorted.length === 3 && sorted.map(item => item.id).join(",") === "a,b,d");

const text = formatActionableMails(find([mail("m1")]), now) ?? "";
check("排版：条数 + 时间 + 发件人 + 主题 + 原因", text.includes("1 封邮件等你回复：") && text.includes("19:30 zhang@x.com：请确认图纸（请确认）"));

console.log(`\ndots-mail-actions: ${passed} checks PASS`);
