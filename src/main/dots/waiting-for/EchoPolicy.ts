/**
 * 「有没有回音」的判据：纯函数，不做任何 IO。
 *
 * 设计说明见 `docs/dots-waiting-for.md`。一句话版本：
 * 回音 = 我发出去、明确在等对方回应的一件事，收到了来自对方的、可验证的响应。
 *
 * 判据只认三样东西：收件人是谁（`To`）、有没有线程头、收件箱里有没有对应的回信。
 * 不猜语义，也不看正文；判断不了的宁可不报。
 */

/** 发件箱里待判的一封邮件。 */
export interface OutgoingMail {
  id: string;
  accountId: string;
  subject: string;
  /** 发出时间（服务器时间）。 */
  sentAt: number;
  messageId: string | null;
  /** `To` 里的地址（比较前统一小写去空白）。 */
  recipients: readonly string[];
}

/** 同账号收件箱里的一封候选回信。 */
export interface IncomingMail {
  id: string;
  accountId: string;
  subject: string;
  fromAddress: string;
  receivedAt: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: readonly string[];
}

export type EchoVerdict =
  | { kind: "replied"; via: "thread" | "sender"; mailId: string; at: number; from: string }
  | { kind: "bounced"; mailId: string; at: number; from: string }
  | { kind: "auto-replied"; mailId: string; at: number; from: string }
  | { kind: "waiting" };

export type RecipientSkip = "no-recipient" | "self-only" | "automated-only";

export interface RecipientClass {
  /** 真正该回应的人（已小写）。 */
  humans: string[];
  eligible: boolean;
  reason?: RecipientSkip;
}

/** 回复必须比发出晚这么久，容忍两端时钟漂移。 */
const REPLY_GRACE_MS = 60_000;

/**
 * 自动地址的本地部分：按设计不回信的机器邮箱。
 * 故意只收窄名单：`support@` / `info@` / `contact@` 后面通常有真人，不在此列。
 */
const AUTOMATED_LOCAL = /^(?:no[._-]?reply|do[._-]?not[._-]?reply|donotreply|mailer[._-]?daemon|postmaster|bounce[s]?|notifications?|notify|alerts?|auto[._-]?reply|autoreply|autoresponder|robot)$/iu;

const BOUNCE_FROM = /^(?:mailer[._-]?daemon|postmaster|mail[._-]?daemon)@/iu;
const BOUNCE_SUBJECT = /(?:undelivered|delivery status notification|delivery has failed|mail delivery (?:failed|subsystem)|returned mail|failure notice|退信|投递失败|无法投递|发送失败)/iu;

/** 自动回复的主题特征：中文客户端、Outlook、Gmail、Exchange 各取一条常见写法。 */
const AUTO_REPLY_SUBJECT = /(?:自动回复|自动答复|自動回覆|automatic reply|auto[._-]?reply|autoreply|out of office|away from (?:my|the) office|正在休假|休假中|不在办公室|出差中)/iu;

/** 自动回复常见前缀：比对主题前先剥掉，否则「自动回复: 你好」永远匹配不上「你好」。 */
const AUTO_REPLY_PREFIX = /^\s*(?:【?\s*(?:自动回复|自动答复|自動回覆)\s*】?|(?:automatic reply|auto[._-]?reply|autoreply))\s*[:：]?\s*/iu;

const SUBJECT_PREFIX = /^(?:(?:re|fw|fwd|aw|sv|回复|答复|转发|轉寄)[:：]\s*)+/iu;

const strip = (value: string): string => value.trim().toLowerCase();

/** 主题归一：去掉 Re:/回复:/转发: 这类前缀，空白折叠。 */
export function normalizeSubject(subject: string): string {
  return subject.replace(SUBJECT_PREFIX, "").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** 先剥自动回复前缀再归一，用于识别「机器回的那封」。 */
function comparableSubject(subject: string): string {
  return normalizeSubject(subject.replace(AUTO_REPLY_PREFIX, ""));
}

/** Message-ID 比较前统一去掉尖括号与空白。 */
export function normalizeMessageId(value: string | null | undefined): string {
  return (value ?? "").replace(/[<>\s]/gu, "").trim();
}

/** 本地部分命中自动地址名单。 */
export function isAutomatedAddress(address: string): boolean {
  const normalized = strip(address);
  const at = normalized.lastIndexOf("@");
  return AUTOMATED_LOCAL.test(at >= 0 ? normalized.slice(0, at) : normalized);
}

/** 归一后的收件人列表：去空、去重、小写。 */
export function normalizeRecipients(recipients: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const raw of recipients) {
    const address = strip(raw);
    if (!address || !address.includes("@")) continue;
    seen.add(address);
  }
  return [...seen];
}

