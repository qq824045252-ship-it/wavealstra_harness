import type { WaitingItem } from "../residents/WaitingForResident";
import {
  classifyRecipients, findEcho, type IncomingMail, type OutgoingMail,
} from "./EchoPolicy";

/** 一轮扫描的排除账：自检要把「为什么不算」说清楚。 */
export interface MailWaitingNotes {
  /** 发件箱里进入本轮判定的邮件数。 */
  sent: number;
  skippedSelf: number;
  skippedAutomated: number;
  skippedNoRecipient: number;
  skippedStale: number;
  replied: number;
  bounced: number;
  autoReplied: number;
  waiting: number;
}

export interface MailWaitingScanInput {
  now: number;
  /** 回看窗口：超过就不算「在等回音」，是沉没成本。 */
  lookbackMs: number;
  sent: readonly OutgoingMail[];
  inbox: readonly IncomingMail[];
  selfAddresses: readonly string[];
  /** 设置页里手工排除的收件人（地址或 `@域名`）。 */
  ignoreRecipients?: readonly string[];
}

export interface MailWaitingScan {
  items: WaitingItem[];
  notes: MailWaitingNotes;
}

/**
 * 发件箱 + 收件箱 → 仍未回音的事项。
 *
 * 这里只做投影：判据全在 `EchoPolicy`，本文件不读库、不联网，方便用真实数据重放。
 */
export function scanMailWaiting(input: MailWaitingScanInput): MailWaitingScan {
  const notes: MailWaitingNotes = {
    sent: input.sent.length, skippedSelf: 0, skippedAutomated: 0, skippedNoRecipient: 0,
    skippedStale: 0, replied: 0, bounced: 0, autoReplied: 0, waiting: 0,
  };
  const items: WaitingItem[] = [];
  const seen = new Set<string>();
  for (const mail of input.sent) {
    if (input.now - mail.sentAt > input.lookbackMs) { notes.skippedStale += 1; continue; }
    const recipients = classifyRecipients(mail.recipients, input.selfAddresses, input.ignoreRecipients ?? []);
    if (!recipients.eligible) {
      if (recipients.reason === "self-only") notes.skippedSelf += 1;
      else if (recipients.reason === "automated-only") notes.skippedAutomated += 1;
      else notes.skippedNoRecipient += 1;
      continue;
    }
    const verdict = findEcho(mail, input.inbox);
    if (verdict.kind === "replied") { notes.replied += 1; continue; }
    if (verdict.kind === "bounced") { notes.bounced += 1; continue; }
    if (verdict.kind === "auto-replied") { notes.autoReplied += 1; continue; }
    const key = `mail-sent:${mail.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    notes.waiting += 1;
    items.push({
      kind: "mail",
      key,
      title: mail.subject.trim() || "无主题",
      since: mail.sentAt,
      to: recipients.humans.join("、"),
    });
  }
  return { items, notes };
}
