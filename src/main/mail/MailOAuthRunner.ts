import { shell } from "electron";
import type { MailAccount } from "../../shared/mail-domain";
import { mergeOAuthConfig, type MailOAuthConfig } from "./MailOAuthConfig";
import {
  assertMailboxScopes,
  buildGoogleAuthUrl,
  buildMicrosoftAuthUrl,
  createOAuthState,
  createPkcePair,
  exchangeAuthorizationCode,
  mailHttpRequest,
  resolveOAuthClient,
  startLoopbackServer,
} from "./MailOAuth";
import type { MailOAuthOutcome, MailOAuthRunner } from "./MailService";

const GOOGLE_USERINFO = "https://www.googleapis.com/oauth2/v2/userinfo";
const GRAPH_ME = "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName";

export interface MailOAuthRunnerDeps {
  /** 默认用系统浏览器打开；测试可注入。 */
  openExternal?: (url: string) => Promise<void>;
  /** 全局默认 Client ID / Tenant / 代理；没有就只用请求里的覆盖项。 */
  readConfig?: () => Promise<MailOAuthConfig>;
  /** 把授权链接与回调地址交给界面，便于手动打开或排查。 */
  onProgress?: (progress: { protocol: "google" | "microsoft"; authUrl: string; redirectUri: string }) => void;
}

/** 只有 OAuth 需要的字段，其余留空——`resolveOAuthClient` 只读 `oauth` 覆盖项。 */
function draftAccount(
  protocol: "google" | "microsoft",
  request: { clientId?: string; clientSecret?: string; tenantId?: string; proxyUrl?: string },
): MailAccount {
  return {
    id: "oauth-draft",
    groupId: null,
    groupName: null,
    label: "",
    email: "",
    username: null,
    providerKey: protocol === "google" ? "gmail.com" : "outlook.com",
    providerLabel: protocol === "google" ? "Gmail" : "Outlook",
    protocol,
    imap: null,
    smtp: null,
    oauth: {
      ...(request.clientId ? { clientId: request.clientId } : {}),
      ...(request.clientSecret ? { clientSecret: request.clientSecret } : {}),
      ...(request.tenantId ? { tenantId: request.tenantId } : {}),
      ...(request.proxyUrl ? { proxyUrl: request.proxyUrl } : {}),
    },
    color: null,
    allowDotsRead: false,
    syncEnabled: true,
    status: "idle",
    lastSyncAt: null,
    lastError: null,
    unread: 0,
    createdAt: Date.now(),
  };
}

/** 授权完成后问服务端「这是哪个邮箱」，避免让用户自己再填一遍。 */
async function resolveAccountEmail(
  protocol: "google" | "microsoft",
  accessToken: string,
  proxyUrl: string | null,
  signal: AbortSignal,
): Promise<string> {
  const url = protocol === "google" ? GOOGLE_USERINFO : GRAPH_ME;
  const result = await mailHttpRequest({
    url,
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    proxyUrl,
    signal,
    label: protocol === "google" ? "Google 账号信息" : "Microsoft 账号信息",
  });
  const record = typeof result.json === "object" && result.json !== null ? (result.json as Record<string, unknown>) : null;
  const raw = protocol === "google"
    ? (typeof record?.email === "string" ? record.email : "")
    : (typeof record?.mail === "string" ? record.mail : typeof record?.userPrincipalName === "string" ? record.userPrincipalName : "");
  const email = raw.trim().toLowerCase();
  if (!result.ok || !email) throw new Error("授权成功但没能读到邮箱地址，请重试或改用授权码方式添加账号。");
  return email;
}

/**
 * 桌面 OAuth 流程：PKCE + 本机 loopback 回调，公共客户端不碰 client_secret。
 * 失败一律抛中文错误，由 `MailService.startOAuth` 转成 `{ ok: false, error }`。
 */
export function createMailOAuthRunner(deps: MailOAuthRunnerDeps = {}): MailOAuthRunner {
  let controller: AbortController | null = null;
  const openExternal = deps.openExternal ?? (async (url: string) => { await shell.openExternal(url); });

  return {
    async authorize(protocol, request): Promise<MailOAuthOutcome> {
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      const config = deps.readConfig ? await deps.readConfig() : null;
      const merged = config ? mergeOAuthConfig(config, protocol, request) : request;
      const account = draftAccount(protocol, merged);
      const client = resolveOAuthClient(account, protocol);
      const pkce = createPkcePair();
      const state = createOAuthState();
      // 两家都用「无路径的 loopback」：注册时只要填 http://localhost（微软）/ http://127.0.0.1（Google），
      // 端口由系统分配后忽略，用户不用把随机端口抄进控制台。
      const server = await startLoopbackServer(
        protocol === "microsoft" ? { host: "localhost", path: "" } : { path: "" },
      );
      try {
        const url = protocol === "google"
          ? buildGoogleAuthUrl({
            clientId: client.clientId,
            redirectUri: server.redirectUri,
            codeChallenge: pkce.challenge,
            state,
          })
          : buildMicrosoftAuthUrl({
            clientId: client.clientId,
            redirectUri: server.redirectUri,
            codeChallenge: pkce.challenge,
            state,
            tenantId: client.tenantId,
          });
        deps.onProgress?.({ protocol, authUrl: url, redirectUri: server.redirectUri });
        await openExternal(url);
        const callback = await server.waitForCallback({ expectedState: state, signal });
        const tokens = await exchangeAuthorizationCode(
          {
            provider: protocol,
            accountId: account.id,
            clientId: client.clientId,
            clientSecret: client.clientSecret,
            tenantId: client.tenantId,
            proxyUrl: client.proxyUrl,
            signal,
          },
          { code: callback.code, redirectUri: server.redirectUri, codeVerifier: pkce.verifier },
        );
        // 同意页可以逐项取消勾选：邮件权限没勾时先拦住，别建出一个永远同步失败的账号。
        assertMailboxScopes(protocol, tokens.scope);
        const email = await resolveAccountEmail(protocol, tokens.accessToken, client.proxyUrl, signal);
        return {
          email,
          credentials: {
            accessToken: tokens.accessToken,
            ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
            tokenExpiresAt: tokens.expiresAt,
          },
        };
      } finally {
        controller = null;
        await server.close().catch(() => undefined);
      }
    },
    cancel(): void {
      controller?.abort();
      controller = null;
    },
  };
}
