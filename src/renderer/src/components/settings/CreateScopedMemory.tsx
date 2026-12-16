import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { MEMORY_CONTENT_MAX_CHARS, type MemoryKind, type MemoryScopeType } from "@shared/memory-kernel";

const SCOPED_MEMORY_KINDS: ReadonlyArray<{ value: MemoryKind; label: string }> = [
  { value: "constraint", label: "约束规则（常驻生效）" },
  { value: "preference", label: "个人偏好（常驻生效）" },
  { value: "identity", label: "身份信息（常驻生效）" },
  { value: "fact", label: "事实" },
];

export default function CreateScopedMemory({ scopeType, scopeId, onChanged }: {
  scopeType: MemoryScopeType; scopeId?: string; onChanged: () => Promise<void>;
}): React.JSX.Element {
  const titleId = useId();
  const defaultKind: MemoryKind = scopeType === "global" ? "constraint" : "fact";
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<MemoryKind>(defaultKind);
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, busy]);

  function openDialog(): void {
    setKind(defaultKind);
    setContent("");
    setError("");
    setOpen(true);
  }

  async function submit(): Promise<void> {
    const trimmed = content.trim();
    if (!trimmed) return;
    const api = window.api?.memory;
    if (!api) { setError("记忆服务未连接"); return; }
    setBusy(true); setError("");
    try {
      await api.create({
        kind,
        title: trimmed.slice(0, 120),
        content: trimmed,
        importance: kind === "constraint" ? 3 : 2,
        explicit: true,
        sourceType: "manual",
        scopeType,
        scopeId,
        metadata: scopeType === "global" ? { publicShared: true } : {},
      });
      setOpen(false);
      await onChanged();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  }

  const dialog = open ? createPortal(
    <div
      className="modal-overlay full-access-overlay"
      onClick={(event) => { if (event.target === event.currentTarget && !busy) setOpen(false); }}
    >
      <div className="full-access-dialog text-prompt-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="full-access-dialog-head">
          <h2 id={titleId} className="full-access-dialog-title">{scopeType === "global" ? "新增公共记忆" : "新增记忆"}</h2>
        </div>
        <p className="text-prompt-description">
          {scopeType === "global"
            ? "保存后将跨任务共享；选择「约束规则 / 个人偏好 / 身份信息」会常驻注入到普通任务与 Dots。"
            : "只保存到当前归属。"}
        </p>
        <label className="text-prompt-field">
          <span>类型</span>
          <select value={kind} onChange={(event) => setKind(event.target.value as MemoryKind)} disabled={busy}>
            {SCOPED_MEMORY_KINDS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="text-prompt-field">
          <span>要记住的内容</span>
          <textarea
            autoFocus
            value={content}
            maxLength={MEMORY_CONTENT_MAX_CHARS}
            onChange={(event) => setContent(event.target.value)}
            disabled={busy}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="full-access-dialog-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>取消</button>
          <button type="button" className="btn primary" disabled={busy || !content.trim()} onClick={() => void submit()}>
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  ) : null;

  return <><button type="button" className="btn" disabled={busy} onClick={openDialog}>新增记忆</button>
    {error && !open && <span role="alert">{error}</span>}{dialog}</>;
}
