import { existsSync, readFileSync, statSync } from "node:fs";
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getMyBuddyDir } from "./paths";
import { readDiskSpaceFallback } from "./platform/fs-security";
import type { PermissionMode, DiskSpaceDto } from "../shared/agent-ipc";
import { dotsPromptCategories, normalizeDotsSettings, maxDotsPromptChars, type DotsPromptSections, type DotsSettings } from "../shared/dots-settings";
import { DEFAULT_DOTS_TODO_SETTINGS, normalizeDotsTodoSettings, type DotsTodoSettings } from "../shared/todo-domain";
import {
  normalizeExternalAgentConfigOptions,
  normalizeExternalAgentConfigSelections,
  normalizeExternalAgentPermissionPolicies,
  type ExternalAgentConfigOptionDto,
  type ExternalAgentPermissionPolicy,
} from "../shared/external-agent";
import { normalizeModelPreferences, type ModelPreferencesDto } from "../shared/model-metadata";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { migrateLegacyShellPreferences, normalizeTerminalShellPath } from "./agent-shell-settings";
import { DEFAULT_CODE_THEME, normalizeCodeTheme, type CodeThemeId } from "../shared/code-theme";
import { normalizeDesktopAppearance, type DesktopAppearance } from "../shared/desktop-theme";
import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_REPLY_LAYOUT,
  DEFAULT_UI_FONT_SIZE,
  normalizeCodeFontSize,
  normalizeNavigationTypography,
  normalizeReplyFontSize,
  normalizeReplyFontWeight,
  normalizeReplyLayout,
  normalizeUiFontSize,
  normalizeUiFontWeight,
  type ReplyFontWeight,
  type NavigationTypography,
  type ReplyLayout,
  type UiFontWeight,
} from "../shared/typography";
import {
  DEFAULT_ISOLATION_LEVEL,
  normalizeIsolationLevel,
  type IsolationLevel,
} from "./security/TaskExecutionIsolation";
import {
  DEFAULT_COMPACTION_TRIGGER_RATIO,
  DEFAULT_COMPACTION_TRIGGER_TOKENS,
  normalizeCompactionTriggerTokens,
  normalizeCompactionTriggerRatio,
} from "../shared/compaction-policy";
import {
  DEFAULT_COMPACTION_ENGINE,
  normalizeCompactionEngine,
  type ContextManagementEngine,
} from "../shared/context-management";
import {
  DEFAULT_SHELL_INACTIVITY_MS,
  normalizeShellInactivityMs,
} from "../shared/shell-inactivity";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  normalizeNotificationPreferences,
  type NotificationPreferencesDto,
} from "../shared/notification";

// statfsSync 可能在某些 Electron 版本中不可用，按需加载
let _statfsSync: typeof import("node:fs")["statfsSync"] | undefined;
try {
  _statfsSync = require("node:fs").statfsSync;
} catch {
  // ignore
}

