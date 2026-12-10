import type { MailDraftContext } from "./MailSyncService";

/**
 * 邮件 AI 起草的提示词与上下文渲染。
 *
 * 这里只有纯函数，模型调用在 `AgentService.generateMailDraft`；
 * 拆开是为了让提示词可单测，也避免邮箱模块直接依赖 agent 运行时。
 */
export const MAIL_DRAFT_SYSTEM_PROMPT = [
  "你是 MyBuddy 的邮件助手，替用户起草中文邮件回复。",
  "只输出邮件正文：不要写主题行、不要写「回复：」前缀、不要用 Markdown 标题或列表符号。",
  "直接回应用户给出的要点；没有给出的信息（金额、时间、承诺、人名）一律不要编造。",
  "需要对方确认的地方，用一句话明确提问。",
  "语气克制、具体，长度控制在 5 行以内；结尾不需要签名档。",
].join("\n");

const TONE_LABELS: Record<MailDraftContext["tone"], string> = {
  concise: "简洁直接",
  friendly: "友好但不啰嗦",
  formal: "正式商务",
};

/** 正文超过这个长度就只取开头，避免把整封长邮件塞进提示词。 */
const BODY_CONTEXT_LIMIT = 1_200;

export function renderMailDraftContext(context: MailDraftContext): string {
  const body = (context.body ?? "").replace(/\r/g, "").trim();
  const excerpt = body.length > BODY_CONTEXT_LIMIT ? `${body.slice(0, BODY_CONTEXT_LIMIT)}…` : body;
  const lines = [
    `发件人：${context.from || "（未知）"}`,
    `主题：${context.subject || "（无主题）"}`,
    `语气：${TONE_LABELS[context.tone] ?? TONE_LABELS.concise}`,
  ];
  const intent = context.intent?.trim();
  if (intent) lines.push(`用户希望回复的要点：${intent}`);
  lines.push("", "原始正文：", excerpt || "（正文为空，只有主题）");
  return lines.join("\n");
}
