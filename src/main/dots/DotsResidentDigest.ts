import { encodeDotsCardMarker, type DotsResidentCard } from "../../shared/dots-resident-card";
import type { DotsResidentSourceId } from "../../shared/dots-settings";

/**
 * 常驻回执的「先消化再回答」契约。
 *
 * `dots_resident_read` 回的是给模型读的原始数据：英文键名、id、ISO 时间、逐时数组。
 * 原样念给用户就是复述，所以回答前必须先提炼：只挑能回答这一问的条目 → 用用户的话
 * 重写 → 按「一句话结论 + 列表」排版。
 *
 * `dotsResidentAnswers` 是每个来源的默认答题重点，随回执一起交给模型（见
 * `dotsResidentMaterial`）。类型是完整的 Record，新增来源时 TypeScript 会强制补一行，
 * 避免新能力又退回成念回执。
 */
export const dotsResidentAnswers: Record<DotsResidentSourceId, { label: string; focus: string }> = {
  gmail: { label: "Gmail", focus: "默认先说谁发的、什么事、要不要回，按时间从新到旧。" },
  calendar: { label: "Google 日历", focus: "默认先说下一场几点、和谁、要准备什么，其余按时间排。" },
  rss: { label: "RSS 订阅", focus: "内容直接来自订阅源，直接搬过来即可：默认先说哪条值得点开、新在哪；回答末尾原样带上回执里的 rss 卡片标记（卡片就是全部条目与摘要），不要改写卡片，也不要自己另写摘要；只有用户指名订阅时才传 subscription。即使上下文里已有早报链接，也必须先用本工具读取，禁止改用 dots_web_fetch 抓取或自己总结。" },
  dream: { label: "Dream 探索", focus: "默认先说这轮发现什么、为什么值得看，没有新内容就直说。" },
  weather: { label: "天气", focus: "默认先说气温、体感、降水概率和要不要带伞；用户要看细节时，24 小时里的降温/降雨峰值、湿度与阵风都可以给。" },
  usage: { label: "模型用量", focus: "默认先说今天花了多少、占预算几成，正常一句带过，超限才展开明细。" },
  clipboard: { label: "剪贴板", focus: "默认先说最近复制了什么、能不能直接用，只给摘要，不贴原文。" },
  "workspace-hygiene": { label: "工作区卫生", focus: "默认先说哪个仓库不干净、差什么，干净的仓库一句带过。" },
  "memory-gardener": { label: "记忆园丁", focus: "默认先说哪些记忆可能过期或重复、建议怎么处理，别声称已经改过。" },
  github: { label: "GitHub", focus: "默认先说哪个仓库有动静（发布、PR、Issue、CI）、新版本改了什么、要不要看，按仓库分组。" },
  imap: { label: "邮箱", focus: "默认先说谁发来的、主题、要不要回，要正文时给要点而不是全文。" },
  "meeting-prep": { label: "会前备忘", focus: "默认先说下一场几点、和谁、该提前看哪条邮件或记忆。" },
  "waiting-for": { label: "未回音跟进", focus: "默认先说哪些事等太久、发给谁、等了多久，先说过期的。" },
  renewals: { label: "到期台账", focus: "默认先说最近哪几项到期、还差几天、多少钱，按剩余天数排。" },
  "im-digest": { label: "IM 摘要", focus: "默认先说谁在找你、什么事、要不要回，只留值得打断的消息。" },
  "focus-pulse": { label: "专注统计", focus: "默认先说今天专注多久、花在什么上；用户要明细时列出 Top 应用和各分类分钟数。" },
  "daily-briefing": { label: "晨报与复盘", focus: "按分节保留全部非空条目，并说明哪些来源本次没取到；没内容的板块不提。" },
};

/**
 * 查回常驻数据后的回答规则，作为 Dots 系统提示词的 runtime 段（用户改不了，也不会随
 * 提示词分类被覆盖）。这里只写「怎么消化」和「怎么排版」，各来源的具体重点在回执里随
 * `dotsResidentAnswers` 一起给。
 */
export const dotsResidentDigestPrompt = [
  "查回常驻能力的数据后，先自己消化，再回答。",
  "- 回执是素材不是成品：先看用户问的是哪一项、要什么答案，只挑出能回答的几条，合并同一件事，按时间或重要性排序。",
  "- 用用户能直接读的话重写：第一句给结论或现状；需要展开时按主题分小段或列表，一项一行。数字带单位，时间说成本地口语（今天 15:30、周三上午），不出现 JSON、英文字段名、内部 id 和状态码，也不逐条翻译回执；用户点名要 id 或原始数据时除外。",
  "- 空值、默认值、内部字段不写；某项没开启、没连接或没有新内容，一句话说明现状和下一步。",
  "- 优先列关键项；用户需要明细时完整列出（回执里已有的应用、分类、分节条目都可以给），不要为了短而砍掉用户要看的数字。被问到有哪些常驻能力时，按信息、事务、工程分组一两句概括，不念功能清单。",
  "- 多条信息按「对象：结论」写，例如「李工：等你确认交付日期」。整段连续文字、表格和代码块都不适合直接搬运回执。",
].join("\n");

/**
 * 回执前的宿主注：明确「这是素材」，并附上该来源的默认答题重点。
 * 放在 JSON 之前，模型读数据时第一眼就知道该怎么用，而不是把字段挨个翻译。
 */
export function dotsResidentMaterial(source: DotsResidentSourceId, payload: unknown, card?: DotsResidentCard): string {
  const { label, focus } = dotsResidentAnswers[source];
  const material = `（宿主注：${label}的原始回执，只作素材，不要整段转述。${focus}）\n${JSON.stringify(payload)}`;
  // 固定卡片：标记附在回执末尾，模型照指令原样带回回答末尾即可渲染成卡片；
  // 标记是隐藏注释，模型万一漏带也只退回 Markdown，不会把 JSON 甩给用户。
  return card ? material + encodeDotsCardMarker(card) : material;
}
