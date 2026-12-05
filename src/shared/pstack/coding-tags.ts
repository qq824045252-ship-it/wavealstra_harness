import type { ModePresetDto } from "../mode-profile";

/**
 * 只有 coding 模式的 potato Tag 会挂载 pstack；Tag 本身不再声明剧本，
 * 统一由 poteto-mode 的 preferredPlaybook（默认 auto）决定。
 */
export type CodingTag = Pick<ModePresetDto, "id">;

export function readOnlyCodingTag(id?: string | null): boolean {
  return id === "code-review" || id === "plan-design" || id === "readonly-explain";
}

export function codingTagSupportsRoute(id: string | undefined, route: string): boolean {
  return !readOnlyCodingTag(id) || ["investigation", "skill:architect", "skill:interrogate"].includes(route);
}
