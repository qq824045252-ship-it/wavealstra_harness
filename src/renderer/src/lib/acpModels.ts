/**
 * ACP 路由下的模型选择：模型来源与判定全部为纯函数，便于单测。
 *
 * 规则：
 * - 选中 ACP（瞬态或任务固定）时，模型选择器只列该 ACP Agent 的 configOptions（model 类），
 *   绝不混入 MyBuddy 自带模型；
 * - 切回非 ACP 时恢复自带模型列表；
 * - 无模型 / 目录未加载 / 未连接 / 未就绪都要有明确兜底文案。
 */
import type { ExternalAgentConfigOptionDto, ExternalAgentDescriptorDto } from "@shared/external-agent";
import type { ModelConfig } from "@/types";

/** 取该 Agent 声明的「模型」会话选项（category=model 优先，其次 id=model）。 */
export function acpModelOption(agent: ExternalAgentDescriptorDto | null | undefined): ExternalAgentConfigOptionDto | null {
  const options = agent?.configOptions;
  if (!options?.length) return null;
  const option = options.find((item) => item.category === "model") ?? options.find((item) => item.id === "model");
  if (!option || option.type !== "select" || !option.options?.length) return null;
  return option;
}

/** 该 ACP 的可选模型（去重、跳过空值）。 */
export function acpModelList(agent: ExternalAgentDescriptorDto | null | undefined): ModelConfig[] {
  const option = acpModelOption(agent);
  if (!option) return [];
  const seen = new Set<string>();
  const list: ModelConfig[] = [];
  for (const item of option.options ?? []) {
    const id = item.value.trim();
    const name = item.name.trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    list.push({ id, name, vendor: "", supportsImages: false, supportsReasoning: false });
  }
  return list;
}

/** 当前保存的 ACP 模型 value：用户保存的选择优先，否则回落到该选项的 currentValue。 */
export function acpCurrentModelId(agent: ExternalAgentDescriptorDto | null | undefined): string {
  const option = acpModelOption(agent);
  if (!option) return "";
  const saved = agent?.configSelections?.[option.id];
  if (typeof saved === "string" && saved.trim()) return saved.trim();
  const current = option.currentValue;
  return typeof current === "string" ? current.trim() : "";
}

export type AcpModelFallback = "ACP 未连接" | "ACP 未就绪" | "该 ACP 未提供模型" | null;

/** ACP 无模型/未连接/未就绪时的兜底文案；有模型时为 null。 */
export function acpModelFallback(
  agent: ExternalAgentDescriptorDto | null | undefined,
  models: ReadonlyArray<ModelConfig>,
): AcpModelFallback {
  if (!agent) return "ACP 未连接";
  if (!agent.available) return "ACP 未就绪";
  if (models.length === 0) return "该 ACP 未提供模型";
  return null;
}

/**
 * 解析模型选择器实际列表与触发按钮文案。
 * acp 为 null → 非 ACP 路由，返回 MyBuddy 自带列表与原标题（不改变现有行为）。
 */
export function resolveComposerModels(input: {
  /** 当前生效的 ACP（瞬态或 pin）；null = 非 ACP 路由 */
  acp: ExternalAgentDescriptorDto | null;
  /** 该 ACP 是否已被选中（含 pin）——即使目录里查不到该条目也算 ACP 路由 */
  acpSelected: boolean;
  /** MyBuddy 自带可选模型（已按原有规则过滤） */
  ownModels: ModelConfig[];
  /** 非 ACP 路由时的当前模型 id */
  ownModelId: string;
  /** 非 ACP 路由时的「不可用」判定（Dots 专属） */
  ownModelUnavailable: boolean;
}): {
  models: ModelConfig[];
  modelId: string;
  label: string;
  title: string;
  fallback: AcpModelFallback;
} {
  const { acp, acpSelected, ownModels, ownModelId, ownModelUnavailable } = input;
  if (!acpSelected) {
    const active = ownModels.find((model) => model.id === ownModelId);
    const label = active?.name ?? (ownModelUnavailable ? "当前模型不可用" : "选择模型");
    const triggerLabel = active?.name ?? (ownModelUnavailable ? "不可用" : "未选择");
    return {
      models: ownModels,
      modelId: ownModelId,
      label,
      title: ownModelUnavailable ? `${ownModelId} 不可用，请选择其他模型` : label,
      fallback: null,
    };
  }
  const models = acp ? acpModelList(acp) : [];
  const modelId = acp ? acpCurrentModelId(acp) : "";
  const fallback = acpModelFallback(acp, models);
  const active = models.find((model) => model.id === modelId);
  const label = active?.name ?? fallback ?? "选择模型";
  return {
    models,
    modelId,
    label,
    title: label,
    fallback,
  };
}
