import { memo, useEffect, useMemo, useRef, useState } from "react";
import { UiIcon } from "@mybuddy/shared/icons";
import type { MailMessageDetail, MailMessageSummary, MailSendInput } from "@shared/mail-domain";
import { MAIL_AI_CATEGORY_LABELS } from "@shared/mail-domain";
import { formatAddress, formatFileSize, formatMailDateTime, parseAddressList } from "./mailFormat";

/**
 * 正文 iframe 的外壳：注入 CSP，默认只允许内联样式与内嵌图片。
 * 外链图片（追踪像素）必须由用户点「显示外部图片」才放行。
 *
 * 脚本只放行带 nonce 的那段「把 scrollHeight 报给父页面」的内联脚本；邮件正文自带的
 * `<script>` / `onerror=` 没有 nonce，一条都执行不了。沙箱本来就不给同源权限，这层
 * nonce 再把「同源脚本」这条路也堵死。
 */
function frameNonce(): string {
  const bytes = new Uint8Array(16);
  try {
    globalThis.crypto.getRandomValues(bytes);
  } catch {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function frameDocument(
  html: string,
  allowRemoteImages: boolean,
  paper: "light" | "dark" = "light",
): string {
  const imgSources = allowRemoteImages ? "data: cid: https: http:" : "data: cid:";
  const palette = paper === "light"
    ? "background:#ffffff;color:#1f242d"
    : "background:#16181c;color:#e8e4dc";
  const linkColor = paper === "light" ? "#0b5fff" : "#8ab4ff";
  const nonce = frameNonce();
  // 正文高度由脚本回传；父页面据此撑开 iframe，右侧只留外层一条滚动条。
  const resizeScript = `<script nonce="${nonce}">(function(){`
    + `function post(){try{parent.postMessage({type:"mb-frame-height",height:Math.ceil(document.documentElement.scrollHeight)},"*");}catch(e){}}`
    + `addEventListener("load",post);`
    + `if(typeof ResizeObserver!=="undefined"){new ResizeObserver(post).observe(document.documentElement);}`
    + `setTimeout(post,60);setTimeout(post,400);`
    + `})();</script>`;
  const head = [
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSources}; style-src 'unsafe-inline'; font-src data:; media-src data:; script-src 'nonce-${nonce}'">`,
    `<meta name="referrer" content="no-referrer">`,
    `<base target="_blank">`,
    `<style>html,body{margin:0;${palette}}html{overflow:hidden}`
      + `body{padding:12px;font:14px/1.65 system-ui,sans-serif;word-break:break-word;overflow:hidden}`
      + `img{max-width:100%;height:auto}a{color:${linkColor}}</style>`,
    resizeScript,
  ].join("");
  const trimmed = html.trim();
  if (/^<!DOCTYPE|^<html[\s>]/i.test(trimmed)) {
    return /<head[^>]*>/i.test(trimmed)
      ? trimmed.replace(/<head[^>]*>/i, (match) => `${match}${head}`)
      : trimmed.replace(/<html[^>]*>/i, (match) => `${match}<head>${head}</head>`);
  }
  return `<!doctype html><html><head>${head}<meta name="viewport" content="width=device-width, initial-scale=1"></head>`
    + `<body style="padding:12px">${html}</body></html>`;
}

/** AI 起草结果：只对 id 匹配的邮件生效，切邮件不会把草稿串到别处。 */
export interface MailAiDraftState {
  id: string;
  text: string;
  fallback: boolean;
}

export interface MailDetailViewProps {
  detail: MailMessageDetail | null;
  /** 列表行：详情回来之前先用它渲染头部与操作栏，点开不闪白。 */
  summary: MailMessageSummary | null;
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
  onToggleStar: () => void;
  onSelectAdjacent: (direction: -1 | 1) => void;
  onSendReply: (input: MailSendInput) => Promise<boolean>;
  /** 另存附件：由编排层调 `mail:attachment:save`（主进程弹保存对话框）。 */
  onSaveAttachment: (attachment: { id: string; filename: string }) => void;
}

/**
 * 邮箱右栏：常驻阅读区。正文 HTML 一律走沙箱 iframe（不给同源权限），
 * 没有 HTML 时退回纯文本；附件点一下走主进程的「另存为」。
 */
function MailDetailView({
  detail,
  summary,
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
  onToggleStar,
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
  /** 正文纸面：深色界面默认给浅色纸面，可一键切到深色预览。 */
  const [paper, setPaper] = useState<"light" | "dark">("light");
  const [frameHeight, setFrameHeight] = useState<number | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const replyFormRef = useRef<HTMLFormElement | null>(null);
  const replyBodyRef = useRef<HTMLTextAreaElement | null>(null);
  /** 发送函数每次渲染都会重建；放进 ref，全局 keydown 才不会跟着每次输入重绑。 */
  const sendRef = useRef<() => Promise<void>>(async () => undefined);

  // 头部优先用完整详情，没有就退回列表行；正文区单独等详情。
  const head = detail ?? summary;
  const headId = head?.id ?? null;
  const headSubject = head?.subject ?? "";
  const headFromName = head?.fromName ?? "";
  const headFromAddress = head?.fromAddress ?? "";
  const headReceivedAt = head?.receivedAt ?? 0;
  const headFolderKind = head?.folderKind ?? "inbox";
  const headAccountId = head?.accountId ?? "";
  const headAccountLabel = head?.accountLabel ?? "";
  const headStarred = head?.starred ?? false;
  const avatarLetter = (headFromName || headFromAddress || "?").trim().slice(0, 1).toUpperCase();
  const detailId = headId;
  // 正文很大时每帧重新拼 HTML 会卡；只有正文或外图开关变化才重建。
  const frame = useMemo(
    () => (detail?.bodyHtml ? frameDocument(detail.bodyHtml, showImages, paper) : ""),
    [detail?.bodyHtml, showImages, paper],
  );
  // 只有正文里真的有外链图片时才占一条拦截提示，纯文字邮件不浪费一行。
  const hasRemoteImages = useMemo(
    () => /<img[^>]+src\s*=\s*["']https?:/i.test(detail?.bodyHtml ?? ""),
    [detail?.bodyHtml],
  );

  // 点「回复」后把输入框滚进视野并聚焦，不等用户自己往下翻。
  useEffect(() => {
    if (!replyOpen) return;
    replyFormRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    const timer = window.setTimeout(() => replyBodyRef.current?.focus(), 120);
    return () => window.clearTimeout(timer);
  }, [replyOpen]);

  // 吸底回复栏：Esc 收起，⌘/Ctrl + Enter 直接发送。
  useEffect(() => {
    if (!replyOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !replyBusy) {
        event.preventDefault();
        setReplyOpen(false);
        setReplyError(null);
        return;
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void sendRef.current();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [replyOpen, replyBusy]);

  // 换邮件时清掉上一封测出的高度，避免新正文套着旧高度闪一下。
  useEffect(() => {
    setFrameHeight(null);
  }, [detailId, paper]);

  // 正文 iframe 只认自己的 contentWindow 发来的高度，别的窗口发什么都不理。
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { type?: string; height?: unknown } | null;
      if (!data || data.type !== "mb-frame-height" || typeof data.height !== "number") return;
      const next = Math.max(80, Math.min(20_000, Math.round(data.height)));
      setFrameHeight((current) => (current === next ? current : next));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // 切邮件 = 结束上一封的回复草稿，避免把内容发给下一位发件人。
  useEffect(() => {
    setReplyOpen(false);
    setReplyBusy(false);
    setReplyError(null);
    setReplyTo(headFromAddress);
    setReplySubject(headSubject ? `Re: ${headSubject}` : "");
    setReplyBody("");
    // 只在换邮件时重置；详情从 summary 换成完整正文不该清掉用户刚输入的回复。
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    if (head) {
      if (!replyTo) setReplyTo(headFromAddress);
      if (!replySubject) setReplySubject(headSubject ? `Re: ${headSubject}` : "");
    }
    setReplyOpen(true);
  };

  const send = async (): Promise<void> => {
    if (!head || replyBusy) return;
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
      accountId: headAccountId,
      to: recipients.addresses,
      subject: replySubject.trim() || (headSubject ? `Re: ${headSubject}` : "Re:"),
      bodyText: replyBody,
      // 串线程要用本地行的 id：主进程据此回查 RFC Message-ID 再写 In-Reply-To。
      replyToMessageId: headId ?? "",
    });
    setReplyBusy(false);
    if (sent) {
      setReplyOpen(false);
      setReplyBody("");
    }
  };
  // 让全局 keydown 始终调用最新的 send（它依赖 head / 正文 / 收件人，不能塞进依赖数组）。
  useEffect(() => {
    sendRef.current = send;
  });

  /** 需要完整详情（正文/附件/分类）的动作等详情回来再启用；回复与归档用列表行就够。 */
  const noMessageId = !detail?.id;

  return (
    <article className="mb-detail" aria-label="邮件阅读区">
      <header className="mb-detail-toolbar">
        <button type="button" className="mb-primary-btn" disabled={!head} onClick={openReply}>
          <UiIcon name="arrow-left" size={12} />
          回复
        </button>
        <button
          type="button"
          className="mb-icon-btn"
          disabled={!head}
          title={headFolderKind === "archive" ? "取消归档" : "归档"}
          aria-label={headFolderKind === "archive" ? "取消归档" : "归档"}
          onClick={onArchive}
        >
          <UiIcon name="archive" size={15} />
        </button>
        <button
          type="button"
          className={headStarred ? "mb-icon-btn is-starred" : "mb-icon-btn"}
          disabled={!head}
          title={headStarred ? "取消星标" : "星标"}
          aria-label={headStarred ? "取消星标" : "星标"}
          aria-pressed={headStarred}
          onClick={onToggleStar}
        >
          <UiIcon name="star" size={15} />
        </button>

        <span className="mb-toolbar-divider" aria-hidden="true" />

        {/* 所有 AI / Dots 动作收进一个下拉，顶栏只留 4 个锚点。 */}
        <details className="mb-ai-menu">
          <summary className="mb-ai-pill" aria-disabled={!detail}>
            <UiIcon name="sparkles" size={12} className="mb-ai-spark" />
            AI
            <UiIcon name="chevron-down" size={10} />
          </summary>
          <div className="mb-ai-pop" role="menu">
            <button type="button" role="menuitem" disabled={!detail || noMessageId || aiBusy} onClick={onDraftReply}>
              {aiBusy ? "起草中…" : "AI 起草回复"}
            </button>
            <button type="button" role="menuitem" disabled={!detail || noMessageId || translating} onClick={onTranslate}>
              {translating ? "翻译中…" : "AI 翻译正文"}
            </button>
            <span className="mb-menu-divider" />
            <button type="button" role="menuitem" disabled={!detail || noMessageId || taskBusy} onClick={onCreateTask}>
              {taskBusy ? "创建中…" : "转成 MyBuddy 任务"}
            </button>
            <button type="button" role="menuitem" disabled={!detail || noMessageId || dotsBusy} onClick={onTrackDots}>
              {dotsBusy ? "提交中…" : "交给 Dots 持续追踪"}
            </button>
          </div>
        </details>

        <span className="mb-toolbar-spacer" />

        <button
          type="button"
          className="mb-icon-btn"
          aria-label="上一封邮件（←）"
          title="上一封（←）"
          disabled={prevDisabled}
          onClick={() => onSelectAdjacent(-1)}
        >
          <UiIcon name="chevron-left" size={15} />
        </button>
        <button
          type="button"
          className="mb-icon-btn"
          aria-label="下一封邮件（→）"
          title="下一封（→）"
          disabled={nextDisabled}
          onClick={() => onSelectAdjacent(1)}
        >
          <UiIcon name="chevron-right" size={15} />
        </button>
      </header>

      {error && <div className="mb-pane-error" role="alert">{error}</div>}
      {!head && !error && (
        <div className="mb-empty-detail">
          {loading ? "正在读取邮件…" : "选择一封邮件开始阅读"}
        </div>
      )}

      {head && (
        <div className="mb-detail-scroll">
          <h2 className="mb-detail-subject">{headSubject || "（无主题）"}</h2>

          {detail && (detail.aiCategory || detail.aiSummary) && (
            <div className="mb-ai-card">
              {detail.aiCategory && <span className="mb-ai-tag">{MAIL_AI_CATEGORY_LABELS[detail.aiCategory]}</span>}
              {detail.aiSummary && <p>{detail.aiSummary}</p>}
            </div>
          )}

          {/* 单行发件人：头像 + 名字 → 所属账号 · 时间；点开才看完整 From/To/Cc。 */}
          <details className="mb-sender-bar">
            <summary>
              <span className="mb-avatar" aria-hidden="true">{avatarLetter}</span>
              <span className="mb-sender-name">{headFromName || headFromAddress}</span>
              <span className="mb-sender-to">
                → {headAccountLabel || "邮箱"}{headFromAddress ? ` · ${headFromAddress}` : ""}
              </span>
              <span className="mb-sender-time">{formatMailDateTime(headReceivedAt)}</span>
            </summary>
            {detail && (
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
            )}
          </details>

          {detail && translation && translation.id === detail.id && (
            <section className="mb-translation" aria-label="AI 译文">
              <header>
                <span className="mb-translation-title">AI 译文</span>
                <button type="button" className="mb-link-btn" onClick={onClearTranslation}>隐藏译文</button>
              </header>
              <p>{translation.text}</p>
            </section>
          )}

          {detail ? (
            <div className="mb-body">
              <div className="mb-body-tools">
                {hasRemoteImages && (
                  <span className="mb-body-tools-label">
                    外部图片默认已拦截（防追踪像素）
                  </span>
                )}
                <span className="mb-body-tools-actions">
                  {hasRemoteImages && (
                    <button
                      type="button"
                      className="mb-link-btn"
                      onClick={() => setShowImages((current) => !current)}
                    >
                      {showImages ? "拦截外部图片" : "显示外部图片"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="mb-link-btn"
                    onClick={() => setPaper((current) => (current === "light" ? "dark" : "light"))}
                  >
                    {paper === "light" ? "深色正文" : "浅色正文"}
                  </button>
                </span>
              </div>
              {detail.bodyHtml ? (
                <iframe
                  ref={frameRef}
                  className="mb-body-frame"
                  title={`邮件正文：${detail.subject || "无主题"}`}
                  srcDoc={frame}
                  // 只放行脚本用于高度上报；沙箱不给同源权限，脚本读不到宿主。
                  sandbox="allow-scripts"
                  referrerPolicy="no-referrer"
                  scrolling="no"
                  style={frameHeight ? { height: `${frameHeight}px` } : undefined}
                />
              ) : (
                <pre className="mb-body-text">{detail.bodyText?.trim() || "（没有可显示的正文）"}</pre>
              )}
            </div>
          ) : (
            // 头部与操作栏已经用列表行渲染出来了，正文区只放骨架：不闪白、也不挤动布局。
            <div className="mb-body mb-body-skeleton" role="status" aria-live="polite" aria-label="正在加载邮件正文">
              <span className="mb-skeleton-line" />
              <span className="mb-skeleton-line" />
              <span className="mb-skeleton-line mb-skeleton-line--short" />
            </div>
          )}
          {detail?.bodyTruncated && <p className="mb-note">正文已截断，只显示前一部分内容。</p>}

          {detail && detail.attachments.length > 0 && (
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

        </div>
      )}

      {/* 吸底快捷回复：固定在阅读区底部，点「回复」立刻可见，不用滚到正文末尾。 */}
      {replyOpen && head && (
        <form
          className="mb-reply-dock"
          ref={replyFormRef}
          aria-label="快捷回复"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <div className="mb-reply-dock-head">
            <span>回复 {headFromName || headFromAddress}</span>
            <button
              type="button"
              className="mb-icon-btn"
              aria-label="收起回复（Esc）"
              title="收起（Esc）"
              disabled={replyBusy}
              onClick={() => { setReplyOpen(false); setReplyError(null); }}
            >
              ×
            </button>
          </div>
          {aiDraft?.fallback && aiDraft.id === headId && (
            <p className="mb-reply-hint" role="note">
              模型暂不可用，已填入本地模板草稿；请按实际情况修改后再发送。
            </p>
          )}
          {/* 和效果图一致：吸底栏只留正文输入，收件人/主题取自当前邮件。 */}
          <p className="mb-reply-dock-meta" title={`${replyTo} · ${replySubject}`}>
            收件人 {replyTo || "（未填）"} · {replySubject || "（无主题）"}
          </p>
          <textarea
            ref={replyBodyRef}
            className="mb-reply-textarea"
            value={replyBody}
            aria-label="回复正文"
            placeholder="写回复内容…（⌘/Ctrl + Enter 发送，Esc 收起）"
            onChange={(event) => setReplyBody(event.target.value)}
          />
          {replyError && <div className="mb-dialog-error" role="alert">{replyError}</div>}
          <div className="mb-reply-dock-foot">
            <button type="button" className="mb-link-btn" disabled={replyBusy} onClick={() => { setReplyOpen(false); setReplyError(null); }}>
              取消
            </button>
            <button type="submit" className="mb-primary-btn" disabled={replyBusy}>
              {replyBusy ? "发送中…" : "发送"}
            </button>
          </div>
        </form>
      )}
    </article>
  );
}

export default memo(MailDetailView);
