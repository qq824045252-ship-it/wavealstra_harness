/** 邮件正文一键翻译的提示词。模型调用仍在 AgentService，这里只拼提示。 */
export const MAIL_TRANSLATE_SYSTEM_PROMPT = [
  "你是邮件翻译。把用户给的邮件正文完整翻译成简体中文。",
  "要求：只输出译文，不要总结、不要加解释、不要保留原文；保留链接、邮箱地址、金额、日期和专有名词。",
  "如果原文已经是中文，直接输出：原文为中文，无需翻译。",
].join("\n");

/** 正文超过这个长度就截断，避免把整封长邮件塞进一次翻译。 */
const TRANSLATE_LIMIT = 6_000;

export function renderTranslateInput(input: { subject: string; text: string; target: string }): string {
  const body = (input.text ?? "").replace(/\r/g, "").trim();
  const excerpt = body.length > TRANSLATE_LIMIT ? `${body.slice(0, TRANSLATE_LIMIT)}…` : body;
  return [
    `目标语言：${input.target || "简体中文"}`,
    `主题：${input.subject || "（无主题）"}`,
    "",
    "正文：",
    excerpt || "（正文为空）",
  ].join("\n");
}
