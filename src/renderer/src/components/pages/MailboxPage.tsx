/**
 * 邮箱模块编排层：读 `window.api.mail`（未接线时走空态），集中所有 IPC 调用，
 * 三个栏位（侧栏 / 列表 / 阅读区）只接收数据与回调。
 *
 * 所有异步请求都带「代际守卫」：切视图、切搜索、切选中邮件或组件卸载都会推进代际，
 * 过期回包不允许写入状态（与旧版 `useReceipt` 的 generation ref 同一套写法）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  MailViewKind,
} from "@shared/mail-domain";
import { mailGroupViewId, parseMailView } from "@shared/mail-domain";
import { DesktopSectionSidebar } from "@/components/desktop/DesktopSection";
import AddAccountModal from "@/components/mailbox/AddAccountModal";
import AddGroupModal from "@/components/mailbox/AddGroupModal";
import ComposeModal from "@/components/mailbox/ComposeModal";
import EditAccountModal from "@/components/mailbox/EditAccountModal";
import EditGroupModal from "@/components/mailbox/EditGroupModal";
import MailboxSidebar from "@/components/mailbox/MailboxSidebar";
import MailDetailView, { type MailAiDraftState } from "@/components/mailbox/MailDetailView";
import MailStreamList, { LIST_WIDTH_DEFAULT, LIST_WIDTH_MAX, LIST_WIDTH_MIN } from "@/components/mailbox/MailStreamList";
import { mailClient, mailErrorMessage } from "@/components/mailbox/mailClient";
import { resolveMailShortcut } from "@/components/mailbox/mailShortcuts";
import "../mailbox/mailbox.css";

const LIST_STORAGE_KEY = "mybuddy.mailbox.listWidth";
const LIST_LIMIT = 100;

const VIEW_TITLES: Record<MailViewKind, string> = {
  all: "全部收件箱",
  unread: "全部未读",
  starred: "星标重要",
  sent: "已发送",
};

type ModalKind = "compose" | "account" | "group";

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

export default function MailboxPage(): React.JSX.Element {
  const client = mailClient();
  const [snapshot, setSnapshot] = useState<MailSnapshot | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [view, setView] = useState<string>("all");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [accountFilter, setAccountFilter] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editingAccount, setEditingAccount] = useState<MailAccount | null>(null);
  const [editingGroup, setEditingGroup] = useState<MailGroup | null>(null);
  const [list, setList] = useState<MailListResult | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MailMessageDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailToken, setDetailToken] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [listWidth, setListWidth] = useState(readStoredWidth);
  const [modal, setModal] = useState<ModalKind | null>(null);
  const [aiDraft, setAiDraft] = useState<MailAiDraftState | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [translation, setTranslation] = useState<{ id: string; text: string } | null>(null);
  const [dotsBusy, setDotsBusy] = useState(false);
  const [taskBusy, setTaskBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const generation = useRef({ snapshot: 0, list: 0, detail: 0 });
  const reloadSnapshotRef = useRef<() => Promise<void>>(async () => undefined);
  const loadListRef = useRef<() => Promise<void>>(async () => undefined);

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

  const loadList = useCallback(async (): Promise<void> => {
    const api = mailClient();
    if (!api) return;
    const current = ++generation.current.list;
    setListLoading(true);
    try {
      const result = await api.list({
        view,
        ...(accountFilter ? { accountIds: [accountFilter] } : {}),
        ...(search ? { search } : {}),
        limit: LIST_LIMIT,
      });
      if (current !== generation.current.list) return;
      setList(result);
      setListError(null);
    } catch (cause) {
      if (current !== generation.current.list) return;
      setListError(mailErrorMessage(cause, "加载邮件列表失败。"));
    } finally {
      if (current === generation.current.list) setListLoading(false);
    }
  }, [view, accountFilter, search]);

  reloadSnapshotRef.current = reloadSnapshot;
  loadListRef.current = loadList;

  useEffect(() => {
    if (!client) return;
    void reloadSnapshotRef.current();
  }, [client, reloadSnapshot]);

  useEffect(() => {
    if (!client) return;
    void loadListRef.current();
  }, [client, loadList]);

  // 主进程推送：同步完成 / 账号状态 / 未读数变化时整体刷新。
  useEffect(() => {
    const api = mailClient();
    if (!api) return;
    // 去抖：打开一封邮件会连发「标记已读」等多个事件，逐个全量刷新会让界面发卡。
    let timer: number | undefined;
    const unsubscribe = api.onChanged(() => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void reloadSnapshotRef.current();
        void loadListRef.current();
      }, 180);
    });
    return () => {
      if (timer) window.clearTimeout(timer);
      if (typeof unsubscribe === "function") unsubscribe();
    };
  }, [client]);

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
    setDetail((previous) => (previous && previous.id === selectedId ? previous : null));
    setDetailLoading(true);
    setDetailError(null);
    void (async () => {
      try {
        const result = await api.detail({ messageId: selectedId, markRead: true });
        if (current !== generation.current.detail) return;
        if (!result) {
          setDetail(null);
          setDetailError("没有找到这封邮件，可能已被新一轮同步更新。");
          return;
        }
        setDetail(result);
        // 打开即已读：主进程已落库，这里只改本行与计数，不再为一次点击重跑列表查询。
        if (!result.unread) {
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

  const accounts = snapshot?.accounts ?? [];
  const groups = snapshot?.groups ?? [];
  const messages = useMemo(() => list?.messages ?? [], [list]);
  const parsed = parseMailView(view);
  const activeGroup = parsed.kind === "group" ? groups.find((group) => group.id === parsed.groupId) ?? null : null;
  const viewTitle = parsed.kind === "group" ? activeGroup?.name ?? "分组" : VIEW_TITLES[parsed.kind];
  const accountFilterLabel = accountFilter
    ? accounts.find((account) => account.id === accountFilter)?.label ?? accountFilter
    : null;
  const selectedIndex = selectedId ? messages.findIndex((message) => message.id === selectedId) : -1;
  const ready = Boolean(client);

  const openMessage = useCallback((messageId: string): void => {
    // 换邮件时丢掉上一封的译文，避免串到新邮件上。
    setTranslation(null);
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

  const changeView = (next: string): void => {
    setView(next);
    setAccountFilter(null);
    setSelectedId(null);
    setSelectedIds([]);
  };

  const selectAccount = (group: MailGroup | null, account: MailAccount): void => {
    // 再点一次同一个账号 = 取消筛选（账号切换全在左侧完成，顶部不再有胶囊）。
    if (accountFilter === account.id) {
      setAccountFilter(null);
      setView(group ? mailGroupViewId(group.id) : "all");
      setSelectedId(null);
      setSelectedIds([]);
      return;
    }
    setView(group ? mailGroupViewId(group.id) : "all");
    setAccountFilter(account.id);
    setSelectedId(null);
    setSelectedIds([]);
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
      void loadListRef.current();
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "移动邮箱失败。"));
    }
  };

  // 列表快捷键：j/k 移动、Enter 打开、Esc 清空、r 回搜索框、←/→ 上一封/下一封。
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      // 规则集中在 mailShortcuts：弹窗让位、输入法组字、输入框焦点、空列表边界。
      const shortcut = resolveMailShortcut(event, {
        modalOpen: modal !== null,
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
  }, [messages, modal, openMessage, selectAdjacent, selectedId, selectedIndex]);

  const applyFlags = async (targets: Array<{ id: string }>, action: MailFlagAction): Promise<void> => {
    const api = mailClient();
    const ids = targets.map((target) => target.id);
    if (!api || ids.length === 0) return;
    // 归档/移出当前视图后，右栏不该继续展示这封邮件。
    if (selectedId && ids.includes(selectedId) && (action === "archive" || action === "unarchive")) {
      setSelectedId(null);
    }
    try {
      const next = await api.setFlags({ messageIds: ids, action });
      setSnapshot(next);
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "更新邮件状态失败。"));
      return;
    }
    setDetail((previous) => {
      if (!previous || !ids.includes(previous.id)) return previous;
      if (action === "read") return { ...previous, unread: false };
      if (action === "unread") return { ...previous, unread: true };
      if (action === "star") return { ...previous, starred: true };
      if (action === "unstar") return { ...previous, starred: false };
      return previous;
    });
    if (action === "archive") {
      setSelectedId((current) => (current && ids.includes(current) ? null : current));
    }
    void loadListRef.current();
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
    try {
      const next = await api.updateGroup({
        id: group.id,
        input: { name: group.name, color: group.color, muted: !group.muted, position: group.position },
      });
      setSnapshot(next);
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "更新分组失败。"));
    }
  };

  const syncNow = async (): Promise<void> => {
    const api = mailClient();
    if (!api || syncing) return;
    setSyncing(true);
    try {
      const result = await api.sync();
      const failure = result.errors[0]?.message;
      if (!result.ok) setNotice(failure ? `同步未完成：${failure}` : "同步未完成。");
      else if (failure) setNotice(`同步完成，${result.errors.length} 个账号出错：${failure}`);
      else setNotice(`同步完成：${result.syncedAccounts} 个账号，新增 ${result.newMessages} 封邮件`);
      await reloadSnapshotRef.current();
      await loadListRef.current();
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "同步失败。"));
    } finally {
      setSyncing(false);
    }
  };

  const draftReply = async (): Promise<void> => {
    const api = mailClient();
    if (!api || !detail?.id || aiBusy) return;
    const targetId = detail.id;
    setAiBusy(true);
    try {
      const result = await api.draftReply({ messageId: detail.id });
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
    if (!api || !detail?.id || dotsBusy) return;
    setDotsBusy(true);
    try {
      const next = await api.trackMessage({ messageId: detail.id });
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
    if (!api || !detail?.id || translating) return;
    const targetId = detail.id;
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
    if (!api || !detail?.id || taskBusy) return;
    setTaskBusy(true);
    try {
      const result = await api.createTask({ messageId: detail.id });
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
    if (!api || !detail) { setNotice("邮箱服务尚未就绪。"); return; }
    try {
      const result = await api.saveAttachment({ messageId: detail.id, attachmentId: attachment.id });
      if (result.ok && result.path) setNotice(`已保存到 ${result.path}`);
      else if (result.error) setNotice(result.error);
      // 用户自己取消保存时不打扰。
    } catch (cause) {
      setNotice(mailErrorMessage(cause, "保存附件失败。"));
    }
  };

  const hasUnread = messages.some((message) => message.unread);
  const detailAiDraft = aiDraft && detail && aiDraft.id === detail.id ? aiDraft : null;

  return (
    <>
      <DesktopSectionSidebar title="邮箱" ownScroll>
        <MailboxSidebar
          snapshot={snapshot}
          view={view}
          activeAccountId={accountFilter}
          ready={ready}
          syncing={syncing}
          onView={changeView}
          onCompose={() => setModal("compose")}
          onSync={() => void syncNow()}
          onAddAccount={() => setModal("account")}
          onAddGroup={() => setModal("group")}
          onToggleGroupMuted={(group) => void toggleGroupMuted(group)}
          onSelectAccount={selectAccount}
          onEditAccount={setEditingAccount}
          onEditGroup={setEditingGroup}
          onMoveAccount={(accountId, groupId) => void moveAccount(accountId, groupId)}
        />
      </DesktopSectionSidebar>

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
              viewTitle={viewTitle}
              result={list}
              loading={listLoading}
              error={listError}
              ready={ready}
              accounts={accounts}
              filterLabel={accountFilterLabel}
              searchValue={searchInput}
              onSearchValue={setSearchInput}
              searchInputRef={searchRef}
              selectedId={selectedId}
              onSelect={openMessage}
              onFlag={(message: MailMessageSummary, action) => void applyFlags([message], action)}
              selectedIds={selectedIds}
              onToggleSelect={toggleSelect}
              onBulkFlag={(action) => void bulkFlag(action)}
              onClearSelection={() => setSelectedIds([])}
              onMarkAllRead={() => {
                if (!hasUnread) return;
                void applyFlags(messages.filter((message) => message.unread), "read");
              }}
              width={listWidth}
              onResize={setListWidth}
            />
            <MailDetailView
                detail={detail}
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
                  if (!detail) return;
                  void applyFlags([detail], detail.folderKind === "archive" ? "unarchive" : "archive");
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
      {modal === "compose" && client && (
        <ComposeModal
          client={client}
          accounts={accounts}
          initialAccountId={accountFilter}
          onClose={() => setModal(null)}
          onCompleted={afterMutation}
        />
      )}
      {modal === "group" && client && (
        <AddGroupModal client={client} onClose={() => setModal(null)} onCompleted={afterMutation} />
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
