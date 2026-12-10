import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ProxyAgent } from "undici";
import type { MailAccount } from "../../shared/mail-domain";
import type { MailAdapterCredentials } from "./adapters/MailAdapter";

/**
 * Google / Microsoft 云端邮箱共用的 OAuth 2.0 实现。
 *
 * 三条硬约束：
 * 1) 桌面公共客户端只走 PKCE（S256）+ 本机 loopback 回调，绝不硬编码 client_secret；
 * 2) Client ID 默认取构建期注入的 `MYBUDDY_GOOGLE_CLIENT_ID` / `MYBUDDY_MICROSOFT_CLIENT_ID`，
 *    为空时要求用户到「高级设置」填自己的 Client ID（官方构建是否内置由打包期决定）；
 * 3) 适配器不负责持久化：刷新出来的新令牌写进模块内 last-known 表，上层（MailSyncService）
 *    用 `takeRefreshedCredentials(accountId)` 取走，交给 `MailCredentialStore` 用 safeStorage 落盘。
 */

export type OAuthProvider = "google" | "microsoft";

/** 构建期注入的默认 Client ID；空字符串表示没有内置，必须由账号高级设置覆盖。 */
export const DEFAULT_GOOGLE_CLIENT_ID: string = process.env.MYBUDDY_GOOGLE_CLIENT_ID ?? "";
/** Google 桌面客户端的 Client Secret（不是可保密的凭据；换令牌时必须带）。 */
export const DEFAULT_GOOGLE_CLIENT_SECRET: string = process.env.MYBUDDY_GOOGLE_CLIENT_SECRET ?? "";
export const DEFAULT_MICROSOFT_CLIENT_ID: string = process.env.MYBUDDY_MICROSOFT_CLIENT_ID ?? "";
export const DEFAULT_MICROSOFT_CLIENT_SECRET: string = process.env.MYBUDDY_MICROSOFT_CLIENT_SECRET ?? "";

export const GOOGLE_AUTHORIZE_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const MICROSOFT_LOGIN_BASE = "https://login.microsoftonline.com";
export const DEFAULT_MICROSOFT_TENANT = "common";

/** 本机回调地址的固定路径；端口由系统在 127.0.0.1 上随机分配。 */
export const OAUTH_CALLBACK_PATH = "/oauth/callback";
/** 单条 HTTP 请求的总超时：云端接口卡住时不能拖死整个同步。 */
export const OAUTH_HTTP_TIMEOUT_MS = 30_000;
/** 令牌过期前 60 秒就提前换新，避免请求在飞行途中刚好过期。 */
export const TOKEN_REFRESH_WINDOW_MS = 60_000;
/** 等用户完成浏览器授权的最长时间。 */
/** 等回调的超时：太长会让人以为「卡死」，90 秒足够走完登录+同意。 */
export const OAUTH_CALLBACK_TIMEOUT_MS = 90_000;
/** 刷新失败 / 令牌失效时统一给用户看的话术，上层按这句话判断「需要重新授权」。 */
export const OAUTH_EXPIRED_MESSAGE = "授权已过期，请重新连接。";

/** Gmail 三件套：读写标签（含归档与已读）、发信、读邮箱地址。 */
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/userinfo.email",
] as const;

/**
 * 同意页允许用户逐项取消勾选：取消 Gmail 后令牌照样发得下来，
 * 但之后每次调 Gmail API 都是 403 insufficient scopes，用户只会看到一串英文 JSON。
 * 这里在「创建账号之前」就拦住，直接告诉他要勾哪两项。
 */
export function assertMailboxScopes(provider: OAuthProvider, scope: string | null): void {
  if (!scope) return;
  const granted = scope.split(/\s+/).filter(Boolean);
  if (provider === "google") {
    const hasGmail = granted.some((item) => item === "https://mail.google.com/"
      || item.startsWith("https://www.googleapis.com/auth/gmail."));
    if (hasGmail) return;
    throw new Error(
      "授权页没有勾选 Gmail 权限：这次只拿到了基础账号权限，读信会被 Google 拒绝（403 insufficient scopes）。"
      + "请重新授权，并在同意页把「查看、编辑、创建和删除您的电子邮件」和「发送电子邮件」都保持勾选。",
    );
  }
  if (granted.some((item) => /graph\.microsoft\.com\/Mail\./i.test(item))) return;
  throw new Error(
    "授权页没有勾选邮件权限：这次只拿到了基础账号权限，同步会被 Microsoft 拒绝。"
    + "请重新授权，并在同意页勾选「读取和写入邮件」等邮件权限。",
  );
}

