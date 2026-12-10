/**
 * MCP 授权失败诊断测试。
 *
 * 覆盖真实故障形态（crowncad_mcp：注册端点返回 400 invalid_client_metadata）：
 * - 诊断文本必须点明“服务器侧限制”，并给出 oauth.clientId 与 Bearer 两条回退路径；
 * - 保留服务器状态码与响应正文，便于向服务方报障；
 * - 非注册类错误保持原文，不伪装成服务器问题；
 * - 文本长度受控（授权弹窗与通知条是单条消息）。
 */
import { describeMcpAuthFailure, dynamicClientRegistrationFailure } from "../src/main/mcp/mcpAuthDiagnostics";

let passed = 0;
let failed = 0;
function assert(cond: boolean, label: string): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label}`);
  }
}

const context = { serverName: "crowncad_mcp", serverUrl: "https://dev.crowncad.com/ccagent/mcp" };

/** pi-mcp 的 OAuthRegistrationError 形状（不依赖该包的导出，避免测试绑定内部实现）。 */
function registrationError(status: number, body: string): Error & { status: number; body: string } {
  const error = new Error(`OAuth dynamic client registration failed with status ${status}: ${body}`) as Error & {
    status: number;
    body: string;
  };
  error.name = "OAuthRegistrationError";
  error.status = status;
  error.body = body;
  return error;
}

console.log("注册被拒 → 可操作诊断");
const rejection = describeMcpAuthFailure({
  ...context,
  error: registrationError(400, '{"error":"invalid_client_metadata"}'),
});
assert(rejection.includes("crowncad_mcp"), "点名服务器");
assert(rejection.includes("dev.crowncad.com"), "带出服务器 host");
assert(rejection.includes("400"), "保留 HTTP 状态码");
assert(rejection.includes("invalid_client_metadata"), "保留服务器响应正文");
assert(rejection.includes("不是本机凭证损坏"), "明确不是本机问题");
assert(rejection.includes("oauth") && rejection.includes("clientId"), "给出预注册 Client ID 路径");
assert(rejection.includes("Bearer"), "给出访问令牌路径");
assert(!rejection.includes("at "), "不携带堆栈");
assert(rejection.length <= 600, "长度受控");

console.log("只有字符串消息时同样识别");
const fromMessage = describeMcpAuthFailure({
  serverName: "x",
  error: "OAuth dynamic client registration failed with status 503: upstream unavailable",
});
assert(fromMessage.includes("503") && fromMessage.includes("动态客户端注册"), "字符串消息也能翻译");

console.log("无 URL 时仍给出服务器名");
const noUrl = describeMcpAuthFailure({ serverName: "crowncad_mcp", error: registrationError(400, "{}") });
assert(noUrl.startsWith("crowncad_mcp "), "无 host 时直接用服务器名");

console.log("invalid_client 指向客户端配置");
const invalidClient = describeMcpAuthFailure({
  serverName: "slack",
  error: Object.assign(new Error("invalid_client"), { name: "OAuthError", code: "invalid_client" }),
});
assert(invalidClient.includes("oauth.clientId") && invalidClient.includes("oauth.clientSecret"), "提示检查 clientId/secret");
assert(!invalidClient.includes("动态客户端注册"), "与注册失败区分");

console.log("其它错误保持原文");
const generic = describeMcpAuthFailure({ serverName: "x", error: new Error("fetch failed") });
assert(generic === "fetch failed", "普通错误原样返回");
assert(describeMcpAuthFailure({ serverName: "x", error: undefined }) === "授权失败：授权服务器未返回原因", "空错误有兜底文案");

console.log("超长响应正文截断");
const huge = describeMcpAuthFailure({ serverName: "x", error: registrationError(400, "y".repeat(5000)) });
assert(huge.length <= 600, "长正文不撑爆弹窗");
assert(huge.includes("…"), "正文被压缩且截断可见");

console.log("识别函数边界");
assert(dynamicClientRegistrationFailure(null) === null, "null 不误判");
assert(dynamicClientRegistrationFailure(new Error("boom")) === null, "无关错误不误判");
assert(dynamicClientRegistrationFailure(registrationError(400, "{}"))?.status === "400", "读出状态码");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
