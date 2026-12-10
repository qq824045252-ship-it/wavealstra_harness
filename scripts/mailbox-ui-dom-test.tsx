import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";
import { mailGroupViewId } from "../src/shared/mail-domain";

/**
 * 邮箱三栏 UI 的 DOM 回归：列表渲染、来源胶囊、点选进阅读区（含 markRead）、
 * j 键下移、全部标为已读、搜索输入与「无 IPC」空态。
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
      sync: async () => ({ ok: true, syncedAccounts: 1, newMessages: 0, errors: [] }),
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

  // 1. 首屏：两行邮件 + 来源胶囊 + Dots 标记 + 聚合计数
  assert.equal(rows().length, 2, "两封邮件都渲染");
  assert.match(text(), /Q4 发票请确认/);
  assert.match(text(), /公司·公司邮箱/, "来源胶囊显示「分组·账号」");
  assert.match(text(), /Dots 追踪中/, "已追踪的邮件带 Dots 标记");
  assert.match(text(), /共 2 封/);

  // 1b. 行内默认只露未读点/发件人/主题/摘要；勾选与快捷操作在 hover 才浮出
  assert.equal(document.querySelectorAll(".mb-row .mb-row-actions").length, 2, "每行都有悬停快捷操作容器");
  assert.equal(document.querySelectorAll(".mb-row .mb-row-actions button").length, 6, "每行三个快捷操作（已读/星标/归档）");
  const firstCheck = document.querySelector(".mb-select-box");
  assert.ok(firstCheck, "每行有多选框");
  await act(async () => { (firstCheck as unknown as { click: () => void }).click(); await Promise.resolve(); });
  assert.match(text(), /已选 1 封/, "勾选后顶部出现批量操作栏");
  const bulkLabels = [...document.querySelectorAll(".mb-bulk-bar button")].map((button) => button.textContent);
  assert.deepEqual(bulkLabels, ["标为已读", "标为未读", "星标", "归档", "取消选择"], "批量按钮都在顶部");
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
    assert.match(frameDocument("<p>x</p>", false, "dark"), /mb-frame-height/, "正文脚本回传高度，外层才是唯一滚动条");
    assert.match(frameDocument("<p>x</p>", false, "dark"), /script-src 'unsafe-inline'/, "高度脚本需要内联脚本放行");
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
  (actionButton("交给 Dots 追踪") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("trackMessage"), { messageId: "msg-1" }, "交给 Dots 用行 id");
  (actionButton("转成任务") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("createTask"), { messageId: "msg-1" }, "转成任务用行 id");
  (actionButton("AI 起草回复") as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("draftReply"), { messageId: "msg-1" }, "AI 起草用行 id");

  // AI 翻译：点一次拿到译文并在正文上方展示；显示外部图片是显式动作
  (actionButton("AI 翻译") as unknown as { click: () => void }).click();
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

  // 4. 全部标为已读只作用在未读邮件上
  const markAll = [...document.querySelectorAll("button")]
    .find((button) => (button.textContent ?? "").includes("全部标为已读"));
  assert.ok(markAll, "有「全部标为已读」按钮");
  (markAll as unknown as { click: () => void }).click();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(lastCall("setFlags"), { messageIds: ["msg-1"], action: "read" }, "只把当前未读的邮件标成已读");

  // 5. 搜索框存在且是受控输入（去抖本身由 250ms effect 驱动，DOM 层验证挂载与清空入口）
  const searchBox = document.querySelector('input[aria-label="搜索邮件"]');
  assert.ok(searchBox, "有搜索框");
  assert.equal((searchBox as unknown as { type: string }).type, "search", "搜索框是 search 类型");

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

  // 8. 账号拖到分组：dragstart → dragover → drop 触发 onMoveAccount
  const { default: MailboxSidebar } = await import("../src/renderer/src/components/mailbox/MailboxSidebar");
  const moves: Array<{ accountId: string; groupId: string | null }> = [];
  const edits: string[] = [];
  const dragHost = document.createElement("div");
  document.body.appendChild(dragHost);
  const dragRoot = createRoot(dragHost);
  const dragSnapshot = {
    groups: snapshot.groups,
    // 账号先放在「未分组」，这样行一定可见；再拖到「公司」验证归类。
    accounts: snapshot.accounts.map((account) => ({ ...account, groupId: null, groupName: null })),
    counts: snapshot.counts,
    credentials: snapshot.credentials,
    aiAvailable: false,
    revision: 1,
  };
  try {
    await act(async () => {
      dragRoot.render(
        <MailboxSidebar
          snapshot={dragSnapshot as never}
          view="all"
          ready
          syncing={false}
          onView={() => undefined}
          onCompose={() => undefined}
          onSync={() => undefined}
          onAddAccount={() => undefined}
          onAddGroup={() => undefined}
          onToggleGroupMuted={() => undefined}
          onSelectAccount={() => undefined}
          onEditAccount={(account) => edits.push(`account:${account.id}`)}
          onEditGroup={(group) => edits.push(`group:${group.id}`)}
          onMoveAccount={(accountId, groupId) => moves.push({ accountId, groupId })}
        />,
      );
    });
    const dataTransfer = {
      payload: "",
      effectAllowed: "move",
      dropEffect: "move",
      setData(_type: string, value: string) { this.payload = value; },
      getData(_type: string) { return this.payload; },
    };
    const dispatch = async (target: Element, type: string): Promise<void> => {
      await act(async () => {
        const event = new window.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
        target.dispatchEvent(event);
      });
    };
  const accountRow = dragHost.querySelector(".mb-account-row");
  assert.ok(accountRow, "账号行可见（未分组下）");
  const dragHandle = dragHost.querySelector(".mb-account-drag");
  assert.ok(dragHandle, "账号行有独立拖拽把手");
  assert.equal(accountRow.getAttribute("draggable"), null, "整行不再 draggable，点选不会被拖拽吞掉");
  assert.equal(dragHandle.getAttribute("draggable"), "true", "拖拽把手可拖拽");
  const groupBlock = dragHost.querySelector(".mb-group-block");
  assert.ok(groupBlock, "分组行存在");
  await dispatch(dragHandle!, "dragstart");
    await dispatch(groupBlock!, "dragover");
    assert.ok(groupBlock!.className.includes("is-drop-target"), "拖到分组上会高亮落点");
    await dispatch(groupBlock!, "drop");
    assert.deepEqual(moves, [{ accountId: "acc-1", groupId: "grp-1" }], "放手即把账号移入该分组");

    // 账号行 / 分组行的「⋯ 设置」入口
    const accountMore = dragHost.querySelector(".mb-account-more");
    assert.ok(accountMore, "账号行有设置按钮");
    await act(async () => { (accountMore as unknown as { click: () => void }).click(); });
    const groupMore = dragHost.querySelector(".mb-group-more");
    assert.ok(groupMore, "分组行有设置按钮");
    await act(async () => { (groupMore as unknown as { click: () => void }).click(); });
    assert.deepEqual(edits, ["account:acc-1", "group:grp-1"], "两个设置入口都带上了正确 id");
  } finally {
    await act(async () => { dragRoot.unmount(); });
  }

  // 8b. 账号全在分组里时，「未分组」仍是可落点（否则永远拖不回去）
  const unassignedHost = document.createElement("div");
  document.body.appendChild(unassignedHost);
  const unassignedRoot = createRoot(unassignedHost);
  try {
    await act(async () => {
      unassignedRoot.render(
        <MailboxSidebar
          snapshot={{ ...dragSnapshot, accounts: snapshot.accounts.map((account) => ({ ...account, groupId: "grp-1" })) } as never}
          view="all"
          ready
          syncing={false}
          onView={() => undefined}
          onCompose={() => undefined}
          onSync={() => undefined}
          onAddAccount={() => undefined}
          onAddGroup={() => undefined}
          onToggleGroupMuted={() => undefined}
          onSelectAccount={() => undefined}
          onEditAccount={() => undefined}
          onEditGroup={() => undefined}
          onMoveAccount={() => undefined}
        />,
      );
    });
    assert.match(unassignedHost.textContent ?? "", /把邮箱拖到这里即可移出分组/, "未分组落点常驻");
  } finally {
    await act(async () => { unassignedRoot.unmount(); });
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

  // 11. 侧栏任意时刻只有一个选中项（分组视图 + 账号筛选不再双高亮）
  const sidebarHost = document.createElement("div");
  document.body.appendChild(sidebarHost);
  const sidebarRoot = createRoot(sidebarHost);
  try {
    await act(async () => {
      sidebarRoot.render(
        <MailboxSidebar
          snapshot={{ ...dragSnapshot, accounts: snapshot.accounts.map((account) => ({ ...account, groupId: "grp-1" })) } as never}
          view={mailGroupViewId("grp-1")}
          activeAccountId="acc-1"
          ready
          syncing={false}
          onView={() => undefined}
          onCompose={() => undefined}
          onSync={() => undefined}
          onAddAccount={() => undefined}
          onAddGroup={() => undefined}
          onToggleGroupMuted={() => undefined}
          onSelectAccount={() => undefined}
          onEditAccount={() => undefined}
          onEditGroup={() => undefined}
          onMoveAccount={() => undefined}
        />,
      );
    });
    const currents = [...sidebarHost.querySelectorAll("[aria-current]")];
    assert.equal(currents.length, 1, "侧栏同一时刻只有一个选中项");
    assert.match(currents[0].textContent ?? "", /公司邮箱|me@company\.com/, "选中的是账号行而不是分组行");
  } finally {
    await act(async () => { sidebarRoot.unmount(); });
  }

  // Google 的 client_secret 报错必须落到「去填 Client Secret」，而不是把英文原样丢给用户。
  {
    const { oauthFailureHint } = await import("../src/renderer/src/components/mailbox/mailClient");
    const hint = oauthFailureHint("google", "invalid_request: client_secret is missing.");
    assert.match(hint, /Client Secret/, "client_secret 报错要给出填写 Client Secret 的下一步");
    assert.equal(oauthFailureHint("google", "invalid_request: something else"), "");
  }

  console.log("PASS mailbox-ui: 列表/来源胶囊/Dots 标记/点选阅读+markRead/沙箱 iframe/j 键/批量已读/无 IPC 退化/Secret 报错话术全部符合预期");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