/** Graph 四件套：离线刷新、读写邮件、发信、读基本资料。 */
export const MICROSOFT_SCOPES = [
  "offline_access",
  "https://graph.microsoft.com/Mail.ReadWrite",
  "https://graph.microsoft.com/Mail.Send",
  "https://graph.microsoft.com/User.Read",
] as const;

type FetchLike = typeof fetch;

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

/** RFC 7636 的 S256：`challenge = base64url(sha256(verifier))`。 */
export function createPkcePair(): PkcePair {
  // 48 字节随机数 → 64 个 URL 安全字符，落在 RFC 7636 要求的 43–128 区间内。
  const verifier = base64UrlEncode(randomBytes(48));
  const challenge = base64UrlEncode(createHash("sha256").update(verifier, "ascii").digest());
  return { verifier, challenge, method: "S256" };
}

/** 一次性 state：回调里必须原样带回，用来挡住串话 / CSRF。 */
export function createOAuthState(): string {
  return base64UrlEncode(randomBytes(24));
}

/** 微软默认多租户（`common`）；高级设置里填单租户 ID 时只允许安全字符。 */
export function normalizeTenantId(value?: string | null): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return DEFAULT_MICROSOFT_TENANT;
  if (!/^[A-Za-z0-9.-]+$/.test(trimmed)) {
    throw new Error("租户 ID 只能包含字母、数字、点和连字符；多租户请留空（默认 common）。");
  }
  return trimmed;
}

export interface GoogleAuthUrlOptions {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  /** 已登录过的邮箱：让 Google 直接定位账号，省掉一次选号。 */
  loginHint?: string | null;
  scopes?: readonly string[];
}

/**
 * Google 授权地址：PKCE + 离线授权。
 * `access_type=offline` 且 `prompt=consent` 才会每次都发 refresh_token——
 * 少了 prompt=consent，老用户第二次授权拿不到刷新令牌，等于每次同步都要重连。
 */
