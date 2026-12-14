import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { ensureMailTables } from "../src/main/db/mail-schema";
import { MailRepository } from "../src/main/mail/MailRepository";
import { MailService, TRACKED_SENTINEL, type MailCredentialAccess } from "../src/main/mail/MailService";
import { MailSyncService } from "../src/main/mail/MailSyncService";
import { MailAutoSync } from "../src/main/mail/MailAutoSync";
import { MailSyncSettingsStore } from "../src/main/mail/MailSyncSettingsStore";
import { readMailOAuthConfig, saveMailOAuthConfig } from "../src/main/mail/MailOAuthConfig";
import type { MailSecrets } from "../src/main/mail/MailCredentialStore";
import type {
  MailAdapter,
  MailAdapterCredentials,
  MailAdapterSyncRequest,
  MailAdapterSyncResult,
  MailBodyPayload,
  MailOutgoingMessage,
} from "../src/main/mail/adapters/MailAdapter";
import { mailGroupViewId, type MailAccount, type MailFlagAction } from "../src/shared/mail-domain";

/**
 * 邮箱服务端到端契约：同步入库 → 聚合视图 → 正文缓存 → 标记 → 发信 →
 * Dots 追踪 / 转任务 → 失败退避。用内存 SQLite + 假适配器，不联网。
 */

/** 可控的协议替身：能返回固定邮件、能切换成失败，并统计调用次数。 */
class FakeAdapter implements MailAdapter {
  readonly protocol = "imap" as const;
  bodyCalls = 0;
  sendCalls = 0;
  flagCalls = 0;
  failNextSync = false;
  failFlags = false;
  failTest = false;
  /** 每次成功进入 sync 的账号邮箱：用来断言「只刷新了指定的那一个」。 */
  syncedAccountEmails: string[] = [];
  /** 卡住 sync 的闸门：测「同一账号并发刷新只连一次」。 */
  gate: Promise<void> | null = null;

  async listFolders(): Promise<Array<{ path: string; name: string; kind: "inbox" }>> {
    return [{ path: "INBOX", name: "收件箱", kind: "inbox" }];
  }

  async sync(
    account: MailAccount,
    _credentials: MailAdapterCredentials,
    _request: MailAdapterSyncRequest,
  ): Promise<MailAdapterSyncResult> {
    if (this.gate) await this.gate;
    if (this.failNextSync) throw new Error("连接被服务器拒绝");
    this.syncedAccountEmails.push(account.email);
    return {
      folders: [
        { path: "INBOX", name: "收件箱", kind: "inbox", unread: 2, total: 2, uidValidity: "77" },
        { path: "Sent", name: "已发送", kind: "sent", unread: 0, total: 0 },
      ],
      messages: [
        {
          uid: "101", folderPath: "INBOX", folderKind: "inbox", subject: "Q4 发票请确认",
          messageId: "<q4-invoice@company.com>",
          fromName: "财务部", fromAddress: "finance@company.com",
          snippet: "附件是发票，请确认后回复。", receivedAt: 1_700_000_200_000,
          hasAttachments: true, attachmentCount: 1, isRead: false,
        },
        {
          uid: "100", folderPath: "INBOX", folderKind: "inbox", subject: "周报模板更新",
          fromName: "行政", fromAddress: "admin@company.com",
          snippet: "新的周报模板已发布。", receivedAt: 1_700_000_100_000, isRead: false,
        },
      ],
      cursors: [{ kind: "imap-uid", value: "101", folderPath: "INBOX", uidValidity: "77" }],
      warnings: [],
    };
  }

  async fetchBody(): Promise<MailBodyPayload> {
    this.bodyCalls += 1;
    return {
      snippet: "附件是发票，请确认后回复。",
      text: "您好，本季度发票见附件，请确认后回复。\n谢谢。",
      html: "<p>您好，本季度发票见附件。</p>",
      truncated: false,
      attachments: [
        { filename: "invoice.pdf", mimeType: "application/pdf", sizeBytes: 1024, contentId: null, partId: "2", content: Buffer.from("pdf") },
      ],
    };
  }

  async send(_account: MailAccount, _credentials: MailAdapterCredentials, message: MailOutgoingMessage): Promise<{ messageId: string | null }> {
    this.sendCalls += 1;
    assert.ok(message.to.length > 0, "发信必须有收件人");
    return { messageId: "<sent-1@mybuddy>" };
  }

