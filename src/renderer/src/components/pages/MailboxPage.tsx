/**
 * 邮箱模块编排层：读 `window.api.mail`（未接线时走空态），集中所有 IPC 调用，
 * 三个栏位（侧栏 / 列表 / 阅读区）只接收数据与回调。
 *
 * 所有异步请求都带「代际守卫」：切视图、切搜索、切选中邮件或组件卸载都会推进代际，
 * 过期回包不允许写入状态（与旧版 `useReceipt` 的 generation ref 同一套写法）。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UiIcon } from "@mybuddy/shared/icons";
import type {
  MailAccount,
  MailFlagAction,
  MailGroup,
  MailListResult,
  MailMessageDetail,
  MailMessageSummary,
  MailSendInput,
  MailSnapshot,
  MailSyncSettings,
} from "@shared/mail-domain";
import { mailGroupViewId } from "@shared/mail-domain";
import AddAccountModal from "@/components/mailbox/AddAccountModal";
import AddGroupModal from "@/components/mailbox/AddGroupModal";
import ComposeModal from "@/components/mailbox/ComposeModal";
import EditAccountModal from "@/components/mailbox/EditAccountModal";
import EditGroupModal from "@/components/mailbox/EditGroupModal";
import MailDetailView, { type MailAiDraftState } from "@/components/mailbox/MailDetailView";
import MailSettingsDrawer from "@/components/mailbox/MailSettingsDrawer";
import MailStreamList, { LIST_WIDTH_DEFAULT, LIST_WIDTH_MAX, LIST_WIDTH_MIN } from "@/components/mailbox/MailStreamList";
import { mailClient, mailErrorMessage } from "@/components/mailbox/mailClient";
import { resolveMailShortcut } from "@/components/mailbox/mailShortcuts";
import { useAppStore } from "@/store/appStore";
import "../mailbox/mailbox.css";

// 默认宽度跟着模块列表栏走到 235（同一宽度）；用新 key，避免沿用旧的 356 / 500+ 宽度。
const LIST_STORAGE_KEY = "mybuddy.mailbox.listWidth.v3";
/** 每页条数；「加载更多」按 offset 追加，不再用 100 封静默封顶。 */
const PAGE_SIZE = 50;

type ModalKind = "account" | "group";
type MailTab = "all" | "unread" | "starred" | "sent";
type ScopeType = "all" | "group" | "account";
interface MailScope { type: ScopeType; id: string | null }

