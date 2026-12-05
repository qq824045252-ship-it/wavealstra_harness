import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import appIcon from "../../shared/assets/app.png";
import { applyTheme } from "@/lib/theme";
import { useAppStore } from "@/store/appStore";
import Sidebar from "@/components/Sidebar";
import ChatView from "@/components/chat/ChatView";
import ChatUploadPreview from "@/components/chat/ChatUploadPreview";
const ArtifactPanel = lazy(() => import("@/components/artifact/ArtifactPanel"));
import PanelResizeHandle from "@/components/artifact/PanelResizeHandle";
import SubagentDrawer from "@/components/chat/SubagentDrawer";
import PlaceholderPage from "@/components/pages/PlaceholderPage";
const SettingsModal = lazy(() => import("@/components/settings/SettingsModal"));
const QuickSwitcherModal = lazy(() => import("@/components/quick-switcher/QuickSwitcherModal"));
const SelectionActionBar = lazy(() => import("@/components/chat/SelectionActionBar"));
const UsageStatsPage = lazy(() => import("@/components/account/UsageStatsPage"));
const AssistantPage = lazy(() => import("@/components/pages/AssistantPage"));
const HubPage = lazy(() => import("@/components/pages/HubPage"));
const ProjectsPage = lazy(() => import("@/components/pages/ProjectsPage"));
const TaskBoardPage = lazy(() => import("@/components/pages/TaskBoardPage"));
const AutomationPage = lazy(() => import("@/components/pages/AutomationPage"));
const FilesPage = lazy(() => import("@/components/pages/FilesPage"));
const LibraryPage = lazy(() => import("@/components/pages/library/LibraryPage"));
const MailboxPage = lazy(() => import("@/components/pages/MailboxPage"));
const NotificationsPage = lazy(() => import("@/components/pages/NotificationsPage"));
const WorkspaceDetail = lazy(() => import("@/components/workspace/WorkspaceDetail"));
const MyGadgetsView = lazy(() => import("@/components/gadget/MyGadgetsView"));
import { canvasPanelWidth, PANEL_CHAT_MIN, PANEL_RAIL_WIDTH } from "@/lib/panelWidth";
import { selectCanvasPanelOpen } from "@/store/app/selectors";
import { subscribeGadgetBrowser } from "@/lib/gadgetBrowser";
import { DesktopSectionProvider, DesktopSectionSidebar, DesktopSectionVisibility, useDesktopNavigate } from "@/components/desktop/DesktopSection";
import DesktopRail, { isExtensionsPage, isTaskPage } from "@/components/desktop/DesktopRail";
import type { Page } from "@/types";
import "@/components/desktop/desktop.css";

export default function App(): React.JSX.Element {
  const [sectionTarget, setSectionTarget] = useState<HTMLElement | null>(null);
  const toggleSidebar = useAppStore(s => s.toggleSidebar);
  return <DesktopSectionProvider target={sectionTarget} collapseList={toggleSidebar}>
    <DesktopApp setSectionTarget={setSectionTarget} />
  </DesktopSectionProvider>;
}

type Store = ReturnType<typeof useAppStore.getState>;

function chatLocation(s: Store) {
  return {
    activeTaskId: s.activeTaskId,
    draft: s.draft,
    homeSpaceId: s.homeSpaceId,
    activeModelId: s.activeModelId,
    modelExplicit: s.modelExplicit,
    permissionMode: s.permissionMode,
    permissionExplicit: s.permissionExplicit,
    activeConnectorIds: s.activeConnectorIds,
    welcomeMode: s.welcomeMode,
    modePresetId: s.modePresetId,
    panelOpen: s.panelOpen,
    panelExpanded: s.panelExpanded,
    panelMode: s.panelMode,
    panelWidth: s.panelWidth,
    extensionView: s.extensionView,
    artifactTabs: s.artifactTabs,
    activeArtifactId: s.activeArtifactId,
    savedArtifactTab: s.savedArtifactTab,
  };
}

