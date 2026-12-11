import { isAutomatedAddress, normalizeMessageId, sameThreadSubject } from "../waiting-for/EchoPolicy";

/**
 * 「这封邮件需要我回吗」的本地判据：纯函数，不读库、不联网、不调用模型。
 *
 * 进「紧急待办」的邮件必须同时满足：
 * 1. 在收件箱、未读、最近 N 小时内收到；
 * 2. `To` 里直接是本人（只被抄送不算欠我一句）；
 * 3. 不是自己发的、不是 no-reply/通知机器人、不像营销/票据/验证码；
 * 4. 主题或摘要里有明确的请求词（请确认、请回复、能否…、could you…）；
 * 5. 我还没回过：没有晚于收到时间的发件带着 `In-Reply-To`，也没有同主题回到原发件人。
 *
 * 宁可漏报：判断不了的邮件不往「紧急」里塞。
 */

export interface ActionableMailCandidate {
  id: string;
  accountId: string;
  folderKind: string;
  subject: string;
  snippet: string;
  fromAddress: string;
  to: readonly string[];
  receivedAt: number;
  unread: boolean;
  messageId: string | null;
}

/** 发件箱里的一封，用来判断「我是不是已经回过了」。 */
export interface SentMailRef {
  accountId: string;
  subject: string;
  sentAt: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: readonly string[];
  recipients: readonly string[];
}

export interface ActionableMail {
  id: string;
  subject: string;
  from: string;
  receivedAt: number;
  /** 命中的请求词，用来解释为什么算「需要回复」。 */
  reason: string;
}

export interface ActionableMailInput {
  mails: readonly ActionableMailCandidate[];
  sent: readonly SentMailRef[];
  selfAddresses: readonly string[];
  now: number;
  /** 只看最近多少小时收到的邮件。 */
  hours?: number;
  limit?: number;
}

/** 明确的请求词；刻意不收裸「回复」——每封 `回复：…` 的主题都会误伤。 */
const REQUESTS: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  { reason: "请回复", pattern: /请回复|盼复|等您回复|等你回复|需要回复|回复我|尽快回复|回复一下/u },
  { reason: "请确认", pattern: /请确认|待确认|待您确认|需要确认|确认一下|请核对/u },
  { reason: "请审批", pattern: /请审批|待审批|审批一下/u },
  { reason: "请提供", pattern: /请提供|请补充|请报价|请安排|请评估|请出具/u },
  { reason: "有疑问", pattern: /能否|是否可以|可以吗|行不行|什么时候|麻烦您|麻烦你|需要您|需要你/u },
  { reason: "please reply", pattern: /please (?:reply|confirm|review|approve|provide|advise)|let me know|action required|rsvp|awaiting your|need your (?:reply|input|confirmation)|could you|can you/u },
];

/** 一眼就不需要我回的内容：通知、营销、票据、验证码、退信、自动回复。 */
const NOISE = /退订|取消订阅|订阅确认|周刊|newsletter|unsubscribe|促销|优惠|秒杀|直播预告|新品|发布会|活动邀请|会议邀请|日程邀请|calendar invite|验证码|verification code|一次性密码|登录提醒|安全提醒|security alert|账单|发票|收据|订单|物流|快递|发货|退款|invoice|receipt|billing|payment|undelivered|退信|投递失败|自动回复|automatic reply|out of office|正在休假|不在办公室|已收到您的邮件|no[- ]?reply/iu;

const strip = (value: string): string => value.trim().toLowerCase();

function refersTo(mail: SentMailRef, messageId: string | null): boolean {
  const target = normalizeMessageId(messageId);
  if (!target) return false;
  if (normalizeMessageId(mail.inReplyTo) === target) return true;
  return mail.references.some(reference => normalizeMessageId(reference) === target);
}

function alreadyReplied(candidate: ActionableMailCandidate, sent: readonly SentMailRef[]): boolean {
  const from = strip(candidate.fromAddress);
  return sent.some(mail => mail.accountId === candidate.accountId
    // 回信必然晚于收到时间，留一分钟容忍时钟漂移。
    && mail.sentAt >= candidate.receivedAt - 60_000
    && (refersTo(mail, candidate.messageId)
      || (sameThreadSubject(mail.subject, candidate.subject)
        && mail.recipients.some(address => strip(address) === from))));
}

function requestReason(text: string): string | undefined {
  const probe = text.toLowerCase();
  return REQUESTS.find(item => item.pattern.test(probe))?.reason;
}

/** 从一批收件箱邮件里挑出「等我回」的，按收到时间倒序。 */
export function findActionableMails(input: ActionableMailInput): ActionableMail[] {
  const hours = Math.max(1, Math.round(input.hours ?? 24));
  const limit = Math.max(1, Math.round(input.limit ?? 3));
  const since = input.now - hours * 3_600_000;
  const self = new Set(input.selfAddresses.map(strip).filter(Boolean));
  const actionables: ActionableMail[] = [];
  for (const candidate of input.mails) {
    if (candidate.folderKind !== "inbox" || !candidate.unread) continue;
    if (candidate.receivedAt < since || candidate.receivedAt > input.now + 60_000) continue;
    const from = strip(candidate.fromAddress);
    if (!from || self.has(from) || isAutomatedAddress(from)) continue;
    if (!candidate.to.some(address => self.has(strip(address)))) continue;
    const text = `${candidate.subject}\n${candidate.snippet}`;
    if (NOISE.test(text)) continue;
    const reason = requestReason(text);
    if (!reason) continue;
    if (alreadyReplied(candidate, input.sent)) continue;
    actionables.push({ id: candidate.id, subject: candidate.subject.trim() || "(无主题)",
      from: candidate.fromAddress, receivedAt: candidate.receivedAt, reason });
  }
  return actionables.sort((left, right) => right.receivedAt - left.receivedAt).slice(0, limit);
}