/**
 * 把 `To` 分成「真人 / 自己 / 自动地址」。
 * 只要有一个真人就成立；全是自己或全是机器邮箱，就不是在等回音。
 *
 * `ignored` 是用户在设置里手工排除的地址或域名（如 `news@x.com`、`@mailer.x.com`）。
 */
export function classifyRecipients(recipients: readonly string[], selfAddresses: readonly string[],
  ignored: readonly string[] = []): RecipientClass {
  const list = normalizeRecipients(recipients);
  if (!list.length) return { humans: [], eligible: false, reason: "no-recipient" };
  const self = new Set(selfAddresses.map(strip).filter(Boolean));
  const excluded = ignored.map(strip).filter(Boolean);
  const ignoredAddress = (address: string): boolean => excluded.some(rule =>
    rule.startsWith("@") ? address.endsWith(rule) : address === rule);
  const humans = list.filter(address => !self.has(address) && !isAutomatedAddress(address) && !ignoredAddress(address));
  if (humans.length) return { humans, eligible: true };
  return { humans: [], eligible: false, reason: list.every(address => self.has(address)) ? "self-only" : "automated-only" };
}

/** 退信：MAILER-DAEMON / postmaster 发来，或主题就是退信模板。 */
export function isBounceMail(mail: IncomingMail): boolean {
  return BOUNCE_FROM.test(strip(mail.fromAddress)) || BOUNCE_SUBJECT.test(mail.subject);
}

/** 自动回复：主题或发件人本地部分带自动回复特征。 */
export function isAutoReplyMail(mail: IncomingMail): boolean {
  return AUTO_REPLY_SUBJECT.test(mail.subject) || isAutomatedAddress(mail.fromAddress);
}

/** 两个主题是不是同一件事（都剥掉 Re:/自动回复 前缀后比较）。 */
export function sameThreadSubject(left: string, right: string): boolean {
  const a = comparableSubject(left);
  return Boolean(a) && a === comparableSubject(right);
}

/** 我方 Message-ID 是否出现在对方的 In-Reply-To / References 里。 */
export function referencesMessage(mail: IncomingMail, messageId: string | null | undefined): boolean {
  const target = normalizeMessageId(messageId);
  if (!target) return false;
  if (normalizeMessageId(mail.inReplyTo) === target) return true;
  return mail.references.some(reference => normalizeMessageId(reference) === target);
}

function isReplyFromRecipient(mail: IncomingMail, recipients: readonly string[]): boolean {
  const from = strip(mail.fromAddress);
  return Boolean(from) && recipients.some(address => strip(address) === from);
}

/**
 * 在收件箱里找这封发件有没有回音。
 *
 * 优先级：真回复（线程头 或 原收件人同主题）> 退信 > 自动回复 > 仍无回音。
 * 自动回复不会把事项标成已回音——对方只是机器回了，事情还悬着。
 */
export function findEcho(outgoing: OutgoingMail, inbox: readonly IncomingMail[]): EchoVerdict {
  const since = outgoing.sentAt + REPLY_GRACE_MS;
  const candidates = inbox.filter(mail => mail.accountId === outgoing.accountId && mail.receivedAt >= since);
  const bounces = candidates.filter(isBounceMail);
  const autos = candidates.filter(mail => !isBounceMail(mail) && isAutoReplyMail(mail)
    && sameThreadSubject(mail.subject, outgoing.subject) && isReplyFromRecipient(mail, outgoing.recipients));
  const replies = candidates.filter(mail => {
    if (isBounceMail(mail) || isAutoReplyMail(mail)) return false;
    if (referencesMessage(mail, outgoing.messageId)) return true;
    return isReplyFromRecipient(mail, outgoing.recipients) && sameThreadSubject(mail.subject, outgoing.subject);
  }).sort((left, right) => left.receivedAt - right.receivedAt);
  const reply = replies[0];
  if (reply) {
    return {
      kind: "replied",
      via: referencesMessage(reply, outgoing.messageId) ? "thread" : "sender",
      mailId: reply.id, at: reply.receivedAt, from: reply.fromAddress,
    };
  }
  const bounce = bounces.find(mail => referencesMessage(mail, outgoing.messageId))
    ?? bounces.find(mail => BOUNCE_FROM.test(strip(mail.fromAddress)));
  if (bounce) return { kind: "bounced", mailId: bounce.id, at: bounce.receivedAt, from: bounce.fromAddress };
  const auto = autos.sort((left, right) => left.receivedAt - right.receivedAt)[0];
  if (auto) return { kind: "auto-replied", mailId: auto.id, at: auto.receivedAt, from: auto.fromAddress };
  return { kind: "waiting" };
}
