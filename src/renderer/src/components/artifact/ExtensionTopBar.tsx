import { UiIcon } from "@mybuddy/shared/icons";
import { useEffect, useMemo, useRef } from "react";
import {
  useAppStore,
  useVisibleTaskArtifacts,
} from "@/store/appStore";
import type { Artifact } from "@/types";
import { FileBadge } from "@/components/common/FileBadge";
import { canNativeDrag, fileTitleDragProps } from "@/lib/nativeFileDrag";
import {
  IconGlobe,
  IconPin,
  IconX,
} from "@/components/common/icons";
import { hasActiveExecutionMessages } from "@/utils/taskFilters";
import { PendingReviewBadge, usePendingReviewCount } from "./code-review/PendingReviewBadge";
import { useGitUncommittedCount } from "@/hooks/useGitUncommittedCount";

interface Props {
  tabs: Artifact[];
  activeId: string | undefined;
  onWiden: () => void;
  onOpenTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  wsSearch?: string;
}

function revealNavigationButton(navigation: HTMLDivElement, button: HTMLElement | null): void {
  if (!button) return;
  const viewport = navigation.getBoundingClientRect();
  const bounds = button.getBoundingClientRect();
  if (bounds.left < viewport.left + 2) navigation.scrollLeft += bounds.left - viewport.left - 2;
  else if (bounds.right > viewport.right - 2) navigation.scrollLeft += bounds.right - viewport.right + 2;
}

