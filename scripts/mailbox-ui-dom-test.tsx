import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";

/**
 * 邮箱方案 A 轻量双栏的 DOM 回归：账号切换 / 4 页签 / hover 快捷操作 / 批量栏 /
 * 点选阅读（markRead）/ AI 下拉 / 吸底回复 / 设置抽屉 / 浮窗写信 / 无 IPC 空态。
 */
const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
const document = window.document;
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  MouseEvent: window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const now = Date.now();
const messages = [
  {
    id: "msg-1", accountId: "acc-1", accountLabel: "公司邮箱", groupId: "grp-1", groupName: "公司",
    folderPath: "INBOX", folderKind: "inbox", subject: "Q4 发票请确认",
    fromName: "财务部", fromAddress: "finance@company.com", snippet: "附件是本月账单。",
    receivedAt: now - 60_000, unread: true, starred: false, hasAttachments: true,
    aiCategory: "reply", aiSummary: "请确认本月发票", dotsTaskId: "tracked",
  },
  {
    id: "msg-2", accountId: "acc-1", accountLabel: "公司邮箱", groupId: "grp-1", groupName: "公司",
    folderPath: "INBOX", folderKind: "inbox", subject: "周会改到周四",
    fromName: "张经理", fromAddress: "zhang@company.com", snippet: "会议通知。",
    receivedAt: now - 120_000, unread: false, starred: true, hasAttachments: false,
    aiCategory: "notice", aiSummary: null, dotsTaskId: null,
  },
];

const calls: Array<{ method: string; payload: unknown }> = [];
const snapshot = {
  groups: [
    { id: "grp-1", name: "公司", color: null, position: 0, muted: false, createdAt: 0, updatedAt: 0 },
    { id: "grp-2", name: "个人", color: null, position: 1, muted: false, createdAt: 0, updatedAt: 0 },
  ],
  accounts: [
    { id: "acc-1", groupId: "grp-1", groupName: "公司", label: "公司邮箱", email: "me@company.com", username: "me@company.com",
      providerKey: "exmail.qq.com", providerLabel: "腾讯企业邮箱", protocol: "imap", imap: null, smtp: null, oauth: null,
      color: null, allowDotsRead: false, syncEnabled: true, status: "idle", lastSyncAt: null, lastError: null, unread: 1, createdAt: 0 },
  ],
  counts: { all: 2, unread: 1, starred: 1, sent: 0, byGroup: { "grp-1": 1 }, byAccount: { "acc-1": 1 } },
  credentials: { encryptionAvailable: true, accounts: [] },
  aiAvailable: false,
  sync: {
    autoSyncEnabled: true,
    intervalMinutes: 10,
    nextSyncAt: now + 5 * 60_000,
    running: false,
    accounts: [
      { accountId: "acc-1", state: "ok", lastSyncAt: now - 180_000, error: null, retryAt: null },
    ],
  },
  revision: 1,
};

const detail = {
  ...messages[0],
  messageId: "<abc@company.com>",
  inReplyTo: null,
  to: [{ name: "我", address: "me@company.com" }],
  cc: [],
  sizeBytes: 2048,
  bodyHtml: "<p>正文 HTML</p><img src=\"https://tracker.example.com/pixel.gif\">",
  bodyText: "正文纯文本",
  bodyTruncated: false,
  attachments: [{ id: "att-1", filename: "invoice.pdf", mimeType: "application/pdf", sizeBytes: 1024, contentId: null, cachedPath: "/tmp/invoice.pdf" }],
};