export function buildGoogleAuthUrl(options: GoogleAuthUrlOptions): string {
  if (!options.clientId.trim()) throw new Error(missingClientIdMessage("google"));
  const url = new URL(GOOGLE_AUTHORIZE_ENDPOINT);
  url.searchParams.set("client_id", options.clientId.trim());
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", (options.scopes ?? GOOGLE_SCOPES).join(" "));
  url.searchParams.set("code_challenge", options.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", options.state);
  const hint = options.loginHint?.trim();
  if (hint) url.searchParams.set("login_hint", hint);
  return url.toString();
}

export interface MicrosoftAuthUrlOptions {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  tenantId?: string | null;
  loginHint?: string | null;
  scopes?: readonly string[];
}

export function microsoftAuthorizeEndpoint(tenantId?: string | null): string {
  return `${MICROSOFT_LOGIN_BASE}/${normalizeTenantId(tenantId)}/oauth2/v2.0/authorize`;
}

export function microsoftTokenEndpoint(tenantId?: string | null): string {
  return `${MICROSOFT_LOGIN_BASE}/${normalizeTenantId(tenantId)}/oauth2/v2.0/token`;
}

/** 微软授权地址：租户默认 `common`，同样只走 PKCE，不要 client_secret。 */
export function buildMicrosoftAuthUrl(options: MicrosoftAuthUrlOptions): string {
  if (!options.clientId.trim()) throw new Error(missingClientIdMessage("microsoft"));
  const url = new URL(microsoftAuthorizeEndpoint(options.tenantId));
  url.searchParams.set("client_id", options.clientId.trim());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", (options.scopes ?? MICROSOFT_SCOPES).join(" "));
  url.searchParams.set("code_challenge", options.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", options.state);
  const hint = options.loginHint?.trim();
  if (hint) url.searchParams.set("login_hint", hint);
  return url.toString();
}

function missingClientIdMessage(provider: OAuthProvider): string {
  const label = provider === "google" ? "Google" : "Microsoft";
  return `还没有配置 ${label} 的 OAuth Client ID：请到「高级设置」填写自己的 Client ID 后重试。`;
}

/** 账号级 OAuth 参数：高级设置里的覆盖项优先于构建期内置值。 */
export interface OAuthClientConfig {
  provider: OAuthProvider;
  clientId: string;
  /** Google 桌面/网页客户端换令牌时需要；微软公共客户端为 null。 */
  clientSecret: string | null;
  /** 仅微软使用；Google 恒为 null。 */
  tenantId: string | null;
  proxyUrl: string | null;
}

export function resolveOAuthClient(account: MailAccount, provider: OAuthProvider): OAuthClientConfig {
  const override = account.oauth?.clientId?.trim() ?? "";
  const builtin = (provider === "google" ? DEFAULT_GOOGLE_CLIENT_ID : DEFAULT_MICROSOFT_CLIENT_ID).trim();
  const clientId = override || builtin;
  if (!clientId) throw new Error(missingClientIdMessage(provider));
  const secretOverride = account.oauth?.clientSecret?.trim() ?? "";
  const secretBuiltin = (provider === "google" ? DEFAULT_GOOGLE_CLIENT_SECRET : DEFAULT_MICROSOFT_CLIENT_SECRET).trim();
  const clientSecret = secretOverride || secretBuiltin || null;
  return {
    provider,
    clientId,
    clientSecret,
    tenantId: provider === "microsoft" ? normalizeTenantId(account.oauth?.tenantId) : null,
    proxyUrl: account.oauth?.proxyUrl?.trim() || null,
  };
}

/**
 * 解析 loopback 回调。
 *
 * 用户点了「拒绝」时授权服务器只回 `error=access_denied`，这里必须抛中文错误，
 * 否则上层会把它当成「没有新邮件」继续跑。
 */
export function parseLoopbackCallback(rawUrl: string): { code: string; state: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("OAuth 回调地址格式不正确，本次连接已中止，请重新发起。");
  }
  const error = url.searchParams.get("error");
  if (error) {
    const description = url.searchParams.get("error_description") ?? "";
    throw new Error(
      `邮箱授权被拒绝或取消（${error}）${description ? `：${description}` : ""}，请重新发起连接。`,
    );
  }
  const code = url.searchParams.get("code")?.trim() ?? "";
  if (!code) throw new Error("OAuth 回调里没有授权码，请重新发起连接。");
  return { code, state: url.searchParams.get("state") ?? "" };
}

type LoopbackOutcome =
  | { ok: true; code: string; state: string }
  | { ok: false; error: Error };

export interface LoopbackCallbackOptions {
  /** 默认 `/oauth/callback`；换路径主要给测试和自建客户端用。 */
  path?: string;
  /** 等回调的超时，默认 5 分钟。 */
  timeoutMs?: number;
  /**
   * redirect_uri 里用的主机名。
   * Microsoft 只按 `http://localhost` 注册应用（端口忽略），所以那边传 `localhost`；
   * Google 用 `127.0.0.1` 也合法，默认保持不变。
   */
  host?: string;
}

export interface LoopbackCallbackServer {
  /** 完整回调地址，直接作为 redirect_uri 发给授权服务器。 */
  readonly redirectUri: string;
  readonly port: number;
  waitForCallback(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    expectedState?: string;
  }): Promise<{ code: string; state: string }>;
  close(): Promise<void>;
}

function callbackPage(title: string, detail: string): string {
  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    '<meta charset="utf-8">',
    `<title>${title}</title>`,
    '<body style="font-family:system-ui,sans-serif;padding:32px;line-height:1.6">',
    `<h1>${title}</h1>`,
    `<p>${detail}</p>`,
    "</body>",
    "</html>",
  ].join("");
}

/**
 * 起一个只监听 127.0.0.1 的临时回调服务。
 * 端口交给系统随机分配（`listen(0)`），既避开固定端口冲突，也不会暴露到局域网。
 */
