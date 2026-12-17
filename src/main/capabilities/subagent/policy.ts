/**
 * Subagent tool permission policy.
 *
 * Roles describe specialization and may explicitly restrict the child toolset.
 * The host owns the actual catalogue; this module computes the deterministic
 * whitelist/exclusion contract that planning, replay and executors all share.
 */

/** readonly 模式的回退工具集；default/auto 无显式角色名单时继承宿主工具。 */
export const DEFAULT_SUBAGENT_TOOLS = ["read", "ls", "find", "grep"] as const;

/** Read-tool classification used by the concurrent-writer scheduler. */
export const READONLY_TOOLS = ["read", "ls", "find", "grep"] as const;

/** 递归/委派工具：子代理内恒禁用（不依赖“碰巧没加载扩展”）。 */
export const RECURSION_TOOLS = ["subagent", "subagent_list", "subagent_steer"] as const;

/** Host-only capabilities that subagents must never inherit from the parent catalogue. */
export const SUBAGENT_EXCLUDED_TOOLS = [
  ...RECURSION_TOOLS,
  "execute_code",
  "multi_model_consult",
  "computer_exec",
] as const;

export type PermissionMode = "default" | "readonly" | "auto";

/** 权限严格度：auto < default < readonly（用于“只允许收紧，不允许变宽”的比较） */
export function permissionStrictness(mode: PermissionMode | string | undefined): number {
  switch (mode) {
    case "readonly":
      return 2;
    case "auto":
      return 0;
    case "default":
    default:
      return 1;
  }
}

/**
 * Reconcile a computed policy with the current host permission mode.
 * It may narrow a whitelist to READONLY_TOOLS in readonly mode, never widen it.
 */
export function tightenPolicy(
  policy: { tools: string[] | null; excludeTools: string[] },
  currentMode: PermissionMode | string | undefined,
): { tools: string[] | null; excludeTools: string[]; changed: boolean } {
  const mode: PermissionMode = currentMode === "readonly" || currentMode === "auto" ? currentMode : "default";
  const beforeExclude = unique(policy.excludeTools);
  const excludeTools = unique([...beforeExclude, ...RECURSION_TOOLS]);
  if (mode === "auto") {
    return { tools: policy.tools, excludeTools, changed: excludeTools.length !== beforeExclude.length };
  }
  if (mode === "readonly") {
    const narrowed = (policy.tools ?? [...READONLY_TOOLS]).filter(tool =>
      (READONLY_TOOLS as readonly string[]).includes(tool) && !excludeTools.includes(tool));
    const tools = unique(narrowed);
    const changed = policy.tools === null || tools.length !== policy.tools.length || tools.some((tool, index) => tool !== policy.tools![index]);
    return { tools, excludeTools, changed };
  }
  return { tools: policy.tools, excludeTools, changed: excludeTools.length !== beforeExclude.length };
}

export interface ToolPolicyInput {
  /** 角色 frontmatter tools（已解析） */
  roleTools?: string[];
  /** subagent.json / host permissionMode（缺省 default） */
  permissionMode?: PermissionMode | null;
  /** subagent.json allowTools：兼容字段；readonly 下仍受 READONLY_TOOLS 上限约束 */
  allowTools?: string[];
  /** subagent.json denyTools：硬排除（优先级最高） */
  denyTools?: string[];
  /** subagent.json confirmTools：兼容字段；不扩大权限 */
  confirmTools?: string[];
}

export interface ToolPolicyResult {
  /**
   * 子会话工具白名单；null = 继承宿主可调用工具（default/auto 模式，仍排除 excludeTools）。
   */
  tools: string[] | null;
  /** 恒含 recursion 工具 + denyTools。 */
  excludeTools: string[];
  /** 被策略剔除的工具（诊断展示用） */
  denied: string[];
  /** 该策略是否由显式 frontmatter 驱动（可解释性） */
  explicit: boolean;
}

const unique = (xs: readonly string[]): string[] => [...new Set(xs.filter((x) => typeof x === "string" && x.length > 0))];

export function computeChildTools(input: ToolPolicyInput): ToolPolicyResult {
  const denyTools = unique(input.denyTools ?? []);
  const excludeTools = unique([...RECURSION_TOOLS, ...denyTools]);
  const excluded = new Set(excludeTools);
  const roleTools = unique(input.roleTools ?? []);
  const mode: PermissionMode = input.permissionMode ?? "default";
  const explicit = roleTools.length > 0;

  let candidate: string[] | null = null;
  if (explicit) candidate = roleTools;
  else if (mode === "readonly") candidate = unique([...READONLY_TOOLS, ...(input.allowTools ?? [])]);

  let tools: string[] | null = null;
  if (candidate !== null) {
    const withinMode = mode === "readonly"
      ? candidate.filter(tool => (READONLY_TOOLS as readonly string[]).includes(tool))
      : candidate;
    tools = unique(withinMode.filter(tool => !excluded.has(tool)));
  }

  const denied = unique([
    ...denyTools,
    ...(candidate ?? []).filter(tool =>
      excluded.has(tool) || (mode === "readonly" && !(READONLY_TOOLS as readonly string[]).includes(tool))),
  ]);

  return { tools, excludeTools, denied, explicit };
}
