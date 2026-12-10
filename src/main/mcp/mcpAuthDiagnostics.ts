/**
 * MCP 授权失败的中文诊断。
 *
 * pi-mcp 在授权服务器拒绝动态客户端注册时抛出 `OAuthRegistrationError`（消息形如
 * `OAuth dynamic client registration failed with status 400: {...}`）。原始文本只描述协议细节，
 * 用户看到的是“授权失败 + 一串 JSON”。这里把这类失败翻译成“原因 + 下一步动作”，
 * 其它错误保持原文，避免掩盖真实堆栈信息。
 */

export interface McpAuthFailureContext {
  serverName: string;
  serverUrl?: string;
  error: unknown;
}

/** 诊断文本上限：授权弹窗和通知条都按单条消息展示，过长会被截断。 */
const MAX_DIAGNOSIS_LENGTH = 600;

/** pi-mcp 源码里 `OAuthRegistrationError` 的消息格式；同时兼容只有字符串的调用方。 */
const REGISTRATION_MESSAGE = /dynamic client registration failed with status (\d+)(?::\s*([\s\S]*))?/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  const record = asRecord(error);
  const message = record?.message;
  return typeof message === 'string' ? message : '';
}

/** 服务器标题：带 host 时更容易区分同名的远程服务器。 */
function serverLabel(serverName: string, serverUrl?: string): string {
  if (!serverUrl) return serverName;
  try {
    const host = new URL(serverUrl).host;
    return host ? `${serverName}（${host}）` : serverName;
  } catch {
    return serverName;
  }
}

function clamp(text: string): string {
  return text.length <= MAX_DIAGNOSIS_LENGTH ? text : `${text.slice(0, MAX_DIAGNOSIS_LENGTH - 1)}…`;
}

function compact(text: string, limit = 120): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= limit ? oneLine : `${oneLine.slice(0, limit - 1)}…`;
}

/** 识别动态客户端注册被拒，返回状态码与服务器响应正文。 */
export function dynamicClientRegistrationFailure(error: unknown): { status: string; body: string } | null {
  const record = asRecord(error);
  if (record?.name === 'OAuthRegistrationError') {
    const status = record.status;
    const body = record.body;
    return {
      status: typeof status === 'number' || typeof status === 'string' ? String(status) : '?',
      body: typeof body === 'string' ? body : '',
    };
  }
  const match = REGISTRATION_MESSAGE.exec(errorMessage(error));
  if (!match) return null;
  return { status: match[1] ?? '?', body: (match[2] ?? '').trim() };
}

/** 授权服务器拒绝当前客户端（凭证不匹配、被吊销等）。 */
function invalidClientError(error: unknown): string | null {
  const record = asRecord(error);
  if (record?.name === 'OAuthError' && record.code === 'invalid_client') {
    return typeof record.message === 'string' ? record.message : '';
  }
  const text = errorMessage(error);
  return /\binvalid_client\b/.test(text) ? text : null;
}

/**
 * 把一次授权失败翻译成可操作的中文说明。
 * 注册被拒属于服务器侧限制，必须明确告知“不是本机问题”，并给出两条真实可用的回退路径。
 */
export function describeMcpAuthFailure({ serverName, serverUrl, error }: McpAuthFailureContext): string {
  const label = serverLabel(serverName, serverUrl);
  const registration = dynamicClientRegistrationFailure(error);
  if (registration) {
    const detail = registration.body ? `——${compact(registration.body)}` : '';
    return clamp(
      `${label} 的授权服务器拒绝了动态客户端注册（HTTP ${registration.status}${detail}）。` +
        '这是服务器侧限制，不是本机凭证损坏：该授权服务器没有为第三方客户端开放自助注册。' +
        '下一步：向服务方索取预注册的 OAuth Client ID，在该服务器的「高级配置（JSON）」里加入 ' +
        '"oauth": {"clientId": "…"} 后重新授权；若服务方只提供访问令牌，改用 headers 里的 ' +
        '"Authorization": "Bearer <token>" 连接。',
    );
  }
  const invalidClient = invalidClientError(error);
  if (invalidClient !== null) {
    return clamp(
      `${label} 的授权服务器不认可当前 OAuth 客户端（invalid_client）。` +
        '请检查「高级配置（JSON）」中的 oauth.clientId / oauth.clientSecret 是否与服务方签发的一致，' +
        `或清除该服务器凭证后重新授权。服务器原始响应：${compact(invalidClient, 160)}`,
    );
  }
  return errorMessage(error) || '授权失败：授权服务器未返回原因';
}