export async function startLoopbackServer(options: LoopbackCallbackOptions = {}): Promise<LoopbackCallbackServer> {
  const callbackPath = options.path ?? OAUTH_CALLBACK_PATH;
  const callbackHost = options.host ?? "127.0.0.1";
  const defaultTimeoutMs = options.timeoutMs ?? OAUTH_CALLBACK_TIMEOUT_MS;
  let settle: ((outcome: LoopbackOutcome) => void) | null = null;
  const outcomePromise = new Promise<LoopbackOutcome>((resolve) => {
    settle = resolve;
  });
  let closed = false;

  const respond = (response: ServerResponse, status: number, title: string, detail: string): void => {
    if (response.writableEnded) return;
    response.writeHead(status, { "content-type": "text/html; charset=utf-8", connection: "close" });
    response.end(callbackPage(title, detail));
  };

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    let parsed: URL;
    try {
      parsed = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      respond(response, 400, "回调地址无效", "请回到 MyBuddy 重新发起邮箱连接。");
      return;
    }
    // 微软的注册回调是 `http://localhost`（无路径），浏览器会打到 `/`；
    // 这里把空路径与 `/` 视为同一个回调，免得再要求用户注册带路径的地址。
    const requestedPath = parsed.pathname === "/" ? "" : parsed.pathname;
    const expectedPath = callbackPath === "/" ? "" : callbackPath;
    if (requestedPath !== expectedPath) {
      respond(response, 404, "地址不存在", "这个地址不是邮箱授权回调，请回到 MyBuddy 重新连接。");
      return;
    }
    try {
      const result = parseLoopbackCallback(parsed.toString());
      respond(response, 200, "授权成功", "可以关闭此页面，回到 MyBuddy 继续。");
      settle?.({ ok: true, ...result });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      respond(response, 400, "授权失败", failure.message);
      settle?.({ ok: false, error: failure });
    }
  };

  const server = createServer((request, response) => handle(request, response));
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("无法在 127.0.0.1 上分配回调端口，请检查本机网络与防火墙设置。");
  }
  const port = (address as AddressInfo).port;

  const waitForCallback: LoopbackCallbackServer["waitForCallback"] = async (waitOptions = {}) => {
    const timeoutMs = waitOptions.timeoutMs ?? defaultTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const timedOut = new Promise<LoopbackOutcome>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            ok: false,
            error: new Error(
              `等待授权回调超时（${Math.max(1, Math.round(timeoutMs / 1_000))} 秒）。`
              + "常见原因：浏览器打开了但授权页报 redirect_uri_mismatch（Client ID 不是「桌面应用」类型）、"
              + "授权后浏览器跳不回本机、或本机代理拦了 localhost。可以点「复制授权链接」在浏览器里手动打开后重试。",
            ),
          });
        }, timeoutMs);
        timer.unref?.();
      });
      const aborted = new Promise<LoopbackOutcome>((resolve) => {
        onAbort = () => resolve({ ok: false, error: new Error("邮箱授权已取消。") });
        if (waitOptions.signal?.aborted) onAbort();
        else waitOptions.signal?.addEventListener("abort", onAbort, { once: true });
      });
      const outcome = await Promise.race([outcomePromise, timedOut, aborted]);
      if (!outcome.ok) throw outcome.error;
      if (waitOptions.expectedState && outcome.state !== waitOptions.expectedState) {
        throw new Error("授权回调的 state 校验失败，本次连接已中止，请重新发起。");
      }
      return { code: outcome.code, state: outcome.state };
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) waitOptions.signal?.removeEventListener("abort", onAbort);
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    // 先唤醒还在等的调用方，再关 socket，避免授权窗口被关掉时留下悬挂的 Promise。
    settle?.({ ok: false, error: new Error("邮箱授权已结束。") });
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };

    return { redirectUri: `http://${callbackHost}:${port}${callbackPath}`, port, waitForCallback, close };
}

/**
 * 代理连接池：`account.oauth.proxyUrl` 存在时给 fetch 挂 undici 的 ProxyAgent。
 * 同一个代理地址复用同一个 Agent，避免每次请求都新建连接池。
 */
const proxyAgents = new Map<string, ProxyAgent>();

function proxyAgentFor(proxyUrl?: string | null): ProxyAgent | undefined {
  const url = proxyUrl?.trim();
  if (!url) return undefined;
  const cached = proxyAgents.get(url);
  if (cached) return cached;
  let agent: ProxyAgent;
  try {
    agent = new ProxyAgent({ uri: url });
  } catch (error) {
    throw new Error(`代理地址无效（${url}）：${(error as Error).message}`);
  }
  proxyAgents.set(url, agent);
  return agent;
}

