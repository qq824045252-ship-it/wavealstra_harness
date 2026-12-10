import { resolveDotsMemoryLimits, type DotsMemoryLimits } from "./dots-limits";
import { normalizeDotsGoogleRules, type DotsGoogleRules } from "./dots-google";
import { normalizeDreamSettings, normalizeRssSubscriptions, type DreamSettings, type RssSubscription } from "./dots-discovery";
import {
  normalizeDotsClipboard, normalizeDotsMemoryGardener, normalizeDotsMultiRepoPulse,
  normalizeDotsGitHub, normalizeDotsUptime, normalizeDotsUsageBudget, normalizeDotsWeather,
  normalizeDotsWebWatch, normalizeDotsWorkspaceHygiene, normalizeDotsFolderWatcher,
  normalizeDotsProcessWatch, normalizeDotsLogWatch,
  normalizeDotsImap, normalizeDotsMeetingPrep, normalizeDotsWaitingFor,
  normalizeDotsRenewal, normalizeDotsParcel, normalizeDotsImDigest,
  normalizeDotsMediaFeed, normalizeDotsReadLater, normalizeDotsQuickDrop,
  normalizeDotsFocusPulse, normalizeDotsDailyBriefing,
  type DotsClipboardSettings, type DotsMemoryGardenerSettings, type DotsMultiRepoPulseSettings,
  type DotsGitHubSettings, type DotsUptimeSettings, type DotsUsageBudgetSettings, type DotsWeatherSettings,
  type DotsWebWatchSettings, type DotsWorkspaceHygieneSettings, type DotsFolderWatcherSettings,
  type DotsProcessWatchSettings, type DotsLogWatchSettings,
  type DotsImapSettings, type DotsMeetingPrepSettings, type DotsWaitingForSettings,
  type DotsRenewalSettings, type DotsParcelSettings, type DotsImDigestSettings,
  type DotsMediaFeedSettings, type DotsReadLaterSettings, type DotsQuickDropSettings,
  type DotsFocusPulseSettings, type DotsDailyBriefingSettings,
} from "./dots-residents";

/** Dots 提示词编辑器每个输入框的字符上限。 */
export const maxDotsPromptChars = 8000;
export const DOTS_DESKTOP_PREVIEW = "dots_desktop_preview";
export const DOTS_RESIDENT_READ = "dots_resident_read";
export const DOTS_RESIDENT_MANAGE = "dots_resident_manage";
export const DOTS_WEB_SEARCH = "dots_web_search";
export const DOTS_WEB_FETCH = "dots_web_fetch";
export const DOTS_GITHUB_SEARCH = "dots_github_search";
export const dotsResidentSources = ["gmail", "calendar", "rss", "dream", "weather", "usage", "clipboard",
  "workspace-hygiene", "repo-pulse", "memory-gardener", "github", "web-watch", "uptime",
  "folder-watch", "process-watch", "log-watch", "imap", "meeting-prep", "waiting-for",
  "renewals", "parcel", "im-digest", "media-feed", "read-later", "quick-drop",
  "focus-pulse", "daily-briefing"] as const;
export type DotsResidentSourceId = typeof dotsResidentSources[number];
export const dotsSummaryInterval = { defaultSeconds: 15, minSeconds: 1, maxSeconds: 86_400 } as const;

export const dotsPromptCategories = [
  { id: "role", label: "身份与办事范围", description: "Dots 是谁，什么时候直接答或交办。" },
  { id: "sources", label: "查资料与文件", description: "先查什么，什么时候继续找或移交。" },
  { id: "memory", label: "记忆与偏好", description: "怎么查旧事、用偏好和保存长期记忆。" },
  { id: "tasks", label: "交办与跟进", description: "怎么交办、接续原任务和定时跟进。" },
  { id: "delivery", label: "回复与交付", description: "什么时候汇报、在哪里交付成果。" },
] as const;

export type DotsPromptCategoryId = typeof dotsPromptCategories[number]["id"];
export type DotsPromptSections = Partial<Record<DotsPromptCategoryId, string>>;

