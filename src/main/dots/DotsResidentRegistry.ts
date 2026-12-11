import { DOTS_TASK_ID } from "../../shared/dots";
import type { DotsGoogleAccount } from "../../shared/dots-google";
import type { DotsSettings, DotsResidentSourceId } from "../../shared/dots-settings";
import type {
  DotsResidentTestCheck, DotsResidentTestRequest, DotsResidentTestResult, DotsResidentTestSample,
} from "../../shared/dots-resident-test";
import { dotsResidentEnabled } from "./DotsResidentExtension";
import type { DotsGoogleReads } from "./DotsGoogleReads";
import type { DotsDiscovery } from "./DotsDiscovery";
import type { WeatherResident } from "./residents/WeatherResident";
import type { UsageBudgetResident } from "./residents/UsageBudgetResident";
import type { ClipboardDigestResident } from "./residents/ClipboardDigestResident";
import type { WorkspaceHygieneResident } from "./residents/WorkspaceHygieneResident";
import type { MultiRepoPulseResident } from "./residents/MultiRepoPulseResident";
import type { MemoryGardenerResident } from "./residents/MemoryGardenerResident";
import type { GitHubResident } from "./residents/GitHubResident";
import type { WebWatchResident } from "./residents/WebWatchResident";
import type { UptimeCertResident } from "./residents/UptimeCertResident";
import type { FolderWatcherResident } from "./residents/FolderWatcherResident";
import type { ProcessWatchResident } from "./residents/ProcessWatchResident";
import type { LogWatchResident } from "./residents/LogWatchResident";
import type { MeetingPrepResident } from "./residents/MeetingPrepResident";
import type { WaitingForResident } from "./residents/WaitingForResident";
import type { RenewalExpiryResident } from "./residents/RenewalExpiryResident";
import type { ParcelResident } from "./residents/ParcelResident";
import type { ImDigestResident } from "./residents/ImDigestResident";
import type { MediaFeedResident } from "./residents/MediaFeedResident";import type { ReadLaterResident } from "./residents/ReadLaterResident";import type { QuickDropResident } from "./residents/QuickDropResident";import type { FocusPulseResident } from "./residents/FocusPulseResident";import type { DailyBriefingResident } from "./residents/DailyBriefingResident";

/** 一次自检的只读输入：调用方（注册表）已接好超时与取消。 */
export interface DotsResidentSelfTestContext {
  request: DotsResidentTestRequest;
  signal: AbortSignal;
  now: number;
}

/** 能力自己给出的结论；注册表负责计时、限流与异常收敛。 */
export interface DotsResidentSelfTestOutcome {
  status: "pass" | "warn" | "fail";
  summary: string;
  checks: DotsResidentTestCheck[];
  samples?: DotsResidentTestSample[];
  remediation?: string;
}

export interface DotsResidentCapability {
  id: string;
  selfTest(context: DotsResidentSelfTestContext): Promise<DotsResidentSelfTestOutcome>;
}

/** 统一邮箱的只读自检：只查本地库，不发网络请求，也不改已读状态。 */
export interface DotsMailboxProbe {
  selfTest(signal: AbortSignal): Promise<DotsResidentSelfTestOutcome>;
}

