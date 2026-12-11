import { useEffect, useState } from "react";
import type { MailAccount, MailSendInput } from "@shared/mail-domain";
import type { MailApi } from "@shared/mail-ipc";
import { mailErrorMessage } from "./mailClient";
import { parseAddressList } from "./mailFormat";

interface Props {
  client: MailApi;
  accounts: MailAccount[];
  initialAccountId: string | null;
  /** 方案 A：右下角浮窗写信，不遮罩、不打断左侧阅读。 */
  floating?: boolean;
  onClose: () => void;
  onCompleted: (notice: string) => void;
}

/** 新邮件弹窗：发件账号 + 收件人（逗号分隔）+ 抄送 + 主题 + 正文。 */
export default function ComposeModal({ client, accounts, initialAccountId, floating = false, onClose, onCompleted }: Props): React.JSX.Element {
  const fallbackAccount = accounts.find((account) => account.id === initialAccountId) ?? accounts[0] ?? null;
  const [accountId, setAccountId] = useState(fallbackAccount?.id ?? "");
  const [to, setTo] = useState("");
  const [cc, setCc] = useState("");
  const [subject, setSubject] = useState("");
  const [bodyText, setBodyText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  const send = async (): Promise<void> => {
    if (busy) return;
    if (!accountId) {
      setError("请选择发件账号。");
      return;
    }
    const recipients = parseAddressList(to, "请填写收件人。");
    if (!recipients.ok) {
      setError(recipients.error);
      return;
    }
    const ccList = cc.trim() ? parseAddressList(cc, "抄送地址不能为空。") : null;
    if (ccList && !ccList.ok) {
      setError(ccList.error);
      return;
    }
    if (!subject.trim()) {
      setError("请填写主题。");
      return;
    }
    if (!bodyText.trim()) {
      setError("请填写正文。");
      return;
    }
    const input: MailSendInput = {
      accountId,
      to: recipients.addresses,
      ...(ccList && ccList.ok ? { cc: ccList.addresses } : {}),
      subject: subject.trim(),
      bodyText,
    };
    setBusy(true);
    setError(null);
    try {
      const result = await client.send(input);
      if (!result.ok) {
        setError(result.error ?? "发送失败，请稍后重试。");
        return;
      }
      onCompleted("邮件已发送");
      onClose();
    } catch (cause) {
      setError(mailErrorMessage(cause, "发送失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={floating ? "mb-compose-float" : "mb-overlay"}
      role={floating ? "dialog" : "presentation"}
      aria-modal={floating ? undefined : true}
      onMouseDown={floating ? undefined : (event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section className={floating ? "mb-compose-card" : "mb-dialog"} role="dialog" aria-labelledby="mb-compose-title">
        <header className={floating ? "mb-compose-head" : "mb-dialog-head"}>
          <div>
            <h2 id="mb-compose-title">写邮件</h2>
            {!floating && <p>正文按纯文本发送；多个收件人用逗号分隔。</p>}
          </div>
          <button type="button" className="mb-dialog-close" aria-label="关闭" disabled={busy} onClick={onClose}>×</button>
        </header>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <div className={floating ? "mb-compose-body" : "mb-dialog-body"}>
            <label className="mb-field">
              <span>发件账号</span>
              <select value={accountId} onChange={(event) => setAccountId(event.target.value)}>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.label || account.email}{account.groupName ? `（${account.groupName}）` : ""}
                  </option>
                ))}
              </select>
            </label>
            <div className="mb-field-row">
              <label className="mb-field">
                <span>收件人</span>
                <input type="text" autoFocus value={to} placeholder="a@example.com, b@example.com" onChange={(event) => setTo(event.target.value)} />
              </label>
              <label className="mb-field">
                <span>抄送（可选）</span>
                <input type="text" value={cc} placeholder="cc@example.com" onChange={(event) => setCc(event.target.value)} />
              </label>
            </div>
            <label className="mb-field">
              <span>主题</span>
              <input type="text" value={subject} onChange={(event) => setSubject(event.target.value)} />
            </label>
            <label className="mb-field">
              <span>正文</span>
              <textarea value={bodyText} placeholder="写正文…" onChange={(event) => setBodyText(event.target.value)} />
            </label>
            {error && <div className="mb-dialog-error" role="alert">{error}</div>}
          </div>

          <footer className={floating ? "mb-compose-foot" : "mb-dialog-foot"}>
            <button type="button" className="mb-detail-btn" disabled={busy} onClick={onClose}>取消</button>
            <button type="submit" className="mb-detail-btn" disabled={busy}>
              {busy ? "发送中…" : "发送"}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}
