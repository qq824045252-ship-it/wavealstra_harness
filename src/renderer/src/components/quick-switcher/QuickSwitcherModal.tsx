import { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "@/store/appStore";
import { DOTS_TASK_ID } from "@shared/dots";
import { rankEntries, type QuickEntry } from "@/lib/quickSwitcher";
import "./QuickSwitcherModal.css";

/**
 * Ctrl/Cmd+K 快捷切换：540px 轻量面板，全键盘，回车即走。
 *
 * 平时完全不可见，Esc / 失焦即退；这是「一击即达」而不是新增一个常驻入口。
 */
export default function QuickSwitcherModal({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const tasks = useAppStore(s => s.tasks);
  const spaces = useAppStore(s => s.spaces);
  const setActiveTask = useAppStore(s => s.setActiveTask);
  const openDots = useAppStore(s => s.openDots);
  const openWorkspaceDetail = useAppStore(s => s.openWorkspaceDetail);

  const entries = useMemo<QuickEntry[]>(() => {
    const list: QuickEntry[] = tasks
      .filter(task => !task.archived)
      .map(task => ({ id: task.id, label: task.title || "未命名任务", kind: "task" as const,
        hint: spaces.find(space => space.id === task.spaceId)?.name }));
    for (const space of spaces.filter(item => !item.archived)) {
      list.push({ id: space.id, label: space.name, kind: "space", hint: "工作空间" });
    }
    list.push({ id: DOTS_TASK_ID, label: "MyBuddy Dots", kind: "dots", hint: "收件箱与待办" });
    return list;
  }, [tasks, spaces]);

  const results = useMemo(() => rankEntries(entries, query), [entries, query]);

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => { setActive(0); }, [query]);

  const run = (entry: QuickEntry | undefined): void => {
    if (!entry) return;
    onClose();
    if (entry.kind === "dots") void openDots({ showLatest: true });
    else if (entry.kind === "task") setActiveTask(entry.id);
    // 工作区条目打开该工作区，而不是把 space.id 当成任务 id 传给 setActiveTask。
    else openWorkspaceDetail(entry.id);
  };

  return <div className="quick-switcher-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="quick-switcher" role="dialog" aria-modal="true" aria-label="快捷切换">
      <input ref={inputRef} className="quick-switcher-input" value={query} placeholder="跳到任务、空间或 Dots"
        aria-label="搜索" onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Escape") { event.preventDefault(); onClose(); return; }
          if (event.key === "ArrowDown") { event.preventDefault(); setActive(value => Math.min(value + 1, results.length - 1)); return; }
          if (event.key === "ArrowUp") { event.preventDefault(); setActive(value => Math.max(value - 1, 0)); return; }
          if (event.key === "Enter") { event.preventDefault(); run(results[active]); }
        }} />
      <ul className="quick-switcher-list" role="listbox">
        {results.map((entry, index) => <li key={`${entry.kind}:${entry.id}`} role="option" aria-selected={index === active}>
          <button type="button" className={`quick-switcher-row${index === active ? " is-active" : ""}`}
            onMouseEnter={() => setActive(index)} onClick={() => run(entry)}>
            <span className="quick-switcher-label">{entry.label}</span>
            {entry.hint && <span className="quick-switcher-hint">{entry.hint}</span>}
          </button>
        </li>)}
        {results.length === 0 && <li className="quick-switcher-empty">没有匹配项</li>}
      </ul>
    </div>
  </div>;
}
