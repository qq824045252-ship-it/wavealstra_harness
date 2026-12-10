import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MailAccountInput, MailDiscoveredServer, MailGroup, MailOAuthConfigDto } from "@shared/mail-domain";
import type { MailApi, MailOAuthProgress, MailTestAccountResult } from "@shared/mail-ipc";
import { listImapProviderPresets, type ImapProviderPreset } from "@shared/dots-residents";
import { mailErrorMessage, oauthFailureHint } from "./mailClient";
import { parseAddressList } from "./mailFormat";
import OAuthGuideModal from "./OAuthGuideModal";

interface Props {
  client: MailApi;
  groups: MailGroup[];
  onClose: () => void;
  onCompleted: (notice: string) => void;
}

type Busy = "imap" | "google" | "microsoft" | "gws" | null;

const PORT_FALLBACK = { imap: 993, smtp: 465 };

function portValue(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

/**
 * 添加邮箱：供应商预设来自 `listImapProviderPresets()`（与 Dots 常驻能力同一张表），
 * Gmail / Microsoft 走主进程 OAuth。凭据只写进 `addAccount` 入参，渲染层不落盘。
 */
export default function AddAccountModal({ client, groups, onClose, onCompleted }: Props): React.JSX.Element {
  const presets = useMemo(() => listImapProviderPresets(), []);
  const [providerKey, setProviderKey] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [label, setLabel] = useState("");
  const [password, setPassword] = useState("");
  const [groupId, setGroupId] = useState("");
  const [imapHost, setImapHost] = useState("");
  const [imapPort, setImapPort] = useState("");
  const [imapSecure, setImapSecure] = useState(true);
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("");
  const [smtpSecure, setSmtpSecure] = useState(true);
  const [username, setUsername] = useState("");
  /** Google 与 Microsoft 各填各的，不再共用一个输入框。 */
  const [googleId, setGoogleId] = useState("");
  const [googleSecret, setGoogleSecret] = useState("");
  const [microsoftId, setMicrosoftId] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [proxyUrl, setProxyUrl] = useState("");
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [oauthConfig, setOauthConfig] = useState<MailOAuthConfigDto | null>(null);
  const [discovered, setDiscovered] = useState<MailDiscoveredServer | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [testReport, setTestReport] = useState<MailTestAccountResult | null>(null);
  const [testing, setTesting] = useState(false);
  const googleIdRef = useRef<HTMLInputElement | null>(null);
  const googleSecretRef = useRef<HTMLInputElement | null>(null);
  const microsoftIdRef = useRef<HTMLInputElement | null>(null);
  const [guide, setGuide] = useState<"google" | "microsoft" | null>(null);
  const [progress, setProgress] = useState<MailOAuthProgress | null>(null);
  /** 两种接入方式分成两页：同屏堆太多，弹窗过高、内容会被裁。 */
  const [tab, setTab] = useState<"imap" | "google" | "microsoft">("imap");

  const selected: { key: string; preset: ImapProviderPreset } | null =
    presets.find((item) => item.key === providerKey) ?? null;

  const close = (): void => {
    if (busy) void client.cancelOAuth();
    onClose();
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  // 两家各填各的；已记住的直接回填到各自那一栏。
  useEffect(() => {
    let alive = true;
    void client.oauthConfig().then((config) => {
      if (!alive) return;
      setOauthConfig(config);
      if (config.google.clientId) setGoogleId((current) => current || config.google.clientId);
      if (config.google.clientSecret) setGoogleSecret((current) => current || config.google.clientSecret);
      if (config.microsoft.clientId) setMicrosoftId((current) => current || config.microsoft.clientId);
      if (config.microsoft.tenantId) setTenantId((current) => current || config.microsoft.tenantId);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [client]);

  // 授权中把「在等哪个回调地址」显示出来，浏览器没弹出来时还能手动打开。
  useEffect(() => {
    const unsubscribe = client.onOAuthProgress((event) => setProgress(event));
    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, [client]);

  const googleReady = Boolean((googleId || oauthConfig?.google.clientId || "").trim());
  const microsoftReady = Boolean((microsoftId || oauthConfig?.microsoft.clientId || "").trim());

  /**
   * 填完邮箱地址就识别服务器：先查内置预设，再按域名 MX 记记录反推。
   * 企业自建域名（阿里/腾讯/网易企业邮）就是靠这一步自动填对的。
   */
  useEffect(() => {
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setDiscovered(null);
      return;
    }
    let alive = true;
    setDiscovering(true);
    const timer = window.setTimeout(() => {
      void client.discover(address).then((server) => {
        if (!alive) return;
        setDiscovered(server);
        setDiscovering(false);
        if (!server) return;
        // 只补空位：用户手填过的服务器参数一律不覆盖。
        setImapHost((current) => current || server.host);
        setImapPort((current) => current || String(server.port));
        setImapSecure((current) => current || server.secure);
        if (server.smtp) {
          setSmtpHost((current) => current || server.smtp!.host);
          setSmtpPort((current) => current || String(server.smtp!.port));
          setSmtpSecure((current) => current || server.smtp!.secure);
        }
        if (server.provider) setLabel((current) => current || server.provider);
      }).catch(() => {
        if (alive) setDiscovering(false);
      });
    }, 500);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [client, email]);

  /** 添加前先试一遍：连不上就不必反复「添加 — 失败 — 改」。 */
  const testConnection = async (): Promise<void> => {
    const built = buildImapInput();
    if (!built.ok) {
      setError(built.error);
      return;
    }
    if (!password) {
      setError("测试连接需要先填授权码 / 应用专用密码。");
      return;
    }
    setTesting(true);
    setTestReport(null);
    setError(null);
    try {
      setTestReport(await client.testAccount({ draft: built.input }));
    } catch (cause) {
      setError(mailErrorMessage(cause, "测试连接失败。"));
    } finally {
      setTesting(false);
    }
  };

  const pickProvider = (key: string | null): void => {
    setProviderKey(key);
    setError(null);
    const preset = key ? presets.find((item) => item.key === key)?.preset ?? null : null;
    if (!preset) return;
    setImapHost(preset.host);
    setImapPort(String(preset.port));
    setImapSecure(preset.secure);
    setSmtpHost(preset.smtp?.host ?? "");
    setSmtpPort(preset.smtp ? String(preset.smtp.port) : "");
    setSmtpSecure(preset.smtp?.secure ?? true);
    setLabel((current) => current || preset.provider);
  };

  /** 校验并组装 IMAP 账号：添加与「测试连接」共用同一份，避免两处判断漂移。 */
  const buildImapInput = (): { ok: true; input: MailAccountInput } | { ok: false; error: string } => {
    const parsed = parseAddressList(email, "请填写邮箱地址。");
    if (!parsed.ok) return { ok: false, error: parsed.error };
    if (parsed.addresses.length !== 1) return { ok: false, error: "这里只能填一个邮箱地址；其它账号请分别添加。" };
    if (!imapHost.trim()) return { ok: false, error: "请填写 IMAP 服务器地址，或先用邮箱地址识别一次。" };
    return {
      ok: true,
      input: {
        groupId: groupId || null,
        email: parsed.addresses[0],
        label: label.trim() || undefined,
        protocol: "imap",
        providerKey: selected?.key ?? discovered?.provider ?? "custom",
        providerLabel: selected?.preset.provider ?? discovered?.provider ?? "自定义 IMAP",
        imap: { host: imapHost.trim(), port: portValue(imapPort, PORT_FALLBACK.imap), secure: imapSecure },
        smtp: smtpHost.trim()
          ? {
              host: smtpHost.trim(),
              port: portValue(smtpPort, PORT_FALLBACK.smtp),
              secure: smtpSecure,
              ...(selected?.preset.smtp?.requireTls ? { requireTls: true } : {}),
            }
          : null,
        username: username.trim() || undefined,
        ...(password ? { password } : {}),
        // IMAP 账号不占 OAuth 覆盖项；这里只保留高级设置里可能填的租户/代理。
        oauth: tenantId.trim() || proxyUrl.trim()
          ? {
              ...(tenantId.trim() ? { tenantId: tenantId.trim() } : {}),
              ...(proxyUrl.trim() ? { proxyUrl: proxyUrl.trim() } : {}),
            }
          : null,
      },
    };
  };

  const submitImap = async (): Promise<void> => {
    if (busy) return;
    const built = buildImapInput();
    if (!built.ok) {
      setError(built.error);
      return;
    }
    if (!password) {
      setError("请填写授权码 / 应用专用密码。");
      return;
    }
    const input = built.input;
    setBusy("imap");
    setError(null);
    try {
      // 先把连接跑通再落库：失败就留在表单里，不产生一个「看起来加上了、其实连不上」的账号。
      const report = await client.testAccount({ draft: input });
      setTestReport(report);
      if (!report.ok) {
        setError("连接测试未通过，账号没有添加：按上面的逐项结果修正后重试。");
        return;
      }
      await client.addAccount(input);
      onCompleted("已添加邮箱");
      onClose();
    } catch (cause) {
      setError(mailErrorMessage(cause, "添加邮箱失败，请检查服务器参数与授权码。"));
    } finally {
      setBusy(null);
    }
  };

  /**
   * 本机 gws 已经登录过 Google 的话，这条路不用 Client ID、也不用开浏览器：
   * 直接读 CLI 里的授权，换成我们的 Gmail 账号。
   */
  const connectGws = async (): Promise<void> => {
    setBusy("gws");
    setError(null);
    try {
      const result = await client.connectGws({ groupId: groupId || null });
      if (!result.ok) {
        setError(result.error ?? "本机 gws 授权不可用。");
        return;
      }
      onCompleted(`已接入 Gmail：${result.account?.email ?? ""}`);
      onClose();
    } catch (cause) {
      setError(mailErrorMessage(cause, "接入本机 gws 授权失败。"));
    } finally {
      setBusy(null);
    }
  };

  const startOAuth = async (
    protocol: "google" | "microsoft",
    overrideClientId?: string,
    overrideSecret?: string,
  ): Promise<void> => {
    if (busy) return;
    const typedId = overrideClientId ?? (protocol === "google" ? googleId : microsoftId);
    const effectiveClientId = typedId.trim() || oauthConfig?.[protocol].clientId || "";
    // 只有「同一枚 Client ID」才自动带上记住的 Secret，避免把 Google 的 Secret 配给别的 ID。
    const rememberedId = oauthConfig?.[protocol].clientId ?? "";
    const typedSecret = overrideSecret ?? (protocol === "google" ? googleSecret : "");
    const effectiveClientSecret = typedSecret.trim()
      || (effectiveClientId === rememberedId ? oauthConfig?.[protocol].clientSecret ?? "" : "");
    if (!effectiveClientId) {
      setError(protocol === "microsoft"
        ? "先把 Microsoft Client ID 填进上面的输入框，再点「连接 Microsoft」。"
        : "先把 Google Client ID 填进上面的输入框；本机已登录过 gws 的话，也可以直接用「用本机 gws 授权」。");
      (protocol === "google" ? googleIdRef : microsoftIdRef).current?.focus();
      return;
    }
    setBusy(protocol);
    setProgress(null);
    setError(null);
    try {
      const result = await client.startOAuth({
        protocol,
        // 输入框优先；没填就用这个平台上次记住的那一个，避免把 Google 的 ID 传给微软。
        clientId: effectiveClientId || undefined,
        clientSecret: protocol === "google" ? effectiveClientSecret || undefined : undefined,
        tenantId: protocol === "microsoft" ? tenantId.trim() || undefined : undefined,
        proxyUrl: proxyUrl.trim() || undefined,
        groupId: groupId || null,
      });
      if (!result.ok) {
        const failure = result.error ?? "授权未完成，请重试。";
        const hint = oauthFailureHint(protocol, failure);
        if (/client_secret/i.test(failure)) googleSecretRef.current?.focus();
        setError(hint ? `${failure}\n${hint}` : failure);
        return;
      }
      onCompleted(protocol === "google" ? "已连接 Gmail" : "已连接 Microsoft 邮箱");
      onClose();
    } catch (cause) {
      const failure = mailErrorMessage(cause, "OAuth 授权未完成。");
      const hint = oauthFailureHint(protocol, failure);
      if (/client_secret/i.test(failure)) googleSecretRef.current?.focus();
      setError(hint ? `${failure}\n${hint}` : failure);
    } finally {
      setBusy(null);
    }
  };

  // 弹窗挂到 body 上：页面里的三栏容器带 overflow/层叠上下文，挂在里面会被列表遮住。
  return createPortal(
    <>
    <div
      className="mb-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section className="mb-dialog" role="dialog" aria-modal="true" aria-labelledby="mb-add-account-title">
        <header className="mb-dialog-head">
          <div>
            <h2 id="mb-add-account-title">添加邮箱</h2>
            <p>IMAP/SMTP 用授权码直连；Gmail / Microsoft 可直接走 OAuth 授权。</p>
          </div>
          <button type="button" className="mb-dialog-close" aria-label="关闭" onClick={close}>×</button>
        </header>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            // 只有 IMAP 页签才走表单提交；在 Google / Microsoft 页签按回车别误触发添加 IMAP 账号。
            if (tab === "imap") void submitImap();
          }}
        >
          <div className="mb-dialog-body">
            <div className="mb-tabs" role="tablist" aria-label="添加方式">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "imap"}
                className={tab === "imap" ? "mb-tab is-active" : "mb-tab"}
                onClick={() => setTab("imap")}
              >
                邮箱 + 授权码
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "google"}
                className={tab === "google" ? "mb-tab is-active" : "mb-tab"}
                onClick={() => setTab("google")}
              >
                Google（Gmail）
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "microsoft"}
                className={tab === "microsoft" ? "mb-tab is-active" : "mb-tab"}
                onClick={() => setTab("microsoft")}
              >
                Microsoft（Outlook）
              </button>
            </div>

            {(busy === "google" || busy === "microsoft") && (
              <div className="mb-oauth-progress" role="status">
                <p>已打开浏览器，正在等待授权回调（最多 90 秒）。</p>
                {progress ? (
                  <>
                    <p className="mb-oauth-mono">回调地址：{progress.redirectUri}</p>
                    <div className="mb-oauth-progress-actions">
                      <button
                        type="button"
                        className="mb-link-btn"
                        onClick={() => {
                          void navigator.clipboard?.writeText(progress.authUrl);
                          setError("授权链接已复制；浏览器没自动打开时可以粘贴到地址栏。");
                        }}
                      >
                        复制授权链接
                      </button>
                      <button
                        type="button"
                        className="mb-link-btn"
                        onClick={() => { void client.cancelOAuth(); setProgress(null); }}
                      >
                        取消等待
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="mb-oauth-mono">正在准备回调服务器…</p>
                )}
              </div>
            )}

            {tab === "google" && (
              <>
                <p className="mb-oauth-hint">
                  两条路选一条：终端里已经用 <code>gws</code> 登录过 Google，就直接点下面的「用本机 gws 授权」；
                  没有本机授权，再填你自己的 Google OAuth 客户端（Client ID + Client Secret）。
                </p>
                <div className="mb-oauth-row">
                  <button
                    type="button"
                    className="mb-detail-btn"
                    disabled={busy !== null}
                    onClick={() => void connectGws()}
                  >
                    {busy === "gws" ? "读取本机授权…" : "用本机 gws 授权（不用填 ID）"}
                  </button>
                </div>
                <div className="mb-oauth-setup">
                  <h3 className="mb-oauth-setup-title">Google OAuth 客户端（没有本机授权时填）</h3>
                  <label className="mb-field">
                    <span>Google Client ID</span>
                    <input
                      type="text"
                      ref={googleIdRef}
                      value={googleId}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="1234567890-abc.apps.googleusercontent.com"
                      onChange={(event) => setGoogleId(event.target.value)}
                    />
                  </label>
                  <label className="mb-field">
                    <span>Google Client Secret</span>
                    <input
                      type="password"
                      ref={googleSecretRef}
                      value={googleSecret}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="GOCSPX-…（Google 控制台同一行的客户端密钥）"
                      onChange={(event) => setGoogleSecret(event.target.value)}
                    />
                  </label>
                  <p className="mb-field-hint">
                    两样都要填。Google 换令牌时必须带 Client Secret，只填 ID 会在浏览器里授权成功后报 client_secret is missing。
                  </p>
                  <div className="mb-oauth-links">
                    <button type="button" className="mb-link-btn" onClick={() => setGuide("google")}>
                      不知道在哪拿？打开 Google 分步引导
                    </button>
                    <button
                      type="button"
                      className="mb-link-btn"
                      onClick={() => void client.openSetupPage("https://console.cloud.google.com/apis/credentials")}
                    >
                      打开 Google 凭据页
                    </button>
                  </div>
                  <button
                    type="button"
                    className="mb-detail-btn mb-oauth-primary"
                    disabled={busy !== null}
                    onClick={() => void startOAuth("google")}
                  >
                    {busy === "google" ? "等待 Google 授权…" : "连接 Gmail（OAuth）"}
                    {!googleReady && <span className="mb-oauth-flag">需 Client ID</span>}
                  </button>
                </div>
              </>
            )}

            {tab === "microsoft" && (
              <>
                <p className="mb-oauth-hint">
                  微软账号走 OAuth：先在 Azure 注册一个应用（个人 Outlook 账号也能注册），
                  把「应用程序(客户端) ID」填到下面。微软公共客户端不需要 Client Secret。
                </p>
                <div className="mb-oauth-setup">
                  <h3 className="mb-oauth-setup-title">Microsoft OAuth 客户端</h3>
                  <label className="mb-field">
                    <span>Microsoft Client ID（应用程序(客户端) ID）</span>
                    <input
                      type="text"
                      ref={microsoftIdRef}
                      value={microsoftId}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="2f1a3b4c-1111-2222-3333-9d8e7f6a5b4c"
                      onChange={(event) => setMicrosoftId(event.target.value)}
                    />
                  </label>
                  <p className="mb-field-hint">
                    租户默认 common，个人账号留空即可；公司单租户可在「高级设置」里改 Tenant。
                  </p>
                  <div className="mb-oauth-links">
                    <button type="button" className="mb-link-btn" onClick={() => setGuide("microsoft")}>
                      不知道在哪拿？打开 Microsoft 分步引导
                    </button>
                    <button
                      type="button"
                      className="mb-link-btn"
                      onClick={() => void client.openSetupPage("https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade")}
                    >
                      打开 Azure 应用注册页
                    </button>
                  </div>
                  <button
                    type="button"
                    className="mb-detail-btn mb-oauth-primary"
                    disabled={busy !== null}
                    onClick={() => void startOAuth("microsoft")}
                  >
                    {busy === "microsoft" ? "等待 Microsoft 授权…" : "连接 Microsoft（OAuth）"}
                    {!microsoftReady && <span className="mb-oauth-flag">需 Client ID</span>}
                  </button>
                </div>
              </>
            )}

            {tab === "imap" && (
              <>
            <div className="mb-provider-grid" role="group" aria-label="邮箱供应商">
              <button
                type="button"
                className="mb-provider-card"
                aria-pressed={providerKey === null}
                onClick={() => pickProvider(null)}
              >
                <span className="mb-provider-name">自定义 IMAP</span>
                <span className="mb-provider-host">手动填写服务器</span>
              </button>
              {presets.map(({ key, preset }) => (
                <button
                  key={key}
                  type="button"
                  className="mb-provider-card"
                  aria-pressed={providerKey === key}
                  title={preset.authGuide}
                  onClick={() => pickProvider(key)}
                >
                  <span className="mb-provider-name">{preset.provider}</span>
                  <span className="mb-provider-host">{preset.host}</span>
                </button>
              ))}
            </div>
            {selected && <p className="mb-field-hint">{selected.preset.authGuide}</p>}

            <div className="mb-field-row">
              <label className="mb-field">
                <span>邮箱地址</span>
                <input type="text"
                  autoFocus
                  value={email}
                  placeholder="name@example.com"
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <label className="mb-field">
                <span>显示名称（可选）</span>
                <input type="text" value={label} placeholder="工作邮箱" onChange={(event) => setLabel(event.target.value)} />
              </label>
            </div>
            {(discovering || discovered || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) && (
              <p className="mb-field-hint">
                {discovering
                  ? "正在识别邮件服务器…"
                  : discovered
                    ? `已识别：${discovered.provider}（${discovered.host}:${discovered.port}${discovered.source === "mx" ? "，按域名 MX 记录" : ""}）`
                    : "没有识别到服务器：请展开「高级设置」手动填写 IMAP 主机与端口。"}
              </p>
            )}
            {discovered && !selected && <p className="mb-field-hint">{discovered.authGuide}</p>}

            <div className="mb-field-row">
              <label className="mb-field">
                <span>授权码 / 应用专用密码</span>
                <input
                  type="password"
                  value={password}
                  autoComplete="off"
                  placeholder="只提交给主进程，不会留在页面里"
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <label className="mb-field">
                <span>分组</span>
                <select value={groupId} onChange={(event) => setGroupId(event.target.value)}>
                  <option value="">未分组</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>{group.name}</option>
                  ))}
                </select>
              </label>
            </div>

            <details className="mb-advanced">
              <summary>高级设置（服务器参数 / OAuth 覆盖）</summary>
              <div className="mb-advanced-body">
                <div className="mb-field-row">
                  <label className="mb-field">
                    <span>IMAP 服务器</span>
                    <input type="text" value={imapHost} placeholder="imap.example.com" onChange={(event) => setImapHost(event.target.value)} />
                  </label>
                  <label className="mb-field">
                    <span>IMAP 端口</span>
                    <input type="text" value={imapPort} inputMode="numeric" placeholder="993" onChange={(event) => setImapPort(event.target.value)} />
                  </label>
                </div>
                <label className="mb-check">
                  <input type="checkbox" checked={imapSecure} onChange={(event) => setImapSecure(event.target.checked)} />
                  IMAP 使用直连 TLS（993 / 994 端口）
                </label>
                <div className="mb-field-row">
                  <label className="mb-field">
                    <span>SMTP 服务器（可选）</span>
                    <input type="text" value={smtpHost} placeholder="smtp.example.com" onChange={(event) => setSmtpHost(event.target.value)} />
                  </label>
                  <label className="mb-field">
                    <span>SMTP 端口</span>
                    <input type="text" value={smtpPort} inputMode="numeric" placeholder="465" onChange={(event) => setSmtpPort(event.target.value)} />
                  </label>
                </div>
                <label className="mb-check">
                  <input type="checkbox" checked={smtpSecure} onChange={(event) => setSmtpSecure(event.target.checked)} />
                  SMTP 使用直连 TLS（465）；关闭则按 STARTTLS 处理
                </label>
                <label className="mb-field">
                  <span>IMAP 登录名（默认与邮箱地址相同）</span>
                  <input type="text" value={username} placeholder="留空 = 使用邮箱地址" onChange={(event) => setUsername(event.target.value)} />
                </label>
                <label className="mb-field">
                  <span>Tenant ID（仅 Microsoft，个人账号留空 = common）</span>
                  <input type="text" value={tenantId} placeholder="默认 common" onChange={(event) => setTenantId(event.target.value)} />
                </label>
                <label className="mb-field">
                  <span>HTTP(S) 代理（可选）</span>
                  <input type="text" value={proxyUrl} placeholder="http://127.0.0.1:7890" onChange={(event) => setProxyUrl(event.target.value)} />
                </label>
              </div>
            </details>

            {testReport && (
              <ul className="mb-test-report" aria-label="连接测试结果">
                {testReport.checks.map((check) => (
                  <li key={check.label} className={check.ok ? "is-ok" : "is-bad"}>
                    <span>{check.ok ? "✓" : "✗"} {check.label}</span>
                    <span className="mb-test-detail">{check.detail}</span>
                  </li>
                ))}
              </ul>
            )}
              </>
            )}
            {error && <div className="mb-dialog-error" role="alert">{error}</div>}
          </div>

          <footer className="mb-dialog-foot">
            <button type="button" className="mb-detail-btn" disabled={busy !== null} onClick={close}>取消</button>
            {tab === "imap" ? (
              <>
                <button type="button" className="mb-detail-btn" disabled={busy !== null || testing} onClick={() => void testConnection()}>
                  {testing ? "测试中…" : "测试连接"}
                </button>
                <button type="submit" className="mb-detail-btn" disabled={busy !== null}>
                  {busy === "imap" ? "添加中…" : "添加账号"}
                </button>
              </>
            ) : (
              <button type="button" className="mb-detail-btn" disabled={busy !== null} onClick={onClose}>关闭</button>
            )}
          </footer>
        </form>
      </section>
    </div>
    {guide && (
      <OAuthGuideModal
        protocol={guide}
        client={client}
        onClose={() => setGuide(null)}
    onDone={(value, secret) => {
      const protocol = guide;
      if (protocol === "google") {
        setGoogleId(value);
        if (secret) setGoogleSecret(secret);
      } else if (protocol === "microsoft") {
        setMicrosoftId(value);
      }
      setGuide(null);
      if (protocol) void startOAuth(protocol, value, secret);
    }}
      />
    )}
    </>,
    document.body,
  );
}