function DesktopApp({ setSectionTarget }: { setSectionTarget: (element: HTMLElement | null) => void }): React.JSX.Element {
  const page = useAppStore((s) => s.page);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const panelOpen = useAppStore((s) => s.panelOpen);
  const panelMode = useAppStore((s) => s.panelMode);
  const panelExpanded = useAppStore((s) => s.panelExpanded);
  const canvasPanelOpen = useAppStore(selectCanvasPanelOpen);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const activeTask = useAppStore((s) => s.tasks.find((t) => t.id === s.activeTaskId));
  const theme = useAppStore((s) => s.theme);
  const desktopAppearance = useAppStore((s) => s.desktopAppearance);
  const navigate = useDesktopNavigate();
  const mainRef = useRef<HTMLDivElement>(null);
  const [compactPreview, setCompactPreview] = useState(false);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const lastChat = useRef<ReturnType<typeof chatLocation> | null>(null);
  const lastWorkspace = useRef<string | null>(null);
  const lastExtension = useRef<"experts" | "skills" | "mcp" | "connectors">("experts");
  const lastBeforeNotifications = useRef<Page>("chat");

  useLayoutEffect(() => useAppStore.subscribe((current, previous) => {
    if (current.page === "notifications" && previous.page !== "notifications") lastBeforeNotifications.current = previous.page;
    if (isExtensionsPage(current.page)) lastExtension.current = current.page;
    if (previous.page === "chat" && current.page !== "chat") lastChat.current = chatLocation(previous);
    if (current.page === "workspace") lastWorkspace.current = current.activeWorkspaceId;
    else if (current.page === "chat") lastWorkspace.current = null;
  }), []);

  // Ctrl/Cmd+K：随时呼出快捷切换，Esc 关闭；输入法组合态不抢键。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "k" || event.isComposing) return;
      event.preventDefault();
      setQuickSwitcherOpen((open) => !open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // #6 Alt+Space：主进程注册成功才会推送，这里只负责开面板。
  useEffect(() => window.api?.onSpotlightRequest(() => setQuickSwitcherOpen(true)), []);

  const selectModule = (destination: Page): void => {
    const state = useAppStore.getState();
    if (!state.settingsOpen && (
      state.page === destination ||
      (destination === "chat" && isTaskPage(state.page)) ||
      (destination === "experts" && isExtensionsPage(state.page))
    )) return;
    void navigate?.(() => {
      const current = useAppStore.getState();
      if (current.settingsOpen) current.setSettingsOpen(false);
      if (destination !== "chat") {
        current.setPage(destination === "experts" ? lastExtension.current : destination);
        if (current.page !== destination && current.panelOpen) current.closePanel();
        return;
      }
      if (isTaskPage(current.page)) return;
      const space = lastWorkspace.current;
      if (space && current.spaces.some(candidate => candidate.id === space && !candidate.effectiveArchived)) {
        current.openWorkspaceDetail(space);
        return;
      }
      const saved = lastChat.current;
      if (!saved) { current.setPage("chat"); return; }
      const { activeTaskId, draft, panelOpen, panelExpanded, panelMode, panelWidth, extensionView, artifactTabs, activeArtifactId, savedArtifactTab } = saved;
      if (activeTaskId && current.tasks.some(candidate => candidate.id === activeTaskId && !candidate.archived)) {
        current.setActiveTask(activeTaskId);
        useAppStore.setState({ panelOpen, panelExpanded, panelMode, panelWidth, extensionView, artifactTabs, activeArtifactId, savedArtifactTab });
      } else if (activeTaskId) {
        current.newTask();
      } else {
        useAppStore.setState({ ...saved, page: "chat", draft, activeWorkspaceId: null });
      }
    });
  };

  useEffect(() => {
    applyTheme(theme, desktopAppearance);
  }, [theme, desktopAppearance]);

  useEffect(() => subscribeGadgetBrowser(), []);

  useEffect(() => {
    const unsub = useAppStore.getState().initRuntime();
    return () => {
      unsub?.();
    };
  }, []);

  useEffect(() => {
    // Returning from Magpie or a text editor reconciles the model files through
    // Main/Pi and updates the picker without changing an existing task's model.
    const refresh = (): void => { void useAppStore.getState().refreshModelConfiguration(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  // 挂载与窗口缩放时重新夹紧右栏，保证聊天区不低于 PANEL_CHAT_MIN
  useEffect(() => {
    const reclamp = (): void => {
      const width = mainRef.current?.clientWidth;
      if (width) setCompactPreview(width < PANEL_CHAT_MIN + PANEL_RAIL_WIDTH + 20);
      const {
        panelOpen,
        panelWidth,
        setPanelWidth,
        sidebarCollapsed,
      } = useAppStore.getState();
      if (!panelOpen) return;

      setPanelWidth(canvasPanelOpen ? canvasPanelWidth(sidebarCollapsed) : panelWidth);
    };
    reclamp();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reclamp);
    if (mainRef.current) observer?.observe(mainRef.current);
    return () => observer?.disconnect();
  }, [canvasPanelOpen]);

  // 主进程专业工具（Penpot open）→ 扩展栏浏览器
  useEffect(() => {
    const api = window.api?.browser;
    if (!api?.onOpenRequest) return;
    const openHandoff = (taskId: string): void => {
      const store = useAppStore.getState();
      if (!store.activeTaskId) store.setActiveTask(taskId);
      if (useAppStore.getState().activeTaskId === taskId) {
        useAppStore.setState({ browserSpace: "task" });
        useAppStore.getState().showBrowser();
      }
    };
    let disposed = false;
    void api.getTabs?.().then(({ tabs }) => {
      const tab = tabs.find(item => item.control === "login" || item.control === "handoff");
      if (!disposed && tab?.taskId) openHandoff(tab.taskId);
    }).catch(console.error);
    const off = api.onOpenRequest((url, retained) => {
      if (retained?.taskId) openHandoff(retained.taskId);
      else useAppStore.getState().setBrowserUrl(url);
    });
    return () => { disposed = true; off(); };
  }, []);

  const showArtifactPanel =
    !settingsOpen && panelOpen &&
    (page === "chat"
      ? // Empty tasks also need the side tools; home can open browser/terminal without a task.
        Boolean(activeTask) ||
        panelMode === "browser" ||
        panelMode === "gadgets" ||
        panelMode === "terminal"
      : page === "workspace" || page === "gadgets");

  // 原生 WebContentsView 不在 React DOM 树内，页面切换/右栏卸载时不能只依赖
  // 局部 cleanup；统一在宿主面板消失时关闭产物/浏览器原生视图。
  useEffect(() => {
    if (showArtifactPanel) return;
    window.api?.artifact?.close();
    window.api?.browser?.close();
  }, [showArtifactPanel]);

  return (
    <div className="app desktop-app">
      <div className="desktop-titlebar-brand" aria-hidden="true">
        <img src={appIcon} alt="" width={16} height={16} draggable={false} />
        <span>MyBuddy</span>
      </div>
      <DesktopRail onNavigate={selectModule} onSettings={() => {
        if (!useAppStore.getState().settingsOpen) void navigate?.(() => useAppStore.getState().setSettingsOpen(true));
      }} />
      <aside id="desktop-module-list" className="desktop-section" aria-label="当前模块的列表"
        hidden={sidebarCollapsed || (page === "notifications" && !settingsOpen)} ref={setSectionTarget} />
      <div
        ref={mainRef}
        data-desktop-main
        className={`main-area ${showArtifactPanel && (panelExpanded || compactPreview) ? "panel-expanded" : ""} ${showArtifactPanel ? "has-artifact-panel" : ""}`}
      >
        <DesktopSectionVisibility visible={!settingsOpen}>
        <div className="desktop-page-underlay" hidden={settingsOpen}>
        {isTaskPage(page) && <Sidebar />}
        <Suspense fallback={<div className="desktop-page-loading" aria-busy="true" />}>
        {page === "chat" ? (
          <>
            <div className="content-col">
              <ChatView />
            </div>
            {!settingsOpen && <ChatUploadPreview />}
            {showArtifactPanel && (
              <>
                <PanelResizeHandle />
                <Suspense fallback={null}><ArtifactPanel /></Suspense>
              </>
            )}
          </>
        ) : page === "task-board" ? (
          <TaskBoardPage />
        ) : page === "assistant" ? (
          <AssistantPage />
        ) : page === "projects" ? (
          <ProjectsPage />
        ) : page === "experts" || page === "skills" || page === "mcp" || page === "connectors" ? (
          <HubPage tab={page} />
        ) : page === "automation" ? (
          <AutomationPage />
        ) : page === "files" ? (
          <FilesPage />
        ) : page === "mailbox" ? (
          <><DesktopSectionSidebar title="收件箱" /><MailboxPage /></>
        ) : page === "library" ? (
          <LibraryPage />
        ) : page === "usage" ? (
          <UsageStatsPage />
        ) : page === "notifications" ? (
          <NotificationsPage onBack={() => selectModule(isTaskPage(lastBeforeNotifications.current) ? "chat" : lastBeforeNotifications.current)} />
        ) : page === "gadgets" ? (
          <>
            <div className="content-col"><MyGadgetsView /></div>
            {showArtifactPanel && <><PanelResizeHandle /><Suspense fallback={null}><ArtifactPanel /></Suspense></>}
          </>
        ) : page === "workspace" ? (
          <>
            <div className="content-col">
              <WorkspaceDetail />
            </div>
            {showArtifactPanel && (
              <>
                <PanelResizeHandle />
                <Suspense fallback={null}><ArtifactPanel /></Suspense>
              </>
            )}
          </>
        ) : (
          <><DesktopSectionSidebar title="记忆" /><PlaceholderPage
            title="记忆"
            description="跨任务长期记忆的查看与管理（MEMORY.md）"
            phase="规划中 · 阶段 6"
          /></>
        )}
        </Suspense>
        </div>
        </DesktopSectionVisibility>
        {settingsOpen && <Suspense fallback={null}><SettingsModal desktop /></Suspense>}
        {quickSwitcherOpen && <Suspense fallback={null}><QuickSwitcherModal onClose={() => setQuickSwitcherOpen(false)} /></Suspense>}
        <Suspense fallback={null}><SelectionActionBar /></Suspense>
      </div>
      <SubagentDrawer />
    </div>
  );
}
