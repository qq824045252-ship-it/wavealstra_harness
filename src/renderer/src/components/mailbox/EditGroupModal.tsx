import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { MailGroup, MailGroupInput } from "@shared/mail-domain";
import type { MailApi } from "@shared/mail-ipc";
import { mailErrorMessage } from "./mailClient";

export interface EditGroupModalProps {
  client: MailApi;
  group: MailGroup;
  /** 组里还有几个账号：删除前用来说明「账号不会删，只会回到未分组」。 */
  accountCount: number;
  onClose: () => void;
  onCompleted: (notice: string) => void;
}

/** 分组可选色：标签色属于用户数据（不是主题色），因此在两套主题下都保持可辨识。 */
export const GROUP_COLORS = ["#c0552f", "#c08a2f", "#4f8f5b", "#3f7fa8", "#7a63a8", "#a05a7a"] as const;

/** 分组的改名 / 换色 / 静音 / 删除。 */
export default function EditGroupModal({
  client,
  group,
  accountCount,
  onClose,
  onCompleted,
}: EditGroupModalProps): React.JSX.Element {
  const [name, setName] = useState(group.name);
  const [color, setColor] = useState<string>(group.color ?? GROUP_COLORS[0]);
  const [muted, setMuted] = useState(group.muted);
  const [busy, setBusy] = useState<null | "save" | "delete">(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  const save = async (): Promise<void> => {
    if (busy) return;
    if (!name.trim()) {
      setError("请填写分组名称。");
      return;
    }
    const input: MailGroupInput = { name: name.trim(), color, muted };
    setBusy("save");
    setError(null);
    try {
      await client.updateGroup({ id: group.id, input });
      onCompleted(`已保存分组「${input.name}」`);
      onClose();
    } catch (cause) {
      setError(mailErrorMessage(cause, "保存分组失败。"));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (): Promise<void> => {
    if (busy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy("delete");
    setError(null);
    try {
      await client.deleteGroup(group.id);
      onCompleted(`已删除分组「${group.name}」${accountCount > 0 ? `，${accountCount} 个邮箱已回到未分组` : ""}`);
      onClose();
    } catch (cause) {
      setError(mailErrorMessage(cause, "删除分组失败。"));
    } finally {
      setBusy(null);
    }
  };

  return createPortal(
    <div
      className="mb-overlay"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}
    >
      <section className="mb-dialog" role="dialog" aria-modal="true" aria-labelledby="mb-edit-group-title">
        <header className="mb-dialog-head">
          <div>
            <h2 id="mb-edit-group-title">分组设置</h2>
            <p>{accountCount > 0 ? `这个分组下有 ${accountCount} 个邮箱；删除分组不会删除邮箱。` : "这个分组还没有邮箱。"}</p>
          </div>
          <button type="button" className="mb-dialog-close" aria-label="关闭" disabled={busy !== null} onClick={onClose}>×</button>
        </header>

        <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <div className="mb-dialog-body">
            <label className="mb-field">
              <span>分组名称</span>
              <input
                type="text"
                autoFocus
                value={name}
                maxLength={60}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <div className="mb-field">
              <span>颜色</span>
              <div className="mb-swatches" role="group" aria-label="分组颜色">
                {GROUP_COLORS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className="mb-swatch"
                    style={{ background: value }}
                    aria-pressed={color === value}
                    aria-label={`选择颜色 ${value}`}
                    onClick={() => setColor(value)}
                  />
                ))}
              </div>
            </div>
            <label className="mb-check">
              <input type="checkbox" checked={muted} onChange={(event) => setMuted(event.target.checked)} />
              静音这个分组
            </label>
            {error && <div className="mb-dialog-error" role="alert">{error}</div>}
          </div>

          <footer className="mb-dialog-foot">
            <button type="button" className="mb-detail-btn mb-danger" disabled={busy !== null} onClick={() => void remove()}>
              {confirmDelete ? "确认删除分组" : "删除分组"}
            </button>
            <button type="button" className="mb-detail-btn" disabled={busy !== null} onClick={onClose}>取消</button>
            <button type="submit" className="mb-detail-btn" disabled={busy !== null}>
              {busy === "save" ? "保存中…" : "保存"}
            </button>
          </footer>
        </form>
      </section>
    </div>,
    document.body,
  );
}
