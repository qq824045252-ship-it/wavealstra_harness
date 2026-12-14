/**
 * 发布说明的「这版改了什么」。
 *
 * GitHub Release 的 `body` 是整篇 Markdown：升级须知、本版变化、下载与验证几节混在一起，
 * 动辄几千字。常驻推送只能给它一两行——用户要的是「这版改了什么」，不是整篇更新日志。
 *
 * 所以这里只做一件事：找到「本版变化」小节，取前几条加粗标题，拼成一句
 * `记忆系统 Phase 1–3、白盒记忆条与纠偏、记忆召回升级等`。取不到就返回 undefined，
 * 让上游只留版本号和日期——宁可不写，也不把「完整更新日志见发布页」这类空话当内容。
 */

/** 「本版变化」这类小节的标题关键词；升级须知、下载与验证都不算。 */
const sectionHeading = /(本版变化|本版更新|更新内容|更新日志|变更内容|主要变化|版本变化|新增与修复|changelog|what'?s changed|changes|highlights)/i;
const headingLine = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/;
const bulletLine = /^\s{0,3}[-*+]\s+(.*\S)\s*$/;
/** 一句里最多点几个变化；再多就该去发布页看。 */
const maxTopics = 4;
/** 单个变化标题的长度上限：只留「名字」，不留它后面那段说明。 */
const topicLimit = 40;
/** 整句上限。超出就少点几个，不在词中间切。 */
const summaryLimit = 72;

/** 去掉行内 Markdown：图片、链接、行内代码、加粗、HTML 与转义符。 */
function plainInline(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[*_~`]+/g, "")
    .replace(/\\(.)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 一条 bullet 的「主题」= 冒号或括号之前那截。
 * `**记忆系统 Phase 1–3**：Dots 与 Task/空间分层隔离` → `记忆系统 Phase 1–3`。
 */
function topicOf(bullet: string): string {
  const plain = plainInline(bullet);
  const lead = plain.split(/[：:（(，,。；;]/)[0]?.trim() ?? "";
  return (lead || plain).slice(0, topicLimit);
}

/** 单个主题就超长时，退一步在「、」处断开，不硬切词。 */
function fitTopic(topic: string, room: number): string {
  if (topic.length <= room) return topic;
  const head = topic.slice(0, room);
  const cut = Math.max(head.lastIndexOf("、"), head.lastIndexOf(" "));
  return cut >= 8 ? head.slice(0, cut) : head;
}

/** 主题们 → 一句话；放不下的用「等」收尾，不把句子从中截断。 */
function joinTopics(topics: readonly string[]): string | undefined {
  const parts: string[] = [];
  let used = 0;
  for (const topic of topics) {
    if (parts.length >= maxTopics) break;
    const separator = parts.length ? 1 : 0;
    if (used + separator + topic.length > summaryLimit) break;
    parts.push(topic);
    used += separator + topic.length;
  }
  if (!parts.length) {
    const first = topics[0];
    return first ? fitTopic(first, summaryLimit) : undefined;
  }
  return parts.join("、") + (topics.length > parts.length ? "等" : "");
}

/** `Full Changelog` 之类由 GitHub 自动追加的行不含「改了什么」，跳过。 */
const isFiller = (line: string): boolean => /full changelog|^see |^and |^\*\*?full/i.test(plainInline(line));

/**
 * 从 Release 正文里摘出这版改了什么的短句。
 * @param body Release `body`（Markdown，可能为空）
 * @returns 一句变化摘要；正文没有可用内容时返回 undefined
 */
export function releaseChangeSummary(body: string | undefined): string | undefined {
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").split("\n");
  const sectionAt = lines.findIndex(line => {
    const heading = headingLine.exec(line)?.[1];
    return Boolean(heading) && sectionHeading.test(heading!);
  });

  const topics: string[] = [];
  const collect = (line: string): void => {
    const bullet = bulletLine.exec(line)?.[1];
    if (!bullet || isFiller(bullet)) return;
    const topic = topicOf(bullet);
    if (topic && !topics.includes(topic)) topics.push(topic);
  };

  if (sectionAt >= 0) {
    for (const line of lines.slice(sectionAt + 1)) {
      if (headingLine.test(line)) break;
      collect(line);
    }
  } else {
    // 没有标准小节标题：只看第一组连续的 bullet，别抓到「下载与验证」里的清单。
    let started = false;
    for (const line of lines) {
      if (bulletLine.test(line)) {
        started = true;
        collect(line);
        continue;
      }
      if (started && line.trim()) break;
    }
  }

  if (topics.length) return joinTopics(topics);

  // 没有 bullet：取小节里第一句能读的正文。
  const fallback = lines.slice(sectionAt >= 0 ? sectionAt + 1 : 0)
    .map(line => plainInline(line))
    .find(line => line && !headingLine.test(line) && !isFiller(line));
  return fallback ? fallback.slice(0, summaryLimit) : undefined;
}

/** `published_at` → `12-06`；解析不出来就不写。 */
export function releaseDate(publishedAt: string | undefined, now = Date.now()): string | undefined {
  if (!publishedAt) return;
  const at = Date.parse(publishedAt);
  if (!Number.isFinite(at) || at > now + 24 * 60 * 60_000) return;
  const date = new Date(at);
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