export default function ExtensionTopBar({
  tabs,
  activeId,
  onWiden,
  onOpenTab,
  onCloseTab,
}: Props): React.JSX.Element {
  const panelMode = useAppStore((s) => s.panelMode);
  const navigationRef = useRef<HTMLDivElement>(null);

  // A narrow rail scrolls only its tool group. Keep the selected tool visible
  // after a mode switch or resize without moving the page or window controls.
  useEffect(() => {
    const navigation = navigationRef.current;
    if (!navigation) return;
    revealNavigationButton(navigation, navigation.querySelector<HTMLElement>(".extension-tab-btn.active"));
  }, [panelMode]);

  useEffect(() => {
    const navigation = navigationRef.current;
    if (!navigation) return;
    const observer = new ResizeObserver(() => {
      const focused = document.activeElement;
      const button = focused instanceof HTMLElement && navigation.contains(focused) && focused.matches(".extension-tab-btn")
        ? focused
        : navigation.querySelector<HTMLElement>(".extension-tab-btn.active");
      revealNavigationButton(navigation, button);
    });
    observer.observe(navigation);
    return () => observer.disconnect();
  }, []);
  const closePanel = useAppStore((s) => s.closePanel);
  const panelPinned = useAppStore((s) => s.panelPinned);
  const togglePanelPinned = useAppStore((s) => s.togglePanelPinned);
  const panelExpanded = useAppStore((s) => s.panelExpanded);
  const showOverview = useAppStore((s) => s.showOverview);
  const showArtifacts = useAppStore((s) => s.showArtifacts);
  const showWorkspace = useAppStore((s) => s.showWorkspace);
  const showBrowser = useAppStore((s) => s.showBrowser);
  const showChanges = useAppStore((s) => s.showChanges);
  const pendingReviewCount = usePendingReviewCount();
  // 与对话页头部徽标同一口径：待审查 + Git 未提交。旧实现只算前者，只有未提交变更时这里什么都不显示。
  const gitUncommittedCount = useGitUncommittedCount();
  // 口径是「两项之和」，不是去重后的文件数：待审查的是对话产物、Git 未提交的是工作树，
  // 同一个文件可能两边各算一次。合并只是为了「有改动」这件事在一个入口说得清；
  // 将来若要列出文件清单，再按路径去重。
  const changeCount = pendingReviewCount + gitUncommittedCount;
  const changeHint = pendingReviewCount > 0 && gitUncommittedCount > 0
    ? `待审查 ${pendingReviewCount} · Git 未提交 ${gitUncommittedCount}`
    : pendingReviewCount > 0
      ? `文件改动（${pendingReviewCount} 个文件待查看）`
      : gitUncommittedCount > 0 ? `Git 未提交变更（${gitUncommittedCount} 个文件）` : "文件改动";

  const visibleArtifacts = useVisibleTaskArtifacts();
  const artifactsCount = visibleArtifacts.length;
  const workspaceFilesCount = useAppStore((s) => s.workspaceFilesCount);

  const currentTask = useAppStore((s) => s.tasks.find((t) => t.id === s.activeTaskId));

  // 判定当前任务是否在执行（主 agent 或 subagent 运行中）
  const isRunning = useMemo(() => {
    if (!currentTask) return false;
    return hasActiveExecutionMessages(currentTask.messages ?? []) || currentTask.status === "in_progress";
  }, [currentTask]);

  const showFileSubBar = panelMode === "file" && tabs.length > 0;
  const showSubBar = showFileSubBar;

  return (
    <div className={`extension-top-bar-container ${showSubBar ? "has-sub-bar" : ""}`}>
      {/* 第一行：主功能 Tab 栏（纯图标模式，间距舒适，高辨识度） */}
      <div className="extension-top-bar">
        <div
          ref={navigationRef}
          className="extension-nav-tabs"
          role="group"
          aria-label="扩展栏功能"
          onFocus={(event) => revealNavigationButton(event.currentTarget, event.target.closest<HTMLElement>(".extension-tab-btn"))}
        >
          {/* ⚡ 概览与运行态 */}
          <button
            type="button"
            className={`extension-tab-btn ${panelMode === "overview" ? "active" : ""}`}
            onClick={showOverview}
            aria-label="概览与运行态"
            aria-pressed={panelMode === "overview"}
            title="概览与运行态"
          >
            <UiIcon name="run-overview" size={16} accent />
            {isRunning && <span className="extension-tab-dot" title="正在运行中" />}
          </button>

          {/* 📦 产物列表 */}
          <button
            type="button"
            className={`extension-tab-btn ${panelMode === "artifacts" ? "active" : ""}`}
            onClick={showArtifacts}
            aria-label="任务产物"
            aria-pressed={panelMode === "artifacts"}
            title={artifactsCount > 0 ? `任务产物 (${artifactsCount})` : "任务产物"}
          >
            <UiIcon name="artifact" size={16} accent />
            {artifactsCount > 0 && (
              <span className="extension-tab-badge">
                {artifactsCount > 99 ? "99+" : artifactsCount}
              </span>
            )}
          </button>

          <button
            type="button"
            className={`extension-tab-btn ${panelMode === "changes" ? "active" : ""}`}
            onClick={showChanges}
            title={changeHint}
            aria-label="文件改动"
            aria-description={changeCount > 0 ? changeHint : undefined}
            aria-pressed={panelMode === "changes"}
          >
            <UiIcon name="git-branch" size={16} accent />
            <PendingReviewBadge count={changeCount} />
          </button>

          {/* 📁 工作空间文件 */}
          <button
            type="button"
            className={`extension-tab-btn ${panelMode === "workspace" ? "active" : ""}`}
            onClick={showWorkspace}
            aria-label="工作空间文件"
            aria-pressed={panelMode === "workspace"}
            title={workspaceFilesCount > 0 ? `工作空间文件 (${workspaceFilesCount})` : "工作空间文件"}
          >
            <UiIcon name="workspace-files" size={16} accent />
            {workspaceFilesCount > 0 && (
              <span className="extension-tab-badge">
                {workspaceFilesCount > 99 ? "99+" : workspaceFilesCount}
              </span>
            )}
          </button>

          {/* 🌐 浏览器 */}
          <button
            type="button"
            className={`extension-tab-btn ${panelMode === "browser" ? "active" : ""}`}
            onClick={showBrowser}
            aria-label="内置浏览器"
            aria-pressed={panelMode === "browser"}
            title="内置浏览器"
          >
            <UiIcon name="globe" size={16} accent />
          </button>
        </div>

        {/* 右侧窗口控制 */}
        <div className="extension-top-actions">
          <button
            type="button"
            className={`icon-btn ${panelExpanded ? "active" : ""}`}
            title={panelExpanded ? "还原宽度" : "展开"}
            onClick={onWiden}
          >
            <UiIcon name={panelExpanded ? "collapse" : "expand"} size={15} />
          </button>
          <button
            type="button"
            className={`icon-btn ${panelPinned ? "active" : ""}`}
            title={panelPinned ? "已钉住侧栏（切换任务时保持展开）" : "钉住侧栏（切换任务时不收起）"}
            onClick={togglePanelPinned}
            aria-label="钉住侧栏"
            aria-pressed={panelPinned}
          >
            <IconPin size={15} fill={panelPinned ? "currentColor" : "none"} />
          </button>
          <button type="button" className="icon-btn" title="关闭侧栏" onClick={closePanel}>
            <UiIcon name="panel-right" size={15} />
          </button>
        </div>
      </div>

      {/* 第二行：文件预览模式下的标签栏（已按用户要求移除「返回产物」前置按钮，纯粹展示文件 Tab） */}
      {showFileSubBar && (
        <div className="extension-file-subbar">
          <div className="extension-top-tabs">
            {tabs.map((a) => (
              <div
                key={a.id}
                role="button"
                tabIndex={0}
                className={`extension-top-tab ${a.id === activeId ? "active" : ""}${canNativeDrag(a.path) ? " is-draggable" : ""}`}
                title={canNativeDrag(a.path) ? `${a.path}\n可拖到桌面或其它应用` : a.name}
                {...fileTitleDragProps(a.path)}
                onClick={() => onOpenTab(a.id)}
                onKeyDown={(e) => e.key === "Enter" && onOpenTab(a.id)}
              >
                {a.kind === "html" ? (
                  <IconGlobe size={13} className="extension-tab-globe" />
                ) : (
                  <FileBadge name={a.name} size={13} />
                )}
                <span className="extension-top-tab-name">{a.name}</span>
                <button
                  type="button"
                  className="extension-top-tab-close"
                  title="关闭标签"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(a.id);
                  }}
                >
                  <IconX size={11} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
      {/* 第二行：终端多标签横向 Tag 栏（点击加号才打开终端，支持多终端切换与管理） */}
    </div>
  );
}
