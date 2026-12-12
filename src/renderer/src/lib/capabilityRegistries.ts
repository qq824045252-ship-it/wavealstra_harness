/**
 * 工作空间 / Blueprint 创建流程使用的 capability 注册表构造。
 * 纯函数，供 BlueprintLibrary 与 CreateWorkspaceDialog 共用。
 */
import type { TemplateCapabilityRegistries } from "@shared/blueprint/capabilities";

export interface CapabilityRegistryInput {
  experts?: readonly { id: string; enabled?: boolean }[];
  skills?: readonly { id: string; enabled?: boolean }[];
  connectors?: readonly { id: string; installed?: boolean; enabled?: boolean }[];
  mcps?: readonly { id: string; installed?: boolean; disabled?: boolean }[];
}

/**
 * 构造 resolver 使用的注册表（TemplateCapabilityRegistries）。
 * - 未安装/显式停用的能力 → enabled/available/installed=false，resolver 会把它归入 missing + warning
 * - 传 undefined 的维度保持 undefined（resolver 保守视为全部具备）
 */
export function buildCapabilityRegistries(input: CapabilityRegistryInput): TemplateCapabilityRegistries {
  return {
    experts: input.experts?.map((item) => ({ id: item.id, enabled: item.enabled })),
    skills: input.skills?.map((item) => ({ id: item.id, enabled: item.enabled })),
    connectors: input.connectors?.map((item) => ({
      id: item.id,
      available: item.installed !== false,
      connected: item.enabled !== false && item.installed !== false,
    })),
    mcps: input.mcps?.map((item) => ({ id: item.id, installed: item.installed !== false && item.disabled !== true })),
  };
}