export interface AppSettings {
  language: string;
  permissionMode: PermissionMode;
  defaultModelId: string;
  proxyUrl: string;
  memoryEnabled: boolean;
  dotsSettings?: Partial<DotsSettings>;
  dotsPromptOverride: string;
  dotsPromptSections: DotsPromptSections;
  /** Dots 会话的追加提示词；空字符串 = 不追加。 */
  dotsPromptAppend: string;
  /** Dots 待办（收件箱）：总开关与跟催节奏。来源跟随常驻能力，不单独配置。 */
  dotsTodoSettings: DotsTodoSettings;
  automaticSemanticRecall: boolean;
  /** External Agent Memory Gateway master switch (loopback only). */
  memoryGatewayEnabled: boolean;
  /** Master write gate; each delegated grant must also be read-write. */
  memoryGatewayWriteEnabled: boolean;
  /** Loopback HTTP/MCP port. */
  memoryGatewayPort: number;
  /** Android/Mobile Remote Access，默认关闭且只监听 loopback。 */
  remoteAccessEnabled: boolean;
  remoteAccessPort: number;
  remoteAccessBaseUrl: string;
  theme: "light" | "dark" | "system";
  desktopAppearance: DesktopAppearance | null;
  /** UI projection of Pi modelThinkingLevels; never persisted as product state. */
  modelPreferences?: ModelPreferencesDto;
  /** Resume selections only; Pi enabledModels remains the runtime authority. */
  pausedProviderModels?: Record<string, string[]>;
  /** 是否按场景模式过滤技能目录（默认开启） */
  skillModeFilterEnabled: boolean;
  /** 点击关闭窗口时最小化到系统托盘（默认开启） */
  closeToTray: boolean;
  inputPredictionEnabled: boolean;
  inputPredictionModelId: string;
  /** Explicitly paired external owner identities, scoped to a verified channel account. */
  /** Keep an independent host alive after the desktop client exits. */
  residentHostEnabled: boolean;
  /** 统一通知中心 / 桌面通知策略。 */
  notificationPreferences: NotificationPreferencesDto;
  /**
   * 界面缩放百分比（75–150，默认 100）。
   * 兼容旧版离散档 0–4（会在 read 时迁移为 85/92/100/110/125）。
   */
  fontSize: number;
  /** 旧版字体族；仅用于迁移。 */
  fontFamily: string;
  /** 界面真实字号（px），不使用 CSS zoom。 */
  uiFontSize: number;
  /** 代码/终端真实字号（px）。 */
  codeFontSize: number;
  /** 界面字体族；空字符串 = 系统默认。 */
  uiFontFamily: string;
  /** 代码字体族；空字符串 = 系统等宽字体。 */
  codeFontFamily: string;
  replyFontFamily: string;
  replyFontSize: number | null;
  replyFontWeight: ReplyFontWeight;
  uiFontWeight: UiFontWeight;
  navigationTypography: NavigationTypography;
  replyLayout: ReplyLayout;
  /** 代码块语法高亮主题。 */
  codeTheme: CodeThemeId;
  /**
   * Shell 执行隔离等级（P2）。
   * 默认 guarded；os-sandbox 为实验性加固，须显式开启，不得默认打开。
   */
  shellIsolationLevel: IsolationLevel;
  /**
   * 命令静默超时（毫秒，默认 120000）：连续这么久没有任何 stdout/stderr 就判定命令卡死并中止。
   * 不是总运行时长上限（有输出就续期）；`0` = 不限制，命令可能一直挂住。
   */
  shellInactivityMs: number;
  /** Interactive terminal only; empty uses the platform default. Pi shellPath is reserved for Bash. */
  terminalShellPath: string;
  /**
   * 任务级 Active Connector 持久化（F3：无新 DB schema，复用 settings.json 可扩展字段）。
   * taskId → 激活连接器 id 列表。
   */
  taskConnectorIds?: Record<string, string[]>;
  /**
   * 上下文压缩触发比例（0.1–0.9，默认 0.8）：
   * 会话上下文达到「模型窗口 × 该比例」时自动压缩（reserveTokens = 窗口 × (1 − 比例)）。
   * 按当前会话模型窗口动态计算，不同上下文窗口的模型均在同一比例触发。
   */
  compactionTriggerRatio?: number;
  /** Absolute token threshold; null disables it. Combined with ratio using OR. */
  compactionTriggerTokens?: number | null;
  /** 上下文管理引擎（默认 billion-context；native = Pi 原生按比例压缩，可随时切换并下一轮生效）。 */
  compactionEngine?: ContextManagementEngine;
  /**
   * 对话分支（Branch in new task）灰度开关（实施规划 §15.1）。
   * 默认关闭；验收通过后默认开启。
   */
  conversationBranchEnabled?: boolean;
  /**
   * 对话 Goal 宿主自动续跑（默认开启）。关闭后退回纯提示词契约：
   * 模型仍看到 Goal 段，但一轮结束后宿主不再点火。
   */
  conversationGoalContinuationEnabled?: boolean;
  /** 每个 Goal 的自动续跑轮次上限（1–10，默认 3）。 */
  conversationGoalMaxAttempts?: number;
  /** Goal 自动续跑的全局默认 token 预算；null = 不限。 */
  conversationGoalTokenBudget?: number | null;
  /** ACP 管理页显式停用的外部 Agent id；缺省/空数组 = 全部启用。 */
  disabledExternalAgentIds?: string[];
  /** ACP 会话选项偏好：agentId → configId → value（select valueId 或 boolean）。 */
  externalAgentConfigSelections?: Record<string, Record<string, string | boolean>>;
  /** 各 ACP Agent 最近探测到的会话选项快照（设置页下拉数据源）。 */
  externalAgentConfigOptions?: Record<string, ExternalAgentConfigOptionDto[]>;
  /** ACP 权限策略：agentId → ask | auto-allow | auto-deny（缺省 ask）。 */
  externalAgentPermissionPolicies?: Record<string, ExternalAgentPermissionPolicy>;
}

export {
  DEFAULT_COMPACTION_TRIGGER_RATIO,
  DEFAULT_COMPACTION_TRIGGER_TOKENS,
  normalizeCompactionTriggerTokens,
  normalizeCompactionTriggerRatio,
} from "../shared/compaction-policy";

