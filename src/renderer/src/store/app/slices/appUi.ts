import { cacheDesktopAppearance, getInitialAppearance, resolveTheme } from "../../../lib/theme";
import type { Theme } from "../../../lib/theme";
import type { DesktopAppearance } from "../../../../../shared/desktop-theme";
import type { Page } from "../../../types";
import type { AppActions } from "../actions";
import type { AppContext } from "../context";
import type { SettingsTab } from "../types";

export interface NotificationMessageFocus {
  messageId: string;
  toolCallId?: string;
  interactionId?: string;
}

/** 站内跳进邮箱时要落到哪：优先按账号 id，其次按邮箱地址（Dots 提醒只知道地址）。 */
export interface MailboxTarget {
  accountId?: string;
  email?: string;
}

export interface AppUiState {
  page: Page;
  theme: Theme;
  desktopAppearance: DesktopAppearance;
  sidebarCollapsed: boolean;
  libraryNav:
    | { view: "space"; spaceId: string; folderId: string | null }
    | { view: "item"; itemId: string }
    | null;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  answerRuleTurnTarget?: { taskId: string; inputId: string };
  notificationMessageTarget?: NotificationMessageFocus & { taskId: string };
  chatLatestTarget?: string;
  sidebarTaskTarget?: { taskId: string };
  answerRuleSeed?: { question?: string; answer?: string; projectId?: string;
    title?: string; instruction?: string; evidencePaths?: string[]; turn?: { taskId: string; inputId: string } };
  activeWorkspaceId: string | null;
  subagentDrawer?: { instanceId: string };
  /** 子代理对话页：进入某个子会话（与主聊天共用同一个外壳，可导航回父任务） */
  subagentView?: { taskId: string; subagentId: string };
  extensionSoftwareOpen: boolean;
  hubMcpFocusName: string | null;
  /** 待消费的邮箱落点；邮箱页读完即清空，避免每次进邮箱都被重新定位。 */
  mailboxTarget?: MailboxTarget;
}

export function createAppUiState(): AppUiState {
  const desktopAppearance = getInitialAppearance();
  return {
    page: "chat",
    theme: resolveTheme(desktopAppearance.mode),
    desktopAppearance,
    sidebarCollapsed: false,
    libraryNav: null,
    settingsOpen: false,
    settingsTab: "system",
    answerRuleSeed: undefined,
    answerRuleTurnTarget: undefined,
    notificationMessageTarget: undefined,
    activeWorkspaceId: null,
    subagentDrawer: undefined as { instanceId: string } | undefined,
    subagentView: undefined as { taskId: string; subagentId: string } | undefined,
    extensionSoftwareOpen: false,
    hubMcpFocusName: null,
    mailboxTarget: undefined,
  };
}

export function createAppUiActions(
  storeContext: AppContext,
): Pick<
  AppActions,
  | "openWorkspaceDetail"
  | "closeWorkspaceDetail"
  | "openSubagentDrawer"
  | "closeSubagentDrawer"
  | "openSubagentView"
  | "closeSubagentView"
  | "openExtensionSoftware"
  | "closeExtensionSoftware"
  | "toggleTheme"
  | "setTheme"
  | "setDesktopAppearance"
  | "setSettingsOpen"
  | "openMailbox"
  | "clearMailboxTarget"
> {
  const { get, set } = storeContext;
  return {
    openWorkspaceDetail: (spaceId) =>
      set({ activeWorkspaceId: spaceId, page: "workspace", notificationMessageTarget: undefined, chatLatestTarget: undefined }),

    closeWorkspaceDetail: () => set({ activeWorkspaceId: null }),

    openMailbox: (target) =>
      set({
        page: "mailbox",
        mailboxTarget: target ?? {},
        draft: null,
        activeWorkspaceId: null,
        notificationMessageTarget: undefined,
        chatLatestTarget: undefined,
      }),

    clearMailboxTarget: () => set({ mailboxTarget: undefined }),

    openSubagentDrawer: (instanceId) => set({ subagentDrawer: { instanceId } }),

    closeSubagentDrawer: () => set({ subagentDrawer: undefined }),

    openSubagentView: (taskId, subagentId) =>
      set({ subagentView: { taskId, subagentId }, subagentDrawer: undefined }),

    closeSubagentView: () => set({ subagentView: undefined }),





    openExtensionSoftware: () => set({ extensionSoftwareOpen: true }),

    closeExtensionSoftware: () => set({ extensionSoftwareOpen: false }),

    toggleTheme: () => {
      const next: Theme = get().theme === "light" ? "dark" : "light";
      get().setTheme(next);
    },

    setTheme: (theme) => {
      get().setDesktopAppearance({ ...get().desktopAppearance, mode: theme });
    },
    setDesktopAppearance: (desktopAppearance) => {
      cacheDesktopAppearance(desktopAppearance);
      set({ desktopAppearance, theme: resolveTheme(desktopAppearance.mode) });
    },

    setSettingsOpen: (open, tab) =>
      set((s) => ({ settingsOpen: open, settingsTab: tab ?? s.settingsTab, answerRuleSeed: undefined })),

  };
}
