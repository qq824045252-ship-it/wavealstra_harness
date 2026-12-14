/**
 * 复盘板块的格式化：紧急待办要有时间语义，邮箱只报最近 24 小时，专注要落到应用上。
 */
import {
  formatDuration, formatFocusBriefing, formatMailBriefing, formatUrgentTodos,
} from "../src/main/dots/briefing/BriefingFormats";

let passed = 0;
const check = (label: string, condition: boolean, detail?: string): void => {
  if (!condition) throw new Error(`✗ ${label}${detail === undefined ? "" : `\n${detail}`}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = new Date(2026, 11, 11, 21, 30, 0, 0).getTime();
const at = (day: number, hour = 9, minute = 0): number => new Date(2026, 11, day, hour, minute).getTime();

// ---------------------------------------------------------------- 紧急待办
const overdue = { title: "海关取卡", dueAt: at(8, 0), note: "到海关取卡，一周内" };
const todayDateOnly = { title: "恒逸微量水18套方案完成", dueAt: at(11, 0) };
const todayTimed = { title: "给客户回电话", dueAt: at(11, 18), note: "客户要的是改造后的报价单" };
const future = { title: "下季度预算", dueAt: at(15, 0) };
const noDue = { title: "Dots · Dream · AI热点新闻" };

const urgent = formatUrgentTodos([overdue, todayDateOnly, todayTimed, future, noDue], now);
check("只把今天到期/逾期的算紧急", urgent.includes("3 条到期"));
check("每条待办占一行", urgent.split("\n").filter(line => line.startsWith("- ")).length === 3, urgent);
check("逾期按天数标注，并带一句正文", urgent.includes("- 海关取卡（逾期 3 天）— 到海关取卡，一周内"), urgent);
check("只填日期的待办写「今天到期」", urgent.includes("恒逸微量水18套方案完成（今天到期）"));
check("带时间的写具体时刻", urgent.includes("给客户回电话（今天 18:00 到期）"));
check("按到期时间从早到晚", urgent.indexOf("海关取卡") < urgent.indexOf("恒逸") && urgent.indexOf("恒逸") < urgent.indexOf("给客户"));
check("没排期的列出标题而不是只报数",
  urgent.includes("另有 2 条没排期：下季度预算、Dots · Dream · AI热点新闻"), urgent);
check("没有到期时也不把没排期的藏起来",
  formatUrgentTodos([future, noDue], now) === "今天没有到期或逾期的待办\n另有 2 条没排期：下季度预算、Dots · Dream · AI热点新闻");
check("一条都没有时也如实说", formatUrgentTodos([], now) === "今天没有到期或逾期的待办");
check("正文摘要过长会截断，不把一行撑成一段",
  (formatUrgentTodos([{ title: "长正文", dueAt: at(11, 0), note: "很长的一句话".repeat(30) }], now).split("\n")[1] ?? "").length < 100);
check("超过四条只报剩下的条数",
  formatUrgentTodos([1, 2, 3, 4, 5].map(index => ({ title: `事 ${index}`, dueAt: at(11, index) })), now).includes("- 还有 1 条没列出"));

// ---------------------------------------------------------------- 邮箱
const mails = [
  { subject: "回复：HGS微量水分析仪41AT-22003处理进度", from: "张工", receivedAt: at(11, 20), unread: true },
  { subject: "Re: 回复：HGS微量水分析仪41AT-22003处理进度", from: "张工", receivedAt: at(11, 19), unread: false },
  { subject: "回复：回复：HGS微量水分析仪41AT-22003处理进度", from: "张工", receivedAt: at(11, 18), unread: false },
  { subject: "海关取卡", from: "李工", receivedAt: at(10, 22, 30), unread: false },
  { subject: "上周的旧邮件", from: "王工", receivedAt: at(9, 9), unread: true },
];
const mailText = formatMailBriefing(mails, now) ?? "";
check("只报最近 24 小时", mailText.includes("最近 24 小时 4 封") && !mailText.includes("上周的旧邮件"));
check("未读单独计数", mailText.includes("（未读 1）"));
check("同主题合并成一条", mailText.includes("同主题 3 封") && (mailText.match(/HGS微量水分析仪/gu) ?? []).length === 1);
check("带时间与发件人", mailText.includes("20:00 张工："));
check("跨天用「昨天」", mailText.includes("昨天 22:30 李工：海关取卡"));
check("没有新邮件就不出现", formatMailBriefing([mails[4]!], now) === undefined);
check("条数上限生效", (formatMailBriefing(mails, now, { limit: 1 }) ?? "").split("\n").length === 2);

// ---------------------------------------------------------------- 专注
const focus = formatFocusBriefing({
  totalMinutes: 489,
  categories: [{ label: "其他", minutes: 461 }, { label: "沟通", minutes: 28 }],
  apps: [{ app: "CrownCAD", minutes: 440 }, { app: "微信", minutes: 28 }],
}, now) ?? "";
check("总时长用小时+分钟", focus.includes("今天 8 小时 9 分（截至 21:30）"));
check("分类写中文名", focus.includes("分类：其他 7 小时 41 分、沟通 28 分"));
check("落到具体应用", focus.includes("主要应用：CrownCAD 7 小时 20 分、微信 28 分"));
check("不足一小时只写分钟", formatFocusBriefing({ totalMinutes: 45, categories: [{ label: "编码", minutes: 45 }],
  apps: [{ app: "Code", minutes: 45 }] }, now)?.includes("今天 45 分钟（") === true);
check("没有记录时如实说", formatFocusBriefing({ totalMinutes: 0, categories: [], apps: [] }, now) === "今天还没有专注记录。");
check("缺报告也不报错", formatFocusBriefing(undefined, now) === "今天还没有专注记录。");

check("时长格式：整小时不带分钟", formatDuration(120) === "2 小时");
check("时长格式：分钟粒度", formatDuration(61) === "1 小时 1 分" && formatDuration(0) === "0 分钟");

console.log(`\ndots-briefing-formats: ${passed} checks PASS`);
