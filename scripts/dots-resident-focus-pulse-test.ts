/**
 * #26 专注统计：应用分组、空闲暂停、忽略列表、(day, app) 累加。
 */
import { FocusPulseResident, categorize, type ActiveWindow, type FocusBucket, type FocusStore } from "../src/main/dots/residents/FocusPulseResident";
import { parseWindowsForeground } from "../src/main/platform/foreground-window";
import { normalizeDotsFocusPulse } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const window = (app: string, title = ""): ActiveWindow => ({ app, title, idle: false });
check("编辑器归为编码", categorize(window("Code.exe", "app.ts")) === "coding");
check("会议应用归为会议", categorize(window("ms-teams.exe")) === "meeting");
check("聊天应用归为沟通", categorize(window("WeChat.exe")) === "communication");
check("浏览器归为浏览", categorize(window("chrome.exe")) === "browsing");
check("浏览器标题里有 VS Code 也不算编码", categorize(window("chrome.exe", "Visual Studio Code - GitHub")) === "browsing");
check("CAD 归为设计", categorize(window("CrownCAD", "托辊架")) === "design");
check("表格归为文档", categorize(window("EXCEL.EXE", "方案清单.xlsx")) === "office");
check("无法归类落到 other", categorize(window("calc.exe", "计算器")) === "other");

// Windows 解析：标题自带 | 时不能把 idleText 切歪（真实窗口标题常见 "GitHub | wavealstra_harness"）。
const withPipe = parseWindowsForeground("chrome|GitHub | wavealstra_harness|12\r\n");
check("标题含 | 时整段还原", withPipe?.app === "chrome" && withPipe.title === "GitHub | wavealstra_harness");
check("标题含 | 时空闲秒数仍正确", withPipe?.idle === false);
check("空闲超过 300 秒判为 idle", parseWindowsForeground("Code|app.ts|420")?.idle === true);
check("空输出返回 undefined", parseWindowsForeground("\r\n") === undefined);

const now = Date.parse("2026-12-05T10:00:00Z");
const buckets: FocusBucket[] = [];
const store: FocusStore = {
  add: (day, app, category, seconds) => {
    void day;
    const existing = buckets.find(bucket => bucket.app === app);
    if (existing) { existing.seconds += seconds; existing.category = category; }
    else buckets.push({ app, category, seconds });
  },
  today: (_day, limit) => buckets.slice().sort((left, right) => right.seconds - left.seconds).slice(0, limit),
};
const settings = normalizeDotsFocusPulse({ enabled: true, sampleSeconds: 30, ignore: ["password"] });
let current: ActiveWindow | undefined = window("Code.exe", "focus.ts");
const resident = () => new FocusPulseResident({ settings: () => settings, store, now: () => now,
  reader: async () => current });

const first = await resident().sample();
check("采样计入编码时长", first.counted && first.category === "coding" && buckets[0]!.seconds === 30);

current = { app: "Code.exe", title: "focus.ts", idle: true };
const idle = await resident().sample();
check("空闲/锁屏不累计", !idle.counted && buckets[0]!.seconds === 30);

current = window("KeePass.exe", "password manager");
const ignored = await resident().sample();
check("命中忽略列表不累计", !ignored.counted && buckets.length === 1);

current = window("Code.exe", "focus.ts");
await resident().sample();
check("同一应用累加到同一桶", buckets[0]!.seconds === 60 && buckets.length === 1);

const selfTest = await resident().selfTest();
check("自检报告当前应用与今日分钟", selfTest.status === "pass" && selfTest.summary.includes("1 分钟"));
check("自检样例带应用与中文分组", (selfTest.samples?.[0]?.subtitle === "编码"));

const read = await resident().read() as { totalMinutes: number; apps: Array<{ app: string; minutes: number; label: string }>;
  categories: Array<{ category: string; label: string; minutes: number }> };
check("对话读取给出总时长", read.totalMinutes === 1);
check("对话读取按应用与中文分组给出分钟", read.apps[0]!.app === "Code.exe" && read.apps[0]!.minutes === 1
  && read.apps[0]!.label === "编码" && read.categories[0]!.category === "coding");
check("自检回执带专注统计卡", selfTest.card?.kind === "focus_stats" && selfTest.card.totalMinutes === 1
  && (selfTest.card.topApps?.length ?? 0) > 0);
const readCard = (read as { card?: { kind: string; totalMinutes: number; topApps: Array<{ app: string; minutes: number }> } }).card;
check("对话读取回执带同一张专注卡", readCard?.kind === "focus_stats" && readCard.totalMinutes === 1
  && readCard.topApps[0]?.app === "Code.exe");

// 本地日期分桶：本地 00:30 属于当天，不能按 UTC 算到前一天。
let storedDay = "";
const midnight = new Date(2026, 11, 5, 0, 30, 0, 0).getTime();
const dayStore: FocusStore = { add: day => { storedDay = day; }, today: () => [] };
await new FocusPulseResident({ settings: () => settings, store: dayStore, now: () => midnight,
  reader: async () => window("Code.exe", "focus.ts") }).sample();
check("按本地日期分桶", storedDay === "2026-12-05");

const disabled = new FocusPulseResident({ settings: () => ({ ...settings, enabled: false }), store, now: () => now, reader: async () => current });
check("默认关闭时自检 fail 并说明原因", (await disabled.selfTest()).status === "fail");
const noReader = new FocusPulseResident({ settings: () => settings, store, now: () => now });
check("没有平台读取实现时如实说明", (await noReader.selfTest()).status === "warn"
  && (await noReader.selfTest()).summary.includes("没有窗口读取实现"));

console.log(`\ndots-resident-focus-pulse: ${passed} checks PASS`);