export interface DotsResidentRegistryDependencies {
  settings: () => Partial<DotsSettings> | undefined;
  google: Pick<DotsGoogleReads, "read">;
  discovery: Pick<DotsDiscovery, "readRss" | "readDream" | "exploreDream">;
  /** R1 起按能力注册；未注入的能力不会出现在 capabilityIds() 里。 */
  residents?: {
    weather?: WeatherResident;
    usage?: UsageBudgetResident;
    clipboard?: ClipboardDigestResident;
    workspaceHygiene?: WorkspaceHygieneResident;
    multiRepoPulse?: MultiRepoPulseResident;
    memoryGardener?: MemoryGardenerResident;
    github?: GitHubResident;
    webWatch?: WebWatchResident;
    uptime?: UptimeCertResident;
    folderWatcher?: FolderWatcherResident;
    processWatch?: ProcessWatchResident;
    logWatch?: LogWatchResident;
    /** 统一邮箱（侧栏「邮箱」模块）的只读自检；不再有独立的 IMAP 常驻。 */
    mailbox?: DotsMailboxProbe;
    meetingPrep?: MeetingPrepResident;
    waitingFor?: WaitingForResident;
    renewals?: RenewalExpiryResident;
    parcel?: ParcelResident;
    imDigest?: ImDigestResident;
    mediaFeed?: MediaFeedResident;
    readLater?: ReadLaterResident;
    quickDrop?: QuickDropResident;
    focusPulse?: FocusPulseResident;
    dailyBriefing?: DailyBriefingResident;
  };
  /** 测试辅助：默认 15 秒。 */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const sampleLimit = 3;

function elapsed(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

function expectationEnabled(settings: Partial<DotsSettings> | undefined, source: DotsResidentSourceId): DotsResidentTestCheck {
  const enabled = dotsResidentEnabled(settings, source);
  return { name: "配置校验", ok: enabled, detail: enabled ? "常驻能力已开启" : "这项常驻能力当前未开启" };
}

function accountOf(targetId: string | undefined): readonly DotsGoogleAccount[] {
  return targetId === "personal" || targetId === "company" ? [targetId] : [];
}

function clean(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 240) || fallback : fallback;
}

/**
 * 常驻能力自检注册表。每个能力的 selfTest 必须严格只读：不写 dots_todos、不投递 DotsProactiveDelivery、
 * 不推进 RSS/Gmail 游标、不外发通知。注册表统一接管超时与异常，任何异常都收敛成可执行的 fail 回执，
 * 不把裸异常抛回渲染层。
 */
export class DotsResidentRegistry {
  private readonly capabilities = new Map<string, DotsResidentCapability>();
  private readonly timeoutMs: number;

  constructor(private readonly dependencies: DotsResidentRegistryDependencies) {
    this.timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    for (const capability of this.builtins()) this.register(capability);
  }

  register(capability: DotsResidentCapability): void {
    this.capabilities.set(capability.id, capability);
  }

  capabilityIds(): string[] {
    return [...this.capabilities.keys()];
  }