function readStoredWidth(): number {
  try {
    const raw = window.localStorage.getItem(LIST_STORAGE_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (!Number.isFinite(parsed)) return LIST_WIDTH_DEFAULT;
    return Math.min(LIST_WIDTH_MAX, Math.max(LIST_WIDTH_MIN, parsed));
  } catch {
    // 无 localStorage（隐私模式 / 受限环境）时退回默认宽度。
    return LIST_WIDTH_DEFAULT;
  }
}

function MailboxPage(): React.JSX.Element {
  const client = mailClient();
  const [snapshot, setSnapshot] = useState<MailSnapshot | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [view, setView] = useState<string>("all");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  /** 顶部账号/分组切换：全部 / 某分组 / 某账号。 */
  const [scope, setScope] = useState<MailScope>({ type: "all", id: null });
  /** 第二层页签过滤：全部 / 未读 / 星标 / 已发送。 */
  const [tab, setTab] = useState<MailTab>("all");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editingAccount, setEditingAccount] = useState<MailAccount | null>(null);
  const [editingGroup, setEditingGroup] = useState<MailGroup | null>(null);
  const [list, setList] = useState<MailListResult | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listMoreLoading, setListMoreLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MailMessageDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailToken, setDetailToken] = useState(0);
  const [syncing, setSyncing] = useState(false);
  /** 正在单独刷新的账号：行内按钮转圈，且不允许重复点。 */
  const [refreshingAccountIds, setRefreshingAccountIds] = useState<string[]>([]);
  const [savingSyncSettings, setSavingSyncSettings] = useState(false);
  /** 页面级时钟：状态条的「几分钟前 / 几分钟后」靠它推进（20 秒一跳，够用且不压渲染）。 */
  const [now, setNow] = useState(() => Date.now());
  const [notice, setNotice] = useState<string | null>(null);
  const [listWidth, setListWidth] = useState(readStoredWidth);
  const [modal, setModal] = useState<ModalKind | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [aiDraft, setAiDraft] = useState<MailAiDraftState | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [translation, setTranslation] = useState<{ id: string; text: string } | null>(null);
  const [dotsBusy, setDotsBusy] = useState(false);
  const [taskBusy, setTaskBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const generation = useRef({ snapshot: 0, list: 0, detail: 0 });
  const reloadSnapshotRef = useRef<() => Promise<void>>(async () => undefined);
  const loadListRef = useRef<(options?: { silent?: boolean }) => Promise<void>>(async () => undefined);
  /** 列表的最新值：异步回调里要拿「点击前」的未读状态，不能依赖闭包里的旧 state。 */
  const listRef = useRef<MailListResult | null>(null);
  /** 快照的最新值：乐观更新失败时用它回滚。 */
  const snapshotRef = useRef<MailSnapshot | null>(null);
  /** 切视图/切账号后，等新列表回来再决定选中项（保留原选中或选首封）。 */
  const autoSelectPending = useRef(false);
  /** 自动选中首封时不要顺手标已读，避免切个视图就吃掉未读数。 */
  const markReadOnOpen = useRef(true);

  // 卸载后所有在途回包作废。
  useEffect(
    () => () => {
      generation.current.snapshot += 1;
      generation.current.list += 1;
      generation.current.detail += 1;
    },
    [],
  );

  // 搜索防抖 250ms：输入停下后才真正查一次。
  useEffect(() => {
    const trimmed = searchInput.trim();
    const timer = window.setTimeout(() => setSearch(trimmed), 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const reloadSnapshot = useCallback(async (): Promise<void> => {
    const api = mailClient();
    if (!api) return;
    const current = ++generation.current.snapshot;
    try {
      const next = await api.snapshot();
      if (current !== generation.current.snapshot) return;
      setSnapshot(next);
      setSnapshotError(null);
    } catch (cause) {
      if (current !== generation.current.snapshot) return;
      setSnapshotError(mailErrorMessage(cause, "读取邮箱状态失败。"));
    }
  }, []);

  const loadList = useCallback(async (options: { silent?: boolean; append?: boolean } = {}): Promise<void> => {
    const api = mailClient();
    if (!api) return;
    const current = ++generation.current.list;
    const offset = options.append ? (listRef.current?.messages.length ?? 0) : 0;
    if (options.append) setListMoreLoading(true);
    else if (!options.silent) setListLoading(true);
    try {
      const result = await api.list({
        // 分组/账号作为 scope，页签作为 filter：两者正交，可以「某分组 + 未读」。
        view: scope.type === "group" && scope.id ? mailGroupViewId(scope.id) : "all",
        ...(scope.type === "account" && scope.id ? { accountIds: [scope.id] } : {}),
        ...(tab === "all" ? {} : { filter: tab }),
        ...(search ? { search } : {}),
        limit: PAGE_SIZE,
        ...(offset > 0 ? { offset } : {}),
      });
      if (current !== generation.current.list) return;
      if (options.append) {
        setList((previous) => {
          if (!previous) return result;
          const seen = new Set(previous.messages.map((message) => message.id));
          return {
            ...result,
            messages: [...previous.messages, ...result.messages.filter((message) => !seen.has(message.id))],
          };
        });
      } else {
        setList(result);
      }
      setListError(null);
    } catch (cause) {
      if (current !== generation.current.list) return;
      setListError(mailErrorMessage(cause, "加载邮件列表失败。"));
    } finally {
      if (current !== generation.current.list) return;
      if (options.append) setListMoreLoading(false);
      else if (!options.silent) setListLoading(false);
    }
  }, [scope, tab, search]);

  reloadSnapshotRef.current = reloadSnapshot;
  loadListRef.current = loadList;
  listRef.current = list;
  snapshotRef.current = snapshot;

  useEffect(() => {
    if (!client) return;
    void reloadSnapshotRef.current();
  }, [client, reloadSnapshot]);

  useEffect(() => {
    if (!client) return;
    void loadListRef.current();
  }, [client, loadList]);

  // 主进程推送：同步完成 / 账号或分组变化时才整体刷新。
  // flags 是本地操作的回声，列表已经乐观更新过，再查一遍只会让界面抖动。
  useEffect(() => {
    const api = mailClient();
    if (!api) return;
    // 去抖：打开一封邮件会连发「标记已读」等多个事件，逐个全量刷新会让界面发卡。
    let timer: number | undefined;
    // 「只变了刷新状态」的事件不重查列表：否则每轮后台刷新都会把整列重画一次。
    let needsList = false;
    const unsubscribe = api.onChanged((event) => {
      if (event.reason === "flags") return;
      if (event.reason !== "status") needsList = true;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const reloadList = needsList;
        needsList = false;
        void reloadSnapshotRef.current();
        if (reloadList) void loadListRef.current();
      }, 180);
    });
    return () => {
      if (timer) window.clearTimeout(timer);
      if (typeof unsubscribe === "function") unsubscribe();
    };
  }, [client]);

  // 相对时间每 20 秒推进一次：不需要服务端心跳，也不会为一行字重抓邮件。
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, []);

  // 选中即读取详情（同时标为已读）。代际只跟选中项和手动刷新令牌走。
  useEffect(() => {
    const api = mailClient();
    if (!selectedId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    if (!api) return;
    const current = ++generation.current.detail;
    // 不清空 detail：旧正文用 activeDetail 按 id 屏蔽，头部继续由列表行渲染，避免闪白。
    setDetailLoading(true);
    setDetailError(null);
    // 自动选中（切视图/切账号）只展示，不标已读；用户自己点开才标记。
    const shouldMarkRead = markReadOnOpen.current;
    markReadOnOpen.current = true;
    void (async () => {
      try {
        const result = await api.detail({ messageId: selectedId, markRead: shouldMarkRead });
        if (current !== generation.current.detail) return;
        if (!result) {
          setDetail(null);
          setDetailError("没有找到这封邮件，可能已被新一轮同步更新。");
          return;
        }
        setDetail(result);
        // 打开即已读：主进程已落库，这里只改本行与计数，不再为一次点击重跑列表查询。
        // 只有本行原本是未读才扣未读数，否则重复点击会把角标越扣越少。
        const wasUnread = listRef.current?.messages.find((message) => message.id === result.id)?.unread ?? false;
        if (!result.unread && wasUnread) {
          setList((previous) => previous && {
            ...previous,
            messages: previous.messages.map((message) =>
              message.id === result.id ? { ...message, unread: false } : message),
          });
          setSnapshot((previous) => previous && {
            ...previous,
            counts: {
              ...previous.counts,
              unread: Math.max(0, previous.counts.unread - 1),
              byAccount: {
                ...previous.counts.byAccount,
                [result.accountId]: Math.max(0, (previous.counts.byAccount[result.accountId] ?? 1) - 1),
              },
            },
          });
        }
      } catch (cause) {
        if (current !== generation.current.detail) return;
        setDetail(null);
        setDetailError(mailErrorMessage(cause, "读取邮件正文失败。"));
      } finally {
        if (current === generation.current.detail) setDetailLoading(false);
      }
    })();
  }, [selectedId, detailToken, client]);

  // 中栏宽度：localStorage 持久化（拖拽时立即生效，写盘防抖）。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(LIST_STORAGE_KEY, String(listWidth));
      } catch {
        // 写不进去不影响本次会话的宽度。
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [listWidth]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // 快照读取失败没有专属面板（它是全局状态），用 toast 明确告知，不静默。
  useEffect(() => {
    if (snapshotError) setNotice(snapshotError);
  }, [snapshotError]);

  // Dots 提醒里的「打开收件箱」落点：按账号 id 或邮箱地址落到该账号；
  // 地址还没接入时给出「先添加账号」的下一步，而不是把用户丢在全量列表里。
  const mailboxTarget = useAppStore((state) => state.mailboxTarget);
  useEffect(() => {
    if (!mailboxTarget) return;
    const clearTarget = useAppStore.getState().clearMailboxTarget;
    if (!mailboxTarget.accountId && !mailboxTarget.email) { clearTarget(); return; }
    // 账号列表还没读回来：等 snapshot 到了再定位，别急着判「找不到」。
    if (!snapshot) return;
    const wanted = mailboxTarget.email?.trim().toLowerCase();
    const account = snapshot.accounts.find((item) => mailboxTarget.accountId
      ? item.id === mailboxTarget.accountId
      : Boolean(wanted) && item.email.trim().toLowerCase() === wanted);
    if (!account) {
      setNotice(mailboxTarget.email
        ? `邮箱里还没有 ${mailboxTarget.email}：点「添加账号」接入后就能在这里查看它。`
        : "邮箱里还没有这个账号：先接入后再查看。");
      clearTarget();
      return;
    }
    setScope({ type: "account", id: account.id });
    setTab("all");
    setSearchInput("");
    setSearch("");
    setSelectedIds([]);
    autoSelectPending.current = true;
    setNotice(`已定位到 ${account.label || account.email} 的收件箱`);
    clearTarget();
    // Dots 的 Gmail 检查 5 分钟一轮，邮箱同步 10 分钟一轮：落地时补一次该账号的同步，
    // 免得点进来只看到旧列表、找不到提醒里那封。结果由 onChanged 统一刷新，这里不打扰用户。
    void mailClient()?.sync({ accountIds: [account.id] }).catch(() => undefined);
  }, [mailboxTarget, snapshot]);

  const accounts = snapshot?.accounts ?? [];
  const groups = snapshot?.groups ?? [];
  const messages = useMemo(() => list?.messages ?? [], [list]);
  const scopeAccount = scope.type === "account" ? accounts.find((account) => account.id === scope.id) ?? null : null;
  const scopeGroup = scope.type === "group" ? groups.find((group) => group.id === scope.id) ?? null : null;
  const scopeLabel = scope.type === "account"
    ? scopeAccount?.label || scopeAccount?.email || "邮箱"
    : scope.type === "group"
      ? scopeGroup?.name ?? "分组"
      : "全部邮箱";
  const selectedIndex = selectedId ? messages.findIndex((message) => message.id === selectedId) : -1;
  /** 点开邮件的瞬间先用列表行渲染右栏头部，等正文回来再替换，避免整栏闪白。 */
  const selectedSummary = useMemo(
    () => (selectedId ? messages.find((message) => message.id === selectedId) ?? null : null),
    [messages, selectedId],
  );
  /** 只有「属于当前选中项」的详情才可用；切换瞬间旧详情被屏蔽但不从 state 里清掉。 */
  const activeDetail = detail && detail.id === selectedId ? detail : null;
  const ready = Boolean(client);

  // 切视图/切账号后：原选中还在新列表里就保留，否则选首封；空列表才清空。
  useEffect(() => {
    if (!autoSelectPending.current || !list) return;
    autoSelectPending.current = false;
    if (selectedId && messages.some((message) => message.id === selectedId)) return;
    const first = messages[0];
    if (!first) {
      setSelectedId(null);
      return;
    }
    // 自动选中只为展示，不把首封标记成已读。
    markReadOnOpen.current = false;
    setSelectedId(first.id);
  }, [list, messages, selectedId]);

  const openMessage = useCallback((messageId: string): void => {
    // 换邮件时丢掉上一封的译文，避免串到新邮件上。
    setTranslation(null);
    markReadOnOpen.current = true;
    setSelectedId(messageId);
  }, []);

  const selectAdjacent = useCallback(
    (direction: -1 | 1): void => {
      if (selectedIndex < 0) return;
      const next = messages[selectedIndex + direction];
      if (!next) return;
      openMessage(next.id);
    },
    [messages, openMessage, selectedIndex],
  );

  const changeScope = (next: MailScope): void => {
    setScope(next);
    setSelectedIds([]);
    autoSelectPending.current = true;
  };

  const changeTab = (next: MailTab): void => {
    setTab(next);
    setSelectedIds([]);
    autoSelectPending.current = true;
  };

  const toggleSelect = useCallback((messageId: string): void => {
    setSelectedIds((previous) =>
      previous.includes(messageId) ? previous.filter((id) => id !== messageId) : [...previous, messageId]);
  }, []);

  /** 拖拽归类：账号换分组，刷新侧栏与列表；失败只提示，不改本地状态。 */
  const moveAccount = async (accountId: string, groupId: string | null): Promise<void> => {
    const api = mailClient();
    const account = accounts.find((item) => item.id === accountId);
    if (!api || !account) return;
    if ((account.groupId ?? null) === groupId) return;
    // 先把账号挂到新分组，侧栏立刻跟手；失败再回滚。
    const before = snapshotRef.current;
    if (before) {
      setSnapshot({
        ...before,
        accounts: before.accounts.map((item) => (item.id === accountId ? { ...item, groupId } : item)),
      });
    }
    try {
      await api.updateAccount({
        id: account.id,
        input: {
          groupId,
          email: account.email,
          label: account.label,
          protocol: account.protocol,
          providerKey: account.providerKey,
          providerLabel: account.providerLabel,
          imap: account.imap,
          smtp: account.smtp,
          oauth: account.oauth,
          username: account.username ?? account.email,
          allowDotsRead: account.allowDotsRead,
          syncEnabled: account.syncEnabled,
          color: account.color,
        },
      });
      const groupName = groupId ? groups.find((group) => group.id === groupId)?.name : null;
      setNotice(groupName ? `${account.label || account.email} 已移到「${groupName}」` : `${account.label || account.email} 已移出分组`);
      void reloadSnapshotRef.current();
      void loadListRef.current({ silent: true });
    } catch (cause) {
      if (before) setSnapshot(before);
      setNotice(mailErrorMessage(cause, "移动邮箱失败。"));
    }
  };

  // 列表快捷键：j/k 移动、Enter 打开、Esc 清空、r 回搜索框、←/→ 上一封/下一封。
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      // 「/」直接聚焦搜索框；其余快捷键仍走统一规则。
      const target = event.target as HTMLElement | null;
      const typing = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable;
      if (event.key === "/" && !typing && !modal && !settingsOpen && !composeOpen) {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      // 规则集中在 mailShortcuts：弹窗让位、输入法组字、输入框焦点、空列表边界。
      const shortcut = resolveMailShortcut(event, {
        modalOpen: modal !== null || settingsOpen || composeOpen,
        messageCount: messages.length,
        selectedIndex,
        hasSelection: Boolean(selectedId),
      });
      if (!shortcut) return;
      switch (shortcut) {
        case "next":
          event.preventDefault();
          openMessage(messages[selectedIndex < 0 ? 0 : selectedIndex + 1].id);
          return;
        case "prev":
          event.preventDefault();
          openMessage(messages[selectedIndex - 1].id);
          return;
        case "open":
          event.preventDefault();
          openMessage(messages[0].id);
          return;
        case "clear":
          event.preventDefault();
          setSelectedId(null);
          return;
        case "search":
          event.preventDefault();
          searchRef.current?.focus();
          searchRef.current?.select();
          return;
        case "prevMessage":
          event.preventDefault();
          selectAdjacent(-1);
          return;
        case "nextMessage":
          event.preventDefault();
          selectAdjacent(1);
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [composeOpen, messages, modal, openMessage, selectAdjacent, selectedId, selectedIndex, settingsOpen]);

  const applyFlags = async (targets: Array<{ id: string }>, action: MailFlagAction): Promise<void> => {
    const api = mailClient();
    const ids = targets.map((target) => target.id);
    if (!api || ids.length === 0) return;
    const idSet = new Set(ids);
    const archived = action === "archive" || action === "unarchive";
    const beforeList = listRef.current;
    const beforeSnapshot = snapshotRef.current;
    const beforeDetail = activeDetail;
    // 归档/移出当前视图后自动选下一封（末尾则上一封），不要让右栏突然空掉。
    let nextSelectedId: string | null | undefined;
    if (archived && selectedId && idSet.has(selectedId) && beforeList) {
      const rows = beforeList.messages;
      const index = rows.findIndex((message) => message.id === selectedId);
      nextSelectedId = (rows[index + 1] ?? rows[index - 1])?.id ?? null;
    }
    // 本地先改：行状态/移除立刻生效，不等待 IPC 往返。
    setList((previous) => previous && {
      ...previous,
      messages: previous.messages.flatMap((message) => {
        if (!idSet.has(message.id)) return [message];
        if (archived) return [];
        return [{
          ...message,
          unread: action === "read" ? false : action === "unread" ? true : message.unread,
          starred: action === "star" ? true : action === "unstar" ? false : message.starred,
        }];
      }),
    });
    setDetail((previous) => {
      if (!previous || !idSet.has(previous.id)) return previous;
      if (action === "read") return { ...previous, unread: false };
      if (action === "unread") return { ...previous, unread: true };
      if (action === "star") return { ...previous, starred: true };
      if (action === "unstar") return { ...previous, starred: false };
      return previous;
    });
    if (nextSelectedId !== undefined) setSelectedId(nextSelectedId);
    try {
      const next = await api.setFlags({ messageIds: ids, action });
      setSnapshot(next);
    } catch (cause) {
      if (beforeList) setList(beforeList);
      if (beforeSnapshot) setSnapshot(beforeSnapshot);
      setDetail(beforeDetail);
      setNotice(mailErrorMessage(cause, "更新邮件状态失败。"));
      return;
    }
    // 归档会改变「全部收件箱 / 归档」两个视图的归属，静默对一次账；其余动作本地就是准的。
    if (archived) void loadListRef.current({ silent: true });
  };

  /** 顶部批量操作：作用于当前多选集合，做完清空选择。 */
  const bulkFlag = async (action: MailFlagAction): Promise<void> => {
    const targets = messages.filter((message) => selectedIds.includes(message.id));
    if (!targets.length) return;
    await applyFlags(targets, action);
    setSelectedIds([]);
  };

  const toggleGroupMuted = async (group: MailGroup): Promise<void> => {
    const api = mailClient();
    if (!api) return;
    const before = snapshotRef.current;
    if (before) {
      setSnapshot({
        ...before,
        groups: before.groups.map((item) => (item.id === group.id ? { ...item, muted: !item.muted } : item)),
      });
    }
    try {
      const next = await api.updateGroup({
        id: group.id,
        input: { name: group.name, color: group.color, muted: !group.muted, position: group.position },
      });
      setSnapshot(next);
    } catch (cause) {
      if (before) setSnapshot(before);
      setNotice(mailErrorMessage(cause, "更新分组失败。"));
    }
  };

  /** 抽屉里的一级开关：这个邮箱是否允许 AI / Dots 常驻读取。 */
  const toggleDotsRead = async (account: MailAccount): Promise<void> => {
    const api = mailClient();
    if (!api) return;
    const next = !account.allowDotsRead;
    const before = snapshotRef.current;
    if (before) {
      setSnapshot({
        ...before,
        accounts: before.accounts.map((item) => (item.id === account.id ? { ...item, allowDotsRead: next } : item)),
      });
    }
    try {
      const result = await api.updateAccount({
        id: account.id,
        input: {
          groupId: account.groupId,
          email: account.email,
          label: account.label,
          protocol: account.protocol,
          providerKey: account.providerKey,
          providerLabel: account.providerLabel,
          imap: account.imap,
          smtp: account.smtp,
          oauth: account.oauth,
          username: account.username ?? account.email,
          allowDotsRead: next,
          syncEnabled: account.syncEnabled,
          color: account.color,
        },
      });
      setSnapshot(result);
      setNotice(next ? `已允许 AI 读取 ${account.label || account.email}` : `已停止让 AI 读取 ${account.label || account.email}`);
    } catch (cause) {
      if (before) setSnapshot(before);
      setNotice(mailErrorMessage(cause, "更新 AI 读取权限失败。"));
    }
  };

  /**
   * 一轮刷新的收尾：结果写进 toast，然后重读快照与列表。
   * `ids` 为空表示「当前范围 = 全部邮箱」，交给主进程取所有启用的账号。
   */
  const runSync = async (ids: string[]): Promise<void> => {
    const api = mailClient();
    if (!api) return;
    const target = ids.length === 0
      ? "全部邮箱"
      : ids.length === 1
        ? (() => {
          const account = accounts.find((item) => item.id === ids[0]);
          return account?.label || account?.email || "这个邮箱";
        })()
        : `${ids.length} 个邮箱`;
    setSyncing(true);
    setRefreshingAccountIds(ids);
    try {
      const result = await api.sync(ids.length ? { accountIds: ids } : {});
      const failure = result.errors[0]?.message;
      if (failure) {
        setNotice(`刷新未完成：${failure}`);
      } else if (result.skippedAccounts.length) {
        setNotice(`${target} 正在刷新中，这一轮先跳过`);
      } else {
        setNotice(result.newMessages > 0
          ? `${target} 刷新完成：新增 ${result.newMessages} 封邮件`
          : `${target} 刷新完成：没有新邮件`);
      }
      await reloadSnapshotRef.current();
      await loadListRef.current({ silent: true });
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "刷新失败。"));
    } finally {
      setSyncing(false);
      setRefreshingAccountIds([]);
    }
  };

  /** 顶部刷新按钮：只刷当前范围（全部 / 某个分组 / 某个邮箱）。 */
  const syncNow = async (): Promise<void> => {
    if (syncing) return;
    const ids = scope.type === "account" && scope.id
      ? [scope.id]
      : scope.type === "group" && scope.id
        ? accounts.filter((account) => account.groupId === scope.id).map((account) => account.id)
        : [];
    await runSync(ids);
  };

  /** 单独刷新一个邮箱：不动其他账号，也不改当前范围。 */
  const syncAccount = async (accountId: string): Promise<void> => {
    if (syncing) return;
    await runSync([accountId]);
  };

  /** 自动刷新设置：保存后主进程按新间隔重排，这里把新配置与下次时间同步到界面。 */
  const updateAutoSync = async (patch: Partial<MailSyncSettings>): Promise<void> => {
    const api = mailClient();
    if (!api || savingSyncSettings) return;
    setSavingSyncSettings(true);
    try {
      const saved = await api.updateSyncSettings(patch);
      setSnapshot((previous) => previous && {
        ...previous,
        sync: { ...previous.sync, ...saved },
      });
      setNotice(saved.autoSyncEnabled ? `自动刷新已开启：每 ${saved.intervalMinutes} 分钟` : "自动刷新已关闭");
      await reloadSnapshotRef.current();
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "保存刷新设置失败。"));
    } finally {
      setSavingSyncSettings(false);
    }
  };

  const draftReply = async (): Promise<void> => {
    const api = mailClient();
    if (!api || !activeDetail?.id || aiBusy) return;
    const targetId = activeDetail.id;
    setAiBusy(true);
    try {
      const result = await api.draftReply({ messageId: targetId });
      if (!result.ok) {
        setNotice(result.error ?? "AI 起草未能完成。");
        return;
      }
      setAiDraft({ id: targetId, text: result.text, fallback: result.fallback });
      setNotice(result.fallback ? "模型不可用，已填入本地模板草稿" : "AI 草稿已填入回复框");
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "AI 起草未能完成。"));
    } finally {
      setAiBusy(false);
    }
  };

  const trackDots = async (): Promise<void> => {
    const api = mailClient();
    if (!api || !activeDetail?.id || dotsBusy) return;
    setDotsBusy(true);
    try {
      const next = await api.trackMessage({ messageId: activeDetail.id });
      setSnapshot(next);
      setNotice("已交给 Dots 追踪");
      setDetailToken((token) => token + 1);
      void loadListRef.current();
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "交给 Dots 失败。"));
    } finally {
      setDotsBusy(false);
    }
  };

  /** 一键翻译：结果只放右栏展示，不改邮件；切换邮件时自动清掉。 */
  const translateMessage = async (): Promise<void> => {
    const api = mailClient();
    if (!api || !activeDetail?.id || translating) return;
    const targetId = activeDetail.id;
    setTranslating(true);
    setNotice(null);
    try {
      const result = await api.translate({ messageId: targetId });
      if (!result.ok) {
        setNotice(result.error ?? "翻译未能完成。");
        return;
      }
      setTranslation({ id: targetId, text: result.text });
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "翻译未能完成。"));
    } finally {
      setTranslating(false);
    }
  };

  const createTask = async (): Promise<void> => {
    const api = mailClient();
    if (!api || !activeDetail?.id || taskBusy) return;
    setTaskBusy(true);
    try {
      const result = await api.createTask({ messageId: activeDetail.id });
      if (!result.ok) {
        setNotice(result.error ?? "创建任务失败。");
        return;
      }
      setNotice(result.taskId ? `已创建任务：${result.taskId}` : "已创建任务");
      setDetailToken((token) => token + 1);
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "创建任务失败。"));
    } finally {
      setTaskBusy(false);
    }
  };

  const sendReply = async (input: MailSendInput): Promise<boolean> => {
    const api = mailClient();
    if (!api) {
      setNotice("邮箱服务尚未就绪。");
      return false;
    }
    try {
      const result = await api.send(input);
      if (!result.ok) {
        setNotice(result.error ?? "发送失败。");
        return false;
      }
      setNotice("回复已发送");
      void reloadSnapshotRef.current();
      void loadListRef.current();
      return true;
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "发送失败。"));
      return false;
    }
  };

  const afterMutation = (message: string): void => {
    setNotice(message);
    void reloadSnapshotRef.current();
    void loadListRef.current();
  };

  /** 附件另存：主进程弹保存对话框，这里只负责把结果说清楚。 */
  const saveAttachment = async (attachment: { id: string; filename: string }): Promise<void> => {
    const api = mailClient();
    if (!api || !activeDetail) { setNotice("邮箱服务尚未就绪。"); return; }
    try {
      const result = await api.saveAttachment({ messageId: activeDetail.id, attachmentId: attachment.id });
      if (result.ok && result.path) setNotice(`已保存到 ${result.path}`);
      else if (result.error) setNotice(result.error);
      // 用户自己取消保存时不打扰。
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "保存附件失败。"));
    }
  };

  const detailAiDraft = aiDraft && activeDetail && aiDraft.id === activeDetail.id ? aiDraft : null;

  return (
    <>
      <div className="mailbox-workspace">
        {!client ? (
          <div className="mb-unavailable" role="status">
            <UiIcon name="mail" size={30} />
            <h2>邮箱服务尚未就绪</h2>
            <p>当前构建没有加载邮箱 IPC。重启 MyBuddy 后再回到这里即可使用；页面不会因此报错或崩溃。</p>
          </div>
        ) : (
          <>
            <MailStreamList
              result={list}
              loading={listLoading}
              error={listError}
              ready={ready}
              accounts={accounts}
              groups={groups}
              counts={snapshot?.counts ?? null}
              scope={scope}
              scopeLabel={scopeLabel}
              onScope={(next) => changeScope(next)}
              tab={tab}
              onTab={(next) => changeTab(next)}
              searchValue={searchInput}
              onSearchValue={setSearchInput}
              searchInputRef={searchRef}
              syncing={syncing}
              onSync={() => void syncNow()}
              syncStatus={snapshot?.sync ?? null}
              now={now}
              onRefreshAccount={(accountId) => void syncAccount(accountId)}
              refreshingAccountIds={refreshingAccountIds}
              onCompose={() => setComposeOpen(true)}
              onOpenSettings={() => setSettingsOpen(true)}
              selectedId={selectedId}
              onSelect={openMessage}
              onFlag={(message: MailMessageSummary, action) => void applyFlags([message], action)}
              selectedIds={selectedIds}
              onToggleSelect={toggleSelect}
              onBulkFlag={(action) => void bulkFlag(action)}
              onClearSelection={() => setSelectedIds([])}
              onLoadMore={() => void loadList({ append: true, silent: true })}
              loadingMore={listMoreLoading}
              width={listWidth}
              onResize={setListWidth}
            />
            <MailDetailView
                detail={activeDetail}
                summary={selectedSummary}
                loading={detailLoading}
                error={detailError}
                aiDraft={detailAiDraft}
                aiBusy={aiBusy}
                translating={translating}
                translation={translation}
                onTranslate={() => void translateMessage()}
                onClearTranslation={() => setTranslation(null)}
                dotsBusy={dotsBusy}
                taskBusy={taskBusy}
                prevDisabled={selectedIndex <= 0}
                nextDisabled={selectedIndex < 0 || selectedIndex >= messages.length - 1}
                onDraftReply={() => void draftReply()}
                onTrackDots={() => void trackDots()}
                onCreateTask={() => void createTask()}
                onArchive={() => {
                  const target = activeDetail ?? selectedSummary;
                  if (!target) return;
                  void applyFlags([target], target.folderKind === "archive" ? "unarchive" : "archive");
                }}
                onToggleStar={() => {
                  const target = activeDetail ?? selectedSummary;
                  if (!target) return;
                  void applyFlags([target], target.starred ? "unstar" : "star");
                }}
                onSelectAdjacent={selectAdjacent}
                onSendReply={sendReply}
                onSaveAttachment={(attachment) => void saveAttachment(attachment)}
            />
          </>
        )}
        {notice && <div className="mb-toast" role="status">{notice}</div>}
      </div>

      {modal === "account" && client && (
        <AddAccountModal
          client={client}
          groups={groups}
          onClose={() => setModal(null)}
          onCompleted={afterMutation}
        />
      )}
      {modal === "group" && client && (
        <AddGroupModal client={client} onClose={() => setModal(null)} onCompleted={afterMutation} />
      )}
      {composeOpen && client && (
        <ComposeModal
          client={client}
          accounts={accounts}
          initialAccountId={scope.type === "account" ? scope.id : null}
          floating
          onClose={() => setComposeOpen(false)}
          onCompleted={afterMutation}
        />
      )}
      {settingsOpen && client && (
        <MailSettingsDrawer
          snapshot={snapshot}
          accounts={accounts}
          groups={groups}
          sync={snapshot?.sync ?? null}
          now={now}
          refreshingAccountIds={refreshingAccountIds}
          onSyncAccount={(accountId) => void syncAccount(accountId)}
          onUpdateSync={(patch) => void updateAutoSync(patch)}
          savingSync={savingSyncSettings}
          onClose={() => setSettingsOpen(false)}
          onAddAccount={() => { setSettingsOpen(false); setModal("account"); }}
          onAddGroup={() => { setSettingsOpen(false); setModal("group"); }}
          onEditAccount={(account) => setEditingAccount(account)}
          onEditGroup={(group) => setEditingGroup(group)}
          onMoveAccount={(accountId, groupId) => void moveAccount(accountId, groupId)}
          onToggleDotsRead={(account) => void toggleDotsRead(account)}
          onToggleGroupMuted={(group) => void toggleGroupMuted(group)}
        />
      )}
      {editingAccount && client && (
        <EditAccountModal
          client={client}
          account={editingAccount}
          groups={groups}
          onClose={() => setEditingAccount(null)}
          onCompleted={afterMutation}
        />
      )}
      {editingGroup && client && (
        <EditGroupModal
          client={client}
          group={editingGroup}
          accountCount={accounts.filter((account) => account.groupId === editingGroup.id).length}
          onClose={() => setEditingGroup(null)}
          onCompleted={afterMutation}
        />
      )}
    </>
  );
}

// 后台任务/流式输出会让外壳重渲染；邮箱页没有 props，memo 之后不会被带着一起重绘。
export default memo(MailboxPage);