export interface MailHttpRequest {
  url: string;
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: string | null;
  proxyUrl?: string | null;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 出错话术里的服务名，例如「Gmail」「Microsoft Graph」。 */
  label?: string;
}

export interface MailHttpResult {
  status: number;
  ok: boolean;
  text: string;
  /** 解析成功才有值；非 JSON 响应一律 null，由调用方用 typeof 守卫继续判。 */
  json: unknown;
}

interface FetchInitWithDispatcher extends RequestInit {
  dispatcher?: unknown;
}

function parseJsonText(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** 带 30s 超时、外部 AbortSignal 与可选代理的统一 HTTP 入口。 */
export async function mailHttpRequest(request: MailHttpRequest): Promise<MailHttpResult> {
  const fetchImpl = request.fetchImpl ?? fetch;
  const timeoutMs = request.timeoutMs ?? OAUTH_HTTP_TIMEOUT_MS;
  const label = request.label ?? "邮箱服务";
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  const external = request.signal;
  const onAbort = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const init: FetchInitWithDispatcher = {
      method: request.method ?? "GET",
      headers: request.headers,
      body: request.body ?? undefined,
      signal: controller.signal,
    };
    const dispatcher = proxyAgentFor(request.proxyUrl);
    if (dispatcher) init.dispatcher = dispatcher;
    const response = await fetchImpl(request.url, init);
    const text = await response.text();
    return { status: response.status, ok: response.ok, text, json: parseJsonText(text) };
  } catch (error) {
    if (timedOut) {
      throw new Error(`请求 ${label} 超时（${Math.round(timeoutMs / 1000)} 秒），请检查网络或代理设置。`);
    }
    if (external?.aborted) throw new Error(`请求 ${label} 已取消。`);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`无法连接 ${label}：${message || "网络不可用"}`);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}

export interface OAuthClientContext {
  provider: OAuthProvider;
  accountId: string;
  clientId: string;
  /** Google 桌面客户端换令牌时要带；微软公共客户端留空。 */
  clientSecret?: string | null;
  tenantId?: string | null;
  proxyUrl?: string | null;
  fetchImpl?: FetchLike;
  now?: () => number;
  signal?: AbortSignal;
}

export interface OAuthTokenSet {
  accessToken: string;
  /** 授权服务器没回新的 refresh_token 时为 null（沿用旧值）。 */
  refreshToken: string | null;
  expiresAt: number;
  tokenType: string;
  scope: string | null;
}

function tokenEndpoint(context: OAuthClientContext): string {
  return context.provider === "google"
    ? GOOGLE_TOKEN_ENDPOINT
    : microsoftTokenEndpoint(context.tenantId);
}

function providerLabel(provider: OAuthProvider): string {
  return provider === "google" ? "Google 授权服务" : "Microsoft 授权服务";
}

async function postTokenRequest(
  context: OAuthClientContext,
  form: Record<string, string>,
): Promise<OAuthTokenSet> {
  const result = await mailHttpRequest({
    url: tokenEndpoint(context),
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    proxyUrl: context.proxyUrl,
    fetchImpl: context.fetchImpl,
    signal: context.signal,
    label: providerLabel(context.provider),
  });
  const record = asRecord(result.json);
  if (!result.ok) {
    const errorCode = asString(record?.error) ?? `HTTP ${result.status}`;
    const description = asString(record?.error_description) ?? describeBody(result.text);
    if (/client_secret is missing|client_secret/i.test(`${errorCode} ${description}`)) {
      throw new Error(
        "Google 拒绝换令牌：这枚 Client ID 所属的 OAuth 客户端需要 Client Secret（报错 client_secret is missing）。"
        + "请到 Google Cloud「凭据」页把这枚客户端同一行的 Client Secret 也复制到上方的输入框，再重新授权一次。",
      );
    }
    throw new Error(`${errorCode}${description ? `：${description}` : ""}`);
  }
  const accessToken = asString(record?.access_token)?.trim() ?? "";
  if (!accessToken) throw new Error("授权服务器没有返回 access_token，请重新连接邮箱。");
  const expiresIn = asNumber(record?.expires_in) ?? 3600;
  const now = context.now ?? Date.now;
  return {
    accessToken,
    refreshToken: asString(record?.refresh_token),
    expiresAt: now() + Math.max(expiresIn, 1) * 1000,
    tokenType: asString(record?.token_type) ?? "Bearer",
    scope: asString(record?.scope),
  };
}

