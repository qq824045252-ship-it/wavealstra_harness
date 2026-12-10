import { useEffect, useState } from "react";
import { UiIcon } from "@mybuddy/shared/icons";
import type { MailMessageDetail, MailSendInput } from "@shared/mail-domain";
import { MAIL_AI_CATEGORY_LABELS } from "@shared/mail-domain";
import { formatAddress, formatFileSize, formatMailDateTime, parseAddressList } from "./mailFormat";

/**
 * 正文 iframe 的外壳：注入 CSP，默认只允许内联样式与内嵌图片。
 * 外链图片（追踪像素）必须由用户点「显示外部图片」才放行。
 */
export function frameDocument(html: string, allowRemoteImages: boolean): string {
  const imgSources = allowRemoteImages ? "data: cid: https: http:" : "data: cid:";
  const head = [
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSources}; style-src 'unsafe-inline'; font-src data:; media-src data:">`,
    `<meta name="referrer" content="no-referrer">`,
    `<base target="_blank">`,
  ].join("");
  const trimmed = html.trim();
  if (/^<!DOCTYPE|^<html[\s>]/i.test(trimmed)) {
    return /<head[^>]*>/i.test(trimmed)
      ? trimmed.replace(/<head[^>]*>/i, (match) => `${match}${head}`)
      : trimmed.replace(/<html[^>]*>/i, (match) => `${match}<head>${head}</head>`);
  }
  return `<!doctype html><html><head>${head}<meta name="viewport" content="width=device-width, initial-scale=1"></head>`
    + `<body style="margin:0;padding:12px;font:14px/1.65 system-ui,sans-serif;color:#1f242d;word-break:break-word">${html}</body></html>`;
}

/** AI 起草结果：只对 id 匹配的邮件生效，切邮件不会把草稿串到别处。 */
export interface MailAiDraftState {
  id: string;
  text: string;
  fallback: boolean;
}

export interface MailDetailViewProps {
  detail: MailMessageDetail | null;
  loading: boolean;
  error: string | null;
  aiDraft: MailAiDraftState | null;
  aiBusy: boolean;
  translating: boolean;
  translation: { id: string; text: string } | null;
  onTranslate: () => void;
  onClearTranslation: () => void;
  dotsBusy: boolean;
  taskBusy: boolean;
  prevDisabled: boolean;
  nextDisabled: boolean;
  onDraftReply: () => void;
  onTrackDots: () => void;
  onCreateTask: () => void;
  onArchive: () => void;
  onSelectAdjacent: (direction: -1 | 1) => void;
  onSendReply: (input: MailSendInput) => Promise<boolean>;
  /** 另存附件：由编排层调 `mail:attachment:save`（主进程弹保存对话框）。 */
  onSaveAttachment: (attachment: { id: string; filename: string }) => void;
}

/**
 * 邮箱右栏：常驻阅读区。正文 HTML 一律走沙箱 iframe（不给同源权限），
 * 没有 HTML 时退回纯文本；附件点一下走主进程的「另存为」。
 */
