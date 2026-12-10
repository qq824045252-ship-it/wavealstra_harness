import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { MailAccount } from "../src/shared/mail-domain";
import {
  OAUTH_EXPIRED_MESSAGE,
  assertMailboxScopes,
  authorizedRequest,
  buildGoogleAuthUrl,
  buildMicrosoftAuthUrl,
  createOAuthState,
  createPkcePair,
  ensureFreshCredentials,
  exchangeAuthorizationCode,
  normalizeTenantId,
  parseLoopbackCallback,
  requireOk,
  resolveOAuthClient,
  startLoopbackServer,
  takeRefreshedCredentials,
} from "../src/main/mail/MailOAuth";
import {
  buildMimeMessage,
  gmailLabelKind,
  googleFlagDelta,
  toGoogleMessageWrite,
  GoogleMailAdapter,
} from "../src/main/mail/adapters/GoogleMailAdapter";
import {
  graphFlagPatch,
  graphFolderKind,
  toGraphMessageWrite,
  MicrosoftMailAdapter,
} from "../src/main/mail/adapters/MicrosoftMailAdapter";
import type { MailAdapterCredentials } from "../src/main/mail/adapters/MailAdapter";

/**
 * 邮箱 OAuth / 云端适配器的运行时验收。
 *
 * 不联网：所有 HTTP 都走注入的假 fetch；唯一的网络动作是 127.0.0.1 上的
 * loopback 回调服务（本机环回，用来证明「随机端口 + 回调解析」真的能跑通）。
 */

const checks: string[] = [];

