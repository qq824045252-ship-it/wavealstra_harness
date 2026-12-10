import { useEffect, useState } from "react";
import type { MailGroupInput } from "@shared/mail-domain";
import type { MailApi } from "@shared/mail-ipc";
import { mailErrorMessage } from "./mailClient";

interface Props {
  client: MailApi;
  onClose: () => void;
  onCompleted: (notice: string) => void;
}

/** 分组可选色：标签色属于用户数据（不是主题色），因此在两套主题下都保持可辨识。 */
const GROUP_COLORS = ["#c0552f", "#c08a2f", "#4f8f5b", "#3f7fa8", "#7a63a8", "#a05a7a"] as const;

export default function AddGroupModal({ client, onClose, onCompleted }: Props): React.JSX.Element {
  const [name, setName] = useState("");
  const [color, setColor] = useState<string>(GROUP_COLORS[0]);
  const [muted, setMuted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  const create = async (): Promise<void> => {
    if (busy) return;
    if (!name.trim()) {
      setError("请填写分组名称。");
      return;
    }
    const input: MailGroupInput = { name: name.trim(), color, muted };
    setBusy(true);
    setError(null);
    try {
      await client.createGroup(input);
      onCompleted(`已创建分组「${input.name}」`);
      onClose();
    } catch (cause) {
      setError(mailErrorMessage(cause, "创建分组失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="mb-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section className="mb-dialog" role="dialog" aria-modal="true" aria-labelledby="mb-add-group-title">
        <header className="mb-dialog-head">
          <div>
            <h2 id="mb-add-group-title">新建分组</h2>
            <p>分组用于把多个邮箱的邮件聚合成一个宽流视图，可随时静音。</p>
          </div>
          <button type="button" className="mb-dialog-close" aria-label="关闭" disabled={busy} onClick={onClose}>×</button>
        </header>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <div className="mb-dialog-body">
            <label className="mb-field">
              <span>分组名称</span>
              <input type="text" autoFocus value={name} maxLength={60} placeholder="例如：公司 / 个人" onChange={(event) => setName(event.target.value)} />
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
              静音这个分组（不弹未读提醒，仍在列表里）
            </label>
            {error && <div className="mb-dialog-error" role="alert">{error}</div>}
          </div>

          <footer className="mb-dialog-foot">
            <button type="button" className="mb-detail-btn" disabled={busy} onClick={onClose}>取消</button>
            <button type="submit" className="mb-detail-btn" disabled={busy}>
              {busy ? "创建中…" : "创建分组"}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}