  async setFlags(_account: MailAccount, _credentials: MailAdapterCredentials, targets: unknown[], _action: MailFlagAction): Promise<void> {
    if (this.failFlags) throw new Error("服务器暂时拒绝修改标记");
    this.flagCalls += targets.length;
  }

  async test(): Promise<Array<{ label: string; ok: boolean; detail: string }>> {
    if (this.failTest) return [{ label: "IMAP 登录", ok: false, detail: "服务器拒绝连接" }];
    return [{ label: "IMAP 登录", ok: true, detail: "ok" }];
  }
}

const root = mkdtempSync(join(tmpdir(), "mybuddy-mail-contract-"));
const db = new Database(join(root, "mail.db"));
let service: MailService | undefined;
let clock = Date.now();

try {
  ensureMailTables(db);
  const repository = new MailRepository(db);
  const adapter = new FakeAdapter();
  const secrets = new Map<string, MailSecrets>();
  const credentials: MailCredentialAccess = {
    read: async (accountId) => secrets.get(accountId),
    save: async (accountId, value) => { secrets.set(accountId, { ...secrets.get(accountId), ...value }); },
    clear: async (accountId) => { secrets.delete(accountId); },
    state: async (accounts) => ({
      encryptionAvailable: true,
      accounts: accounts.map((account) => ({
        id: account.id,
        hasPassword: Boolean(secrets.get(account.id)?.password),
        hasOAuthToken: Boolean(secrets.get(account.id)?.refreshToken),
        tokenExpiresAt: secrets.get(account.id)?.tokenExpiresAt ?? null,
      })),
    }),
  };
  const sync = new MailSyncService({
    repository,
    dir: root,
    adapters: { imap: adapter },
    now: () => clock,
    readCredentials: async (accountId) => credentials.read(accountId),
    writeCredentials: async (accountId, value) => { await credentials.save(accountId, value); },
  });
  service = new MailService({
    repository,
    sync,
    credentials,
    adapters: { imap: adapter },
    createTask: async (input) => {
      assert.ok(input.title.length > 0, "任务必须有标题");
      return "todo-42";
    },
  });

  // 1. 加账号：域名预设自动补服务器，密码进凭据层
  const defaults = repository.listGroups();
  const added = await service.addAccount({ groupId: defaults[0].id, email: "me@qq.com", protocol: "imap", password: "auth-code" });
  assert.equal(added.accounts.length, 1);
  const account = added.accounts[0];
  assert.equal(account.imap?.host, "imap.qq.com", "qq.com 走预设 IMAP");
  assert.equal(account.smtp?.host, "smtp.qq.com", "qq.com 走预设 SMTP");
  assert.equal(added.credentials.accounts[0].hasPassword, true, "快照只回「有没有密码」");
  assert.equal((added.credentials as unknown as { accounts: Array<{ password?: string }> }).accounts[0].password, undefined, "快照里不能出现明文密码");

  // 2. 重复邮箱被拒
  await assert.rejects(() => service!.addAccount({ groupId: null, email: "me@qq.com", protocol: "imap" }), /已经添加过/);

  // 2b. 连不上就不落库：验证失败必须拦住，不能留下半配置账号
  adapter.failTest = true;
  const beforeAdd = repository.listAccounts().length;
  await assert.rejects(
    () => service!.addAccount({ groupId: null, email: "another@qq.com", protocol: "imap", password: "bad" }),
    /连接测试未通过/,
  );
  assert.equal(repository.listAccounts().length, beforeAdd, "验证失败后账号数不变");
  adapter.failTest = false;

  // 3. 同步入库
  const synced = await service.sync();
  assert.equal(synced.ok, true);
  assert.equal(synced.newMessages, 2);
  assert.equal(repository.counts().unread, 2);
  assert.equal(repository.listFolders(account.id).length, 2, "文件夹随同步落库");

  // 4. 聚合视图与账号胶囊
  const list = service.list({ view: "all" });
  assert.deepEqual(list.messages.map(item => item.subject), ["Q4 发票请确认", "周报模板更新"]);
  assert.equal(list.messages[0].accountLabel, "me@qq.com");
  assert.equal(service.list({ view: mailGroupViewId(defaults[0].id) }).total, 2, "分组视图聚合组内账号");
  assert.equal(service.list({ view: "all", search: "发票" }).total, 1);
  assert.equal(service.list({ view: "all", accountIds: ["不存在的账号"] }).total, 0);

  // 5. 正文按需缓存：第二次打开不重打服务器
  const target = list.messages[0];
  const detail = await service.detail(target.id, { markRead: true });
  assert.ok(detail);
  assert.equal(detail.bodyText?.includes("发票"), true);
  assert.equal(detail.attachments.length, 1);
  assert.equal(adapter.bodyCalls, 1);
  assert.equal(repository.getMessageRow(target.id)?.isRead, true, "打开即标已读");
  const again = await service.detail(target.id);
  assert.ok(again?.bodyHtml, "第二次读缓存仍然有 HTML");
  assert.equal(adapter.bodyCalls, 1, "正文缓存命中后不再打服务器");
  assert.equal(repository.getMessageRow(target.id)?.snippet, "附件是发票，请确认后回复。", "正文首行回填了摘要");

  // 5c. 旧版本目录里的缓存（当时存的是未解码的 QP 原文）必须当未命中重取，不能一直显示 `=E5=8F=B7`。
  const staleDir = join(root, "mail", "bodies");
  mkdirSync(staleDir, { recursive: true });
  const stalePath = join(staleDir, `${target.id}.json`);
  writeFileSync(stalePath, JSON.stringify({ text: "=E5=8F=B7=E9=82=AE=E4=BB=B6", html: null, truncated: false }));
  repository.setBodyCache(target.id, { bodyPath: stalePath, truncated: false });
  const refreshed = await service.detail(target.id);
  assert.equal(refreshed?.bodyText?.includes("发票"), true, "旧目录缓存不被采信，重取到解码后的正文");
  assert.equal(adapter.bodyCalls, 2, "旧缓存失效后会重新拉一次正文");

  // 5b. 已读邮件再点开不广播：否则每次点开都触发一轮全局刷新，角标会闪。
  const flagEvents: string[] = [];
  service.setChangeListener((_accountId, reason) => flagEvents.push(reason));
  assert.ok(await service.detail(target.id, { markRead: true }));
  assert.deepEqual(flagEvents, [], "点已读邮件不产生 changed 事件");
  assert.ok(await service.detail(list.messages[1].id, { markRead: true }));
  assert.deepEqual(flagEvents, ["flags"], "未读转已读只广播一次");

  // 6. 标记：本地即时生效 + 推回服务器
  const flagsBefore = adapter.flagCalls;
  await service.setFlags([target.id], "star");
  assert.equal(repository.getMessageRow(target.id)?.isStarred, true);
  assert.equal(adapter.flagCalls - flagsBefore, 1, "标记推回服务器一次");

  // 7. 发信
  const sent = await service.send({ accountId: account.id, to: ["boss@company.com"], subject: "回复：Q4 发票", bodyText: "确认收到。", replyToMessageId: target.id });
  assert.deepEqual(sent, { ok: true, messageId: "<sent-1@mybuddy>", error: null });
  assert.equal(adapter.sendCalls, 1);
  assert.equal((await service.send({ accountId: account.id, to: [], subject: "x", bodyText: "y" })).ok, false, "没有收件人不发送");

  // 8. 交给 Dots 追踪（可切换）
  const tracked = await service.trackMessage(target.id);
  assert.ok(tracked.counts);
  assert.equal(repository.getMessageRow(target.id)?.dotsTaskId, TRACKED_SENTINEL);
  await service.trackMessage(target.id);
  assert.equal(repository.getMessageRow(target.id)?.dotsTaskId, null, "再次点击取消追踪");
  // 渲染层历史上传过 RFC Message-ID：两种 id 都要认得。
  const rfcId = repository.getMessageRow(target.id)?.messageId;
  assert.ok(rfcId, "入库时保留了 RFC Message-ID");
  await service.trackMessage(rfcId);
  assert.equal(repository.getMessageRow(target.id)?.dotsTaskId, TRACKED_SENTINEL, "用 RFC Message-ID 也能定位到同一行");
  await service.trackMessage(rfcId);
  assert.equal(repository.getMessageRow(target.id)?.dotsTaskId, null);

  // 9. 转成待办
  const task = await service.createTask(target.id);
  assert.deepEqual(task, { ok: true, taskId: "todo-42", error: null });
  assert.equal(repository.getMessageRow(target.id)?.dotsTaskId, "todo-42", "任务 id 回写到邮件行");

  // 10. 失败退避：错误落库 + 推迟下次重试
  adapter.failNextSync = true;
  const failed = await service.sync();
  assert.equal(failed.ok, false);
  assert.equal(failed.errors.length, 1);
  assert.match(failed.errors[0].message, /连接被服务器拒绝/);
  assert.equal(repository.getAccount(account.id)?.status, "error");
  assert.ok(sync.retryAfterMs(account.id) > 0, "失败后进入退避窗口");
  const skipped = await service.sync();
  assert.equal(skipped.ok, false, "退避期内不再重打服务器");
  assert.match(skipped.errors[0].message, /秒后可重试/);
  adapter.failNextSync = false;
  const recovered = await service.sync({ full: true });
  assert.equal(recovered.ok, true, "全量同步可以立刻重试");

  // 11. Dots 账号池只看 allowDotsRead
  assert.deepEqual(service.dotsAccounts().map(item => item.id), [], "默认不允许 Dots 读取");
  assert.equal(service.dotsRecent().length, 0);
  await service.updateAccount(account.id, {
    groupId: account.groupId, email: account.email, protocol: "imap", allowDotsRead: true,
  });
  assert.deepEqual(service.dotsAccounts().map(item => item.id), [account.id], "打开 allowDotsRead 后进常驻账号池");
  const recent = service.dotsRecent();
  assert.equal(recent.length, 2);
  assert.equal(recent[0].from, "财务部");

  // 11b. Dots 只读口：直读本地库、发件箱单独走 sent 视图、读正文不置已读
  const dotsInbox = service.listForDots({ limit: 5 });
  assert.deepEqual(dotsInbox.map(item => item.subject), ["Q4 发票请确认", "周报模板更新"], "listForDots 只回开启读取的账号的收件箱");
  assert.equal(dotsInbox[1].unread, true, "未读状态如实带出");
  assert.equal(service.listForDots({ folderKind: "sent", limit: 5 }).length, 0, "发件箱为空时返回空数组");
  const weekly = list.messages[1];
  assert.equal(repository.getMessageRow(weekly.id)?.isRead, false, "前置：周报这封还是未读");
  const dotsBody = await service.readBodyForDots({ subject: "周报模板" });
  assert.ok(dotsBody, "关键词能定位到邮件");
  assert.equal(dotsBody!.id, weekly.id, "按主题关键词命中正确的一封");
  assert.match(dotsBody!.text, /发票/u, "正文取自本地缓存/适配器，直接可读");
  assert.deepEqual(dotsBody!.attachments, ["invoice.pdf"], "附件名单独列出");
  assert.equal(repository.getMessageRow(weekly.id)?.isRead, false, "Dots 读正文不把邮件标成已读");
  // 分组静音必须真的生效，而不是只换个图标。
  await service.updateGroup(account.groupId!, { name: defaults[0].name, muted: true });
  assert.equal(service.dotsAccounts().length, 0, "静音分组里的账号不进常驻账号池");
  await service.updateGroup(account.groupId!, { name: defaults[0].name, muted: false });
  assert.equal(service.dotsAccounts().length, 1, "取消静音后恢复");
  await service.updateAccount(account.id, {
    groupId: account.groupId, email: account.email, protocol: "imap", allowDotsRead: false,
  });
  assert.deepEqual(service.dotsAccounts(), [], "关掉后立刻从账号池移除");

  // 12. 标记补偿队列：远端拒绝时本地照旧生效，恢复后自动重推
  adapter.failFlags = true;
  await service.setFlags([target.id], "unstar");
  assert.equal(repository.getMessageRow(target.id)?.isStarred, false, "本地标记立即生效，不等服务器");
  assert.equal(sync.pendingFlagRetries(), 1, "远端失败进补偿队列");
  await service.setFlags([target.id], "unstar");
  assert.equal(sync.pendingFlagRetries(), 1, "同一邮件的同一动作只排一行，不叠加");
  const early = await sync.drainFlagRetries();
  assert.deepEqual(early, { sent: 0, failed: 0 }, "退避没到期不出队");
  adapter.failFlags = false;
  clock += 31_000;
  const drained = await sync.drainFlagRetries();
  assert.deepEqual(drained, { sent: 1, failed: 0 }, "退避到期后重推成功");
  assert.equal(sync.pendingFlagRetries(), 0, "成功后清空队列");
  assert.ok(adapter.flagCalls > 0);

  // 13. AI 起草：有模型走模型，没有就走模板并如实标记 fallback
  const withModel = new MailSyncService({
    repository,
    dir: root,
    adapters: { imap: adapter },
    now: () => clock,
    readCredentials: async (accountId) => credentials.read(accountId),
    writeCredentials: async (accountId, value) => { await credentials.save(accountId, value); },
    generate: async (context) => `模型草稿：${context.subject}｜${context.intent ?? "无要点"}`,
  });
  const drafted = await withModel.draftReply({ messageId: target.id, intent: "确认收到" });
  assert.equal(drafted.fallback, false, "有模型时不算 fallback");
  assert.match(drafted.text, /模型草稿：Q4 发票请确认｜确认收到/);
  const templated = await sync.draftReply({ messageId: target.id });
  assert.equal(templated.fallback, true, "没有模型时退回模板并标记 fallback");
  assert.match(templated.text, /此草稿由本地模板生成/);
  const broken = new MailSyncService({
    repository,
    dir: root,
    adapters: { imap: adapter },
    now: () => clock,
    readCredentials: async (accountId) => credentials.read(accountId),
    writeCredentials: async (accountId, value) => { await credentials.save(accountId, value); },
    generate: async () => { throw new Error("模型额度用尽"); },
  });
  const degraded = await broken.draftReply({ messageId: target.id });
  assert.equal(degraded.ok, true, "模型失败不影响用户拿到可编辑草稿");
  assert.equal(degraded.fallback, true);
  assert.match(degraded.error ?? "", /模型额度用尽/);

  // 13b. AI 翻译：有模型才有译文，没模型要明确说「没有配置模型」
  const translator = new MailSyncService({
    repository,
    dir: root,
    adapters: { imap: adapter },
    now: () => clock,
    readCredentials: async (accountId) => credentials.read(accountId),
    writeCredentials: async (accountId, value) => { await credentials.save(accountId, value); },
    translate: async (input) => `【${input.target}】${input.text.slice(0, 6)}`,
  });
  const translated = await translator.translate(target.id, "简体中文");
  assert.equal(translated.ok, true);
  assert.match(translated.text, /^【简体中文】/);
  const noModel = await sync.translate(target.id);
  assert.equal(noModel.ok, false);
  assert.match(noModel.error ?? "", /没有配置模型/);

  // 14. OAuth 默认值：落盘、互不覆盖、授权成功后自动记住 Client ID
  const oauthHome = join(root, "oauth-home");
  assert.deepEqual(
    (await readMailOAuthConfig(oauthHome)).google,
    { clientId: "", clientSecret: "", tenantId: "", proxyUrl: "" },
    "没有配置文件时是空默认值",
  );
  await saveMailOAuthConfig(oauthHome, { google: { clientId: "gid", tenantId: "", proxyUrl: "http://127.0.0.1:7890" } });
  const withMicrosoft = await saveMailOAuthConfig(oauthHome, { microsoft: { clientId: "mid", tenantId: "contoso", proxyUrl: "" } });
  assert.equal(withMicrosoft.google.clientId, "gid", "保存微软默认值不会清掉 Google");
  assert.equal(withMicrosoft.google.proxyUrl, "http://127.0.0.1:7890");
  assert.equal((await readMailOAuthConfig(oauthHome)).microsoft.tenantId, "contoso", "重新读取仍然一致");

  const seenOAuthOptions: Array<{ clientId?: string; clientSecret?: string }> = [];
  const store = {
    value: {
      google: { clientId: "", clientSecret: "", tenantId: "", proxyUrl: "" },
      microsoft: { clientId: "", clientSecret: "", tenantId: "", proxyUrl: "" },
    },
  };
  const oauthService = new MailService({
    repository,
    sync,
    credentials,
    adapters: { imap: adapter },
    oauth: {
      authorize: async (_protocol, options) => {
        seenOAuthOptions.push(options);
        return {
          email: "Mail.User@Gmail.com",
          credentials: { accessToken: "at-1", refreshToken: "rt-1", tokenExpiresAt: clock + 3_600_000 },
        };
      },
      cancel: () => undefined,
    },
    oauthConfig: {
      read: async () => store.value,
      save: async (patch) => {
        store.value = {
          google: { ...store.value.google, ...(patch.google ?? {}) },
          microsoft: { ...store.value.microsoft, ...(patch.microsoft ?? {}) },
        };
        return store.value;
      },
    },
  });
  const authorized = await oauthService.startOAuth({
    protocol: "google",
    clientId: "client-123",
    clientSecret: "GOCSPX-test",
  });
  assert.equal(authorized.ok, true, "OAuth 授权成功后创建账号");
  assert.equal(seenOAuthOptions.at(-1)?.clientSecret, "GOCSPX-test", "Client Secret 要交给授权流程换令牌");
  assert.equal(authorized.account?.oauth?.clientSecret, "GOCSPX-test", "账号级 Secret 落库，刷新令牌时才有的用");
  assert.equal(authorized.account?.protocol, "google");
  assert.equal(authorized.account?.email, "mail.user@gmail.com", "邮箱地址统一小写");
  assert.equal(store.value.google.clientId, "client-123", "这次用的 Client ID 被记成默认值");
  assert.equal(store.value.google.clientSecret, "GOCSPX-test", "Client Secret 一并记成默认值");
  assert.equal((await oauthService.oauthConfig()).google.clientId, "client-123");
  assert.equal((await credentials.read(authorized.account!.id))?.refreshToken, "rt-1", "OAuth 刷新令牌进凭据层");

  // 15. 自动刷新设置：以前固定在代码里，界面上没地方改，也没人知道到底会不会刷
  const settingsStore = new MailSyncSettingsStore(root);
  assert.deepEqual(
    settingsStore.read(),
    { autoSyncEnabled: true, intervalMinutes: 10 },
    "没有配置文件时默认开启、10 分钟一轮",
  );
  const offByUser = await settingsStore.save({ autoSyncEnabled: false });
  assert.equal(offByUser.autoSyncEnabled, false);
  assert.equal(settingsStore.read().intervalMinutes, 10, "只关开关不会把间隔清掉");
  await settingsStore.save({ autoSyncEnabled: true, intervalMinutes: 5 });
  assert.deepEqual(
    JSON.parse(readFileSync(join(root, "mail", "sync-settings.json"), "utf8")),
    { autoSyncEnabled: true, intervalMinutes: 5 },
    "设置真的落盘了，重启不丢",
  );
  const bogusInterval = await settingsStore.save({ intervalMinutes: 7 as never });
  assert.equal(bogusInterval.intervalMinutes, 10, "非法档位回到默认档，不会变成忙轮询");

  // 15b. 调度器：启动 30 秒后先自动取一次；到点才刷；关掉之后彻底不跑
  const schedulerSettings = new MailSyncSettingsStore(join(root, "scheduler-home"));
  let schedulerClock = 1_000_000;
  let autoRuns = 0;
  const autoSync = new MailAutoSync({
    settings: () => schedulerSettings.read(),
    run: async () => { autoRuns += 1; },
    now: () => schedulerClock,
  });
  autoSync.start();
  autoSync.stop(); // 只验证排期，不留真实定时器
  assert.equal(autoSync.status().nextSyncAt, schedulerClock + 30_000, "启动后 30 秒自动获取一次");
  await autoSync.tick();
  assert.equal(autoRuns, 0, "没到点不连服务器");
  schedulerClock += 30_000;
  await autoSync.tick();
  assert.equal(autoRuns, 1, "到点刷新一次");
  assert.equal(autoSync.status().nextSyncAt, schedulerClock + 10 * 60_000, "下一轮按当前间隔排");
  await schedulerSettings.save({ intervalMinutes: 5 });
  autoSync.reschedule();
  assert.equal(autoSync.status().nextSyncAt, schedulerClock + 5 * 60_000, "改了间隔立刻按新间隔重排");
  await schedulerSettings.save({ autoSyncEnabled: false });
  autoSync.reschedule();
  assert.equal(autoSync.status().nextSyncAt, null, "关闭自动刷新后没有下一次");
  schedulerClock += 2 * 60 * 60_000;
  await autoSync.tick();
  assert.equal(autoRuns, 1, "关闭后即使过了两小时也不会偷偷刷新");

  // 15c. 单个邮箱刷新：只连指定的账号，不动其他账号
  const withSecond = await service.addAccount({ groupId: null, email: "second@qq.com", protocol: "imap", password: "auth-code-2" });
  const secondAccount = withSecond.accounts.find(item => item.email === "second@qq.com");
  assert.ok(secondAccount, "第二个账号添加成功");
  const scopedSync = await service.sync({ accountIds: [secondAccount!.id] });
  assert.equal(scopedSync.syncedAccounts, 1, "只同步了一个账号");
  assert.deepEqual(scopedSync.skippedAccounts, [], "没有并发时会真的连一次");
  assert.deepEqual(adapter.syncedAccountEmails.slice(-1), ["second@qq.com"], "连的就是被点名的那个邮箱");

  // 15d. 同一账号并发刷新：第二次直接跳过，不会开两条连接
  let releaseGate: () => void = () => undefined;
  adapter.gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const firstRun = sync.syncAccount(repository.getAccount(account.id)!, { full: true });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const duplicateRun = await sync.syncAccount(repository.getAccount(account.id)!, { full: true });
  assert.equal(duplicateRun.skipped, true, "同一账号并发刷新被跳过");
  assert.equal(sync.isSyncing(account.id), true, "快照能看出这个账号正在连");
  releaseGate();
  await firstRun;
  adapter.gate = null;
  assert.equal(sync.isSyncing(account.id), false, "结束后状态复位");

  // 15e. 快照里的连接状态：通 / 断 / 暂停各有明确说法
  const statusHome = new MailSyncSettingsStore(join(root, "status-home"));
  let rescheduleCalls = 0;
  const statusService = new MailService({
    repository,
    sync,
    credentials,
    adapters: { imap: adapter },
    autoSync: {
      status: () => ({ autoSyncEnabled: true, intervalMinutes: 15, nextSyncAt: clock + 900_000, running: false }),
      reschedule: () => { rescheduleCalls += 1; },
      noteManualRun: () => undefined,
    },
    syncPreferences: { read: () => statusHome.read(), save: patch => statusHome.save(patch) },
  });
  const statusSnapshot = await statusService.snapshot();
  assert.equal(statusSnapshot.sync.autoSyncEnabled, true);
  assert.equal(statusSnapshot.sync.intervalMinutes, 15);
  assert.equal(statusSnapshot.sync.nextSyncAt, clock + 900_000, "快照带上「下次自动刷新」时间");
  const healthy = statusSnapshot.sync.accounts.find(item => item.accountId === account.id);
  assert.equal(healthy?.state, "ok", "同步成功过的账号显示已连接");
  assert.ok(healthy?.lastSyncAt, "带上次成功时间");
  assert.equal(healthy?.error, null, "正常时没有错误原文");

  adapter.failNextSync = true;
  await statusService.sync({ accountIds: [account.id], full: true });
  const failedSnapshot = await statusService.snapshot();
  const brokenHealth = failedSnapshot.sync.accounts.find(item => item.accountId === account.id);
  assert.equal(brokenHealth?.state, "error", "连不上时状态是断开");
  assert.match(brokenHealth?.error ?? "", /连接被服务器拒绝/, "断开原因原样给到界面");
  assert.ok((brokenHealth?.retryAt ?? 0) > clock, "退避到期时间也带出来，界面能说清「还要等多久」");
  adapter.failNextSync = false;
  await statusService.sync({ full: true });

  await statusService.updateAccount(secondAccount!.id, {
    groupId: null, email: secondAccount!.email, protocol: "imap", syncEnabled: false,
  });
  const pausedHealth = (await statusService.snapshot()).sync.accounts.find(item => item.accountId === secondAccount!.id);
  assert.equal(pausedHealth?.state, "paused", "暂停同步的账号单独一种状态，不冒充断开");

  const savedSyncSettings = await statusService.updateSyncSettings({ intervalMinutes: 30 });
  assert.equal(savedSyncSettings.intervalMinutes, 30);
  assert.equal(rescheduleCalls, 1, "保存设置后调度器立刻重排");
  assert.equal(statusHome.read().intervalMinutes, 30, "设置写进了文件");
  await assert.rejects(
    () => new MailService({ repository, sync, credentials, adapters: { imap: adapter } }).updateSyncSettings({ autoSyncEnabled: false }),
    /尚未接入/,
    "没有设置存储时要明确报错，不能假装改好了",
  );

  service = undefined;
  console.log("PASS mail-contract: 同步/聚合/正文缓存/标记/发信/追踪/转待办/失败退避/刷新设置与连接状态全部符合预期");
} finally {
  service = undefined;
  try { db.close(); } catch { /* 已关闭 */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
