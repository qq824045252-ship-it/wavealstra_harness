import { useState } from "react";
import { createPortal } from "react-dom";
import type { MailApi } from "@shared/mail-ipc";
import { mailErrorMessage } from "./mailClient";

type Protocol = "microsoft" | "google";

interface GuideStep {
  title: string;
  body: React.ReactNode;
  /** 这一屏可以顺手点开的页面。 */
  action?: { label: string; url: string };
}

const MICROSOFT_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GOOGLE_CLIENT_ID = /^[\w-]+\.apps\.googleusercontent\.com$/i;

export interface OAuthGuideModalProps {
  protocol: Protocol;
  client: MailApi;
  onClose: () => void;
  /** 保存成功后回调：带上刚填的 Client ID（Google 还带 Client Secret），调用方可以直接发起授权。 */
  onDone: (clientId: string, clientSecret: string) => void;
}

/**
 * Client ID 的分步引导。
 *
 * 为什么要有：OAuth 的 `client_id` 是「应用身份」，必须去服务商后台注册一次。
 * 文字说明用户看不懂，所以做成「一屏一件事 + 每屏都能直接打开对应页面」。
 */
export default function OAuthGuideModal({ protocol, client, onClose, onDone }: OAuthGuideModalProps): React.JSX.Element {
  const [index, setIndex] = useState(0);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const copy = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(text);
      window.setTimeout(() => setCopied(null), 1600);
    } catch {
      setError(`复制失败，请手动选中这一行：${text}`);
    }
  };

  const open = (url: string): void => {
    void client.openSetupPage(url).catch((cause: unknown) => setError(mailErrorMessage(cause, "无法打开浏览器。")));
  };

  const microsoftSteps: GuideStep[] = [
    {
      title: "第 1 步：打开微软的应用注册页",
      body: (
        <>
          <p>微软不允许陌生程序直接读你的邮件，所以要先在微软后台登记一个「MyBuddy」应用，拿到它的身份证号（Client ID）。</p>
          <p>用你要收信的那个微软账号登录即可，个人 outlook.com 账号也能注册，不需要买 Azure 订阅。</p>
        </>
      ),
      action: { label: "打开 Azure 应用注册页", url: "https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" },
    },
    {
      title: "第 2 步：点「新注册」",
      body: (
        <ul className="mb-guide-list">
          <li>顶部工具栏点 <b>+ 新注册</b>。</li>
          <li>名称随便填，例如 <code>MyBuddy</code>。</li>
          <li>
            「受支持的帐户类型」选 <b>任何组织目录中的帐户和个人 Microsoft 帐户</b>
            （如果你要用个人 Outlook，这一项必须选对，否则后面会报 AADSTS700016）。
          </li>
          <li>直接点底部的「注册」。</li>
        </ul>
      ),
    },
    {
      title: "第 3 步：把回调地址填进应用",
      body: (
        <>
          <ul className="mb-guide-list">
            <li>注册完会自动进入应用页面，左侧点 <b>身份验证</b>。</li>
            <li>点 <b>+ 添加平台</b>，选 <b>移动和桌面应用程序</b>。</li>
            <li>勾选列表里的 <code>http://localhost</code>（端口不用写），然后点「配置」。</li>
          </ul>
          <button type="button" className="mb-detail-btn" onClick={() => void copy("http://localhost")}>
            {copied === "http://localhost" ? "已复制" : "复制 http://localhost"}
          </button>
        </>
      ),
    },
    {
      title: "第 4 步：复制 Client ID 粘进来",
      body: (
        <>
          <ul className="mb-guide-list">
            <li>左侧点 <b>概述</b>。</li>
            <li>
              复制 <b>应用程序(客户端) ID</b>（一串类似
              <code>2f1a3b4c-1111-2222-3333-9d8e7f6a5b4c</code> 的编号，不是「对象 ID」）。
            </li>
            <li>粘贴到下面的输入框。</li>
          </ul>
        </>
      ),
    },
  ];

  const googleSteps: GuideStep[] = [
    {
      title: "第 1 步：先确认真的需要",
      body: (
        <p>
          如果你本机已经用 <code>gws</code> 登录过 Google，直接用弹窗里的「Gmail（本机授权）」即可，
          <b>完全不需要 Client ID</b>。下面这套只给没有本机授权、又不想用应用专用密码的情况。
        </p>
      ),
      action: { label: "打开 Google 凭据页", url: "https://console.cloud.google.com/apis/credentials" },
    },
    {
      title: "第 2 步：启用 Gmail API",
      body: (
        <ul className="mb-guide-list">
          <li>在 Google Cloud 里新建或选择一个项目。</li>
          <li>左侧「API 和服务 → 库」→ 搜索 <b>Gmail API</b> → 启用。</li>
          <li>左侧「OAuth 同意屏幕」→ 类型选<b>外部</b> → 把自己加到「测试用户」里。</li>
        </ul>
      ),
    },
    {
      title: "第 3 步：创建「桌面应用」客户端",
      body: (
        <ul className="mb-guide-list">
          <li>回到「凭据」→ <b>创建凭据 → OAuth 客户端 ID</b>。</li>
          <li>应用类型选 <b>桌面应用</b>（不要选 Web 应用）。</li>
          <li>创建后复制 Client ID，形如 <code>1234567890-abc.apps.googleusercontent.com</code>。</li>
        </ul>
      ),
    },
    {
      title: "第 4 步：复制客户端密钥（Client Secret）",
      body: (
        <ul className="mb-guide-list">
          <li>还在「凭据」页，点开刚建好的这个客户端。</li>
          <li>
            复制 <b>客户端密钥 / Client Secret</b>（同一行右侧点「显示」才看得到；
            只填 Client ID 会在浏览器里授权成功后报 <code>client_secret is missing</code>）。
          </li>
          <li>把 Client ID 和 Client Secret 分别粘贴到下面两个输入框。</li>
        </ul>
      ),
    },
  ];

  const steps = protocol === "microsoft" ? microsoftSteps : googleSteps;
  const isLast = index === steps.length - 1;
  const step = steps[index];

  const save = async (): Promise<void> => {
    const value = clientId.trim();
    const secret = clientSecret.trim();
    const valid = protocol === "microsoft" ? MICROSOFT_GUID.test(value) : GOOGLE_CLIENT_ID.test(value);
    if (!valid) {
      setError(protocol === "microsoft"
        ? "这不像 Client ID：应该是 8-4-4-4-12 的十六进制编号（别复制成「对象 ID」）。"
        : "这不像 Google Client ID：应该以 .apps.googleusercontent.com 结尾。");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await client.saveOAuthConfig({
        [protocol]: { clientId: value, ...(protocol === "google" && secret ? { clientSecret: secret } : {}) },
      });
      onDone(value, protocol === "google" ? secret : "");
    } catch (cause) {
      setError(mailErrorMessage(cause, "保存 Client ID 失败。"));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="mb-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="mb-dialog mb-guide" role="dialog" aria-modal="true" aria-labelledby="mb-guide-title">
        <header className="mb-dialog-head">
          <div>
            <h2 id="mb-guide-title">{protocol === "microsoft" ? "获取 Microsoft Client ID" : "获取 Google Client ID"}</h2>
            <p>跟着点就行，一共 {steps.length} 步；退出后可以再点「分步引导」继续。</p>
          </div>
          <button type="button" className="mb-dialog-close" aria-label="关闭" onClick={onClose}>×</button>
        </header>

        <div className="mb-dialog-body">
          <ol className="mb-guide-progress" aria-label="进度">
            {steps.map((item, position) => (
              <li
                key={item.title}
                className={position === index ? "is-current" : position < index ? "is-done" : ""}
                aria-current={position === index ? "step" : undefined}
              >
                {position + 1}
              </li>
            ))}
          </ol>

          <h3 className="mb-guide-title">{step.title}</h3>
          <div className="mb-guide-body">{step.body}</div>
          {step.action && (
            <button type="button" className="mb-detail-btn" onClick={() => open(step.action!.url)}>
              {step.action.label}
            </button>
          )}

          {isLast && (
            <>
              <label className="mb-field">
                <span>粘贴 {protocol === "microsoft" ? "应用程序(客户端) ID" : "Client ID"}</span>
                <input
                  type="text"
                  autoFocus
                  value={clientId}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={protocol === "microsoft" ? "2f1a3b4c-…-9d8e7f6a5b4c" : "1234-abc.apps.googleusercontent.com"}
                  onChange={(event) => setClientId(event.target.value)}
                />
              </label>
              {protocol === "google" && (
                <label className="mb-field">
                  <span>粘贴客户端密钥（Client Secret）</span>
                  <input
                    type="password"
                    value={clientSecret}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="GOCSPX-…（Google 控制台同一行的客户端密钥）"
                    onChange={(event) => setClientSecret(event.target.value)}
                  />
                </label>
              )}
            </>
          )}
          {error && <div className="mb-dialog-error" role="alert">{error}</div>}
        </div>

        <footer className="mb-dialog-foot">
          <button type="button" className="mb-detail-btn" disabled={saving} onClick={onClose}>取消</button>
          <button
            type="button"
            className="mb-detail-btn"
            disabled={index === 0 || saving}
            onClick={() => setIndex((current) => Math.max(0, current - 1))}
          >
            上一步
          </button>
          {isLast ? (
            <button type="button" className="mb-detail-btn" disabled={saving} onClick={() => void save()}>
              {saving ? "保存中…" : "保存并开始授权"}
            </button>
          ) : (
            <button type="button" className="mb-detail-btn" onClick={() => setIndex((current) => Math.min(steps.length - 1, current + 1))}>
              下一步
            </button>
          )}
        </footer>
      </section>
    </div>,
    document.body,
  );
}
