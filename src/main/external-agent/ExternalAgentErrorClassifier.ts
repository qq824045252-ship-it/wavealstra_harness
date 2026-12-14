import type { ExternalAgentErrorKind } from "../../shared/external-agent";

/**
 * ACP 失败的分类结果。界面只展示 `message`（一行中文原因）与可选的 `hint`，
 * 原始 stderr 去噪后放进 `diagnostic`，由「诊断详情」折叠展示，
 * 不再把整段 stderr 甩进主气泡。
 */
export interface ExternalAgentFailure {
  kind: ExternalAgentErrorKind;
  message: string;
  hint?: string;
  diagnostic?: string;
  retryable: boolean;
}

const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
/** ACP 服务正常启动时的 banner：与失败原因无关，直接丢弃。 */
const HARMLESS_STDERR_LINES = [
  /^source_harness acp: ACP v1 over stdio/i,
  /^source_harness acp: listening on stdio/i,
  /^\[mybuddy\]\s*$/i,
];
const MAX_DIAGNOSTIC_CHARS = 4_000;

/** 去噪 stderr：剥 ANSI、丢空行与已知启动 banner、合并连续重复行、只保留尾部。 */
export function sanitizeExternalAgentStderr(stderr: string | undefined | null): string {
  if (!stderr) return "";
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of stderr.replace(ANSI_ESCAPE, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (HARMLESS_STDERR_LINES.some((pattern) => pattern.test(line.trim()))) continue;
    // 连续重复（重试循环常见）只留第一条。
    if (kept.length && kept[kept.length - 1] === line) continue;
    if (seen.has(line) && line.length > 120) continue;
    seen.add(line);
    kept.push(line);
  }
  const joined = kept.join("\n");
  return joined.length > MAX_DIAGNOSTIC_CHARS ? `…\n${joined.slice(-MAX_DIAGNOSTIC_CHARS)}` : joined;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? text.trim();
}

/**
 * 把 ACP 运行失败归类成可读原因 + 下一步动作。
 * 判定顺序：工作区锁 → 认证 → 进程崩溃 → 上游/超时 → 未知。
 * 依据是错误消息与 stderr 全文（有些 Agent 把锁错误只写 stderr）。
 */
export function classifyExternalAgentError(input: {
  message: string;
  stderr?: string;
  agentName: string;
  authMethods?: readonly string[];
}): ExternalAgentFailure {
  const raw = `${input.message}\n${input.stderr ?? ""}`.trim();
  const diagnostic = sanitizeExternalAgentStderr(input.stderr);
  const diagnosticOf = (): string | undefined => {
    const source = diagnostic ? `原始错误：${input.message}\n${diagnostic}` : `原始错误：${input.message}`;
    return source.length > MAX_DIAGNOSTIC_CHARS ? `…\n${source.slice(-MAX_DIAGNOSTIC_CHARS)}` : source;
  };

  if (/lock acquisition failed|already has an open|already open or cannot be locked/i.test(raw)) {
    return {
      kind: "workspace_locked",
      message: "当前工作目录正被另一个会话占用。",
      hint: "等待对方结束，或关闭外部终端里同一工作区的 ACP 会话后直接重试；MyBuddy 不会新建重复会话。",
      diagnostic: diagnosticOf(),
      retryable: true,
    };
  }

  const authMethods = (input.authMethods ?? []).filter(Boolean);
  if (/authentication required|unauthorized|not (?:logged|signed) in|invalid api key|401\b/i.test(raw)) {
    return {
      kind: "auth_required",
      message: `${input.agentName} 尚未登录。`,
      hint: authMethods.length
        ? `可用认证方式：${authMethods.join("、")}；完成后直接重试即可续用原会话。`
        : "请先在本机终端完成该 Agent 的登录后重试。",
      diagnostic: diagnosticOf(),
      retryable: true,
    };
  }

  if (/ACP connection (?:closed|lost)|connection closed|process exited|EPIPE|ECONNRESET|stdout closed|broken pipe/i.test(raw)) {
    return {
      kind: "process_crashed",
      message: `${input.agentName} 进程异常退出。`,
      hint: "可直接重试：MyBuddy 会在新进程上用原 session 恢复，已产生的输出和产物保留。",
      diagnostic: diagnosticOf(),
      retryable: true,
    };
  }

  if (/timed? ?out|timeout|ETIMEDOUT|rate limit|429\b|5\d\d service|upstream|overloaded/i.test(raw)) {
    return {
      kind: "upstream_error",
      message: `${input.agentName} 上游请求失败（网络或模型服务）。`,
      hint: "这通常是临时的：稍等后重试即可。",
      diagnostic: diagnosticOf(),
      retryable: true,
    };
  }

  return {
    kind: "unknown",
    message: `${input.agentName} 执行失败：${firstLine(input.message)}`,
    hint: "可展开诊断详情查看完整 stderr，然后重试。",
    diagnostic: diagnosticOf(),
    retryable: true,
  };
}
