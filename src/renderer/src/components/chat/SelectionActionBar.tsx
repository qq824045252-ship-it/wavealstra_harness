import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "@/store/appStore";
import { cleanSelection, isActionableSelection, placePill, planActions, todoFromSelection, type PillPlacement } from "@/lib/selectionActions";
import "./SelectionActionBar.css";

interface Showing {
  text: string;
  placement: PillPlacement;
}

/**
 * #12 划词浮条。
 *
 * 只在消息正文里松手时出现：一行胶囊（转待办 · 派任务 · 记入记忆），
 * 滚动、点空白、按 Esc 立即消失；选中不足 4 字或超长时根本不出。
 */
export default function SelectionActionBar() {
  const [showing, setShowing] = useState<Showing>();
  const [note, setNote] = useState("");
  const hide = useCallback(() => setShowing(undefined), []);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let frame = 0;
    const onPointerUp = (event: MouseEvent): void => {
      // 点浮条自己不算「点空白」，否则按钮按不下去。
      if (barRef.current?.contains(event.target as Node)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const selection = window.getSelection();
        const text = selection?.toString() ?? "";
        if (!selection || selection.isCollapsed || !isActionableSelection(text)) { hide(); return; }
        const anchor = selection.anchorNode;
        const element = anchor instanceof HTMLElement ? anchor : anchor?.parentElement ?? null;
        if (!element?.closest(".msg-row")) { hide(); return; }
        const range = selection.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) { hide(); return; }
        setShowing({ text: cleanSelection(text),
          placement: placePill({ top: rect.top, left: rect.left, width: rect.width },
            { width: window.innerWidth, height: window.innerHeight }) });
      });
    };
    const onScroll = (): void => hide();
    const onKeyDown = (event: KeyboardEvent): void => { if (event.key === "Escape") hide(); };
    const onSelectionChange = (): void => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) hide();
    };
    document.addEventListener("mouseup", onPointerUp);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("mouseup", onPointerUp);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [hide]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(""), 2_000);
    return () => window.clearTimeout(timer);
  }, [note]);

  const finish = (message: string): void => {
    window.getSelection()?.removeAllRanges();
    hide();
    setNote(message);
  };

  const run = async (actionId: string): Promise<void> => {
    if (!showing) return;
    const plan = planActions(showing.text).find(item => item.id === actionId);
    if (!plan) return;
    const state = useAppStore.getState();
    try {
      if (plan.channel === "dotsTodo.create") {
        const { title, body } = todoFromSelection(showing.text);
        await window.api?.dotsTodo.create({ title, body });
        finish("已放进待办");
        return;
      }
      if (plan.channel === "fillComposer") {
        state.newTask();
        state.fillComposer(showing.text);
        finish("已新建任务并预填草稿");
        return;
      }
      await window.api?.memory.create({
        kind: "fact",
        title: showing.text.slice(0, 60),
        content: showing.text,
        // 划词记入记忆：挂在当前任务下，之后能顺着任务/空间找回来。
        scopeType: "task",
        ...(state.activeTaskId ? { scopeId: state.activeTaskId, sourceTaskId: state.activeTaskId } : {}),
      });
      finish("已记入记忆");
    } catch (error) {
      setNote(error instanceof Error ? error.message : "操作失败");
      hide();
    }
  };

  return <>
    {showing && !note && (
      <div ref={barRef} className="selection-bar" role="toolbar" aria-label="选中文字的操作"
        style={{ left: showing.placement.left, top: showing.placement.top }}>
        {planActions(showing.text).map(action => (
          <button type="button" key={action.id} className="selection-bar-action"
            onClick={() => void run(action.id)}>{action.label}</button>
        ))}
      </div>
    )}
    {note && <div className="selection-bar-note" role="status" style={{ left: showing?.placement.left ?? 16, top: showing?.placement.top ?? 16 }}>{note}</div>}
  </>;
}