const record = (method: string, payload: unknown): void => { calls.push({ method, payload }); };
Object.assign(window, {
  api: {
    mail: {
      snapshot: async () => { record("snapshot", null); return snapshot; },
      list: async (query: unknown) => {
        record("list", query);
        const search = (query as { search?: string }).search;
        const visible = search ? messages.filter((message) => message.subject.includes(search)) : messages;
        return { messages: visible, total: visible.length, hasMore: false, counts: snapshot.counts };
      },
      detail: async (request: unknown) => { record("detail", request); return detail; },
      setFlags: async (request: unknown) => { record("setFlags", request); return snapshot; },
      send: async (input: unknown) => { record("send", input); return { ok: true, messageId: "<sent@x>", error: null }; },
      saveAttachment: async (request: unknown) => {
        record("saveAttachment", request);
        return { ok: true, path: "/tmp/invoice.pdf", error: null };
      },
      draftReply: async (request: unknown) => { record("draftReply", request); return { ok: true, text: "AI 草稿正文", fallback: false, error: null }; },
      translate: async (request: unknown) => { record("translate", request); return { ok: true, text: "中文译文摘要", error: null }; },
      trackMessage: async (request: unknown) => { record("trackMessage", request); return snapshot; },
      createTask: async (request: unknown) => { record("createTask", request); return { ok: true, taskId: "todo-1", error: null }; },
      sync: async (request: unknown) => {
        record("sync", request);
        return { ok: true, syncedAccounts: 1, newMessages: 0, skippedAccounts: [], errors: [] };
      },
      syncSettings: async () => ({ autoSyncEnabled: true, intervalMinutes: 10 }),
      updateSyncSettings: async (patch: unknown) => {
        record("updateSyncSettings", patch);
        return { autoSyncEnabled: true, intervalMinutes: 10, ...(patch as object) };
      },
      updateAccount: async (request: unknown) => { record("updateAccount", request); return snapshot; },
      updateGroup: async (request: unknown) => { record("updateGroup", request); return snapshot; },
      oauthConfig: async () => ({
        google: { clientId: "", tenantId: "", proxyUrl: "" },
        microsoft: { clientId: "", tenantId: "", proxyUrl: "" },
      }),
      discover: async () => null,
      testAccount: async () => ({ ok: true, checks: [{ label: "IMAP 登录", ok: true, detail: "ok" }] }),
      connectGws: async () => ({ ok: true, account: null, error: null }),
      openSetupPage: async () => undefined,
      startOAuth: async (request: unknown) => {
        record("startOAuth", request);
        return { ok: false, account: null, error: "should not reach" };
      },
      saveOAuthConfig: async (patch: unknown) => {
        record("saveOAuthConfig", patch);
        return { google: { clientId: "", tenantId: "", proxyUrl: "" }, microsoft: { clientId: "", tenantId: "", proxyUrl: "" } };
      },
      onChanged: () => () => undefined,
      onOAuthProgress: (listener: unknown) => { record("onOAuthProgress", listener); return () => undefined; },
    },
  },
});

const text = (): string => document.body.textContent ?? "";
const rows = (): Element[] => [...document.querySelectorAll('[role="option"]')];
/** 第 7 步会把 window.api 清空验证降级，这里先留一份给弹窗用例。 */
const fakeMailApi = (window.api as { mail: unknown }).mail;
const lastCall = (method: string): unknown => calls.filter((call) => call.method === method).at(-1)?.payload;

