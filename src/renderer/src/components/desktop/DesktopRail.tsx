import { useEffect, useState } from "react";
import { UiIcon, type UiIconName } from "@mybuddy/shared/icons";
import { useAppStore } from "@/store/appStore";
import type { Page } from "@/types";
import { mailClient } from "@/components/mailbox/mailClient";
import DesktopNotifications from "./DesktopNotifications";
import { hidesModuleList } from "./DesktopSection";

interface RailModule { page: Page; label: string; glyph: UiIconName }

const MODULES: readonly RailModule[] = [
  { page: "chat", label: "MyBuddy", glyph: "conversation" },
  { page: "task-board", label: "任务看板", glyph: "task-board-compact" },
  { page: "mailbox", label: "邮箱", glyph: "mail" },
  { page: "library", label: "笔记", glyph: "notes" },
  { page: "automation", label: "自动化", glyph: "automation" },
  { page: "experts", label: "扩展", glyph: "extensions" },
];

/** 左下角固定区：铃铛（通知中心）之下、用量统计之上，顺序即渲染顺序。 */
const FOOTER_MODULES: readonly RailModule[] = [
  { page: "gadgets", label: "工作台", glyph: "workbench-entry" },
  { page: "files", label: "任务成果", glyph: "task-results" },
];

export function isTaskPage(page: Page): boolean {
  return page === "chat" || page === "workspace";
}

export function isExtensionsPage(page: Page): page is "experts" | "skills" | "mcp" | "connectors" {
  return page === "experts" || page === "skills" || page === "mcp" || page === "connectors";
}

function primaryModule(page: Page): Page {
  if (isTaskPage(page)) return "chat";
  if (isExtensionsPage(page)) return "experts";
  return page;
}

export default function DesktopRail({ onNavigate, onSettings }: {
  onNavigate: (page: Page) => void;
  onSettings: () => void;
}): React.JSX.Element {
  const page = useAppStore(s => s.page);
  const settingsOpen = useAppStore(s => s.settingsOpen);
  const sidebarCollapsed = useAppStore(s => s.sidebarCollapsed);
  const toggleSidebar = useAppStore(s => s.toggleSidebar);
  const selected = settingsOpen ? null : primaryModule(page);
  // 邮箱未读数角标：`window.api.mail` 未接线时保持 0，不渲染角标。
  const [mailUnread, setMailUnread] = useState(0);
  useEffect(() => {
    const client = mailClient();
    if (!client) return;
    let alive = true;
    const refresh = async (): Promise<void> => {
      try {
        const snapshot = await client.snapshot();
        if (alive) setMailUnread(snapshot.counts.unread);
      } catch {
        if (alive) setMailUnread(0);
      }
    };
    void refresh();
    // 主进程一次操作可能连发多个 changed：合并成一次 snapshot，别和邮箱页重复打两轮。
    let timer: number | undefined;
    const unsubscribe = client.onChanged(() => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => { void refresh(); }, 300);
    });
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
      if (typeof unsubscribe === "function") unsubscribe();
    };
  }, []);
  const renderModule = ({ page: destination, label, glyph }: RailModule): React.JSX.Element => {
    const badge = destination === "mailbox" && mailUnread > 0 ? (mailUnread > 99 ? "99+" : mailUnread) : null;
    return (
      <button key={destination} type="button" className="desktop-rail-module"
        title={badge ? `${label}（${mailUnread} 封未读）` : label}
        aria-label={badge ? `${label}，${mailUnread} 封未读` : label}
        aria-current={selected === destination ? "page" : undefined} onClick={() => onNavigate(destination)}>
        <UiIcon name={glyph} size={19} accent={selected !== destination} />
        {badge && <span className="desktop-rail-badge" aria-hidden="true">{badge}</span>}
      </button>
    );
  };
  return <nav className="desktop-rail" aria-label="主导航">
      {sidebarCollapsed && !hidesModuleList(page, { settingsOpen, sidebarCollapsed: false }) && (
      <button type="button" className="desktop-rail-icon" title="展开模块列表" aria-label="展开模块列表"
        aria-controls="desktop-module-list" aria-expanded={false} onClick={toggleSidebar}>
        <UiIcon name="panel-left" size={16} />
      </button>
    )}
    <div className="desktop-rail-modules">
      {MODULES.map(renderModule)}
    </div>
    <div className="desktop-rail-footer">
      <DesktopNotifications onOpen={() => onNavigate("notifications")} />
      {FOOTER_MODULES.map(renderModule)}
      <button type="button" className="desktop-rail-icon" title="用量统计" aria-label="用量统计"
        aria-current={selected === "usage" ? "page" : undefined} onClick={() => onNavigate("usage")}><UiIcon name="usage" size={17} accent={selected !== "usage"} /></button>
      <button type="button" className="desktop-rail-icon" title="设置" aria-label="设置" aria-current={settingsOpen ? "page" : undefined} onClick={onSettings}><UiIcon name="settings-entry" size={16} accent={!settingsOpen} /></button>
    </div>
  </nav>;
}