  async test(request: DotsResidentTestRequest): Promise<DotsResidentTestResult> {
    const started = performance.now();
    const now = Date.now();
    const base = { capabilityId: request.capabilityId, ...(request.targetId ? { targetId: request.targetId } : {}) };
    const capability = this.capabilities.get(request.capabilityId);
    if (!capability) {
      return { ...base, status: "fail", latencyMs: elapsed(started), testedAt: now,
        summary: "没有这项常驻能力。", checks: [], samples: [],
        remediation: "请在 Dots 设置 → 常驻能力里选择已有能力后重试。" };
    }
    const controller = new AbortController();
    // Not unref'd: this timer is the only thing that can settle a capability that never answers,
    // and it is cleared as soon as the test returns either way.
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      // A capability that ignores its abort signal must not hold the settings page forever:
      // race the probe against the deadline instead of only handing it a signal.
      const selfTest = capability.selfTest({ request, signal: controller.signal, now });
      selfTest.catch(() => undefined);
      const outcome = await Promise.race([
        selfTest,
        new Promise<never>((_resolve, reject) => controller.signal.addEventListener("abort",
          () => reject(new Error("测试超时")), { once: true })),
      ]);
      return {
        ...base,
        status: outcome.status,
        latencyMs: elapsed(started),
        testedAt: now,
        summary: outcome.summary,
        checks: outcome.checks,
        samples: (outcome.samples ?? []).slice(0, sampleLimit),
        ...(outcome.remediation ? { remediation: outcome.remediation } : {}),
      };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...base,
        status: "fail",
        latencyMs: elapsed(started),
        testedAt: now,
        summary: timedOut
          ? `测试超过 ${this.timeoutMs >= 1000 ? `${Math.round(this.timeoutMs / 1000)} 秒` : `${this.timeoutMs} 毫秒`}没有返回。`
          : `测试没有完成：${message.slice(0, 160)}`,
        checks: [{ name: "执行自检", ok: false, detail: timedOut ? "超时" : message.slice(0, 240) }],
        samples: [],
        remediation: timedOut
          ? "检查网络与代理后重试；若一直超时，先在设置里确认这项能力依赖的服务是否可用。"
          : "按上面的提示检查配置与网络后重试；仍失败可重启 MyBuddy 再试一次。",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private builtins(): DotsResidentCapability[] {
    const capabilities: DotsResidentCapability[] = [
      this.googleCapability("gmail"),
      this.googleCapability("calendar"),
      this.rssCapability(),
      this.dreamCapability(),
    ];
    const residents = this.dependencies.residents;
    if (residents?.weather) capabilities.push({ id: "weather",
      selfTest: async ({ request, signal }) => residents.weather!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }, signal) });
    if (residents?.usage) capabilities.push({ id: "usage", selfTest: () => residents.usage!.selfTest() });
    if (residents?.clipboard) capabilities.push({ id: "clipboard", selfTest: () => residents.clipboard!.selfTest() });
    if (residents?.workspaceHygiene) capabilities.push({ id: "workspace-hygiene",
      selfTest: async ({ request, signal }) => residents.workspaceHygiene!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }, signal) });
    if (residents?.multiRepoPulse) capabilities.push({ id: "repo-pulse",
      selfTest: async ({ request, signal }) => residents.multiRepoPulse!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }, signal) });
    if (residents?.memoryGardener) capabilities.push({ id: "memory-gardener", selfTest: () => residents.memoryGardener!.selfTest() });
    if (residents?.github) capabilities.push({ id: "github",
      selfTest: async ({ request, signal }) => residents.github!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }, signal) });
    if (residents?.webWatch) capabilities.push({ id: "web-watch",
      selfTest: async ({ request, signal }) => residents.webWatch!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }, signal) });
    if (residents?.uptime) capabilities.push({ id: "uptime",
      selfTest: async ({ request, signal }) => residents.uptime!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }, signal) });
    if (residents?.folderWatcher) capabilities.push({ id: "folder-watch",
      selfTest: ({ request }) => residents.folderWatcher!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }) });
    if (residents?.processWatch) capabilities.push({ id: "process-watch",
      selfTest: ({ request }) => residents.processWatch!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }) });
    if (residents?.logWatch) capabilities.push({ id: "log-watch",
      selfTest: ({ request }) => residents.logWatch!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }) });
      if (residents?.mailbox) capabilities.push({ id: "imap", selfTest: ({ signal }) => residents.mailbox!.selfTest(signal) });
    if (residents?.meetingPrep) capabilities.push({ id: "meeting-prep", selfTest: ({ signal }) => residents.meetingPrep!.selfTest(signal) });
    if (residents?.waitingFor) capabilities.push({ id: "waiting-for", selfTest: ({ signal }) => residents.waitingFor!.selfTest(signal) });
    if (residents?.renewals) capabilities.push({ id: "renewals", selfTest: () => residents.renewals!.selfTest() });
    if (residents?.parcel) capabilities.push({ id: "parcel",
      selfTest: ({ request }) => residents.parcel!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }) });
    if (residents?.imDigest) capabilities.push({ id: "im-digest", selfTest: () => residents.imDigest!.selfTest() });
    if (residents?.mediaFeed) capabilities.push({ id: "media-feed",
      selfTest: ({ request }) => residents.mediaFeed!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }) });
    if (residents?.readLater) capabilities.push({ id: "read-later",
      selfTest: ({ request }) => residents.readLater!.selfTest({ ...(request.targetId ? { targetId: request.targetId } : {}) }) });
    if (residents?.quickDrop) capabilities.push({ id: "quick-drop", selfTest: () => residents.quickDrop!.selfTest() });
    if (residents?.focusPulse) capabilities.push({ id: "focus-pulse", selfTest: () => residents.focusPulse!.selfTest() });
    if (residents?.dailyBriefing) capabilities.push({ id: "daily-briefing", selfTest: () => residents.dailyBriefing!.selfTest() });
    return capabilities;
  }

  /** Gmail / Calendar 共用一个只读探测：真正调用一次 Dots 已连接的 Google 账号，拿回真实样例。 */
  private googleCapability(source: "gmail" | "calendar"): DotsResidentCapability {
    return { id: source, selfTest: async ({ request, signal, now }) => {
      const settings = this.dependencies.settings();
      const enabled = expectationEnabled(settings, source);
      const result = await this.dependencies.google.read(
        source === "gmail" ? { source: "gmail", view: "recent" } : { source: "calendar", days: 7 },
        accountOf(request.targetId), now, signal,
      );
      const accounts = result.accounts as Array<{ account: DotsGoogleAccount; status: string; message?: string;
        items?: Array<{ subject?: string; from?: string; title?: string; startsAt?: string; receivedAt?: string }> }>;
      const ready = accounts.filter(item => item.status === "ok");
      const unavailable = accounts.filter(item => item.status !== "ok");
      const items = ready.flatMap(item => item.items ?? []);
      const checks: DotsResidentTestCheck[] = [
        enabled,
        { name: "账号鉴权", ok: ready.length > 0,
          detail: ready.length ? ready.map(item => item.account).join("、") + " 已连接"
            : unavailable.map(item => `${item.account}：${item.message ?? "未连接"}`).join("；") || "没有可用的 Google 账号" },
        { name: "样例拉取", ok: items.length > 0, detail: items.length ? `拉到 ${items.length} 条` : "这次没有读到内容" },
        { name: "内容解析", ok: items.some(item => Boolean(item.subject ?? item.title)),
          detail: items.some(item => Boolean(item.subject ?? item.title)) ? "标题解析正常" : "没有解析出标题" },
      ];
      const samples: DotsResidentTestSample[] = source === "gmail"
        ? items.slice(0, sampleLimit).map(item => ({ title: clean(item.subject, "无主题"),
          subtitle: `${clean(item.from, "未知发件人")}${item.receivedAt ? " · " + item.receivedAt.slice(0, 16).replace("T", " ") : ""}` }))
        : items.slice(0, sampleLimit).map(item => ({ title: clean(item.title, "无标题日程"),
          subtitle: item.startsAt ? item.startsAt.slice(0, 16).replace("T", " ") : undefined }));
      const failed = !enabled.ok || !accounts.length || ready.length === 0;
      return {
        status: failed ? "fail" : items.length ? "pass" : "warn",
        summary: failed
          ? (enabled.ok ? "还没有可用的 Google 账号。" : "这项常驻能力当前未开启。")
          : items.length
            ? `${source === "gmail" ? "邮箱" : "日历"}连接正常，读到 ${items.length} 条真实内容。`
            : `${source === "gmail" ? "邮箱" : "日历"}连接正常，近期没有新内容。`,
        checks,
        samples,
        ...(failed ? { remediation: enabled.ok
          ? "在 Dots 设置 → 常驻能力 → Google 里连接账号并确认已授予读取权限。"
          : "在 Dots 设置 → 常驻能力里打开这一项后重试。" } : {}),
      };
    } };
  }

  private rssCapability(): DotsResidentCapability {
    return { id: "rss", selfTest: async ({ request, signal }) => {
      const settings = this.dependencies.settings();
      const enabled = expectationEnabled(settings, "rss");
      const result = await this.dependencies.discovery.readRss(request.targetId, signal) as {
        feeds: Array<{ name: string; items?: Array<{ title?: string; summary?: string; url?: string }>; message?: string }>;
      };
      const feeds = result.feeds ?? [];
      const items = feeds.flatMap(feed => feed.items ?? []);
      const titled = items.filter(item => Boolean(clean(item.title, "")));
      const checks: DotsResidentTestCheck[] = [
        enabled,
        { name: "订阅配置", ok: feeds.length > 0,
          detail: feeds.length ? feeds.map(feed => feed.name).join("、") : "没有找到这条订阅" },
        { name: "样例拉取", ok: feeds.some(feed => !feed.message), detail: feeds.map(feed => feed.message ?? "已拉取").join("；") },
        { name: "内容解析", ok: titled.length > 0, detail: titled.length ? `解析出 ${titled.length} 条标题` : "没有解析出标题" },
      ];
      const samples = titled.slice(0, sampleLimit).map(item => ({ title: clean(item.title, "无标题"),
        ...(item.summary ? { subtitle: clean(item.summary, "").slice(0, 160) } : {}), ...(item.url ? { url: item.url } : {}) }));
      const failed = !enabled.ok || !feeds.length || (!titled.length && feeds.every(feed => feed.message));
      return {
        status: failed ? "fail" : titled.length ? "pass" : "warn",
        summary: failed
          ? (enabled.ok ? "这条订阅现在读不出内容。" : "这项常驻能力当前未开启。")
          : titled.length ? `读到 ${titled.length} 条真实文章。` : "订阅可以访问，暂时没有新条目。",
        checks,
        samples,
        ...(failed ? { remediation: enabled.ok
          ? "检查订阅地址是否仍返回 RSS/Atom；部分站点会拦截程序访问，可在浏览器里确认后再试。"
          : "在 Dots 设置 → 常驻能力里打开这一项后重试。" } : {}),
      };
    } };
  }

  private dreamCapability(): DotsResidentCapability {
    return { id: "dream", selfTest: async ({ request, signal }) => {
      const settings = this.dependencies.settings();
      const enabled = expectationEnabled(settings, "dream");
      const tags = (settings?.dream?.tags ?? []) as Array<{ id: string; name: string; enabled: boolean }>;
      const target = request.targetId ? tags.find(tag => tag.id === request.targetId) : undefined;
      const usable = request.targetId ? Boolean(target?.enabled) : tags.some(tag => tag.enabled);
      const checks: DotsResidentTestCheck[] = [
        enabled,
        { name: "标签配置", ok: usable,
          detail: request.targetId
            ? (target ? (target.enabled ? `标签「${target.name}」已启用` : `标签「${target.name}」未启用`) : "找不到这个标签")
            : (usable ? `已启用 ${tags.filter(tag => tag.enabled).length} 个标签` : "还没有启用的兴趣标签") },
      ];
      let samples: DotsResidentTestSample[] = [];
      if (enabled.ok && usable) {
        // 只读探索：exploreDream 不写 state（不推进 explored/seen，不投递），只做一次真实搜索。
        const explored = await this.dependencies.discovery.exploreDream(signal, request.targetId) as {
          items?: Array<{ title?: string; summary?: string; url?: string }>; message?: string };
        samples = (explored.items ?? []).slice(0, sampleLimit).map(item => ({ title: clean(item.title, "无标题"),
          ...(item.summary ? { subtitle: clean(item.summary, "").slice(0, 160) } : {}), ...(item.url ? { url: item.url } : {}) }));
        checks.push({ name: "搜索通道", ok: !explored.message || samples.length > 0,
          detail: explored.message ?? `返回 ${samples.length} 条候选` });
        checks.push({ name: "内容解析", ok: samples.length > 0, detail: samples.length ? "标题解析正常" : "没有拿到候选标题" });
      } else {
        checks.push({ name: "搜索通道", ok: false, detail: "标签未就绪，未发起搜索" });
      }
      const failed = !enabled.ok || !usable;
      const empty = !failed && samples.length === 0;
      return {
        status: failed ? "fail" : empty ? "warn" : "pass",
        summary: failed
          ? (enabled.ok ? "Dream 还没有可用的兴趣标签。" : "这项常驻能力当前未开启。")
          : empty ? "搜索通道可用，这次没有新的候选。" : `读到 ${samples.length} 条真实候选。`,
        checks,
        samples,
        ...(failed ? { remediation: enabled.ok
          ? "在 Dream 设置里启用至少一个兴趣标签后重试。"
          : "在 Dots 设置 → 常驻能力里打开这一项后重试。" } : {}),
      };
    } };
  }
}

/** 服务器返回给模型的常驻读取仍走 DOTS_TASK_ID；自检本身只回答设置页，不进入对话。 */
export const DOTS_RESIDENT_TEST_TASK = DOTS_TASK_ID;