/** 旧版 5 档 → 百分比 */
const LEGACY_FONT_SIZE_PCT = [85, 92, 100, 110, 125] as const;

/** 默认界面缩放（百分比） */
export const DEFAULT_FONT_SCALE = 105;
function legacyScaleToUiFontSize(raw: unknown): number {
  const pct = normalizeFontScale(raw);
  return normalizeUiFontSize(Math.round((14 * pct) / 100));
}

/** 将 settings 中的 fontSize 规范为 75–150 的百分比 */
export function normalizeFontScale(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_FONT_SCALE;
  // 旧版离散 0–4
  if (Number.isInteger(raw) && raw >= 0 && raw <= 4) {
    return LEGACY_FONT_SIZE_PCT[raw] ?? DEFAULT_FONT_SCALE;
  }
  return Math.min(150, Math.max(75, Math.round(raw)));
}

/** Goal auto-continuation attempt cap: 1–10, default 3. */
export function normalizeGoalMaxAttempts(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 3;
  return Math.min(10, Math.max(1, Math.round(raw)));
}

/** Goal auto-continuation token budget: positive integer or null (unlimited). */
export function normalizeGoalTokenBudget(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.round(raw);
}

function normalizeDotsPromptText(raw: unknown): string {
  return typeof raw === "string" ? raw.slice(0, maxDotsPromptChars) : "";
}

function normalizeDotsPromptSections(raw: unknown, current: DotsPromptSections = {}): DotsPromptSections {
  const result = { ...current };
  if (!raw || typeof raw !== "object") return result;
  for (const { id } of dotsPromptCategories) {
    const value = (raw as Record<string, unknown>)[id];
    if (typeof value !== "string") continue;
    const text = normalizeDotsPromptText(value).trim();
    if (text) result[id] = text;
    else delete result[id];
  }
  return result;
}

const DEFAULTS: AppSettings = {
  language: "zh-CN",
  permissionMode: "default",
  defaultModelId: "",
  proxyUrl: "",
  memoryEnabled: true,
  automaticSemanticRecall: true,
  memoryGatewayEnabled: false,
  memoryGatewayWriteEnabled: false,
  memoryGatewayPort: 3351,
  remoteAccessEnabled: false,
  remoteAccessPort: 3352,
  remoteAccessBaseUrl: "",
  theme: "system",
  desktopAppearance: null,
  modelPreferences: {},
  skillModeFilterEnabled: true,
  closeToTray: true,
  inputPredictionEnabled: true,
  inputPredictionModelId: "",
  residentHostEnabled: false,
  notificationPreferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
  dotsPromptOverride: "",
  dotsPromptSections: {},
  dotsPromptAppend: "",
  dotsTodoSettings: { ...DEFAULT_DOTS_TODO_SETTINGS },
  fontSize: DEFAULT_FONT_SCALE,
  fontFamily: "",
  uiFontSize: DEFAULT_UI_FONT_SIZE,
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  uiFontFamily: "",
  codeFontFamily: "",
  replyFontFamily: "",
  replyFontSize: null,
  replyFontWeight: 400,
  uiFontWeight: 400,
  navigationTypography: {},
  replyLayout: DEFAULT_REPLY_LAYOUT,
  codeTheme: DEFAULT_CODE_THEME,
  shellIsolationLevel: DEFAULT_ISOLATION_LEVEL,
  shellInactivityMs: DEFAULT_SHELL_INACTIVITY_MS,
  terminalShellPath: "",
  compactionTriggerRatio: DEFAULT_COMPACTION_TRIGGER_RATIO,
  compactionTriggerTokens: DEFAULT_COMPACTION_TRIGGER_TOKENS,
  compactionEngine: DEFAULT_COMPACTION_ENGINE,
  conversationBranchEnabled: false,
  conversationGoalContinuationEnabled: true,
  conversationGoalMaxAttempts: 3,
  conversationGoalTokenBudget: null,
};

export function getSettingsPath(): string {
  return join(getMyBuddyDir(), "settings.json");
}