export const dotsCapabilityOptions = [
  { id: "taskControl", label: "委派和接续任务", description: "新建或接续普通任务、转发答复和恢复执行。关闭后仍可暂停或停止任务。" },
  { id: "spaceManagement", label: "管理工作空间", description: "绑定目录、创建子空间和重命名空间。" },
  { id: "workspaceReading", label: "读取文件和资料", description: "浏览工作空间目录，搜索资料并读取内容。" },
  { id: "webAccess", label: "联网检索", description: "在对话里搜索互联网、读取网页正文和搜索 GitHub，不需要先指定工作空间。" },
  { id: "desktopPreview", label: "桌面预览", description: "根据本轮指令，在已授权工作空间启动已有的 MyBuddy 工作树预览，并核对版本和截图。" },
  { id: "residentReads", label: "常驻工具调用", description: "允许 Dots 在对话里直接使用已配置的常驻能力。后台推送按各自的设置运行。" },
  { id: "scheduling", label: "定时计划和文件订阅", description: "让 Dots 新建、修改或恢复定时计划与文件订阅。关闭后仍可查看、暂停或取消已有计划。" },
  { id: "answerRouting", label: "调度", description: "允许 Dots 按保存的流程和规则为本轮对话选择处理方式，并使用对话中的规则工具。" },
  { id: "memoryTools", label: "记忆工具", description: "允许 Dots 主动查询、保存、更正和遗忘统一记忆。" },
  { id: "todoInbox", label: "待办收件箱", description: "允许 Dots 在对话里查看和整理你的待办。只读查询不会改动未读状态。" },
] as const;

