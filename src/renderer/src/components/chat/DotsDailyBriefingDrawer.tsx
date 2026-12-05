import { useEffect, useState } from "react";
import type { DailyBriefingPreview, DailyBriefingSectionId } from "../../../../shared/daily-briefing";
import "./DotsDailyBriefingDrawer.css";

const SECTIONS: Array<{ id: DailyBriefingSectionId; title: string }> = [
  { id: "schedule", title: "今日日程" },
  { id: "todos", title: "紧急待办" },
  { id: "engineering", title: "工程与监控" },
  { id: "feeds", title: "信息流精华" },
  { id: "focus", title: "今日专注" },
];

/**
 * #10 今日简报：Dots 顶部收件箱旁一个轻量入口，点开是纸感一屏。
 *
 * 只读：主进程并发拉各常驻源（单源 4 秒超时、失败只记一行），抽屉本身不做任何写入。
 */
export default function DotsDailyBriefingDrawer({ onClose }: { onClose: () => void }) {
  const [preview, setPreview] = useState<DailyBriefingPreview>();
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void window.api?.dailyBriefing.preview()
      .then(result => { if (active) setPreview(result); })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "简报生成失败"); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const hasContent = preview && SECTIONS.some(section => (preview.sections[section.id] ?? []).length > 0);

  return <div className="briefing-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="briefing-drawer" role="dialog" aria-modal="true" aria-label="今日简报">
      <header className="briefing-head">
        <strong>今日简报</strong>
        <button type="button" className="briefing-close" aria-label="关闭" onClick={onClose}>×</button>
      </header>
      {error && <p className="briefing-empty" role="alert">{error}</p>}
      {!preview && !error && <p className="briefing-empty" role="status">正在汇总各来源…</p>}
      {preview && (
        <div className="briefing-body">
          {!hasContent && <p className="briefing-empty" role="status">今天还没有需要汇总的内容。</p>}
          {SECTIONS.filter(section => (preview.sections[section.id] ?? []).length > 0).map(section => (
            <section key={section.id} className="briefing-section">
              <h4>{section.title}</h4>
              {(preview.sections[section.id] ?? []).map((line, index) => <p key={index}>{line}</p>)}
            </section>
          ))}
          <footer className="briefing-foot">
            {preview.todo.unread > 0 && <span>待办未读 {preview.todo.unread}</span>}
            {preview.todo.overdue > 0 && <span>逾期 {preview.todo.overdue}</span>}
            {preview.doneToday > 0 && <span>今日完成 {preview.doneToday}</span>}
            <span>{preview.totalMs} ms</span>
            {preview.failed.length > 0 && <span>未取到：{preview.failed.join("、")}</span>}
          </footer>
        </div>
      )}
    </div>
  </div>;
}
