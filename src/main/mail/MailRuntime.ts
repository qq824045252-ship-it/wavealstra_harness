import type Database from "better-sqlite3";
import { MailIpc } from "../../shared/mail-ipc";
import { normalizeDotsSettings, type DotsSettings } from "../../shared/dots-settings";
import { getMyBuddyDir } from "../paths";
import { MailRepository } from "./MailRepository";
import { MailService, type MailCredentialAccess } from "./MailService";
import { MailSyncService } from "./MailSyncService";
import { ImapSmtpAdapter } from "./adapters/ImapSmtpAdapter";
import { GoogleMailAdapter } from "./adapters/GoogleMailAdapter";
import { GoogleAccountRouter } from "./adapters/GoogleAccountRouter";
import { createGwsRequester, createGwsRunner, readGwsGoogleProfile } from "./adapters/gwsTransport";
import { MicrosoftMailAdapter } from "./adapters/MicrosoftMailAdapter";
import { createMailOAuthRunner } from "./MailOAuthRunner";
import { readMailOAuthConfig, saveMailOAuthConfig } from "./MailOAuthConfig";
import { takeRefreshedCredentials } from "./MailOAuth";
import { MailAutoSync } from "./MailAutoSync";
import { MailSyncSettingsStore } from "./MailSyncSettingsStore";
import { MAIL_DRAFT_SYSTEM_PROMPT, renderMailDraftContext } from "./MailDraftPrompt";
import { MAIL_TRANSLATE_SYSTEM_PROMPT, renderTranslateInput } from "./MailTranslatePrompt";
import {
  clearMailCredential,
  getMailSecret,
  mailCredentialState,
  migrateLegacyForAccounts,
  saveMailCredential,
} from "./MailCredentialStore";

export interface MailRuntimeDeps {
  db: Database.Database;
  /** 应用设置里的 Dots 部分；旧 IMAP 凭据迁移要读它的账号表。 */
  settings: () => Partial<DotsSettings> | undefined;
  agent: {
    hasDefaultModelForDrafts: () => boolean;
    generateMailDraft: (request: { systemPrompt: string; userText: string; maxTokens: number }) => Promise<string>;
  };
  createTask: (input: { title: string; note?: string }) => Promise<string>;
  broadcast: (channel: string, payload: unknown) => void;
  /** 退出时清掉补偿定时器的钩子。 */
  onQuit: (fn: () => void) => void;
}

export interface MailRuntime {
  service: MailService;
  sync: MailSyncService;
}

/**
 * 邮箱子系统的装配点：仓储、凭据、适配器、同步、IPC 服务与 Dots 账号池。
 *
 * 这里只做接线，不含业务判断；拆出来是为了别让 `index.ts` 继续长。
 */
export function createMailRuntime(deps: MailRuntimeDeps): MailRuntime {
  const dir = getMyBuddyDir();
  const repository = new MailRepository(deps.db);
  // 凭据仍是 safeStorage：渲染层只拿到「有没有密码 / Token 是否过期」，明文只在主进程内进出。
  const credentials: MailCredentialAccess = {
    read: accountId => getMailSecret(dir, accountId),
    save: (accountId, secrets) => saveMailCredential(dir, accountId, secrets),
    clear: accountId => clearMailCredential(dir, accountId),
    state: accounts => mailCredentialState(dir, accounts),
  };
  const adapters = {
    imap: new ImapSmtpAdapter(),
    // google 协议按账号分发：gws 账号走本机 CLI 授权，其余走应用自己的 OAuth。
    google: new GoogleAccountRouter(
      new GoogleMailAdapter(),
      new GoogleMailAdapter({ requester: createGwsRequester(createGwsRunner()) }),
    ),
    microsoft: new MicrosoftMailAdapter(),
  };
  let revision = 0;
  const broadcastChange = (reason: "sync" | "status" | "account" | "group" | "flags" | "ai" | "dots", accountId: string | null): void => {
    revision += 1;
    deps.broadcast(MailIpc.changed, { revision, reason, accountId });
  };
  const syncPreferences = new MailSyncSettingsStore(dir);
  // 调度器要先于 service 建好（service 的依赖里有它），而它执行的那轮刷新要调 service，
  // 所以用 serviceRef 延迟绑定，避免循环依赖。
  let serviceRef: MailService | null = null;
  const autoSync = new MailAutoSync({
    settings: () => syncPreferences.read(),
    run: async () => { await serviceRef?.backgroundSync(); },
    onStateChange: () => broadcastChange("status", null),
  });
  const sync = new MailSyncService({
    repository,
    dir,
    adapters,
    readCredentials: accountId => credentials.read(accountId),
    writeCredentials: (accountId, secrets) => credentials.save(accountId, secrets),
    takeRefreshed: accountId => takeRefreshedCredentials(accountId),
    // 账号进出「同步中」也要让界面知道，否则点了单个邮箱刷新看不出有没有在连。
    onStateChange: () => broadcastChange("status", null),
    prefetch: true,
    generate: context => deps.agent.generateMailDraft({
      systemPrompt: MAIL_DRAFT_SYSTEM_PROMPT,
      userText: renderMailDraftContext(context),
      maxTokens: 700,
    }),
    translate: input => deps.agent.generateMailDraft({
      systemPrompt: MAIL_TRANSLATE_SYSTEM_PROMPT,
      userText: renderTranslateInput(input),
      maxTokens: 1_500,
    }),
  });
  const service = new MailService({
    repository,
    sync,
    autoSync,
    syncPreferences: {
      read: () => syncPreferences.read(),
      save: patch => syncPreferences.save(patch),
    },
    credentials,
    adapters,
    oauth: createMailOAuthRunner({
      readConfig: () => readMailOAuthConfig(dir),
      onProgress: progress => deps.broadcast(MailIpc.oauthProgress, progress),
    }),
    oauthConfig: {
      read: () => readMailOAuthConfig(dir),
      save: patch => saveMailOAuthConfig(dir, patch),
    },
    gwsGoogle: { profile: () => readGwsGoogleProfile() },
    aiAvailable: () => deps.agent.hasDefaultModelForDrafts(),
    prefetch: true,
    createTask: deps.createTask,
  });
  serviceRef = service;
  service.setChangeListener((accountId, reason) => broadcastChange(reason, accountId));
  // 上次进程若在同步中被杀，账号会卡在 syncing；启动时归位，别让界面永远显示「同步中」。
  repository.resetStaleSyncing();
  // 标记补偿队列：本地先改、远端失败后按指数退避每分钟重试；队列在 SQLite 里，重启不丢。
  const flagTimer = setInterval(() => { void sync.drainFlagRetries().catch(() => undefined); }, 60_000);
  flagTimer.unref?.();
  // 自动刷新：间隔与开关来自邮箱设置抽屉，默认 10 分钟；启动 30 秒后先自动取一次。
  autoSync.start();
  deps.onQuit(() => {
    clearInterval(flagTimer);
    autoSync.stop();
  });
  // 旧 dots/imap-accounts.json 的密码按邮箱地址搬到 mail/credentials.json；原文件不动。
  void migrateLegacyForAccounts(dir, repository.listAccounts(), normalizeDotsSettings(deps.settings()).imap.accounts)
    .then(migrated => { if (migrated.length) console.info(`[mail] 已迁移 Dots IMAP 凭据：${migrated.join(", ")}`); })
    .catch(error => console.warn("[mail] 旧 IMAP 凭据迁移失败（不影响新账号）：", error));
  // Dots 侧不再走 IMAP 常驻：它直接读 service.listForDots / readBodyForDots（只读本地库）。
  return { service, sync };
}