async function main(): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  const { default: MailboxPage } = await import("../src/renderer/src/components/pages/MailboxPage");
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(<MailboxPage />); });
  await act(async () => { await Promise.resolve(); });

  // 1. 首屏：两行邮件 + 账号色点 + 4 页签 + 账号切换器
  assert.equal(rows().length, 2, "两封邮件都渲染");
  assert.match(text(), /Q4 发票请确认/);
  assert.match(text(), /全部邮箱/, "顶部账号切换器显示当前范围");
  for (const label of ["全部", "未读", "星标", "已发送"]) {
    assert.match(text(), new RegExp(label), `有「${label}」页签`);
  }
  assert.equal(document.querySelectorAll(".mb-row-account-dot").length, 2, "按账号范围之外显示账号色点");

  // 1c. 刷新状态条：不用打开设置就能看见「上次什么时候刷的、会不会自动刷」
  const syncStrip = document.querySelector(".mb-sync-strip");
  assert.ok(syncStrip, "顶部有刷新状态条");
  assert.match(syncStrip!.textContent ?? "", /刷新于/, "状态条说明上次刷新时间");
  assert.match(syncStrip!.textContent ?? "", /自动刷新/, "状态条说明自动刷新状态");
  assert.equal(syncStrip!.classList.contains("is-broken"), false, "没有断开的账号时不报红");

  // 左列宽度：列表默认宽度要和外壳的模块列表栏同一个数字（235），切换模块时左列不跳。
  const stream = document.querySelector(".mb-stream") as HTMLElement | null;
  assert.ok(stream, "邮件列表栏存在");
  assert.match(stream!.getAttribute("style") ?? "", /var\(--mb-list-width, 235px\)/, "列表默认宽度 235（与 --desktop-section-width 一致）");

  // 1b. 行内默认只露未读点/发件人/主题/摘要；勾选与快捷操作在 hover 才浮出
  assert.equal(document.querySelectorAll(".mb-row .mb-row-actions").length, 2, "每行都有悬停快捷操作容器");
  assert.equal(document.querySelectorAll(".mb-row .mb-row-actions button").length, 6, "每行三个快捷操作（已读/星标/归档）");
  const firstCheck = document.querySelector(".mb-select-box");
  assert.ok(firstCheck, "每行有多选框");
  await act(async () => { (firstCheck as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.match(text(), /已选 1 封/, "勾选后顶部出现批量操作栏");
  const bulkLabels = [...document.querySelectorAll(".mb-bulk-bar button")].map((button) => button.textContent);
  assert.deepEqual(bulkLabels, ["已读", "未读", "星标", "归档", "取消"], "批量按钮在页签位置原地切换");
  const archiveButton = [...document.querySelectorAll(".mb-bulk-bar button")]
    .find((button) => button.textContent === "归档");
  assert.ok(archiveButton);
  await act(async () => { (archiveButton as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.deepEqual(lastCall("setFlags"), { messageIds: ["msg-1"], action: "archive" }, "批量归档只作用于勾选的邮件");
  assert.doesNotMatch(text(), /已选 1 封/, "批量操作后清空选择");

  // 2. 点选 → 打开阅读区并标已读
  (rows()[0] as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("detail"), { messageId: "msg-1", markRead: true }, "点击即带 markRead 打开正文");
  assert.match(text(), /invoice\.pdf/, "附件列表可见");
  assert.match(text(), /请确认本月发票/, "AI 一句话要点可见");
  const frame = document.querySelector("iframe");
  assert.ok(frame, "HTML 正文用 iframe 隔离渲染");
  const sandbox = frame.getAttribute("sandbox") ?? "";
  assert.equal(sandbox.includes("allow-same-origin"), false, "iframe 不带 allow-same-origin");
  assert.equal(sandbox, "allow-scripts", "只放行 allow-scripts，用于正文高度上报");
  assert.match(frame.outerHTML, /正文 HTML/, "iframe 的 srcdoc 里是邮件 HTML");
  assert.match(frame.outerHTML, /Content-Security-Policy/, "正文 iframe 注入 CSP");
  assert.match(frame.outerHTML, /img-src data: cid:/, "默认只允许内嵌图片（拦外链追踪图）");
  {
    const { frameDocument } = await import("../src/renderer/src/components/mailbox/MailDetailView");
    const darkFrame = frameDocument("<p>x</p>", false, "dark");
    assert.match(darkFrame, /mb-frame-height/, "正文脚本回传高度，外层才是唯一滚动条");
    // 只放行带 nonce 的高度脚本：邮件正文自带的内联 <script> / onerror= 一律不执行。
    const nonce = /script-src 'nonce-([a-f0-9]+)'/u.exec(darkFrame)?.[1];
    assert.ok(nonce, "CSP 用 nonce 放行脚本，而不是 'unsafe-inline'");
    assert.equal(darkFrame.includes("script-src 'unsafe-inline'"), false, "不再整段放行内联脚本");
    assert.match(darkFrame, new RegExp(`<script nonce="${nonce}">`), "高度脚本带同一个 nonce");
    const otherNonce = /script-src 'nonce-([a-f0-9]+)'/u.exec(frameDocument("<p>y</p>", false, "dark"))?.[1];
    assert.notEqual(otherNonce, nonce, "每次渲染换一个 nonce");
    assert.match(frameDocument("<p>x</p>", false, "dark"), /#16181c/, "深色纸面用深色底，不再是硬编码浅色");
    assert.match(frameDocument("<p>x</p>", true, "light"), /img-src data: cid: https: http:/, "显式放行后才允许外链图片");
  }
  const attachmentButton = [...document.querySelectorAll("button")]
    .find((button) => (button.textContent ?? "").includes("invoice.pdf"));
  assert.ok(attachmentButton, "附件按钮可见");
  (attachmentButton as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("saveAttachment"), { messageId: "msg-1", attachmentId: "att-1" }, "点附件走另存通道");
  assert.match(text(), /已保存到 \/tmp\/invoice\.pdf/, "保存成功给出路径回执");

  // 三个动作必须传本地行 id（曾经误传 RFC Message-ID 导致「邮件不存在」）。
  const actionButton = (label: string): Element => {
    const button = [...document.querySelectorAll("button")].find((item) => (item.textContent ?? "").includes(label));
    assert.ok(button, `有「${label}」按钮`);
    return button as unknown as Element;
  };
  (actionButton("交给 Dots 持续追踪") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("trackMessage"), { messageId: "msg-1" }, "交给 Dots 用行 id");
  (actionButton("转成 MyBuddy 任务") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("createTask"), { messageId: "msg-1" }, "转成任务用行 id");
  (actionButton("AI 起草回复") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("draftReply"), { messageId: "msg-1" }, "AI 起草用行 id");
  assert.ok(document.querySelector(".mb-reply-dock"), "AI 起草后吸底回复栏直接出现，不用滚到正文末尾");
  assert.match(text(), /AI 草稿已填入回复框/, "草稿回执可见（linkedom 不映射 textarea.value，只校验流程）");

  // AI 翻译：点一次拿到译文并在正文上方展示；显示外部图片是显式动作
  (actionButton("AI 翻译正文") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("translate"), { messageId: "msg-1" }, "AI 翻译用行 id");
  assert.match(text(), /中文译文摘要/, "译文在右栏展示");
  const showImagesButton = [...document.querySelectorAll("button")]
    .find((button) => (button.textContent ?? "").includes("显示外部图片"));
  assert.ok(showImagesButton, "有「显示外部图片」开关");
  await act(async () => { (showImagesButton as unknown as { click: () => void }).click(); await Promise.resolve(); });
  const frameAfter = document.querySelector("iframe");
  assert.match(frameAfter?.outerHTML ?? "", /img-src data: cid: https: http:/, "点开后放行外链图片");

  // 3. j 键下移选中（document 上的 keymap）
  await act(async () => {
    const event = new window.Event("keydown", { bubbles: true });
    Object.defineProperty(event, "key", { value: "j" });
    document.dispatchEvent(event);
    await Promise.resolve();
  });
  assert.equal((lastCall("detail") as { messageId: string }).messageId, "msg-2", "j 键切到下一封");

  // 4. 4 页签：切「未读 / 星标」时带 filter 重新查询（scope 与 tab 正交）
  const tabButton = (label: string): Element => {
    const button = [...document.querySelectorAll(".mb-tabs .mb-tab")]
      .find((item) => (item.textContent ?? "").startsWith(label));
    assert.ok(button, `有「${label}」页签`);
    return button as unknown as Element;
  };
  await act(async () => { (tabButton("未读") as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.equal((lastCall("list") as { filter?: string }).filter, "unread", "未读页签带 filter=unread");
  await act(async () => { (tabButton("星标") as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.equal((lastCall("list") as { filter?: string }).filter, "starred", "星标页签带 filter=starred");
  await act(async () => { (tabButton("全部") as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.equal((lastCall("list") as { filter?: string }).filter, undefined, "全部页签不再带 filter");

  // 5. 搜索框存在且是受控输入（去抖本身由 250ms effect 驱动，DOM 层验证挂载与清空入口）
  const searchBox = document.querySelector('input[aria-label="搜索邮件"]');
  assert.ok(searchBox, "有搜索框");
  assert.equal((searchBox as unknown as { type: string }).type, "search", "搜索框是 search 类型");

  // 5b. 账号切换：从顶部下拉切到单账号，列表带 accountIds 重新查询
  (document.querySelector(".mb-scope-btn") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  const scopePop = document.querySelector(".mb-scope-pop");
  assert.ok(scopePop, "账号切换下拉已展开");
  assert.match(scopePop!.textContent ?? "", /全部邮箱/);
  assert.match(scopePop!.textContent ?? "", /公司/);
  assert.match(scopePop!.textContent ?? "", /公司邮箱/);
  const accountScope = [...scopePop!.querySelectorAll(".mb-scope-item")]
    .find((item) => (item.textContent ?? "").includes("公司邮箱"));
  assert.ok(accountScope, "下拉里有单账号项");
  // 账号行主体负责切范围，右边另有一个只刷这个邮箱的按钮：点主体不能误触刷新。
  const accountScopeButton = accountScope!.querySelector(".mb-scope-main");
  assert.ok(accountScopeButton, "账号行主体可点（右侧单独留刷新按钮）");
  await act(async () => { (accountScopeButton as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.deepEqual((lastCall("list") as { accountIds?: string[] }).accountIds, ["acc-1"], "切到单账号后按 accountIds 查询");
  assert.match(document.querySelector(".mb-scope-label")?.textContent ?? "", /公司邮箱/, "切换器显示当前账号");

  // 5b2. 单个邮箱刷新：只刷点名的那个账号，不连带全部邮箱
  (document.querySelector(".mb-scope-btn") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  const refreshOne = document.querySelector(".mb-scope-pop .mb-scope-refresh");
  assert.ok(refreshOne, "账号行里有单独刷新按钮");
  await act(async () => { (refreshOne as unknown as { click: () => void }).click(); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("sync"), { accountIds: ["acc-1"] }, "单独刷新只带这个账号");
  assert.match(text(), /刷新完成/, "刷新结束给出回执");
  // 收起下拉，保持后续步骤对「是否展开」的假设不变。
  (document.querySelector(".mb-scope-btn") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });

  // 5c. 设置抽屉：低频管理收在齿轮里，allowDotsRead 是一级开关
  (document.querySelector('[aria-label="账号与分组管理"]') as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  const drawer = document.querySelector(".mb-drawer");
  assert.ok(drawer, "齿轮打开账号与分组抽屉");
  assert.match(drawer!.textContent ?? "", /账号与分组/);
  assert.match(drawer!.textContent ?? "", /公司邮箱/);
  assert.match(drawer!.textContent ?? "", /允许 AI 读取/, "账号行直接露出 AI 读取开关");
  const dotsSwitch = drawer!.querySelector('.mb-ai-switch input[type="checkbox"]');
  assert.ok(dotsSwitch, "有 allowDotsRead 开关");
  await act(async () => { (dotsSwitch as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.equal(
    (lastCall("updateAccount") as { input?: { allowDotsRead?: boolean } }).input?.allowDotsRead,
    true,
    "打开开关即提交 allowDotsRead=true",
  );
  const groupSelect = drawer!.querySelector(".mb-drawer-select") as { value?: string; dispatchEvent?: (event: Event) => void } | null;
  assert.ok(groupSelect, "抽屉里能直接改所属分组");
  // 自动刷新设置：以前只有硬编码的 10 分钟，界面上无处可改。
  const refreshSection = [...drawer!.querySelectorAll(".mb-drawer-section")]
    .find((section) => (section.textContent ?? "").includes("自动刷新"));
  assert.ok(refreshSection, "抽屉里有「刷新」设置分区");
  assert.match(refreshSection!.textContent ?? "", /每 10 分钟/, "间隔可以选，默认 10 分钟");
  assert.ok(refreshSection!.querySelector('select[aria-label="自动刷新间隔"]'), "自动刷新间隔是可选控件");
  assert.ok(drawer!.querySelector('.mb-drawer-account [aria-label^="刷新"]'), "抽屉里每个账号也能单独刷新");

  // 5d. 浮窗写信：不遮罩，渲染成右下角浮窗
  (drawer!.querySelector('[aria-label="关闭设置"]') as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  (document.querySelector('[aria-label="写邮件"]') as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.ok(document.querySelector(".mb-compose-float"), "写邮件以浮窗打开，不用整页遮罩");
  assert.ok(document.querySelector(".mb-compose-float .mb-compose-card"), "浮窗里有可编辑卡片");

  // 5e. Dots 提醒里的「打开收件箱」：按地址落到该账号；地址不存在时给出添加账号的下一步。
  //     先切回全部邮箱，确保下面看到的账号范围是这次跳转带来的。
  (document.querySelector(".mb-scope-btn") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  const allScope = [...document.querySelectorAll(".mb-scope-pop .mb-scope-item")]
    .find((item) => (item.textContent ?? "").includes("全部邮箱"));
  assert.ok(allScope, "下拉里有「全部邮箱」");
  await act(async () => { (allScope as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.equal((lastCall("list") as { accountIds?: string[] }).accountIds, undefined, "先回到全部邮箱");
  const { useAppStore } = await import("../src/renderer/src/store/appStore");
  await act(async () => { useAppStore.getState().openMailbox({ email: "me@company.com" }); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual((lastCall("list") as { accountIds?: string[] }).accountIds, ["acc-1"], "按提醒里的地址落到该账号");
  assert.match(document.querySelector(".mb-scope-label")?.textContent ?? "", /公司邮箱/, "切换器显示该账号");
  assert.match(text(), /已定位到 公司邮箱 的收件箱/, "给出「已定位到哪里」的回执");
  assert.equal(useAppStore.getState().mailboxTarget, undefined, "落点消费后清空，不会反复抢定位");
  await act(async () => { useAppStore.getState().openMailbox({ email: "nobody@unknown.test" }); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  assert.match(text(), /邮箱里还没有 nobody@unknown\.test/, "地址没接入时告诉用户先添加账号");
  assert.equal(useAppStore.getState().mailboxTarget, undefined, "找不到账号也要消费掉落点");

  // 6. 卸载不抛错
  await act(async () => { root.unmount(); });

  // 7. 没有 mail IPC 时渲染空态而不是崩溃
  Object.assign(window, { api: {} });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const degradedRoot = createRoot(host);
  try {
    await act(async () => { degradedRoot.render(<MailboxPage />); });
    await act(async () => { await Promise.resolve(); });
    assert.match(host.textContent ?? "", /邮箱 IPC|尚未就绪|未加载/, "没有 IPC 时给出可读的空态而不是崩溃");
  } finally {
    await act(async () => { degradedRoot.unmount(); });
  }

  // 9. 添加账号弹窗必须挂在 body 上：挂在三栏容器里会被列表/右栏的层叠上下文遮住。
  const { default: AddAccountModal } = await import("../src/renderer/src/components/mailbox/AddAccountModal");
  Object.assign(window, { api: { mail: fakeMailApi } });
  const modalHost = document.createElement("div");
  document.body.appendChild(modalHost);
  const modalRoot = createRoot(modalHost);
  try {
    await act(async () => {
      modalRoot.render(
        <AddAccountModal
          client={fakeMailApi as never}
          groups={snapshot.groups as never}
          onClose={() => undefined}
          onCompleted={() => undefined}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); });
    const overlay = document.querySelector(".mb-overlay");
    assert.ok(overlay, "弹窗已渲染");
    assert.equal(overlay!.parentElement, document.body, "弹窗通过 portal 挂在 body 上，不会被三栏遮挡");
    // 默认是「邮箱 + 授权码」页签：供应商列表在，OAuth 相关内容不占位
    assert.match(overlay!.textContent ?? "", /邮箱 \+ 授权码/, "默认停在授权码页签");
    assert.match(overlay!.textContent ?? "", /阿里企业邮箱/, "供应商列表包含阿里企业邮箱");
    assert.doesNotMatch(overlay!.textContent ?? "", /Client ID/, "另一个页签的内容默认不渲染");

    // Google / Microsoft 完全分开：各自一页，各自一套输入框。
    const tabs = [...overlay!.querySelectorAll('[role="tab"]')];
    const googleTab = tabs.find((tab) => (tab.textContent ?? "").includes("Google"));
    assert.ok(googleTab, "有独立的 Google 页签");
    await act(async () => { (googleTab as unknown as { click: () => void }).click(); await Promise.resolve(); });
    assert.match(overlay!.textContent ?? "", /用本机 gws 授权/, "Google 页签里有「本机授权」入口");
    const googleIdField = [...overlay!.querySelectorAll("label")]
      .find((label) => (label.textContent ?? "").includes("Google Client ID"))
      ?.querySelector("input");
    const googleSecretField = [...overlay!.querySelectorAll("label")]
      .find((label) => (label.textContent ?? "").includes("Google Client Secret"))
      ?.querySelector("input");
    assert.ok(googleIdField, "Google 页签有 Google Client ID 输入框");
    assert.ok(googleSecretField, "Google 页签有自己的 Client Secret 输入框");
    assert.equal(googleIdField!.closest("details"), null, "Client ID 输入框不在折叠区里");

    const microsoftTab = tabs.find((tab) => (tab.textContent ?? "").includes("Microsoft"));
    assert.ok(microsoftTab, "有独立的 Microsoft 页签");
    await act(async () => { (microsoftTab as unknown as { click: () => void }).click(); await Promise.resolve(); });
    assert.match(overlay!.textContent ?? "", /Microsoft Client ID/, "Microsoft 页签只填自己的 Client ID");
    assert.equal(
      [...overlay!.querySelectorAll("label")].some((label) => (label.textContent ?? "").includes("Google Client Secret")),
      false,
      "Microsoft 页签不出现 Google 的 Secret 输入框",
    );

    // 没填就点连接：不发 IPC，直接把指引和焦点给到本页的输入框。
    const microsoftButton = [...overlay!.querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("连接 Microsoft"));
    assert.ok(microsoftButton, "有 Microsoft 连接按钮");
    await act(async () => { (microsoftButton as unknown as { click: () => void }).click(); await Promise.resolve(); });
    assert.equal(calls.some((call) => call.method === "startOAuth"), false, "没填 Client ID 时不发起授权");
    assert.match(overlay!.textContent ?? "", /先把 Microsoft Client ID 填进/, "给出「先填 Client ID」的明确指引");

    // 分步引导：入口 → 4 步 → 最后能校验并保存 Client ID
    const guideLink = [...overlay!.querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("打开 Microsoft 分步引导"));
    assert.ok(guideLink, "弹窗里有「Microsoft 分步引导」入口");
    await act(async () => { (guideLink as unknown as { click: () => void }).click(); await Promise.resolve(); });
    const guide = document.querySelector(".mb-guide");
    assert.ok(guide, "引导弹窗已打开");
    assert.match(guide!.textContent ?? "", /获取 Microsoft Client ID/);
    assert.match(guide!.textContent ?? "", /第 1 步：打开微软的应用注册页/);
    for (let step = 0; step < 3; step += 1) {
      const next = [...guide!.querySelectorAll("button")].find((button) => (button.textContent ?? "") === "下一步");
      assert.ok(next, `第 ${step + 1} 屏有「下一步」`);
      await act(async () => { (next as unknown as { click: () => void }).click(); await Promise.resolve(); });
    }
    assert.match(guide!.textContent ?? "", /第 4 步：复制 Client ID 粘进来/, "能走到最后一步");
    const saveButton = [...guide!.querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("保存并开始授权"));
    assert.ok(saveButton, "最后一步有「保存并开始授权」");
    await act(async () => { (saveButton as unknown as { click: () => void }).click(); await Promise.resolve(); });
    assert.match(guide!.textContent ?? "", /这不像 Client ID/, "空/格式不对时给出可读校验提示");
  } finally {
    await act(async () => { modalRoot.unmount(); });
  }

  // 10. 快捷键规则：弹窗让位、输入框不抢键、边界不越界
  const { resolveMailShortcut } = await import("../src/renderer/src/components/mailbox/mailShortcuts");
  const base = { modalOpen: false, messageCount: 3, selectedIndex: -1, hasSelection: false };
  assert.equal(resolveMailShortcut({ key: "j" }, { ...base, modalOpen: true }), null, "弹窗打开时列表键不生效");
  assert.equal(resolveMailShortcut({ key: "j" }, base), "next");
  assert.equal(resolveMailShortcut({ key: "j" }, { ...base, selectedIndex: 2, hasSelection: true }), null, "末行不越界");
  assert.equal(resolveMailShortcut({ key: "k" }, { ...base, selectedIndex: 0, hasSelection: true }), null, "首行不越界");
  assert.equal(resolveMailShortcut({ key: "j", target: { tagName: "INPUT" } as unknown as EventTarget }, base), null, "输入框里不抢键");
  assert.equal(resolveMailShortcut({ key: "j", isComposing: true }, base), null, "输入法组字时不抢键");
  assert.equal(resolveMailShortcut({ key: "Escape" }, { ...base, hasSelection: true }), "clear");
  assert.equal(resolveMailShortcut({ key: "Enter" }, base), "open", "没选中时 Enter 打开第一封");

  // Google 的 client_secret 报错必须落到「去填 Client Secret」，而不是把英文原样丢给用户。
  {
    const { oauthFailureHint } = await import("../src/renderer/src/components/mailbox/mailClient");
    const hint = oauthFailureHint("google", "invalid_request: client_secret is missing.");
    assert.match(hint, /Client Secret/, "client_secret 报错要给出填写 Client Secret 的下一步");
    assert.equal(oauthFailureHint("google", "invalid_request: something else"), "");
  }

  // 11. 外壳列数：邮箱页没有二级侧栏内容，模块列表栏必须隐藏，否则图标栏和邮件列表之间
  //     会多出一条 200px 空白列，看起来还是三栏。
  {
    const { hidesModuleList } = await import("../src/renderer/src/components/desktop/DesktopSection");
    const expanded = { settingsOpen: false, sidebarCollapsed: false };
    assert.equal(hidesModuleList("mailbox", expanded), true, "邮箱页不显示空的模块列表栏");
    assert.equal(hidesModuleList("mailbox", { ...expanded, settingsOpen: true }), true, "邮箱页打开设置时也不留空列");
    assert.equal(hidesModuleList("chat", expanded), false, "任务页照旧显示模块列表栏");
    assert.equal(hidesModuleList("chat", { ...expanded, sidebarCollapsed: true }), true, "手动收起时任何页都不显示");
    assert.equal(hidesModuleList("notifications", expanded), true, "通知页维持原有隐藏");
    assert.equal(hidesModuleList("notifications", { ...expanded, settingsOpen: true }), false, "通知页打开设置时维持原有显示");
  }

  console.log("PASS mailbox-ui: 双栏列表/无空白侧栏列/账号切换/4 页签/批量栏/点选阅读/AI 下拉/吸底回复/设置抽屉/浮窗写信/无 IPC 退化全部符合预期");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