export default function MailDetailView({
  detail,
  loading,
  error,
  aiDraft,
  aiBusy,
  translating,
  translation,
  onTranslate,
  onClearTranslation,
  dotsBusy,
  taskBusy,
  prevDisabled,
  nextDisabled,
  onDraftReply,
  onTrackDots,
  onCreateTask,
  onArchive,
  onSelectAdjacent,
  onSendReply,
  onSaveAttachment,
}: MailDetailViewProps): React.JSX.Element {
  const [showImages, setShowImages] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyTo, setReplyTo] = useState("");
  const [replySubject, setReplySubject] = useState("");
  const [replyBody, setReplyBody] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  const detailId = detail?.id ?? null;

  // 切邮件 = 结束上一封的回复草稿，避免把内容发给下一位发件人。
  useEffect(() => {
    setReplyOpen(false);
    setReplyBusy(false);
    setReplyError(null);
    setReplyTo(detail?.fromAddress ?? "");
    setReplySubject(detail?.subject ? `Re: ${detail.subject}` : "");
    setReplyBody("");
  }, [detailId]);

  // AI 起草完成：打开回复框并填进正文。只在草稿对象变化时执行，
  // 详情刷新（同一封邮件）不会覆盖用户已经改过的正文。
  useEffect(() => {
    if (!aiDraft || !detail || aiDraft.id !== detail.id) return;
    setReplyOpen(true);
    setReplyBody(aiDraft.text);
    setReplyTo(detail.fromAddress);
    setReplySubject(detail.subject ? `Re: ${detail.subject}` : "");
    setReplyError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- detail 只提供当前邮件的预填值，草稿到达时它已经是最新渲染。
  }, [aiDraft]);

  const openReply = (): void => {
    if (detail) {
      if (!replyTo) setReplyTo(detail.fromAddress);
      if (!replySubject) setReplySubject(detail.subject ? `Re: ${detail.subject}` : "");
    }
    setReplyOpen(true);
  };

  const send = async (): Promise<void> => {
    if (!detail || replyBusy) return;
    const recipients = parseAddressList(replyTo, "请填写回复收件人。");
    if (!recipients.ok) {
      setReplyError(recipients.error);
      return;
    }
    if (!replyBody.trim()) {
      setReplyError("请填写回复正文。");
      return;
    }
    setReplyBusy(true);
    setReplyError(null);
    const sent = await onSendReply({
      accountId: detail.accountId,
      to: recipients.addresses,
      subject: replySubject.trim() || (detail.subject ? `Re: ${detail.subject}` : "Re:"),
      bodyText: replyBody,
      // 串线程要用本地行的 id：主进程据此回查 RFC Message-ID 再写 In-Reply-To。
      replyToMessageId: detail.id,
    });
    setReplyBusy(false);
    if (sent) {
      setReplyOpen(false);
      setReplyBody("");
    }
  };

  /** 三个动作都要能定位到本地这封邮件；详情回来之前按钮保持禁用。 */
  const noMessageId = !detail?.id;

  return (
    <article className="mb-detail" aria-label="邮件阅读区">
      <header className="mb-detail-actions">
        <button type="button" className="mb-detail-btn" disabled={!detail} onClick={openReply}>回复</button>
        <button
          type="button"
          className="mb-detail-btn"
          disabled={!detail || noMessageId || aiBusy}
          title={noMessageId ? "还没有选中邮件" : "用本机模型起草一封回复"}
          onClick={onDraftReply}
        >
          <UiIcon name="sparkles" size={11} />
          {aiBusy ? "起草中…" : "AI 起草回复"}
        </button>
        <button
          type="button"
          className="mb-detail-btn"
          disabled={!detail || noMessageId || translating}
          title={noMessageId ? "还没有选中邮件" : "把正文翻译成中文（不改动原邮件）"}
          onClick={onTranslate}
        >
          <UiIcon name="sparkles" size={11} />
          {translating ? "翻译中…" : "AI 翻译"}
        </button>
        <button
          type="button"
          className="mb-detail-btn"
          disabled={!detail || noMessageId || dotsBusy}
          title={noMessageId ? "还没有选中邮件" : "把回复/后续动作交给 Dots 追踪"}
          onClick={onTrackDots}
        >
          {dotsBusy ? "提交中…" : "交给 Dots 追踪"}
        </button>
        <button
          type="button"
          className="mb-detail-btn"
          disabled={!detail || noMessageId || taskBusy}
          title={noMessageId ? "还没有选中邮件" : "用这封邮件建一个任务"}
          onClick={onCreateTask}
        >
          {taskBusy ? "创建中…" : "转成任务"}
        </button>
        <button type="button" className="mb-detail-btn" disabled={!detail} onClick={onArchive}>
          {detail?.folderKind === "archive" ? "取消归档" : "归档"}
        </button>
        <span className="mb-detail-nav">
          <button
            type="button"
            className="mb-detail-btn"
            aria-label="上一封邮件（←）"
            title="上一封（←）"
            disabled={prevDisabled}
            onClick={() => onSelectAdjacent(-1)}
          >
            ←
          </button>
          <button
            type="button"
            className="mb-detail-btn"
            aria-label="下一封邮件（→）"
            title="下一封（→）"
            disabled={nextDisabled}
            onClick={() => onSelectAdjacent(1)}
          >
            →
          </button>
        </span>
      </header>

      {error && <div className="mb-pane-error" role="alert">{error}</div>}
      {!detail && !error && (
        <div className="mb-empty-detail">
          {loading ? "正在读取邮件…" : "选择一封邮件开始阅读"}
        </div>
      )}

      {detail && (
        <div className="mb-detail-scroll">
          <h2 className="mb-detail-subject">{detail.subject || "（无主题）"}</h2>

          {(detail.aiCategory || detail.aiSummary) && (
            <div className="mb-ai-card">
              {detail.aiCategory && <span className="mb-ai-tag">{MAIL_AI_CATEGORY_LABELS[detail.aiCategory]}</span>}
              {detail.aiSummary && <p>{detail.aiSummary}</p>}
            </div>
          )}

          <details className="mb-sender" open>
            <summary>
              <span className="mb-sender-name">{detail.fromName || detail.fromAddress}</span>
              <span className="mb-sender-line">{detail.fromAddress}</span>
              <span className="mb-sender-time">{formatMailDateTime(detail.receivedAt)}</span>
            </summary>
            <dl className="mb-sender-body">
              <div className="mb-sender-row">
                <dt>发件人</dt>
                <dd>{formatAddress(detail.fromName, detail.fromAddress)}</dd>
              </div>
              <div className="mb-sender-row">
                <dt>收件人</dt>
                <dd>{detail.to.length > 0 ? detail.to.map((item) => formatAddress(item.name, item.address)).join("，") : "（无）"}</dd>
              </div>
              {detail.cc.length > 0 && (
                <div className="mb-sender-row">
                  <dt>抄送</dt>
                  <dd>{detail.cc.map((item) => formatAddress(item.name, item.address)).join("，")}</dd>
                </div>
              )}
            </dl>
          </details>

          {translation && translation.id === detail.id && (
            <section className="mb-translation" aria-label="AI 译文">
              <header>
                <span className="mb-translation-title">AI 译文</span>
                <button type="button" className="mb-link-btn" onClick={onClearTranslation}>隐藏译文</button>
              </header>
              <p>{translation.text}</p>
            </section>
          )}

          <div className="mb-body">
            <div className="mb-body-tools">
              <span className="mb-body-tools-label">
                外部图片默认已拦截（防追踪像素）
              </span>
              <button
                type="button"
                className="mb-link-btn"
                onClick={() => setShowImages((current) => !current)}
              >
                {showImages ? "拦截外部图片" : "显示外部图片"}
              </button>
            </div>
            {detail.bodyHtml ? (
              <iframe
                className="mb-body-frame"
                title={`邮件正文：${detail.subject || "无主题"}`}
                srcDoc={frameDocument(detail.bodyHtml, showImages)}
                sandbox=""
                referrerPolicy="no-referrer"
              />
            ) : (
              <pre className="mb-body-text">{detail.bodyText?.trim() || "（没有可显示的正文）"}</pre>
            )}
          </div>
          {detail.bodyTruncated && <p className="mb-note">正文已截断，只显示前一部分内容。</p>}

          {detail.attachments.length > 0 && (
            <div className="mb-attachments" aria-label="附件">
              {detail.attachments.map((attachment) => (
                <button
                  key={attachment.id}
                  type="button"
                  className="mb-attachment"
                  title={`${attachment.mimeType}${attachment.cachedPath ? " · 已缓存到本机，点击另存" : " · 尚未缓存，先打开邮件再试"}`}
                  onClick={() => onSaveAttachment({ id: attachment.id, filename: attachment.filename })}
                >
                  <UiIcon name="download" size={12} />
                  <span className="mb-attachment-name">{attachment.filename}</span>
                  <span className="mb-attachment-size">{formatFileSize(attachment.sizeBytes)}</span>
                </button>
              ))}
            </div>
          )}

          {replyOpen && (
            <form
              className="mb-reply"
              aria-label="行内回复"
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              <span className="mb-reply-title">回复 {detail.fromName || detail.fromAddress}</span>
              {aiDraft?.fallback && aiDraft.id === detail.id && (
                <p className="mb-reply-hint" role="note">
                  模型暂不可用，已填入本地模板草稿；请按实际情况修改后再发送。
                </p>
              )}
              <label className="mb-field">
                <span>收件人</span>
                <input type="text" value={replyTo} onChange={(event) => setReplyTo(event.target.value)} placeholder="name@example.com" />
              </label>
              <label className="mb-field">
                <span>主题</span>
                <input type="text" value={replySubject} onChange={(event) => setReplySubject(event.target.value)} />
              </label>
              <label className="mb-field">
                <span>正文</span>
                <textarea value={replyBody} onChange={(event) => setReplyBody(event.target.value)} placeholder="写回复内容…" />
              </label>
              {replyError && <div className="mb-dialog-error" role="alert">{replyError}</div>}
              <div className="mb-reply-actions">
                <button
                  type="button"
                  className="mb-detail-btn"
                  disabled={replyBusy}
                  onClick={() => {
                    setReplyOpen(false);
                    setReplyError(null);
                  }}
                >
                  取消
                </button>
                <button type="submit" className="mb-detail-btn" disabled={replyBusy}>
                  {replyBusy ? "发送中…" : "发送回复"}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </article>
  );
}