/** 用授权码 + PKCE verifier 换令牌。 */
export async function exchangeAuthorizationCode(
  context: OAuthClientContext,
  params: { code: string; redirectUri: string; codeVerifier: string },
): Promise<OAuthTokenSet> {
  return postTokenRequest(context, {
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: context.clientId,
    code_verifier: params.codeVerifier,
    ...(context.clientSecret ? { client_secret: context.clientSecret } : {}),
  });
}

/** 用 refresh_token 换新的 access_token；微软侧需要重新声明 scope。 */
export async function refreshAccessToken(
  context: OAuthClientContext,
  refreshToken: string,
): Promise<OAuthTokenSet> {
  const token = refreshToken.trim();
  if (!token) throw new Error(OAUTH_EXPIRED_MESSAGE);
  const form: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: context.clientId,
  };
  if (context.clientSecret) form.client_secret = context.clientSecret;
  if (context.provider === "microsoft") form.scope = MICROSOFT_SCOPES.join(" ");
  return postTokenRequest(context, form);
}

/**
 * 模块内 last-known 凭据表。
 *
 * `MailAdapter` 的接口签名是固定的（只进不出 token），所以刷新后的令牌先落在这里，
 * 上层在一次同步结束后调用 `takeRefreshedCredentials()` 取走并加密落盘。
 */
const lastKnownCredentials = new Map<string, MailAdapterCredentials>();

function rememberRefreshedCredentials(accountId: string, credentials: MailAdapterCredentials): void {
  lastKnownCredentials.set(accountId, { ...credentials });
}

/**
 * 取走适配器最近一次刷新出来的凭据（读后即删）。
 *
 * 约定：
 * - 适配器每次 `ensureFreshCredentials()` 刷新成功后都会写入这里；
 * - `MailSyncService` 在每个账号同步完（或抛错后）调用本函数，取到就交给
 *   `MailCredentialStore.saveMailCredential()` 落盘；
 * - 返回 undefined 表示这次没有刷新，不需要落盘。
 */
export function takeRefreshedCredentials(accountId: string): MailAdapterCredentials | undefined {
  const found = lastKnownCredentials.get(accountId);
  if (!found) return undefined;
  lastKnownCredentials.delete(accountId);
  return { ...found };
}

function hasUsableAccessToken(credentials: MailAdapterCredentials, now: number): boolean {
  const accessToken = credentials.accessToken?.trim() ?? "";
  if (!accessToken) return false;
  const expiresAt = typeof credentials.tokenExpiresAt === "number" ? credentials.tokenExpiresAt : null;
  // 没有过期时间（老数据）时先直接当可用，401 会由 authorizedRequest 兜底刷新。
  return expiresAt === null || expiresAt - now > TOKEN_REFRESH_WINDOW_MS;
}

/**
 * 保证拿到一个还没过期的 access token。
 *
 * - 距过期还早于 60 秒 → 直接复用；
 * - 同一个账号在一次同步里会被连续调用多次：优先复用模块内 last-known 的新令牌，
 *   否则每个请求都会拿着调用方传进来的旧凭据各刷新一次；
 * - 没有过期时间（老数据）→ 先用着，401 时由 `authorizedRequest` 兜底刷新；
 * - 刷新失败 → 抛出「授权已过期，请重新连接」，绝不静默返回空结果。
 */
export async function ensureFreshCredentials(
  context: OAuthClientContext,
  credentials: MailAdapterCredentials,
  options: { forceRefresh?: boolean } = {},
): Promise<MailAdapterCredentials> {
  const now = context.now ?? Date.now;
  const remembered = lastKnownCredentials.get(context.accountId);
  const active = remembered && hasUsableAccessToken(remembered, now()) ? remembered : credentials;
  if (hasUsableAccessToken(active, now()) && !options.forceRefresh) return active;

  const refreshToken = active.refreshToken?.trim() || credentials.refreshToken?.trim() || "";
  if (!refreshToken) throw new Error(OAUTH_EXPIRED_MESSAGE);

  let token: OAuthTokenSet;
  try {
    token = await refreshAccessToken(context, refreshToken);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (/无法连接|超时|已取消/.test(detail)) {
      throw new Error(
        `刷新邮箱授权失败：${detail} 请检查网络或代理后重试；若仍失败请重新连接邮箱账号。`,
      );
    }
    throw new Error(`${OAUTH_EXPIRED_MESSAGE}（${detail}）`);
  }
  const merged: MailAdapterCredentials = {
    ...credentials,
    ...active,
    accessToken: token.accessToken,
    refreshToken: token.refreshToken ?? refreshToken,
    tokenExpiresAt: token.expiresAt,
  };
  rememberRefreshedCredentials(context.accountId, merged);
  return merged;
}

