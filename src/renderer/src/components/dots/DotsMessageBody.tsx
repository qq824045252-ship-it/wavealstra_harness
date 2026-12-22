import { lazy, Suspense, useMemo } from "react";
import { extractDotsCardFromMarkdown, hasDotsCardMarker } from "@shared/dots-resident-card";
import type { ChatMarkdownProps } from "../chat/ChatMarkdown";
import { DotsResidentCard } from "@mybuddy/shared/components/dots/DotsResidentCard";

const ChatMarkdown = lazy(() => import("../chat/ChatMarkdown"));

interface Props {
  text: string;
  streaming?: boolean;
  replySources?: ChatMarkdownProps["replySources"];
  /** Dots / Bot 对话不能借用当前普通任务的文件索引；不传就沿用 ChatMarkdown 默认行为。 */
  resolveTaskFiles?: boolean;
}

/**
 * Dots 消息正文：带常驻卡片标记就渲染固定卡片，否则（含历史消息）照旧走 Markdown。
 *
 * 卡片是隐藏标记里的结构化负载，渲染前先从正文里摘掉；取下失败或负载畸形时退回
 * 纯 Markdown，绝不把裸 JSON 甩给用户。
 */
export function DotsMessageBody({ text, streaming, replySources, resolveTaskFiles }: Props): React.JSX.Element {
  const parsed = useMemo(() => (hasDotsCardMarker(text) ? extractDotsCardFromMarkdown(text) : null), [text]);
  const markdown = parsed ? parsed.cleanMarkdown : text;
  const markdownBody = markdown ? (
    <Suspense fallback={<span className="md-chat-fallback">{markdown}</span>}>
      <ChatMarkdown
        text={markdown}
        streaming={Boolean(streaming)}
        replySources={replySources}
        {...(resolveTaskFiles === undefined ? {} : { resolveTaskFiles })}
      />
    </Suspense>
  ) : null;
  if (parsed?.card) {
    // 任务派发卡是回执摘要，模型写的说明正文还要留在卡片下方。
    if (parsed.card.kind === "task_dispatch" && markdownBody) {
      return <><DotsResidentCard card={parsed.card} />{markdownBody}</>;
    }
    return <DotsResidentCard card={parsed.card} />;
  }
  return <>{markdownBody}</>;
}
