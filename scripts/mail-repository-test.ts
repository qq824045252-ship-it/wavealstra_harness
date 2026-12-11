import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { MailRepository, type MailMessageWrite } from "../src/main/mail/MailRepository";
import { classifyMailLocally, mailGroupViewId } from "../src/shared/mail-domain";

/**
 * 邮箱索引的运行时行为：全量/分组聚合、未读统计、FTS5 检索、增量去重、
 * 删分组回退与重启后持久化。断言真实 SQL 结果，不看源码文本。
 */

const root = mkdtempSync(join(tmpdir(), "mybuddy-mail-repo-"));
const path = join(root, "app.db");
let app: AppDatabase | undefined;

function message(uid: string, patch: Partial<MailMessageWrite> = {}): MailMessageWrite {
  return {
    uid,
    folderPath: "INBOX",
    folderKind: "inbox",
    subject: "无主题",
    fromName: "",
    fromAddress: "sender@example.com",
    snippet: "",
    receivedAt: 1_700_000_000_000,
    ...patch,
  };
}

try {
  app = new AppDatabase(path);
  let repo = new MailRepository(app.connection);

  // 1. 默认分组
  const groups = repo.listGroups();
  assert.deepEqual(groups.map(group => group.name), ["公司", "个人"], "默认播种「公司」「个人」两个分组");
  const workGroup = groups[0];
  const personalGroup = groups[1];

  // 2. 账号
  const workAccount = repo.createAccount({
    groupId: workGroup.id, email: "me@company.com", label: "公司主邮箱", protocol: "imap",
    providerKey: "exmail.qq.com", providerLabel: "腾讯企业邮箱",
    imap: { host: "imap.exmail.qq.com", port: 993, secure: true },
    smtp: { host: "smtp.exmail.qq.com", port: 465, secure: true },
    allowDotsRead: true,
  });
  const personalAccount = repo.createAccount({
    groupId: personalGroup.id, email: "me@qq.com", protocol: "imap",
    providerKey: "qq.com", providerLabel: "QQ 邮箱",
  });
  const alumniAccount = repo.createAccount({
    groupId: workGroup.id, email: "me@zju.edu.cn", protocol: "imap",
    providerKey: "zju.edu.cn", providerLabel: "浙江大学邮箱",
  });
  assert.equal(repo.listAccounts().length, 3);
  assert.equal(repo.listAccounts().find(item => item.id === personalAccount.id)?.groupName, "个人");
  assert.equal(repo.listAccounts().find(item => item.id === workAccount.id)?.smtp?.port, 465, "SMTP 预设落库");
  assert.deepEqual(repo.listDotsAccounts().map(item => item.id), [workAccount.id], "Dots 账号池只含 allowDotsRead 的账号");

  // 3. 入库：3 封未读收件 + 1 封已读星标 + 1 封已发送
  const now = Date.now();
  const created = repo.upsertMessages(workAccount.id, [
    message("1", { subject: "Q4 年度发票与对账", fromName: "财务部", fromAddress: "finance@company.com", snippet: "附件是本月账单，请确认后回复。", receivedAt: now - 5_000, hasAttachments: true, attachmentCount: 1 }),
    message("2", { subject: "周会改到周四 10:00", fromName: "张经理", snippet: "会议通知，请准时参加。", receivedAt: now - 4_000 }),
    message("3", { subject: "校友返校活动报名", fromName: "校友会", snippet: "本周六活动邀请，请回复是否参加。", receivedAt: now - 3_000, isRead: true }),
  ]);
  assert.equal(created, 3, "首次入库 3 封新邮件");
  repo.upsertMessages(workAccount.id, [
    message("4", { subject: "顺利交付确认", fromName: "客户", snippet: "确认收到，谢谢。", receivedAt: now - 2_000, isStarred: true, isRead: true, folderPath: "INBOX" }),
    message("sent-1", { folderPath: "Sent", folderKind: "sent", subject: "回复：Q4 年度发票", snippet: "已在附件中回复。", receivedAt: now - 1_000, isRead: true }),
  ]);
  repo.upsertMessages(personalAccount.id, [
    message("1", { subject: "快递已到驿站", fromName: "菜鸟驿站", snippet: "请凭取件码取件。", receivedAt: now - 500 }),
  ]);

  // 4. 增量去重
  const again = repo.upsertMessages(workAccount.id, [
    message("1", { subject: "Q4 年度发票与对账", fromName: "财务部", fromAddress: "finance@company.com", snippet: "附件是本月账单，请确认后回复。", receivedAt: now - 5_000, hasAttachments: true, attachmentCount: 1 }),
  ]);
  assert.equal(again, 0, "同一 (账号, 文件夹, UID) 重复同步不新增行");
  assert.equal(repo.counts().all, 5, "重复同步不改变总数");
  // 只带标记的增量同步不应该把已缓存的信头清空。
  repo.upsertMessages(workAccount.id, [message("1", { subject: "", snippet: "", fromAddress: "", isRead: false })]);
  assert.equal(repo.listMessages({ view: "all", search: "finance@company.com" }).total, 1, "空信头增量不清掉发件人");

  // 5. 聚合计数
  const counts = repo.counts();
  assert.deepEqual(
    { all: counts.all, unread: counts.unread, starred: counts.starred, sent: counts.sent },
    { all: 5, unread: 3, starred: 1, sent: 1 },
    "全部/未读/星标/已发送四个桶",
  );
  assert.equal(counts.byGroup[workGroup.id], 2, "公司分组 2 封未读（校友会那封已读）");
  assert.equal(counts.byGroup[personalGroup.id], 1, "个人分组 1 封未读");
  assert.equal(counts.byAccount[workAccount.id], 2);
  assert.equal(counts.byAccount[alumniAccount.id], undefined, "没有邮件的账号不出现在未读表里");

  // 6. 视图与筛选
  const all = repo.listMessages({ view: "all" });
  assert.deepEqual(all.messages.map(item => item.subject), [
    "快递已到驿站", "顺利交付确认", "校友返校活动报名", "周会改到周四 10:00", "Q4 年度发票与对账",
  ], "全部收件箱按收件时间倒序，且不含已发送");
  assert.equal(all.total, 5);
  assert.equal(all.hasMore, false);

  const firstPage = repo.listMessages({ view: "all", limit: 2 });
  assert.equal(firstPage.messages.length, 2);
  assert.equal(firstPage.hasMore, true, "分页游标告知还有更多");
  const secondPage = repo.listMessages({ view: "all", limit: 2, offset: 2 });
  assert.deepEqual(secondPage.messages.map(item => item.subject), ["校友返校活动报名", "周会改到周四 10:00"]);

  const unreadOnly = repo.listMessages({ view: "unread" });
  assert.equal(unreadOnly.total, 3, "未读视图 = 公司 2 封 + 个人 1 封未读收件");

  const starred = repo.listMessages({ view: "starred" });
  assert.deepEqual(starred.messages.map(item => item.subject), ["顺利交付确认"]);

  const sent = repo.listMessages({ view: "sent" });
  assert.deepEqual(sent.messages.map(item => item.subject), ["回复：Q4 年度发票"], "已发送单独成桶");

  const groupView = repo.listMessages({ view: mailGroupViewId(workGroup.id) });
  assert.deepEqual(groupView.messages.map(item => item.subject), [
    "顺利交付确认", "校友返校活动报名", "周会改到周四 10:00", "Q4 年度发票与对账",
  ], "分组视图聚合组内所有账号");
  assert.equal(groupView.total, 4);

  const byAccount = repo.listMessages({ view: "all", accountIds: [personalAccount.id] });
  assert.deepEqual(byAccount.messages.map(item => item.subject), ["快递已到驿站"], "账号二次筛选胶囊");

  // 7. 搜索：CJK 走 FTS5 trigram，短词退回 LIKE
  assert.deepEqual(repo.listMessages({ view: "all", search: "年度发票" }).messages.map(item => item.subject), ["Q4 年度发票与对账"], "FTS5 trigram 命中中文");
  assert.deepEqual(repo.listMessages({ view: "all", search: "发票" }).messages.map(item => item.subject), ["Q4 年度发票与对账"], "两字查询退回 LIKE 仍可命中");
  assert.deepEqual(repo.listMessages({ view: "all", search: "finance@company.com" }).messages.map(item => item.subject), ["Q4 年度发票与对账"], "按发件人地址搜索");
  assert.equal(repo.listMessages({ view: "all", search: "不存在的关键词" }).total, 0);

  // 8. 标记
  const target = all.messages.find(item => item.subject === "周会改到周四 10:00");
  assert.ok(target);
  assert.equal(repo.setFlags([target.id], "read"), 1);
  assert.equal(repo.counts().unread, 2, "标已读后未读减一");
  assert.equal(repo.getMessageRow(target.id)?.isRead, true);
  repo.setFlags([target.id], "star");
  assert.equal(repo.counts().starred, 2, "标星后星标加一");
  repo.setFlags([target.id], "unstar");
  repo.setFlags([target.id], "unread");
  assert.equal(repo.counts().unread, 3);
  repo.setFlags([target.id], "archive");
  assert.equal(repo.listMessages({ view: "all" }).total, 4, "归档后离开收件视图");
  repo.setFlags([target.id], "unarchive");

  // 9. AI 归类缓存（本地规则）
  const invoiceRow = repo.listMessages({ view: "all", search: "年度发票" }).messages[0];
  assert.equal(invoiceRow.aiCategory, "reply", "「请确认后回复」优先判为需回复");
  assert.ok(invoiceRow.aiSummary && invoiceRow.aiSummary.length > 0, "同时写入一句话要点");
  assert.deepEqual(classifyMailLocally({ subject: "你的月度账单", snippet: "发票见附件" }).category, "billing");
  assert.deepEqual(classifyMailLocally({ subject: "系统维护通知", snippet: "本周六凌晨维护" }).category, "notice");
  assert.deepEqual(classifyMailLocally({ subject: "随便聊聊", snippet: "" }).category, "other");
  repo.setAiHint(invoiceRow.id, "billing", "本月账单待处理");
  assert.equal(repo.getMessageRow(invoiceRow.id)?.aiCategory, "billing", "模型结果可以覆盖规则结果并落库");

  // 10. 正文缓存与附件
  repo.setBodyCache(invoiceRow.id, { bodyPath: join(root, "bodies", "invoice.html"), truncated: true });
  const cached = repo.getMessageRow(invoiceRow.id);
  assert.equal(cached?.bodyCached, true);
  assert.equal(cached?.bodyTruncated, true);
  assert.equal(cached?.bodyPath, join(root, "bodies", "invoice.html"));
  repo.replaceAttachments(invoiceRow.id, [{ filename: "invoice.pdf", mimeType: "application/pdf", sizeBytes: 2048, partId: "2" }]);
  assert.deepEqual(repo.listAttachments(invoiceRow.id).map(item => item.filename), ["invoice.pdf"]);

  // 11. 文件夹
  repo.upsertFolders(workAccount.id, [
    { path: "INBOX", name: "收件箱", kind: "inbox", unread: 3, total: 4, uidValidity: "1001" },
    { path: "Sent", name: "已发送", kind: "sent", unread: 0, total: 1 },
  ]);
  const folders = repo.listFolders(workAccount.id);
  assert.deepEqual(folders.map(folder => folder.path), ["INBOX", "Sent"]);
  repo.upsertFolders(workAccount.id, [{ path: "INBOX", name: "收件箱", kind: "inbox", unread: 1, total: 4 }]);
  assert.equal(repo.listFolders(workAccount.id).find(folder => folder.path === "INBOX")?.uidValidity, "1001", "重同步保留 UIDVALIDITY");

  // 12. 删分组：账号回退、邮件不丢
  const before = repo.counts().all;
  repo.deleteGroup(workGroup.id);
  assert.deepEqual(repo.listGroups().map(group => group.name), ["个人"]);
  assert.equal(repo.listAccounts().find(item => item.id === workAccount.id)?.groupId, null, "账号回退为未分组");
  assert.equal(repo.counts().all, before, "删分组不删邮件");
  assert.equal(repo.listMessages({ view: mailGroupViewId(workGroup.id) }).total, 0, "旧分组视图自然清空");
  assert.equal(repo.counts().byGroup.unassigned, 2, "未分组账号的未读数归到 unassigned 桶");

  // 13. 重启后持久化 + FTS 仍然可用
  app.close();
  app = new AppDatabase(path);
  repo = new MailRepository(app.connection);
  assert.equal(repo.counts().all, before, "重启后邮件索引仍在");
  assert.equal(repo.listMessages({ view: "all", search: "年度发票" }).total, 1, "重启后 FTS5 索引可用");
  assert.equal(repo.listGroups().length, 1, "分组删除结果持久化");

  // 14.「未回音」扫描：发件箱带收件人、收件箱带线程头，草稿不算回信
  repo.upsertMessages(workAccount.id, [
    message("sent-wait", { folderPath: "Sent", folderKind: "sent", subject: "合同盖章", receivedAt: now,
      messageId: "<sent-wait@company.com>", to: [{ name: "王工", address: "wang@client.com" }] }),
    message("in-reply", { subject: "Re: 合同盖章", fromAddress: "wang@client.com", receivedAt: now + 1_000,
      snippet: "请确认盖章返回时间", inReplyTo: "<sent-wait@company.com>", references: ["<sent-wait@company.com>"] }),
    message("draft", { folderPath: "Drafts", folderKind: "drafts", subject: "草稿箱里的", receivedAt: now + 2_000 }),
  ]);
  const since = now - 86_400_000;
  const sentRows = repo.sentForWaiting([workAccount.id], since);
  assert.ok(sentRows.some(row => row.messageId === "<sent-wait@company.com>"), "发件箱候选带 Message-ID");
  assert.deepEqual(sentRows.find(row => row.messageId === "<sent-wait@company.com>")?.to, ["wang@client.com"],
    "发件箱候选带 To 地址");
  assert.equal(sentRows.filter(row => row.folderKind !== "sent").length, 0, "只取发件箱");
  const inboxRows = repo.inboxForWaiting([workAccount.id], since);
  assert.equal(inboxRows.find(row => row.subject === "Re: 合同盖章")?.inReplyTo, "<sent-wait@company.com>",
    "收件箱候选带 In-Reply-To");
  assert.deepEqual(inboxRows.find(row => row.subject === "Re: 合同盖章")?.references, ["<sent-wait@company.com>"]);
  assert.equal(inboxRows.find(row => row.subject === "Re: 合同盖章")?.unread, true, "收件箱候选带未读状态");
  assert.ok((inboxRows.find(row => row.subject === "Re: 合同盖章")?.snippet ?? "").includes("请确认"),
    "收件箱候选带摘要，供需要回复判定");
  assert.ok(!inboxRows.some(row => row.subject === "草稿箱里的"), "草稿箱不进回信候选");
  assert.deepEqual(repo.inboxForWaiting([], since), [], "没有可读账号时直接返回空");

  app.close();
  app = undefined;
  console.log("PASS mail-repository: 聚合视图、未读统计、FTS5 检索、增量去重、删分组回退与持久化全部符合预期");
} finally {
  try { app?.close(); } catch { /* 已关闭 */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