/**
 * 带鉴权的一次请求：自动续期；401 时强制刷新后重试一次，仍 401 就明确要求重新授权。
 * 适配器的所有 Gmail / Graph 调用都必须走这里，避免每个方法各写一遍重试逻辑。
 */
export async function authorizedRequest(
  context: OAuthClientContext,
  credentials: MailAdapterCredentials,
  request: MailHttpRequest,
): Promise<MailHttpResult> {
  const send = (token: string): Promise<MailHttpResult> =>
    mailHttpRequest({
      ...request,
      headers: { ...(request.headers ?? {}), authorization: `Bearer ${token}` },
      proxyUrl: request.proxyUrl ?? context.proxyUrl,
      fetchImpl: request.fetchImpl ?? context.fetchImpl,
      signal: request.signal ?? context.signal,
    });

  let current = await ensureFreshCredentials(context, credentials);
  const first = await send(current.accessToken ?? "");
  if (first.status !== 401) return first;

  // 401 多半是服务端提前吊销或时钟偏差：强制刷一次再重试一次。
  current = await ensureFreshCredentials(context, current, { forceRefresh: true });
  const retried = await send(current.accessToken ?? "");
  if (retried.status === 401) {
    throw new Error(`${OAUTH_EXPIRED_MESSAGE}（刷新后的令牌仍被服务端拒绝）`);
  }
  return retried;
}

/** 判断一个错误是不是「需要用户重新授权」，适配器据此决定是记警告还是整次同步失败。 */
export function isAuthorizationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(OAUTH_EXPIRED_MESSAGE) || message.includes("请重新连接");
}

/** 统一的非 2xx 处理：把服务端原文压成一句中文错误。 */
export function requireOk(result: MailHttpResult, label: string, action: string): void {
  if (result.ok) return;
  if (result.status === 401) throw new Error(`${OAUTH_EXPIRED_MESSAGE}（${label} 返回 401）`);
  // Google 的「授权页没勾选邮件权限」不会在换令牌时报错，而是每次调 API 都 403。
  // 把这段原文翻译成「去重新授权并勾选」，否则用户只看到一串 JSON。
  if (result.status === 403 && /insufficient.?scopes?|insufficientPermissions|insufficient permission/i.test(result.text)) {
    throw new Error(
      `${action}失败：${label} 授权里没有邮件权限（403 insufficient scopes）。请重新连接该账号，`
      + "并在 Google 同意页把「查看、编辑、创建和删除您的电子邮件」和「发送电子邮件」都保持勾选。",
    );
  }
  if (result.status === 403 && /accessNotConfigured|has not been used in project/i.test(result.text)) {
    throw new Error(`${action}失败：${label} 的 API 还没在 Google Cloud 项目里启用（403）。先到「API 和服务 → 库」启用 Gmail API。`);
  }
  const detail = describeBody(result.text);
  throw new Error(`${action}失败：${label} 返回 HTTP ${result.status}${detail ? `：${detail}` : ""}`);
}

function describeBody(text: string): string {
  const squeezed = text.replace(/\s+/g, " ").trim();
  return squeezed.length > 200 ? `${squeezed.slice(0, 199)}…` : squeezed;
}

/** JSON 边界守卫：云端回包一律先过这里，再按字段逐个 typeof 判断。 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 把 HTML 正文压成纯文本；只在服务端没给 text 版本时兜底。 */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** `<abc@x>` → `abc@x`；Content-ID 在 MIME 头里带尖括号，UI 里不需要。 */
export function stripAngleBrackets(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().replace(/^</, "").replace(/>$/, "");
  return trimmed || null;
}