/**
 * settings.json 快照缓存（进程级）。
 *
 * 主进程每秒会读几十上百次设置：压缩策略（`compactionEngine`/`productCompaction`）、
 * 常驻开关、记忆门控、Dots 偏好等全是同步 getter。旧实现每次 `read()` 都要
 * mkdir + readFileSync + JSON.parse + `SettingsManager.create()`（自带文件锁读），
 * 单次约 1ms，密度高到把主线程长期压在同步磁盘 I/O 上，事件循环 p99 延迟 50ms+，
 * 表现为界面整体发卡、鼠标移动掉帧。
 *
 * 这里按 (mtimeMs,size) 做快照：文件没变就只付一次 statSync，变了才重新解析，
 * 所以「运行中改设置立即生效」的既有语义不变（外部改写同样会被读到）。
 */
interface SettingsSnapshot {
  path: string;
  stamp: string | null;
  settings: AppSettings;
}

let settingsSnapshot: SettingsSnapshot | null = null;

function settingsFileStamp(path: string): string | null {
  // Crash residue (`settings.json.tmp`) is part of the observable state: with the
  // main file missing it is the only recoverable copy, and an invalid tmp must be
  // deleted even when canonical settings are unchanged. It therefore belongs in
  // the cache key; otherwise a warm snapshot hides recovery/cleanup entirely.
  let tmpStamp = "-";
  try {
    const tmp = statSync(`${path}.tmp`);
    tmpStamp = `${tmp.mtimeMs}:${tmp.size}`;
  } catch {
    /* no stale tmp */
  }
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}|${tmpStamp}`;
  } catch {
    return `missing|${tmpStamp}`;
  }
}

/** 测试/诊断用：外部直接改写 settings.json 后强制下一次 read 重新解析。 */
export function invalidateAppSettingsCache(): void {
  settingsSnapshot = null;
}

/**
 * 安全原子写（收口）：同目录临时文件 + flush/close + rename 替换（Windows 兼容，rename 可替换
 * 已存在目标）。失败时清理临时文件并抛错，原文件绝不被截断（旧 writeFileSync 直接截断目标，
 * 崩溃窗口会把 settings.json 写成空/半文件）。
 */
function writeSettingsAtomic(path: string, data: string): void {
  const tmp = `${path}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "w");
    writeFileSync(fd, data, "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export class AppSettingsStore {
  read(): AppSettings {
    const path = getSettingsPath();
    const stamp = settingsFileStamp(path);
    const cached = settingsSnapshot;
    if (cached && cached.path === path && cached.stamp === stamp) return { ...cached.settings };
    const settings = this.loadFromDisk(path);
    settingsSnapshot = { path, stamp, settings };
    return { ...settings };
  }

  /** 冷路径：仅在 settings.json 的 (mtime,size) 变化后才执行。 */
  private loadFromDisk(path: string): AppSettings {
    this.recoverStaleTmp(path);
    if (!existsSync(path)) return { ...DEFAULTS };
    try {
      const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<AppSettings> & Record<string, unknown>;
      const merged = { ...DEFAULTS, ...migrateLegacyShellPreferences(raw).settings } as AppSettings;
      merged.desktopAppearance = raw.desktopAppearance ? normalizeDesktopAppearance(raw.desktopAppearance) : null;
      merged.dotsSettings = normalizeDotsSettings(raw.dotsSettings);
      merged.dotsPromptOverride = normalizeDotsPromptText(raw.dotsPromptOverride).trim();
      merged.dotsPromptSections = normalizeDotsPromptSections(raw.dotsPromptSections);
      merged.dotsPromptAppend = normalizeDotsPromptText(raw.dotsPromptAppend);
      merged.dotsTodoSettings = normalizeDotsTodoSettings(raw.dotsTodoSettings);
      merged.residentHostEnabled = raw.residentHostEnabled === true;
      if (typeof raw.inputPredictionEnabled === "boolean") merged.inputPredictionEnabled = raw.inputPredictionEnabled;
      if (typeof raw.inputPredictionModelId === "string") merged.inputPredictionModelId = raw.inputPredictionModelId.trim();
      delete (merged as AppSettings & Record<string, unknown>).gatewayBotBindings;
      delete (merged as AppSettings & Record<string, unknown>).backupFiles;
      const piSettings = SettingsManager.create(process.cwd(), getMyBuddyDir());
      const piDefaultProvider = piSettings.getDefaultProvider();
      const piDefaultModel = piSettings.getDefaultModel();
      merged.defaultModelId = piDefaultProvider && piDefaultModel
        ? `${piDefaultProvider}/${piDefaultModel}`
        : "";
      merged.fontSize = normalizeFontScale(merged.fontSize);
      merged.uiFontSize = raw.uiFontSize === undefined
        ? legacyScaleToUiFontSize(raw.fontSize)
        : normalizeUiFontSize(raw.uiFontSize);
      merged.codeFontSize = normalizeCodeFontSize(raw.codeFontSize);
      merged.uiFontFamily = typeof raw.uiFontFamily === "string"
        ? raw.uiFontFamily
        : typeof raw.fontFamily === "string"
          ? raw.fontFamily
          : "";
      merged.codeFontFamily = typeof raw.codeFontFamily === "string" ? raw.codeFontFamily : "";
      merged.replyFontFamily = typeof raw.replyFontFamily === "string" ? raw.replyFontFamily : "";
      merged.replyFontSize = normalizeReplyFontSize(raw.replyFontSize);
      merged.replyFontWeight = normalizeReplyFontWeight(raw.replyFontWeight);
      merged.uiFontWeight = normalizeUiFontWeight(raw.uiFontWeight);
      merged.navigationTypography = normalizeNavigationTypography(raw.navigationTypography);
      merged.replyLayout = normalizeReplyLayout(raw.replyLayout);
      merged.codeTheme = normalizeCodeTheme(raw.codeTheme);
      merged.memoryGatewayEnabled = merged.memoryGatewayEnabled === true;
      merged.memoryGatewayWriteEnabled = merged.memoryGatewayWriteEnabled === true;
      merged.memoryGatewayPort = Number.isInteger(merged.memoryGatewayPort) && merged.memoryGatewayPort >= 1024 && merged.memoryGatewayPort <= 65535
        ? merged.memoryGatewayPort
        : 3351;
      merged.remoteAccessEnabled = merged.remoteAccessEnabled === true;
      merged.remoteAccessPort = Number.isInteger(merged.remoteAccessPort) && merged.remoteAccessPort >= 1024 && merged.remoteAccessPort <= 65535
        ? merged.remoteAccessPort
        : 3352;
      merged.remoteAccessBaseUrl = typeof merged.remoteAccessBaseUrl === "string" ? merged.remoteAccessBaseUrl.trim() : "";
      merged.fontFamily = typeof merged.fontFamily === "string" ? merged.fontFamily : "";
      merged.notificationPreferences = normalizeNotificationPreferences(merged.notificationPreferences);
      merged.disabledExternalAgentIds = Array.isArray(merged.disabledExternalAgentIds)
        ? [...new Set(merged.disabledExternalAgentIds.map((id) => String(id).trim()).filter(Boolean))]
        : undefined;
      merged.externalAgentConfigSelections = normalizeExternalAgentConfigSelections(raw.externalAgentConfigSelections);
      merged.externalAgentConfigOptions = normalizeExternalAgentConfigOptions(raw.externalAgentConfigOptions);
      merged.externalAgentPermissionPolicies = normalizeExternalAgentPermissionPolicies(raw.externalAgentPermissionPolicies);
      merged.modelPreferences = Object.fromEntries(Object.entries(piSettings.getAllModelThinkingLevels())
        .map(([modelId, effort]) => [modelId, { reasoning: { effort } }]));
      // Legacy global thinkingLevel is intentionally dropped: it cannot be safely mapped without model-native reasoning metadata.
      delete (merged as AppSettings & Record<string, unknown>).thinkingLevel;
      merged.shellIsolationLevel = normalizeIsolationLevel(merged.shellIsolationLevel);
      merged.shellInactivityMs = normalizeShellInactivityMs(merged.shellInactivityMs);
      merged.terminalShellPath = normalizeTerminalShellPath(merged.terminalShellPath);
      merged.compactionTriggerRatio = normalizeCompactionTriggerRatio(merged.compactionTriggerRatio);
      merged.compactionTriggerTokens = normalizeCompactionTriggerTokens(merged.compactionTriggerTokens);
      merged.compactionEngine = normalizeCompactionEngine(merged.compactionEngine);
      merged.conversationBranchEnabled = merged.conversationBranchEnabled === true;
      merged.conversationGoalContinuationEnabled = merged.conversationGoalContinuationEnabled !== false;
      merged.conversationGoalMaxAttempts = normalizeGoalMaxAttempts(merged.conversationGoalMaxAttempts);
      merged.conversationGoalTokenBudget = normalizeGoalTokenBudget(merged.conversationGoalTokenBudget);
      return merged;
    } catch {
      // 损坏：轮换保留最近两代损坏副本（.corrupt.bak 最新、.corrupt.bak.1 上一代，数量有界），
      // 告警后安全回退默认；绝不静默覆盖原文件 —— 后续原子写会替换损坏文件，副本可人工恢复。
      try {
        const backup = `${path}.corrupt.bak`;
        const prev = `${backup}.1`;
        if (existsSync(backup)) {
          try {
            rmSync(prev, { force: true });
            renameSync(backup, prev);
          } catch {
            /* 轮换失败仍保留当前 bak */
          }
        }
        copyFileSync(path, backup);
      } catch {
        /* 备份失败不阻断回退 */
      }
      console.warn(
        `[AppSettingsStore] settings.json 解析失败，已回退默认值（损坏副本保留于 ${path}.corrupt.bak）`,
      );
      return { ...DEFAULTS };
    }
  }

  write(partial: Partial<AppSettings>): AppSettings {
    const current = this.read();
    const next = { ...current, ...partial };
    if (partial.desktopAppearance !== undefined) {
      next.desktopAppearance = partial.desktopAppearance ? normalizeDesktopAppearance(partial.desktopAppearance) : null;
    }
    if ("dotsSettings" in partial) {
      next.dotsSettings = normalizeDotsSettings(partial.dotsSettings, normalizeDotsSettings(current.dotsSettings));
    }
    if (partial.dotsPromptOverride !== undefined) next.dotsPromptOverride = normalizeDotsPromptText(partial.dotsPromptOverride).trim();
    if (partial.dotsPromptSections !== undefined) next.dotsPromptSections = normalizeDotsPromptSections(partial.dotsPromptSections, current.dotsPromptSections);
    if (partial.dotsPromptAppend !== undefined) next.dotsPromptAppend = normalizeDotsPromptText(partial.dotsPromptAppend);
    if (partial.dotsTodoSettings !== undefined) next.dotsTodoSettings = normalizeDotsTodoSettings(partial.dotsTodoSettings);
    if (partial.inputPredictionEnabled !== undefined) next.inputPredictionEnabled = partial.inputPredictionEnabled === true;
    if (partial.inputPredictionModelId !== undefined) next.inputPredictionModelId = String(partial.inputPredictionModelId).trim();
    delete (next as AppSettings & Record<string, unknown>).backupFiles;
    // 已下线：场景模型推荐的残留字段，下一次写入即从 settings.json 清掉。
    delete (next as AppSettings & Record<string, unknown>).taskModelRecommendations;
    if (partial.memoryGatewayPort !== undefined) {
      next.memoryGatewayPort = Number.isInteger(partial.memoryGatewayPort) && partial.memoryGatewayPort >= 1024 && partial.memoryGatewayPort <= 65535
        ? partial.memoryGatewayPort
        : 3351;
    }
    if (partial.remoteAccessPort !== undefined) {
      next.remoteAccessPort = Number.isInteger(partial.remoteAccessPort) && partial.remoteAccessPort >= 1024 && partial.remoteAccessPort <= 65535
        ? partial.remoteAccessPort
        : 3352;
    }
    if (partial.remoteAccessBaseUrl !== undefined) {
      next.remoteAccessBaseUrl = typeof partial.remoteAccessBaseUrl === "string" ? partial.remoteAccessBaseUrl.trim() : "";
    }
    if (partial.fontSize !== undefined) {
      next.fontSize = normalizeFontScale(partial.fontSize);
    }
    if (partial.uiFontSize !== undefined) {
      next.uiFontSize = normalizeUiFontSize(partial.uiFontSize);
    }
    if (partial.codeFontSize !== undefined) {
      next.codeFontSize = normalizeCodeFontSize(partial.codeFontSize);
    }
    if (partial.uiFontFamily !== undefined) {
      next.uiFontFamily = typeof partial.uiFontFamily === "string" ? partial.uiFontFamily : "";
    }
    if (partial.codeFontFamily !== undefined) {
      next.codeFontFamily = typeof partial.codeFontFamily === "string" ? partial.codeFontFamily : "";
    }
    if (partial.replyFontFamily !== undefined) {
      next.replyFontFamily = typeof partial.replyFontFamily === "string" ? partial.replyFontFamily : "";
    }
    if (partial.replyFontSize !== undefined) next.replyFontSize = normalizeReplyFontSize(partial.replyFontSize);
    if (partial.replyFontWeight !== undefined) next.replyFontWeight = normalizeReplyFontWeight(partial.replyFontWeight);
    if (partial.uiFontWeight !== undefined) next.uiFontWeight = normalizeUiFontWeight(partial.uiFontWeight);
    if (partial.navigationTypography !== undefined) next.navigationTypography = normalizeNavigationTypography(partial.navigationTypography);
    if (partial.replyLayout !== undefined) next.replyLayout = normalizeReplyLayout(partial.replyLayout);
    if (partial.codeTheme !== undefined) {
      next.codeTheme = normalizeCodeTheme(partial.codeTheme);
    }
    if (partial.notificationPreferences !== undefined) {
      next.notificationPreferences = normalizeNotificationPreferences(partial.notificationPreferences);
    }
    if (partial.disabledExternalAgentIds !== undefined) {
      next.disabledExternalAgentIds = [...new Set((partial.disabledExternalAgentIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    }
    if (partial.externalAgentConfigSelections !== undefined) {
      next.externalAgentConfigSelections = normalizeExternalAgentConfigSelections(partial.externalAgentConfigSelections);
    }
    if (partial.externalAgentConfigOptions !== undefined) {
      next.externalAgentConfigOptions = normalizeExternalAgentConfigOptions(partial.externalAgentConfigOptions);
    }
    delete (next as AppSettings & Record<string, unknown>).thinkingLevel;
    if (partial.shellIsolationLevel !== undefined) {
      next.shellIsolationLevel = normalizeIsolationLevel(partial.shellIsolationLevel);
    }
    if (partial.shellInactivityMs !== undefined) {
      next.shellInactivityMs = normalizeShellInactivityMs(partial.shellInactivityMs);
    }
    if (partial.terminalShellPath !== undefined) {
      next.terminalShellPath = normalizeTerminalShellPath(partial.terminalShellPath);
    }
    if (partial.compactionTriggerRatio !== undefined) {
      next.compactionTriggerRatio = normalizeCompactionTriggerRatio(partial.compactionTriggerRatio);
    }
    if (partial.compactionTriggerTokens !== undefined) {
      next.compactionTriggerTokens = normalizeCompactionTriggerTokens(partial.compactionTriggerTokens);
    }
    if (partial.compactionEngine !== undefined) {
      next.compactionEngine = normalizeCompactionEngine(partial.compactionEngine);
    }
    if (partial.conversationGoalContinuationEnabled !== undefined) {
      next.conversationGoalContinuationEnabled = partial.conversationGoalContinuationEnabled !== false;
    }
    if (partial.conversationGoalMaxAttempts !== undefined) {
      next.conversationGoalMaxAttempts = normalizeGoalMaxAttempts(partial.conversationGoalMaxAttempts);
    }
    if (partial.conversationGoalTokenBudget !== undefined) {
      next.conversationGoalTokenBudget = normalizeGoalTokenBudget(partial.conversationGoalTokenBudget);
    }
    const persisted = { ...next } as Record<string, unknown>;
    delete persisted.defaultModelId;
    delete persisted.modelPreferences;
    // Until startup migration has succeeded, retain the inert legacy source.
    // Consumers read only the Pi projection above.
    const legacy = this.readLegacyModelPreferences();
    if (Object.keys(legacy).length) persisted.modelPreferences = legacy;
    writeSettingsAtomic(getSettingsPath(), `${JSON.stringify(persisted, null, 2)}\n`);
    // 写入后立即失效快照：同一毫秒内 (mtime,size) 可能看不出变化，不能靠 stat 兜底。
    invalidateAppSettingsCache();
    return next;
  }

  readLegacyModelPreferences(): ModelPreferencesDto {
    try {
      const raw = JSON.parse(readFileSync(getSettingsPath(), "utf8"));
      return normalizeModelPreferences(raw.modelPreferences);
    } catch { return {}; }
  }

  /** Run before Pi sessions/subagent workers read the shared settings file. */
  migrateShellPreferences(path = getSettingsPath()): void {
    this.recoverStaleTmp(path);
    if (!existsSync(path)) return;
    let raw: Record<string, unknown>;
    try { raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; }
    catch { return; } // The existing read/recovery path handles corrupt settings without losing the source.
    const migration = migrateLegacyShellPreferences(raw);
    if (migration.changed) {
      writeSettingsAtomic(path, `${JSON.stringify(migration.settings, null, 2)}\n`);
      invalidateAppSettingsCache();
    }
  }

  archiveLegacyModelPreferences(): void {
    const path = getSettingsPath();
    if (!existsSync(path)) return;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (raw.modelPreferences === undefined) return;
    // Archival only; no runtime consumer reads this field.
    raw.legacyModelPreferences = raw.modelPreferences;
    delete raw.modelPreferences;
    writeSettingsAtomic(path, `${JSON.stringify(raw, null, 2)}\n`);
    invalidateAppSettingsCache();
  }

  /**
   * P3-4：崩溃残留 settings.json.tmp 的安全处理（与 tmp+fsync+rename 原子写一致）：
   * - 主文件存在（无论是否可解析）→ tmp 是陈旧残留（原子写崩溃发生在 rename 前，主文件仍是
   *   上一版完整数据），安全删除；
   * - 主文件缺失且 tmp 是完整有效 JSON → 原子恢复（rename 回正式路径），避免丢失唯一副本；
   * - 主文件缺失且 tmp 无效/半写 → 保守删除并告警，绝不把半写 tmp 当正式配置。
   */
  private recoverStaleTmp(path: string): void {
    const tmp = `${path}.tmp`;
    if (!existsSync(tmp)) return;
    if (existsSync(path)) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      return;
    }
    // 主文件缺失：仅完整有效 JSON 才恢复
    try {
      JSON.parse(readFileSync(tmp, "utf-8"));
      renameSync(tmp, path);
      console.warn(`[AppSettingsStore] settings.json 缺失，已从 .tmp 原子恢复（${path}）`);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      console.warn(`[AppSettingsStore] settings.json 缺失且 .tmp 无效，已删除残留（${tmp}）`);
    }
  }

  /**
   * P3-3：孤儿 key 对账（幂等）—— 删除 taskConnectorIds 中所有不存在于 existingTaskIds 的任务 key
   * （仅明确不存在的任务；trash/archive/restore 中任务行仍在，其 key 保留）。返回被清理的 taskId
   * 列表；无孤儿时零写入。启动时调用：purge 删行与 onPurge 清理之间崩溃的窗口由下次启动兜底。
   */
  reconcileTaskConnectorIds(existingTaskIds: ReadonlySet<string>): string[] {
    const current = this.read();
    const record = current.taskConnectorIds;
    if (!record || Object.keys(record).length === 0) return [];
    const orphans = Object.keys(record).filter((taskId) => !existingTaskIds.has(taskId));
    if (orphans.length === 0) return [];
    const next = { ...record };
    for (const taskId of orphans) delete next[taskId];
    this.write({ ...current, taskConnectorIds: next });
    return orphans;
  }

  /** 任务级 Active Connector 持久化：读取（无记录返回 undefined，不落盘默认值） */
  getTaskConnectorIds(taskId: string): string[] | undefined {
    if (!taskId) return undefined;
    const record = this.read().taskConnectorIds;
    const ids = record?.[taskId];
    return Array.isArray(ids) ? ids : undefined;
  }

  /** 任务级 Active Connector 持久化：写入（空数组也显式记录，与「未设置」区分） */
  setTaskConnectorIds(taskId: string, ids: string[]): void {
    if (!taskId) return;
    const next = [...new Set((ids ?? []).map((x) => String(x).trim()).filter(Boolean))];
    const current = this.read();
    this.write({ ...current, taskConnectorIds: { ...(current.taskConnectorIds ?? {}), [taskId]: next } });
  }

  /** 任务级 Active Connector 持久化：删除任务时清理对应记录（防无限增长） */
  clearTaskConnectorIds(taskId: string): void {
    if (!taskId) return;
    const current = this.read();
    const record = current.taskConnectorIds;
    if (!record || !(taskId in record)) return;
    const next = { ...record };
    delete next[taskId];
    this.write({ ...current, taskConnectorIds: next });
  }

  /** 获取 ~/.mybuddy 所在磁盘的容量信息 */
  getDiskSpace(): DiskSpaceDto {
    const dir = getMyBuddyDir();
    try {
      // Node >= 18.15 的 statfsSync
      if (_statfsSync) {
        const stats = _statfsSync(dir);
        const blockSize = stats.bsize;
        return {
          usedBytes: (stats.blocks - stats.bfree) * blockSize,
          totalBytes: stats.blocks * blockSize,
          freeBytes: stats.bavail * blockSize,
        };
      }
    } catch {
      // fallback below
    }
    // fallback: Windows 用 PowerShell 的 Get-PSDrive（实现见 platform/fs-security；其它平台返回 null）
    const fallback = readDiskSpaceFallback(dir);
    if (fallback) return fallback;

    // fallback: 再试一次 statfsSync (Node >= 18.15)
    {
      try {
        if (_statfsSync) {
          const stats = _statfsSync(dir);
          const blockSize = stats.bsize;
          return {
            usedBytes: (stats.blocks - stats.bfree) * blockSize,
            totalBytes: stats.blocks * blockSize,
            freeBytes: stats.bavail * blockSize,
          };
        }
      } catch {
        // ignore
      }
    }
    return { usedBytes: 0, totalBytes: 0, freeBytes: 0 };
  }
}
