import type { WelcomeMode } from "@shared/agent-ipc";

export const HERO_SUBTITLE: Record<WelcomeMode, string> = {
  working: "在知识的星空里翱翔",
  coding: "对着仓库问、改、查",
  general: "通用任务，按需执行并随时接续",
};

export function heroHeadline(mode: WelcomeMode, _presetId?: string | null): string {
  return HERO_SUBTITLE[mode] ?? HERO_SUBTITLE.working;
}

export function heroSubline(mode: WelcomeMode, _presetId?: string | null): string {
  if (mode === "general") return "读取资料、调用工具、验证结果，接着上次的工作继续";
  return HERO_SUBTITLE[mode] ?? HERO_SUBTITLE.working;
}

const HERO_SUGGESTIONS: Record<WelcomeMode, string[]> = {
  working: [
    "把下面材料收成一页总结",
    "根据本周工作整理周报",
    "把会议记录写成纪要",
    "帮我起草一封专业邮件",
  ],
  coding: [
    "帮我看这段代码的问题",
    "给当前仓库画结构说明",
    "写一个可运行的最小示例",
    "帮我排查这个报错",
  ],
  general: [
    "帮我查清这个问题，并给出依据",
    "整理项目资料，找出下一步要做的事",
    "处理这些文件，并检查结果",
    "接着上次的任务继续完成",
  ],
};

export function heroSuggestions(mode: WelcomeMode, _presetId?: string | null): string[] {
  return HERO_SUGGESTIONS[mode] ?? HERO_SUGGESTIONS.working;
}

const HERO_PLACEHOLDER_BY_MODE: Record<WelcomeMode, string> = {
  working: "拖入文件，或输入指令",
  coding: "贴代码、报错，或说你想改什么",
  general: "描述要完成的任务，或拖入文件",
};

export function heroPlaceholder(mode: WelcomeMode, _presetId?: string | null): string {
  return HERO_PLACEHOLDER_BY_MODE[mode] ?? HERO_PLACEHOLDER_BY_MODE.working;
}

export function isHeroSuggestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  for (const list of Object.values(HERO_SUGGESTIONS)) {
    if (list.includes(trimmed)) return true;
  }
  return false;
}