export type DotsCapability = typeof dotsCapabilityOptions[number]["id"];
export const dotsOperations = {
  find_tasks: ["taskControl", "查找任务"], task: ["taskControl", "查看任务详情"], deliveries: ["taskControl", "查找任务成果"],
  execution_configs: ["taskControl", "查看可用执行配置"],
  delegate: ["taskControl", "委派普通任务"], steer: ["taskControl", "修改运行中的要求"],
  defer: ["taskControl", "记下待追加要求"],
  follow_up: ["taskControl", "追问原任务"],
  track: ["taskControl", "交给 Dots 追踪"], untrack: ["taskControl", "取消 Dots 追踪"],
  resume: ["taskControl", "恢复事项"], answer: ["taskControl", "转发对阻塞问题的回答"],
  spaces: ["spaceManagement", "列出空间"], bind: ["spaceManagement", "绑定文件夹"],
  create_space: ["spaceManagement", "创建子空间"], rename: ["spaceManagement", "重命名空间"],
  files: ["workspaceReading", "浏览目录"], read_file: ["workspaceReading", "读取文件内容"],
  materials: ["workspaceReading", "搜索资料库"], read_material: ["workspaceReading", "读取资料及历史版本"],
  [DOTS_WEB_SEARCH]: ["webAccess", "联网搜索"], [DOTS_WEB_FETCH]: ["webAccess", "读取网页正文"],
  [DOTS_GITHUB_SEARCH]: ["webAccess", "搜索 GitHub"],
  [DOTS_DESKTOP_PREVIEW]: ["desktopPreview", "打开并核对桌面预览"],
  [DOTS_RESIDENT_MANAGE]: ["residentReads", "在对话里配置常驻清单与随手记"],
  "resident.gmail": ["residentReads", "查询 Gmail 邮箱"], "resident.calendar": ["residentReads", "查询 Google 日历"],
  "resident.rss": ["residentReads", "读取 RSS 订阅"], "resident.dream": ["residentReads", "查看和运行 Dream 探索"],
  "resident.weather": ["residentReads", "查询天气与预警"], "resident.usage": ["residentReads", "查看模型用量与预算"],
  "resident.clipboard": ["residentReads", "检索剪贴板摘要"],
  "resident.workspace-hygiene": ["residentReads", "查看工作区卫生"], "resident.repo-pulse": ["residentReads", "查看仓库进展"],
  "resident.memory-gardener": ["residentReads", "查看记忆整理建议"],
  "resident.github": ["residentReads", "查看 GitHub 动态"], "resident.web-watch": ["residentReads", "查看网页变更"],
  "resident.uptime": ["residentReads", "查看站点与证书状态"],
  "resident.folder-watch": ["residentReads", "查看文件夹新文件"], "resident.process-watch": ["residentReads", "查看端口与进程状态"],
  "resident.log-watch": ["residentReads", "查看日志异常"],
  "resident.imap": ["residentReads", "查询 IMAP 邮箱与 CalDAV 日历"],
  "resident.meeting-prep": ["residentReads", "查看会前备忘"],
  "resident.waiting-for": ["residentReads", "查看未回音事项"],
  "resident.renewals": ["residentReads", "查看到期台账"], "resident.parcel": ["residentReads", "查看快递轨迹"],
  "resident.im-digest": ["residentReads", "查看 IM 重要消息"],
  "resident.media-feed": ["residentReads", "查看视频与播客追更"], "resident.read-later": ["residentReads", "查看稍后阅读队列"],
  "resident.quick-drop": ["residentReads", "查看随手记归类"],
  "resident.focus-pulse": ["residentReads", "查看专注统计"], "resident.daily-briefing": ["residentReads", "生成晨报与复盘"],
  watch_file: ["scheduling", "订阅文件变化"], resume_proactive: ["scheduling", "恢复主动跟进"],
  "schedule.create": ["scheduling", "创建定时计划"], "schedule.update": ["scheduling", "修改定时计划"],
  "schedule.resume": ["scheduling", "恢复定时计划"],
  answer_rule_list: ["answerRouting", "查看回答规则"], answer_rule_test: ["answerRouting", "试用回答规则"],
  answer_rule_save: ["answerRouting", "保存回答规则"],
  memory_search: ["memoryTools", "查找记忆"], memory_get: ["memoryTools", "读取记忆"],
  memory_history: ["memoryTools", "查看记忆历史"], memory_create: ["memoryTools", "写入记忆"],
  memory_update: ["memoryTools", "更正记忆"], memory_promote: ["memoryTools", "提升记忆范围"], memory_forget: ["memoryTools", "遗忘记忆"],
  todos: ["todoInbox", "查看待办"], todo_get: ["todoInbox", "读取待办详情"],
  todo_create: ["todoInbox", "记一条待办"], todo_update: ["todoInbox", "修改待办"],
  todo_complete: ["todoInbox", "完成待办"], todo_reopen: ["todoInbox", "重新打开待办"],
  todo_snooze: ["todoInbox", "把待办推后"], todo_archive: ["todoInbox", "归档待办"],
} as const satisfies Record<string, readonly [DotsCapability, string]>;
export type DotsOperation = keyof typeof dotsOperations;
export interface DotsSettings extends Record<DotsCapability, boolean> {
  modelId: string | null;
  workspaceRoot?: string | null;
  memoryMode: "readWrite" | "readOnly" | "off";
  memoryLimits: DotsMemoryLimits;
  followupMode: "continue" | "notify" | "paused";
  summaryIntervalSeconds: number;
  spaceIds: string[] | null;
  operations: Partial<Record<DotsOperation, boolean>>;
  google?: DotsGoogleRules;
  rss?: RssSubscription[];
  dream?: DreamSettings;
  weather?: DotsWeatherSettings;
  usage?: DotsUsageBudgetSettings;
  clipboard?: DotsClipboardSettings;
  workspaceHygiene?: DotsWorkspaceHygieneSettings;
  multiRepoPulse?: DotsMultiRepoPulseSettings;
  memoryGardener?: DotsMemoryGardenerSettings;
  github?: DotsGitHubSettings;
  webWatch?: DotsWebWatchSettings;
  uptime?: DotsUptimeSettings;
  folderWatcher?: DotsFolderWatcherSettings;
  processWatch?: DotsProcessWatchSettings;
  logWatch?: DotsLogWatchSettings;
  imap?: DotsImapSettings;
  meetingPrep?: DotsMeetingPrepSettings;
  waitingFor?: DotsWaitingForSettings;
  renewals?: DotsRenewalSettings;
  parcel?: DotsParcelSettings;
  imDigest?: DotsImDigestSettings;
  mediaFeed?: DotsMediaFeedSettings;
  readLater?: DotsReadLaterSettings;
  quickDrop?: DotsQuickDropSettings;
  focusPulse?: DotsFocusPulseSettings;
  dailyBriefing?: DotsDailyBriefingSettings;
}