function ok(name: string, detail: string): void {
  checks.push(name);
  console.log(`  ✔ ${name} — ${detail}`);
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function accountFixture(patch: Partial<MailAccount> = {}): MailAccount {
  return {
    id: "account-1",
    groupId: null,
    groupName: null,
    label: "公司主邮箱",
    email: "me@example.com",
    username: null,
    providerKey: "google",
    providerLabel: "Google",
    protocol: "google",
    imap: null,
    smtp: null,
    oauth: null,
    color: null,
    allowDotsRead: false,
    syncEnabled: true,
    status: "idle",
    lastSyncAt: null,
    lastError: null,
    unread: 0,
    createdAt: 1_700_000_000_000,
    ...patch,
  };
}

type FakeFetch = typeof fetch;

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface LoggedRequest {
  url: string;
  method: string;
  body: string | null;
  authorization: string;
}

function record(requests: LoggedRequest[], input: string | URL | Request, init?: RequestInit): void {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  requests.push({
    url: requestUrl(input),
    method: init?.method ?? "GET",
    body: typeof init?.body === "string" ? init.body : null,
    authorization: headers.authorization ?? "",
  });
}

/** 把 Subject 头（可能被折叠成多个 encoded-word）解回原文，用来验证 RFC 2047 编码真的可逆。 */
function decodeSubjectHeader(raw: string): string {
  const lines = raw.split("\r\n");
  const start = lines.findIndex((line) => line.startsWith("Subject:"));
  assert.ok(start >= 0, "MIME 里必须有 Subject 头");
  const parts = [lines[start].slice("Subject:".length)];
  for (let index = start + 1; index < lines.length && lines[index].startsWith(" "); index += 1) {
    parts.push(lines[index]);
  }
  const joined = parts.join(" ");
  const words = [...joined.matchAll(/=\?utf-8\?B\?([^?]+)\?=/g)].map((match) =>
    Buffer.from(match[1], "base64").toString("utf8"),
  );
  return words.length ? words.join("") : joined.trim();
}

async function main(): Promise<void> {
  /* ---------------- 1. PKCE ---------------- */
  {
    const pair = createPkcePair();
    const expectedChallenge = base64url(createHash("sha256").update(pair.verifier, "ascii").digest());
    assert.equal(pair.method, "S256");
    assert.equal(pair.challenge, expectedChallenge, "challenge 必须等于 base64url(sha256(verifier))");
    assert.ok(pair.verifier.length >= 43 && pair.verifier.length <= 128, "verifier 长度必须落在 43–128");
    assert.match(pair.verifier, /^[A-Za-z0-9\-._~]+$/, "verifier 只能含 URL 安全字符");
    assert.match(pair.challenge, /^[A-Za-z0-9\-_]+$/, "challenge 是 base64url，不含 +/= 与空格");
    ok("createPkcePair", `verifier=${pair.verifier.length} 字符，challenge=${pair.challenge.length} 字符`);
  }

  /* ---------------- 2. Google 授权地址 ---------------- */
  const redirectUri = "http://127.0.0.1:49213/oauth/callback";
  const pkce = createPkcePair();
  const state = createOAuthState();
  const googleUrl = new URL(
    buildGoogleAuthUrl({
      clientId: "client-123.apps.googleusercontent.com",
      redirectUri,
      codeChallenge: pkce.challenge,
      state,
      loginHint: "me@example.com",
    }),
  );
  {
    assert.equal(googleUrl.origin, "https://accounts.google.com");
    assert.equal(googleUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(googleUrl.searchParams.get("code_challenge"), pkce.challenge);
    assert.equal(googleUrl.searchParams.get("access_type"), "offline");
    assert.equal(googleUrl.searchParams.get("prompt"), "consent");
    assert.equal(googleUrl.searchParams.get("state"), state);
    const scopes = (googleUrl.searchParams.get("scope") ?? "").split(" ").filter(Boolean);
    assert.equal(scopes.length, 3, "Google 只要三个 scope");
    for (const expected of ["gmail.modify", "gmail.send", "userinfo.email"]) {
      assert.ok(
        scopes.some((scope) => scope.includes(expected)),
        `scope 里必须包含 ${expected}`,
      );
    }
    const redirect = googleUrl.searchParams.get("redirect_uri") ?? "";
    assert.ok(redirect.startsWith("http://127.0.0.1:"), "redirect_uri 必须是本机 loopback");
    assert.ok(redirect.endsWith("/oauth/callback"), "redirect_uri 必须以 /oauth/callback 结尾");
    assert.equal(googleUrl.searchParams.get("client_secret"), null, "公共客户端绝不带 client_secret");
    assert.throws(
      () => buildGoogleAuthUrl({ clientId: "", redirectUri, codeChallenge: pkce.challenge, state }),
      /高级设置/,
      "Client ID 为空时必须提示去「高级设置」填写",
    );
    ok("buildGoogleAuthUrl", "S256 + offline + consent + 三个 scope + loopback 回调");
  }

  /* ---------------- 3. 微软授权地址 ---------------- */
  {
    assert.equal(normalizeTenantId(undefined), "common");
    assert.equal(normalizeTenantId("  "), "common");
    assert.equal(normalizeTenantId("contoso.onmicrosoft.com"), "contoso.onmicrosoft.com");

    const common = new URL(
      buildMicrosoftAuthUrl({
        clientId: "ms-client",
        redirectUri,
        codeChallenge: pkce.challenge,
        state,
      }),
    );
    assert.equal(common.host, "login.microsoftonline.com");
    assert.ok(common.pathname.includes("/common/"), "默认租户必须是 common");
    assert.equal(common.searchParams.get("code_challenge_method"), "S256");

    const scopes = (common.searchParams.get("scope") ?? "").split(" ").filter(Boolean);
    assert.equal(scopes.length, 4, "Microsoft 要四个 scope");
    for (const expected of ["offline_access", "Mail.ReadWrite", "Mail.Send", "User.Read"]) {
      assert.ok(
        scopes.some((scope) => scope.includes(expected)),
        `scope 里必须包含 ${expected}`,
      );
    }

    const contoso = new URL(
      buildMicrosoftAuthUrl({
        clientId: "ms-client",
        redirectUri,
        codeChallenge: pkce.challenge,
        state,
        tenantId: "contoso",
      }),
    );
    assert.equal(contoso.host, "login.microsoftonline.com");
    assert.ok(contoso.pathname.includes("/contoso/"), "自定义租户必须进路径");
    ok("buildMicrosoftAuthUrl", "默认 common / 自定义 contoso + 四个 scope");
  }

  /* ---------------- 4. loopback 回调解析 ---------------- */
  {
    const parsed = parseLoopbackCallback(`${redirectUri}?code=4/abc&state=${state}`);
    assert.deepEqual(parsed, { code: "4/abc", state });
    assert.throws(
      () => parseLoopbackCallback(`${redirectUri}?error=access_denied`),
      (error: unknown) => {
        const message = (error as Error).message;
        assert.match(message, /授权被拒绝/, "拒绝授权要抛中文错误");
        assert.match(message, /access_denied/, "错误里要带上服务端 error 码");
        return true;
      },
    );
    assert.throws(() => parseLoopbackCallback(`${redirectUri}?state=${state}`), /授权码/, "缺 code 要报错");
    ok("parseLoopbackCallback", "code/state 解析 + access_denied 抛中文错误");
  }

  /* ---------------- 5a. 本机 loopback 服务（环回，不出网） ---------------- */
  {
    const server = await startLoopbackServer({ timeoutMs: 5_000 });
    try {
      const endpoint = new URL(server.redirectUri);
      assert.equal(endpoint.hostname, "127.0.0.1");
      assert.ok(Number(endpoint.port) > 0, "端口必须是系统随机分配的真实端口");
      assert.equal(endpoint.pathname, "/oauth/callback");

      const expected = createOAuthState();
      const pending = server.waitForCallback({ expectedState: expected, timeoutMs: 5_000 });
      const response = await fetch(`${server.redirectUri}?code=code-from-google&state=${expected}`);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /授权成功/);
      assert.deepEqual(await pending, { code: "code-from-google", state: expected });
      ok("startLoopbackServer", `127.0.0.1:${endpoint.port}/oauth/callback 收到 code 并校验 state`);
    } finally {
      await server.close();
    }

    const denied = await startLoopbackServer({ timeoutMs: 3_000 });
    try {
      // 先接住拒绝，避免「Promise 已 reject 但还没 await」被判成 unhandled rejection。
      const pending = denied.waitForCallback({ timeoutMs: 3_000 }).then(
        () => null,
        (error: Error) => error,
      );
      const response = await fetch(`${denied.redirectUri}?error=access_denied`);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /access_denied/);
      const failure = await pending;
      assert.ok(failure instanceof Error, "浏览器点拒绝时 waitForCallback 必须抛错");
      assert.match(failure.message, /授权被拒绝/, "拒绝授权要给中文错误");
      ok("startLoopbackServer/拒绝", "浏览器点拒绝时回调服务返回 400 并抛出中文错误");
    } finally {
      await denied.close();
    }

    // 两家都改成「无路径 loopback」：注册时只填 http://localhost / http://127.0.0.1，
    // 端口由系统分配后忽略。这里验证 `path: ""` 时浏览器打到 `/` 也能收到回调。
    const bare = await startLoopbackServer({ path: "", host: "localhost", timeoutMs: 5_000 });
    try {
      const endpoint = new URL(bare.redirectUri);
      assert.equal(endpoint.pathname, "/", "无路径时 redirect_uri 不带路径");
      assert.equal(endpoint.hostname, "localhost", "微软注册的是 localhost，回调也必须用它");
      const state = createOAuthState();
      const pending = bare.waitForCallback({ expectedState: state, timeoutMs: 5_000 });
      const response = await fetch(`${bare.redirectUri}/?code=code-bare&state=${state}`);
      assert.equal(response.status, 200, "根路径也要被当成回调");
      assert.deepEqual(await pending, { code: "code-bare", state });
      ok("startLoopbackServer/无路径", "http://localhost:<port>/?code=… 能收到 code（Microsoft 注册无需端口与路径）");
    } finally {
      await bare.close();
    }
  }

  /* ---------------- 5b. 令牌刷新 + last-known 凭据 ---------------- */
  {
    let tokenCalls = 0;
    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = requestUrl(input);
      assert.match(url, /oauth2\.googleapis\.com\/token/, "刷新只能打 Google 的 token 端点");
      tokenCalls += 1;
      return new Response(
        JSON.stringify({ access_token: `fresh-token-${tokenCalls}`, expires_in: 3600, token_type: "Bearer" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as FakeFetch;

    const accountId = "account-refresh-1";
    const context = { provider: "google" as const, accountId, clientId: "client-123", fetchImpl: fakeFetch };
    const expired = {
      accessToken: "stale-token",
      refreshToken: "refresh-token-1",
      tokenExpiresAt: Date.now() - 1_000,
    };

    const refreshed = await ensureFreshCredentials(context, expired);
    assert.equal(refreshed.accessToken, "fresh-token-1", "过期令牌必须换成新的 access token");
    assert.equal(refreshed.refreshToken, "refresh-token-1", "服务端没回新 refresh_token 时沿用旧值");
    assert.equal(tokenCalls, 1);

    // 同一个账号在一次同步里会被连续调用：即使调用方还拿着旧凭据，也要复用 last-known 的新令牌。
    const reused = await ensureFreshCredentials(context, expired);
    assert.equal(reused.accessToken, "fresh-token-1");
    assert.equal(reused.tokenExpiresAt, refreshed.tokenExpiresAt);
    assert.equal(tokenCalls, 1, "last-known 已有新鲜令牌时不能再刷新");

    const taken = takeRefreshedCredentials(accountId);
    assert.ok(taken, "刷新后的凭据必须能被上层取走落盘");
    assert.equal(taken.accessToken, "fresh-token-1");
    assert.ok((taken.tokenExpiresAt ?? 0) > Date.now(), "tokenExpiresAt 必须是未来时间");
    assert.equal(takeRefreshedCredentials(accountId), undefined, "take 是读后即删，不能残留");

    // 上层落盘后回灌的新凭据：仍然不重复刷新。
    const restored = await ensureFreshCredentials(context, refreshed);
    assert.equal(restored.accessToken, "fresh-token-1");
    assert.equal(tokenCalls, 1, "未过期时不能再刷新");
    ok("ensureFreshCredentials", "过期即刷新、last-known 复用、take 读后即删、未过期不重复请求");
  }

  /* ---------------- 5c. 401 → 刷新一次 → 重试一次 ---------------- */
  {
    let tokenCalls = 0;
    const apiTokens: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = requestUrl(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: `retry-token-${tokenCalls}`, expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      apiTokens.push(headers.authorization ?? "");
      return new Response("unauthorized", { status: 401 });
    }) as FakeFetch;

    const accountId = "account-retry-1";
    const context = { provider: "google" as const, accountId, clientId: "client-123", fetchImpl: fakeFetch };
    // 令牌还没到期（不会预刷新），只靠 401 触发一次强制刷新。
    const credentials = {
      accessToken: "stale-token",
      refreshToken: "refresh-token-2",
      tokenExpiresAt: Date.now() + 3_600_000,
    };

    await assert.rejects(
      authorizedRequest(context, credentials, {
        url: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
      }),
      (error: unknown) => {
        assert.match((error as Error).message, /授权已过期/, "两次 401 后必须要求重新授权");
        return true;
      },
    );
    assert.equal(apiTokens.length, 2, "401 之后只重试一次，业务请求共两次");
    assert.equal(apiTokens[0], "Bearer stale-token");
    assert.equal(apiTokens[1], "Bearer retry-token-1", "重试必须带刷新后的新令牌");
    assert.equal(tokenCalls, 1, "只刷新一次，不要循环刷新");
    ok("authorizedRequest/401", "401 → 刷新一次 → 重试一次 → 仍 401 就抛「授权已过期」");
  }

  /* ---------------- 5d. 刷新失败不许静默返回空列表 ---------------- */
  {
    const fakeFetch = (async (): Promise<Response> =>
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been revoked" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as FakeFetch;
    await assert.rejects(
      ensureFreshCredentials(
        { provider: "google", accountId: "account-revoked", clientId: "client-123", fetchImpl: fakeFetch },
        { accessToken: "stale", refreshToken: "revoked", tokenExpiresAt: Date.now() - 1 },
      ),
      (error: unknown) => {
        const message = (error as Error).message;
        assert.ok(message.includes(OAUTH_EXPIRED_MESSAGE), "要带上统一的「授权已过期，请重新连接」话术");
        assert.match(message, /invalid_grant/, "保留服务端错误码便于排查");
        return true;
      },
    );
    await assert.rejects(
      ensureFreshCredentials(
        { provider: "microsoft", accountId: "account-no-token", clientId: "client-123" },
        {},
      ),
      /授权已过期/,
      "没有 refresh_token 时直接要求重新连接",
    );
    ok("ensureFreshCredentials/失败", "invalid_grant 与缺 refresh_token 都抛「授权已过期，请重新连接」");
  }

  /* ---------------- 6. buildMimeMessage ---------------- */
  {
    const raw = buildMimeMessage({
      from: { name: "MyBuddy 用户", address: "me@example.com" },
      message: {
        to: ["friend@example.com"],
        cc: ["cc@example.com"],
        subject: "周会改到周四 10:00",
        text: "这周四 10 点开会。",
        html: "<p>这周四 10 点开会。</p>",
        inReplyTo: "<origin@example.com>",
        references: ["<origin@example.com>"],
      },
      date: new Date("2026-01-02T03:04:05Z"),
      messageId: "<fixed-message@example.com>",
    });
    assert.match(raw, /^From: =\?utf-8\?B\?/m, "非 ASCII 显示名要编码");
    assert.match(raw, /^To: friend@example\.com$/m);
    assert.match(raw, /^Cc: cc@example\.com$/m);
    assert.match(raw, /^Message-ID: <fixed-message@example\.com>$/m);
    assert.match(raw, /^Date: Fri, 02 Jan 2026 03:04:05 GMT$/m);
    assert.match(raw, /^MIME-Version: 1\.0$/m);
    assert.match(raw, /Content-Type: multipart\/alternative/);
    assert.equal(decodeSubjectHeader(raw), "周会改到周四 10:00", "CJK 主题必须能原样解回来");
    assert.ok(raw.includes("=?utf-8?"), "CJK 主题必须走 RFC 2047 编码");
    assert.match(raw, /^In-Reply-To: <origin@example\.com>$/m);
    assert.match(raw, /^References: <origin@example\.com>$/m);

    const plain = buildMimeMessage({
      from: { name: "Me", address: "me@example.com" },
      message: { to: ["a@example.com"], subject: "Hello", text: "plain body" },
      date: new Date("2026-01-02T03:04:05Z"),
      messageId: "<plain@example.com>",
    });
    assert.match(plain, /Content-Type: text\/plain; charset=UTF-8/);
    assert.ok(!plain.includes("multipart"), "纯文本邮件不该有多段结构");
    assert.equal(decodeSubjectHeader(plain), "Hello", "ASCII 主题保持原样，不编码");

    const attachments = buildMimeMessage({
      from: { name: "Me", address: "me@example.com" },
      message: {
        to: ["a@example.com"],
        subject: "本月账单",
        text: "见附件。",
        attachments: [
          { filename: "账单.pdf", mimeType: "application/pdf", content: Buffer.from("hello attachment") },
        ],
      },
      date: new Date("2026-01-02T03:04:05Z"),
      messageId: "<attach@example.com>",
    });
    assert.match(attachments, /Content-Type: multipart\/mixed/);
    assert.match(attachments, /Content-Disposition: attachment/);
    assert.match(attachments, /Content-Type: application\/pdf/);
    assert.match(attachments, /filename\*=utf-8''/, "非 ASCII 文件名要走 RFC 2231");
    assert.ok(
      attachments.includes(Buffer.from("hello attachment").toString("base64")),
      "附件正文必须是 base64 编码后的原文",
    );
    ok("buildMimeMessage", "头部齐全 + CJK 主题 RFC 2047 + 附件 multipart/mixed");
  }

  /* ---------------- 7. Graph 消息 → MailMessageWrite ---------------- */
  {
    const hint = { folderPath: "inbox", folderKind: "inbox" as const };
    const write = toGraphMessageWrite(
      {
        id: "AAMkAGI2",
        subject: "Q4 年度发票",
        bodyPreview: "附件是本月账单，请确认后回复。",
        receivedDateTime: "2026-01-02T03:04:05Z",
        isRead: true,
        flag: { flagStatus: "flagged" },
        hasAttachments: true,
        internetMessageId: "<graph-message@example.com>",
        from: { emailAddress: { name: "财务部", address: "finance@example.com" } },
        toRecipients: [{ emailAddress: { name: "我", address: "me@example.com" } }],
        ccRecipients: [],
      },
      hint,
    );
    assert.ok(write, "有 id 的 Graph 消息必须映射成功");
    assert.equal(write.uid, "AAMkAGI2", "uid 用 Graph message id");
    assert.equal(write.folderPath, "inbox");
    assert.equal(write.folderKind, "inbox");
    assert.equal(write.subject, "Q4 年度发票");
    assert.equal(write.messageId, "<graph-message@example.com>");
    assert.equal(write.fromName, "财务部");
    assert.equal(write.fromAddress, "finance@example.com");
    assert.deepEqual(write.to, [{ name: "我", address: "me@example.com" }]);
    assert.equal(write.isRead, true, "isRead 直接透传");
    assert.equal(write.isStarred, true, "flagStatus=flagged 即星标");
    assert.equal(write.hasAttachments, true);
    assert.equal(write.receivedAt, Date.parse("2026-01-02T03:04:05Z"), "receivedDateTime 转毫秒时间戳");
    assert.equal(write.snippet, "附件是本月账单，请确认后回复。");

    const unread = toGraphMessageWrite(
      {
        id: "AAMkAGI3",
        subject: "会议通知",
        receivedDateTime: "2026-02-03T00:00:00Z",
        isRead: false,
        flag: { flagStatus: "notFlagged" },
      },
      { folderPath: "sentitems", folderKind: "sent" },
    );
    assert.ok(unread);
    assert.equal(unread.isRead, false);
    assert.equal(unread.isStarred, false);
    assert.equal(unread.folderKind, "sent");
    assert.equal(toGraphMessageWrite({ subject: "没有 id" }, hint), null, "缺 id 的消息不能入库");

    assert.deepEqual(graphFlagPatch("read"), { isRead: true });
    assert.deepEqual(graphFlagPatch("unstar"), { flag: { flagStatus: "notFlagged" } });
    assert.equal(graphFlagPatch("archive"), null, "归档走 move，不是 PATCH");

    // Graph wellKnownName → 左侧文件夹类型；自定义文件夹退回 id + folder。
    assert.equal(graphFolderKind("inbox"), "inbox");
    assert.equal(graphFolderKind("sentitems"), "sent");
    assert.equal(graphFolderKind("drafts"), "drafts");
    assert.equal(graphFolderKind("deleteditems"), "trash");
    assert.equal(graphFolderKind("junkemail"), "junk");
    assert.equal(graphFolderKind("archive"), "archive");
    assert.equal(graphFolderKind(null), "folder");
    ok("toGraphMessageWrite", "isRead / flagStatus / receivedDateTime 三项映射正确");
  }

  /* ---------------- 附加：Gmail 映射与文件夹路由 ---------------- */
  {
    const write = toGoogleMessageWrite(
      {
        id: "18f2a9c1d2e3",
        labelIds: ["INBOX", "STARRED", "Label_7"],
        internalDate: "1700000000000",
        snippet: "本周六活动邀请，请回复是否参加。",
        sizeEstimate: 2048,
        payload: {
          headers: [
            { name: "Subject", value: "校友返校活动报名" },
            { name: "From", value: "校友会 <alumni@example.com>" },
            { name: "To", value: '"Doe, John" <john@example.com>' },
            { name: "Message-ID", value: "<google-message@example.com>" },
          ],
        },
      },
      // 调用方猜的是 SENT，labelIds 里的 INBOX 必须纠正过来。
      { folderPath: "SENT", folderKind: "sent" },
    );
    assert.ok(write);
    assert.equal(write.uid, "18f2a9c1d2e3");
    assert.equal(write.folderKind, "inbox", "labelIds 里的 INBOX 优先于调用方的猜测");
    assert.equal(write.isRead, true, "Gmail 语义：labelIds 里没有 UNREAD 就是已读");
    assert.equal(write.isStarred, true, "STARRED 标签即星标");
    assert.equal(write.receivedAt, 1_700_000_000_000, "internalDate 是毫秒字符串");
    assert.deepEqual(write.to, [{ name: "Doe, John", address: "john@example.com" }], "带逗号的引号显示名不能被拆坏");
    assert.equal(write.messageId, "<google-message@example.com>");

    assert.deepEqual(googleFlagDelta("read"), { addLabelIds: [], removeLabelIds: ["UNREAD"] });
    assert.deepEqual(googleFlagDelta("archive"), { addLabelIds: [], removeLabelIds: ["INBOX"] });
    assert.deepEqual(googleFlagDelta("unarchive"), { addLabelIds: ["INBOX"], removeLabelIds: [] });

    // Gmail 系统标签 → 左侧文件夹类型；自定义标签统一当普通文件夹。
    assert.equal(gmailLabelKind("INBOX"), "inbox");
    assert.equal(gmailLabelKind("SENT"), "sent");
    assert.equal(gmailLabelKind("DRAFT"), "drafts");
    assert.equal(gmailLabelKind("TRASH"), "trash");
    assert.equal(gmailLabelKind("SPAM"), "junk");
    assert.equal(gmailLabelKind("Label_123"), "folder");
    ok("toGoogleMessageWrite", "labelIds 决定文件夹与已读/星标，内部 Date 优先级正确");
  }

  /* ---------------- 附加：OAuth 覆盖项优先级 ---------------- */
  {
    const account = accountFixture({
      protocol: "microsoft",
      oauth: { clientId: "override-client", tenantId: "contoso", proxyUrl: "http://127.0.0.1:7890" },
    });
    const resolved = resolveOAuthClient(account, "microsoft");
    assert.equal(resolved.clientId, "override-client", "高级设置里的 Client ID 优先于内置值");
    assert.equal(resolved.tenantId, "contoso");
    assert.equal(resolved.proxyUrl, "http://127.0.0.1:7890");
    const defaults = resolveOAuthClient(accountFixture({ oauth: { clientId: "only-client" } }), "microsoft");
    assert.equal(defaults.tenantId, "common", "微软租户默认 common");
    assert.equal(defaults.clientSecret, null, "没配 Secret 时为 null，换令牌请求不带该字段");
    assert.throws(() => normalizeTenantId("common; DROP"), /租户 ID/);
    const withSecret = resolveOAuthClient(
      accountFixture({ oauth: { clientId: "only-client", clientSecret: "GOCSPX-test" } }),
      "google",
    );
    assert.equal(withSecret.clientSecret, "GOCSPX-test", "账号级 Client Secret 要传给换令牌请求");
    ok("resolveOAuthClient", "账号级 clientId / clientSecret / tenantId / proxyUrl 覆盖项生效");
  }

  /* ---------------- 附加：Google 换令牌必须带 client_secret ---------------- */
  {
    const bodies: string[] = [];
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      bodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600, token_type: "Bearer" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as FakeFetch;
    const googleClient = {
      provider: "google" as const,
      accountId: "account-with-secret",
      clientId: "google-client",
      clientSecret: "GOCSPX-test",
      fetchImpl: fakeFetch,
    };
    await exchangeAuthorizationCode(googleClient, { code: "code-1", redirectUri: "http://127.0.0.1:9/", codeVerifier: "verifier" });
    const withSecret = new URLSearchParams(bodies.at(-1) ?? "");
    assert.equal(withSecret.get("client_secret"), "GOCSPX-test", "Google 换令牌请求要带 client_secret");
    assert.equal(withSecret.get("client_id"), "google-client");
    assert.equal(withSecret.get("code_verifier"), "verifier");

    await exchangeAuthorizationCode(
      { ...googleClient, accountId: "account-without-secret", clientSecret: null },
      { code: "code-2", redirectUri: "http://127.0.0.1:9/", codeVerifier: "verifier" },
    );
    const withoutSecret = new URLSearchParams(bodies.at(-1) ?? "");
    assert.equal(withoutSecret.get("client_secret"), null, "没有 Secret 时不要塞空字段");
    ok("exchangeAuthorizationCode", "带 Client Secret 换令牌；未配置时不发空字段");
  }

  /* ---------------- 附加：授权页取消勾选邮件权限要当场拦住 ---------------- */
  {
    assert.doesNotThrow(() => assertMailboxScopes(
      "google",
      "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/userinfo.email",
    ));
    assert.doesNotThrow(() => assertMailboxScopes("google", null), "服务端不回 scope 时不误判");
    assert.throws(
      () => assertMailboxScopes("google", "https://www.googleapis.com/auth/userinfo.email"),
      /没有勾选 Gmail 权限/,
      "只有基础账号权限时要明确说去重新勾选 Gmail 权限",
    );
    assert.throws(
      () => assertMailboxScopes("microsoft", "openid profile email"),
      /没有勾选邮件权限/,
    );
    assert.throws(
      () => requireOk(
        {
          status: 403,
          ok: false,
          json: null,
          text: JSON.stringify({
            error: {
              code: 403,
              message: "Request had insufficient authentication scopes.",
              errors: [{ message: "Insufficient Permission", domain: "global", reason: "insufficientPermissions" }],
            },
          }),
        },
        "Gmail",
        "读取标签列表",
      ),
      /重新连接该账号/,
      "403 insufficient scopes 要翻译成「去重新授权并勾选邮件权限」",
    );
    ok("assertMailboxScopes", "缺邮件权限当场报错，403 原文翻成可执行提示");
  }

  /* ---------------- 附加：Gmail 适配器端到端（假 fetch，不出网） ---------------- */
  {
    const requests: LoggedRequest[] = [];
    const credentials: MailAdapterCredentials = {
      accessToken: "google-token-e2e",
      tokenExpiresAt: Date.now() + 3_600_000,
    };
    const account = accountFixture({ id: "google-e2e-account", oauth: { clientId: "google-e2e-client" } });
    const metadataBody = {
      id: "m1",
      threadId: "t1",
      labelIds: ["INBOX", "UNREAD", "STARRED"],
      internalDate: "1700000000000",
      snippet: "附件是本月账单",
      sizeEstimate: 4096,
      payload: {
        headers: [
          { name: "Subject", value: "Q4 对账" },
          { name: "From", value: "财务部 <finance@example.com>" },
          { name: "To", value: "我 <me@example.com>" },
          { name: "Message-ID", value: "<m1@example.com>" },
          { name: "Date", value: "Tue, 14 Nov 2023 22:13:20 +0000" },
        ],
      },
    };
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      record(requests, input, init);
      const url = new URL(requestUrl(input));
      assert.equal(url.hostname, "gmail.googleapis.com", "Gmail 适配器只能打 Gmail 域名");
      if (url.pathname === "/gmail/v1/users/me/labels") {
        return jsonResponse({
          labels: [
            { id: "INBOX", name: "INBOX", messagesUnread: 1, messagesTotal: 2 },
            { id: "SENT", name: "SENT", messagesUnread: 0, messagesTotal: 1 },
          ],
        });
      }
      if (url.pathname === "/gmail/v1/users/me/messages") {
        return jsonResponse(
          url.searchParams.get("q") === "in:inbox" ? { messages: [{ id: "m1" }] } : { messages: [] },
        );
      }
      if (url.pathname === "/gmail/v1/users/me/profile") {
        return jsonResponse({ emailAddress: "me@example.com", historyId: "9001" });
      }
      if (url.pathname === "/gmail/v1/users/me/messages/m1") {
        if (url.searchParams.get("format") === "metadata") return jsonResponse(metadataBody);
        return jsonResponse({
          id: "m1",
          payload: {
            mimeType: "multipart/mixed",
            parts: [
              {
                mimeType: "multipart/alternative",
                parts: [
                  { mimeType: "text/plain", body: { data: Buffer.from("你好，附件是账单。").toString("base64url") } },
                  {
                    mimeType: "text/html",
                    body: { data: Buffer.from("<p>你好，附件是账单。</p>").toString("base64url") },
                  },
                ],
              },
              {
                mimeType: "application/pdf",
                filename: "账单.pdf",
                headers: [{ name: "Content-ID", value: "<att-1>" }],
                body: { attachmentId: "att-1", size: 9 },
              },
            ],
          },
        });
      }
      if (url.pathname === "/gmail/v1/users/me/messages/m1/attachments/att-1") {
        return jsonResponse({ data: Buffer.from("pdf-bytes").toString("base64url") });
      }
      if (url.pathname === "/gmail/v1/users/me/messages/m1/modify") {
        return jsonResponse({ id: "m1" });
      }
      assert.fail(`未预期的 Gmail 请求：${url.toString()}`);
    }) as FakeFetch;

    const adapter = new GoogleMailAdapter({ fetchImpl: fakeFetch });
    const synced = await adapter.sync(account, credentials, { limit: 10, cursors: [] });
    assert.equal(synced.messages.length, 1, "收件箱里这一封应被同步");
    const message = synced.messages[0];
    assert.equal(message.uid, "m1", "uid 必须是 Gmail message id");
    assert.equal(message.folderPath, "INBOX");
    assert.equal(message.folderKind, "inbox");
    assert.equal(message.isRead, false, "带 UNREAD 标签即未读");
    assert.equal(message.isStarred, true);
    assert.equal(message.receivedAt, 1_700_000_000_000, "internalDate 优先于 Date 头");
    assert.equal(synced.folders.find((folder) => folder.kind === "inbox")?.path, "INBOX");
    assert.deepEqual(synced.cursors, [{ kind: "gmail-history", value: "9001" }], "游标是 profile.historyId");
    assert.ok(
      requests.every((entry) => entry.authorization === "Bearer google-token-e2e"),
      "每个 Gmail 请求都要带 Bearer 令牌",
    );
    const metadataRequest = requests.find((entry) => entry.url.includes("/messages/m1?"));
    assert.ok(metadataRequest, "必须按 id 取邮件头");
    assert.deepEqual(
      new URL(metadataRequest.url).searchParams.getAll("metadataHeaders"),
      ["Subject", "From", "To", "Cc", "Date", "Message-ID"],
      "metadataHeaders 必须是重复参数，不能拼成一个字符串",
    );

    await adapter.setFlags(account, credentials, [{ remoteId: "m1", folderPath: "INBOX" }], "archive");
    const modify = requests.find((entry) => entry.url.endsWith("/messages/m1/modify"));
    assert.ok(modify, "归档必须走 messages.modify");
    assert.equal(modify.method, "POST");
    assert.deepEqual(JSON.parse(modify.body ?? "{}"), { addLabelIds: [], removeLabelIds: ["INBOX"] });

    const body = await adapter.fetchBody(account, credentials, {
      remoteId: "m1",
      folderPath: "INBOX",
      messageId: "<m1@example.com>",
    });
    assert.equal(body.text, "你好，附件是账单。", "text/plain 的 base64url 必须解码正确");
    assert.equal(body.html, "<p>你好，附件是账单。</p>");
    assert.equal(body.attachments.length, 1);
    assert.equal(body.attachments[0].filename, "账单.pdf");
    assert.equal(body.attachments[0].contentId, "att-1");
    assert.equal(body.attachments[0].content, null, "打开正文只带附件元数据，不串行下载附件");
    const bytes = await adapter.fetchAttachment!(account, credentials, {
      folderPath: "INBOX",
      remoteId: "m1",
      partId: "att-1",
    });
    assert.ok(bytes.equals(Buffer.from("pdf-bytes")), "另存时按 attachmentId 单独下载并解码");
    ok("GoogleMailAdapter", "sync 元数据映射 + historyId 游标 + modify 归档 + 正文即时返回 / 附件按需");
  }

  /* ---------------- 附加：Graph 适配器端到端（假 fetch，不出网） ---------------- */
  {
    const requests: LoggedRequest[] = [];
    const credentials: MailAdapterCredentials = {
      accessToken: "graph-token-e2e",
      tokenExpiresAt: Date.now() + 3_600_000,
    };
    const account = accountFixture({
      id: "graph-e2e-account",
      protocol: "microsoft",
      oauth: { clientId: "graph-e2e-client" },
    });
    const deltaMessage = {
      id: "gm1",
      subject: "会议通知",
      bodyPreview: "周五 10 点开会",
      receivedDateTime: "2026-01-02T03:04:05Z",
      isRead: false,
      flag: { flagStatus: "flagged" },
      hasAttachments: true,
      internetMessageId: "<gm1@example.com>",
      from: { emailAddress: { name: "张经理", address: "boss@example.com" } },
      toRecipients: [{ emailAddress: { name: "", address: "me@example.com" } }],
      ccRecipients: [],
    };
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      record(requests, input, init);
      const url = new URL(requestUrl(input));
      assert.equal(url.hostname, "graph.microsoft.com", "Graph 适配器只能打 graph.microsoft.com");
      if (url.pathname === "/v1.0/me/mailFolders") {
        return jsonResponse({
          value: [
            { id: "INBOX-ID", displayName: "收件箱", wellKnownName: "inbox", unreadItemCount: 1, totalItemCount: 2 },
            { id: "SENT-ID", displayName: "已发送", wellKnownName: "sentitems", unreadItemCount: 0, totalItemCount: 1 },
          ],
        });
      }
      if (url.pathname === "/v1.0/me/mailFolders/inbox/messages/delta") {
        return jsonResponse({
          value: [deltaMessage],
          "@odata.deltaLink":
            "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=inbox",
        });
      }
      if (url.pathname === "/v1.0/me/mailFolders/sentitems/messages/delta") {
        return jsonResponse({
          value: [],
          "@odata.deltaLink":
            "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=sent",
        });
      }
      if (url.pathname === "/v1.0/me/messages/gm1/attachments") {
        return jsonResponse({
          value: [{ id: "att-1", name: "议程.txt", size: 5, contentType: "text/plain" }],
        });
      }
      if (url.pathname === "/v1.0/me/messages/gm1/attachments/att-1") {
        return jsonResponse({ id: "att-1", name: "议程.txt", contentBytes: Buffer.from("hello").toString("base64") });
      }
      if (url.pathname === "/v1.0/me/messages/gm1/move") {
        return jsonResponse({ id: "gm1-moved" }, 201);
      }
      if (url.pathname === "/v1.0/me/messages/gm1") {
        if ((init?.method ?? "GET") === "PATCH") return jsonResponse({ id: "gm1" });
        return jsonResponse({
          id: "gm1",
          hasAttachments: true,
          body: { contentType: "html", content: "<p>周五 10 点开会</p>" },
        });
      }
      assert.fail(`未预期的 Graph 请求：${url.toString()}`);
    }) as FakeFetch;

    const adapter = new MicrosoftMailAdapter({ fetchImpl: fakeFetch });
    const first = await adapter.sync(account, credentials, { limit: 20, cursors: [] });
    assert.equal(first.messages.length, 1, "delta 里的新邮件要入库");
    assert.equal(first.messages[0].uid, "gm1");
    assert.equal(first.messages[0].folderKind, "inbox");
    assert.equal(first.messages[0].isRead, false);
    assert.equal(first.messages[0].isStarred, true);
    assert.equal(first.messages[0].receivedAt, Date.parse("2026-01-02T03:04:05Z"));
    assert.deepEqual(
      first.cursors.map((cursor) => `${cursor.kind}:${cursor.folderPath}`).sort(),
      ["graph-delta:inbox", "graph-delta:sentitems"],
      "两个文件夹各存一条 delta 游标",
    );
    const deltaRequest = requests.find((entry) => entry.url.includes("/messages/delta"));
    assert.ok(deltaRequest);
    const deltaUrl = new URL(deltaRequest.url);
    assert.ok(
      (deltaUrl.searchParams.get("$select") ?? "").includes("receivedDateTime"),
      "$select 必须带时间字段",
    );
    assert.equal(deltaUrl.searchParams.get("$top"), "20");

    // 第二次带着游标同步：必须直接用 deltaLink 续拉，而不是从头再来。
    const before = requests.length;
    await adapter.sync(account, credentials, { limit: 20, cursors: first.cursors });
    const resumed = requests.slice(before);
    const resumedDeltas = resumed.filter((entry) => entry.url.includes("/messages/delta"));
    assert.equal(resumed.length, 3, "第二次同步 = 1 次文件夹列表 + 2 次续拉");
    assert.equal(resumedDeltas.length, 2, "两个文件夹各续拉一次");
    assert.ok(
      resumedDeltas.every((entry) => entry.url.includes("$deltatoken=")),
      "续拉必须走 @odata.deltaLink",
    );

    await adapter.setFlags(account, credentials, [{ remoteId: "gm1", folderPath: "inbox" }], "star");
    const patch = requests.find((entry) => entry.method === "PATCH");
    assert.ok(patch, "星标必须走 PATCH /me/messages/{id}");
    assert.deepEqual(JSON.parse(patch.body ?? "{}"), { flag: { flagStatus: "flagged" } });

    await adapter.setFlags(account, credentials, [{ remoteId: "gm1", folderPath: "inbox" }], "archive");
    const move = requests.find((entry) => entry.url.endsWith("/gm1/move"));
    assert.ok(move, "归档必须走 move");
    assert.deepEqual(JSON.parse(move.body ?? "{}"), { destinationId: "archive" });

    const body = await adapter.fetchBody(account, credentials, {
      remoteId: "gm1",
      folderPath: "inbox",
      messageId: "<gm1@example.com>",
    });
    assert.equal(body.html, "<p>周五 10 点开会</p>");
    assert.equal(body.text, "周五 10 点开会", "HTML 正文要能压成纯文本");
    assert.equal(body.attachments.length, 1);
    assert.equal(body.attachments[0].content, null, "打开正文只带附件元数据，不串行下载 contentBytes");
    const bytes = await adapter.fetchAttachment!(account, credentials, {
      folderPath: "inbox",
      remoteId: "gm1",
      partId: "att-1",
    });
    assert.ok(bytes.equals(Buffer.from("hello")), "另存时按附件 id 单独取 contentBytes");
    ok("MicrosoftMailAdapter", "delta 全量/续拉 + PATCH 星标 + move 归档 + 正文即时返回 / 附件按需");
  }

  console.log("");
  console.log(
    `PASS mail-oauth: ${checks.length} 组断言全部通过（PKCE / 授权地址 / loopback / 令牌刷新 / MIME / 消息与文件夹映射 / 两个适配器端到端）`,
  );
}

void main().catch((error: unknown) => {
  console.error("");
  console.error("FAIL mail-oauth:", error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
