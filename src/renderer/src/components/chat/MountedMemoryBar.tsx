import { useCallback, useEffect, useState } from "react";
import type { MountedMemoryContextDto, MountedMemoryItemDto } from "@shared/memory-kernel";

interface Props {
  taskId: string;
  isDots?: boolean;
  /** Optional turn counter or message count to refresh after a reply completes. */
  refreshKey?: number | string;
}

const SCOPE_LABEL: Record<string, string> = {
  project: "项目",
  workspace: "空间",
  task: "任务",
  global: "全局",
  bot: "Bot",
  team: "团队",
  work: "Work",
  conversation: "对话",
};

/**
 * MountedMemoryBar — 对话区轻量白盒记忆条。
 *
 * 折叠时仅占一行小字，标明当前生效的 Layer 1 常驻规则与 Layer 2 召回记忆数量；
 * 展开后展示具体条目，支持一键「移出当前范围（detachScope）」或「删除（forget）」；
 * 并订阅 `window.api.db.onMemoryChanged`，后台提取落库或归档提升后自动刷新。
 */
export default function MountedMemoryBar({ taskId, isDots = false, refreshKey }: Props): React.JSX.Element | null {
  const [data, setData] = useState<MountedMemoryContextDto | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");

  const load = useCallback(async () => {
    if (!taskId) return;
    try {
      const next = await window.api?.memory?.mountedContext?.(taskId);
      setData(next ?? null);
    } catch {
      /* non-fatal white-box indicator */
    }
  }, [taskId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    const unsubscribe = window.api?.db?.onMemoryChanged?.(() => {
      void load();
    });
    return () => {
      unsubscribe?.();
    };
  }, [load]);

  const pinned = data?.pinned ?? [];
  const recalled = data?.recalled ?? [];
  if (pinned.length === 0 && recalled.length === 0) return null;

  const pinnedLabel = isDots ? "Dots 准则" : "空间红线";
  const summaryParts: string[] = [];
  if (pinned.length > 0) summaryParts.push(`${pinnedLabel} ×${pinned.length}`);
  if (recalled.length > 0) summaryParts.push(`补充记忆 ×${recalled.length}`);

  const handleDetach = async (item: MountedMemoryItemDto): Promise<void> => {
    setBusyId(item.id);
    try {
      await window.api?.memory?.detachScope?.(item.id, item.scopeType, item.scopeId);
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const handleForget = async (item: MountedMemoryItemDto): Promise<void> => {
    setBusyId(item.id);
    try {
      await window.api?.memory?.forget?.(item.id);
      if (editingId === item.id) setEditingId(null);
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const beginEdit = async (item: MountedMemoryItemDto): Promise<void> => {
    setBusyId(item.id);
    try {
      const full = await window.api?.memory?.get?.(item.id);
      setEditingId(item.id);
      setEditTitle(full?.title ?? item.title);
      setEditContent(full?.content ?? item.snippet ?? "");
    } finally {
      setBusyId(null);
    }
  };

  const saveEdit = async (item: MountedMemoryItemDto): Promise<void> => {
    const nextTitle = editTitle.trim();
    const nextContent = editContent.trim();
    if (!nextTitle && !nextContent) return;
    setBusyId(item.id);
    try {
      await window.api?.memory?.update?.({
        id: item.id,
        ...(nextTitle ? { title: nextTitle } : {}),
        ...(nextContent ? { content: nextContent } : {}),
        changedBy: "user",
        changeReason: "inline-mounted-memory-edit",
      });
      setEditingId(null);
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const allItems = [...pinned, ...recalled];

  return (
    <div
      className="mounted-memory-bar"
      data-testid="mounted-memory-bar"
      style={{
        fontSize: "12px",
        color: "var(--text-muted, #6b7280)",
        padding: "4px 16px",
        borderBottom: "1px solid var(--border-subtle, rgba(0,0,0,0.06))",
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        style={{
          background: "transparent",
          border: "none",
          padding: 0,
          cursor: "pointer",
          color: "inherit",
          fontSize: "12px",
          display: "inline-flex",
          alignItems: "center",
          gap: "6px",
        }}
      >
        <span>{expanded ? "▾" : "▸"}</span>
        <span>已挂载：{summaryParts.join(" · ")}</span>
      </button>

      {expanded && (
        <ul
          style={{
            listStyle: "none",
            margin: "6px 0 4px",
            padding: 0,
            display: "flex",
            flexDirection: "column",
            gap: "4px",
          }}
        >
          {allItems.map((item) => (
            <li
              key={`${item.layer}:${item.id}`}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                padding: "4px 8px",
                borderRadius: "6px",
                background: "var(--surface-subtle, rgba(0,0,0,0.03))",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  <strong>[{item.layer === "pinned" ? pinnedLabel : "召回"} · {SCOPE_LABEL[item.scopeType] ?? item.scopeType}]</strong>{" "}
                  {item.title}
                  {item.snippet ? ` — ${item.snippet}` : ""}
                </span>
                <span style={{ display: "inline-flex", gap: "6px", flexShrink: 0 }}>
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => editingId === item.id ? setEditingId(null) : void beginEdit(item)}
                    style={{ fontSize: "11px", cursor: "pointer" }}
                    title="就地修正此条记忆内容"
                  >
                    {editingId === item.id ? "取消" : "编辑"}
                  </button>
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => void handleDetach(item)}
                    style={{ fontSize: "11px", cursor: "pointer" }}
                    title="从当前作用域移出，不删除其他范围"
                  >
                    忽略
                  </button>
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => void handleForget(item)}
                    style={{ fontSize: "11px", cursor: "pointer" }}
                    title="彻底删除此条记忆"
                  >
                    删除
                  </button>
                </span>
              </div>
              {editingId === item.id && (
                <div style={{ display: "flex", flexDirection: "column", gap: "4px", paddingTop: "2px" }}>
                  <input
                    type="text"
                    value={editTitle}
                    aria-label="记忆标题"
                    placeholder="标题"
                    disabled={busyId === item.id}
                    onChange={(e) => setEditTitle(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Escape") setEditingId(null); }}
                    style={{ fontSize: "12px", padding: "3px 6px", borderRadius: "4px", border: "1px solid var(--border-subtle, rgba(0,0,0,0.16))" }}
                  />
                  <textarea
                    rows={2}
                    value={editContent}
                    aria-label="记忆正文"
                    placeholder="记忆正文"
                    disabled={busyId === item.id}
                    onChange={(e) => setEditContent(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setEditingId(null);
                      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); void saveEdit(item); }
                    }}
                    style={{ fontSize: "12px", padding: "4px 6px", borderRadius: "4px", resize: "vertical", border: "1px solid var(--border-subtle, rgba(0,0,0,0.16))" }}
                  />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
                    <button type="button" disabled={busyId === item.id} onClick={() => setEditingId(null)} style={{ fontSize: "11px", cursor: "pointer" }}>取消</button>
                    <button type="button" disabled={busyId === item.id || (!editTitle.trim() && !editContent.trim())} onClick={() => void saveEdit(item)} style={{ fontSize: "11px", cursor: "pointer", fontWeight: 600 }}>保存</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