// The former task and space toggles only gated changes. Preserve read access for existing configurations.
const independentReads = new Set<string>(["find_tasks", "task", "deliveries", "spaces"]);

function dotsOperationFlag(operations: DotsSettings["operations"] | undefined, op: DotsOperation): boolean | undefined {
  const flag = operations?.[op];
  if (typeof flag === "boolean") return flag;
  if (op === "find_tasks" && operations && typeof operations === "object" && "board" in operations && typeof operations.board === "boolean")
    return operations.board;
}

export function dotsOperationEnabled(settings: Partial<DotsSettings> | undefined, key: string): boolean {
  if (!Object.hasOwn(dotsOperations, key)) return false;
  const op = key as DotsOperation;
  return (independentReads.has(key) || settings?.[dotsOperations[op][0]] !== false) && dotsOperationFlag(settings?.operations, op) !== false;
}

export function normalizeDotsSettings(value: unknown, fallback?: DotsSettings): DotsSettings & {
  google: DotsGoogleRules; rss: RssSubscription[]; dream: DreamSettings;
  weather: DotsWeatherSettings; usage: DotsUsageBudgetSettings; clipboard: DotsClipboardSettings;
  workspaceHygiene: DotsWorkspaceHygieneSettings; multiRepoPulse: DotsMultiRepoPulseSettings;
  memoryGardener: DotsMemoryGardenerSettings;
  github: DotsGitHubSettings; webWatch: DotsWebWatchSettings; uptime: DotsUptimeSettings;
  folderWatcher: DotsFolderWatcherSettings; processWatch: DotsProcessWatchSettings; logWatch: DotsLogWatchSettings;
  imap: DotsImapSettings; meetingPrep: DotsMeetingPrepSettings; waitingFor: DotsWaitingForSettings;
  renewals: DotsRenewalSettings; parcel: DotsParcelSettings; imDigest: DotsImDigestSettings;
  mediaFeed: DotsMediaFeedSettings; readLater: DotsReadLaterSettings; quickDrop: DotsQuickDropSettings;
  focusPulse: DotsFocusPulseSettings; dailyBriefing: DotsDailyBriefingSettings;
} {
  const input = value && typeof value === "object" ? value as Partial<DotsSettings> : {};
  const groups = Object.fromEntries(dotsCapabilityOptions.map(({ id }) =>
    [id, typeof input[id] === "boolean" ? input[id] : fallback?.[id] ?? true],
  )) as Record<DotsCapability, boolean>;
  const operations: DotsSettings["operations"] = {};
  for (const key of Object.keys(dotsOperations) as DotsOperation[]) {
    const flag = dotsOperationFlag(input.operations, key) ?? dotsOperationFlag(fallback?.operations, key);
    if (typeof flag === "boolean") operations[key] = flag;
  }
  const memoryMode = input.memoryMode ?? fallback?.memoryMode ?? "readWrite";
  const followupMode = input.followupMode ?? fallback?.followupMode ?? "continue";
  const interval = input.summaryIntervalSeconds;
  const spaces = input.spaceIds === undefined ? fallback?.spaceIds : input.spaceIds;
  return { ...groups, operations,
    google: normalizeDotsGoogleRules(input.google, fallback?.google),
    rss: normalizeRssSubscriptions(input.rss ?? fallback?.rss),
    dream: normalizeDreamSettings(input.dream ?? fallback?.dream),
    weather: normalizeDotsWeather(input.weather ?? fallback?.weather, fallback?.weather),
    usage: normalizeDotsUsageBudget(input.usage ?? fallback?.usage, fallback?.usage),
    clipboard: normalizeDotsClipboard(input.clipboard ?? fallback?.clipboard, fallback?.clipboard),
    workspaceHygiene: normalizeDotsWorkspaceHygiene(input.workspaceHygiene ?? fallback?.workspaceHygiene, fallback?.workspaceHygiene),
    multiRepoPulse: normalizeDotsMultiRepoPulse(input.multiRepoPulse ?? fallback?.multiRepoPulse, fallback?.multiRepoPulse),
    memoryGardener: normalizeDotsMemoryGardener(input.memoryGardener ?? fallback?.memoryGardener, fallback?.memoryGardener),
    github: normalizeDotsGitHub(input.github ?? fallback?.github, fallback?.github),
    webWatch: normalizeDotsWebWatch(input.webWatch ?? fallback?.webWatch, fallback?.webWatch),
    uptime: normalizeDotsUptime(input.uptime ?? fallback?.uptime, fallback?.uptime),
    folderWatcher: normalizeDotsFolderWatcher(input.folderWatcher ?? fallback?.folderWatcher, fallback?.folderWatcher),
    processWatch: normalizeDotsProcessWatch(input.processWatch ?? fallback?.processWatch, fallback?.processWatch),
    logWatch: normalizeDotsLogWatch(input.logWatch ?? fallback?.logWatch, fallback?.logWatch),
    imap: normalizeDotsImap(input.imap ?? fallback?.imap, fallback?.imap),
    meetingPrep: normalizeDotsMeetingPrep(input.meetingPrep ?? fallback?.meetingPrep, fallback?.meetingPrep),
    waitingFor: normalizeDotsWaitingFor(input.waitingFor ?? fallback?.waitingFor, fallback?.waitingFor),
    renewals: normalizeDotsRenewal(input.renewals ?? fallback?.renewals, fallback?.renewals),
    parcel: normalizeDotsParcel(input.parcel ?? fallback?.parcel, fallback?.parcel),
    imDigest: normalizeDotsImDigest(input.imDigest ?? fallback?.imDigest, fallback?.imDigest),
    mediaFeed: normalizeDotsMediaFeed(input.mediaFeed ?? fallback?.mediaFeed, fallback?.mediaFeed),
    readLater: normalizeDotsReadLater(input.readLater ?? fallback?.readLater, fallback?.readLater),
    quickDrop: normalizeDotsQuickDrop(input.quickDrop ?? fallback?.quickDrop, fallback?.quickDrop),
    focusPulse: normalizeDotsFocusPulse(input.focusPulse ?? fallback?.focusPulse, fallback?.focusPulse),
    dailyBriefing: normalizeDotsDailyBriefing(input.dailyBriefing ?? fallback?.dailyBriefing, fallback?.dailyBriefing),
    modelId: input.modelId === null ? null : typeof input.modelId === "string" ? input.modelId.trim() || null : fallback?.modelId ?? null,
    workspaceRoot: input.workspaceRoot === null ? null : typeof input.workspaceRoot === "string" ? input.workspaceRoot.trim() || null : fallback?.workspaceRoot ?? null,
    memoryMode: ["readWrite", "readOnly", "off"].includes(memoryMode) ? memoryMode : "readWrite",
    memoryLimits: resolveDotsMemoryLimits(input.memoryLimits, fallback?.memoryLimits),
    followupMode: ["continue", "notify", "paused"].includes(followupMode) ? followupMode : "continue",
    summaryIntervalSeconds: typeof interval === "number" && Number.isInteger(interval)
      && interval >= dotsSummaryInterval.minSeconds && interval <= dotsSummaryInterval.maxSeconds
      ? interval : fallback?.summaryIntervalSeconds ?? dotsSummaryInterval.defaultSeconds,
    spaceIds: spaces === undefined || spaces === null ? null : Array.isArray(spaces) ? [...new Set(spaces.filter(id => typeof id === "string" && id.trim()))] : [],
  };
}

export const resolveDotsPreferences = normalizeDotsSettings;
