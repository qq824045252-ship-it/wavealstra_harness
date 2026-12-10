import type { MailApi } from "@shared/mail-ipc";

/**
 * `window.api.mail` 的唯一边界访问。
 *
 * 契约已定稿，preload 接线完成后属性就存在；旧构建、测试环境或接线尚未落地时它为
 * undefined，调用方据此渲染「邮箱服务尚未就绪」空态，而不是抛异常或崩溃。
 */
export function mailClient(): MailApi | undefined {
  return window.api?.mail;
}

/** IPC 拒绝 / 抛错时统一成一句可显示的中文错误。 */
export function mailErrorMessage(cause: unknown, fallback = "操作未完成，请稍后重试。"): string {
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  if (raw) {
    // Electron 会把 handler 里抛的错包一层：去掉包装，只留业务话术。
    return raw
      .replace(/^Error invoking remote method '[^']+':\s*/u, "")
      .replace(/^Error:\s*/u, "")
      .trim() || fallback;
  }
  return fallback;
}

/**
 * OAuth 失败话术：把 AADSTS / Google 的错误码翻成「下一步改哪里」。
 * 这些码是最常见的四类，用户照着改一次就能过。
 */
export function oauthFailureHint(protocol: "google" | "microsoft", raw: string): string {
  const message = raw ?? "";
  if (/还没有配置.*Client ID|Client ID 尚未配置/i.test(message)) {
    return "按上方「没有 Client ID？一次配置步骤」拿到 Client ID，粘贴到「高级设置 → OAuth Client ID」，再点一次即可（成功后会记住）。";
  }
  if (protocol === "microsoft") {
    if (/AADSTS50011|redirect_uri/i.test(message)) {
      return "回调地址没对上：到 Entra → 应用 → 身份验证 →「移动和桌面应用」，重定向 URI 只填 http://localhost（不要写端口和路径）。";
    }
    if (/AADSTS700016|unauthorized_client|invalid_client/i.test(message)) {
      return "Client ID 或账户类型不对：确认复制的是「应用程序(客户端) ID」，且应用的账户类型选的是「任何组织目录中的帐户和个人 Microsoft 帐户」。";
    }
    if (/AADSTS65001|consent|AADSTS90094/i.test(message)) {
      return "还没有同意权限：再点一次授权，并在弹出的页面里勾选同意；公司账号可能需要管理员批准。";
    }
    if (/AADSTS90002|tenant/i.test(message)) {
      return "Tenant 填错了：个人 Outlook 账号留空即可（默认 common）。";
    }
  } else {
    if (/client_secret/i.test(message)) {
      return "这枚 Google 客户端在换令牌时要求 Client Secret：到 Google Cloud「凭据」页点开它，把与 Client ID 同一行的「客户端密钥」复制到上方的 Client Secret 输入框，再重新授权一次。";
    }
    if (/redirect_uri_mismatch/i.test(message)) {
      return "Google 回调没对上：在 OAuth 客户端里把「已获授权的重定向 URI」加上 http://127.0.0.1（端口不用写）。";
    }
    if (/invalid_client|unauthorized_client/i.test(message)) {
      return "Google Client ID 不对：确认复制的是类型为「桌面应用」的 Client ID。";
    }
    if (/access_denied/i.test(message)) {
      return "授权页点了拒绝，或当前账号不在「OAuth 同意屏幕」的测试用户里。";
    }
  }
  return "";
}
