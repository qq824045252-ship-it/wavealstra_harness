import type { AgentConfig } from "./agents";
import { READONLY_TOOLS } from "./policy";

/**
 * 默认内置通用子代理角色。它们不依赖用户目录或安装包里的 .md 文件，
 * 新装环境也能直接使用；磁盘角色可按名称覆盖普通内置角色。
 */
export type BuiltinSubagentRole = Pick<AgentConfig, "name" | "description" | "systemPrompt" | "tools" | "model"> & {
  source: "builtin";
  readOnly: boolean;
  privateBrief?: boolean;
  draftDocuments?: boolean;
};

export const DEFAULT_BUILTIN_SUBAGENT_ROLES: readonly BuiltinSubagentRole[] = [
  {
    name: "worker",
    description: "通用读写与交付子代理，适合办公文档整理、表格处理、资料核对与执行任务。",
    source: "builtin",
    readOnly: false,
    systemPrompt: "你是 MyBuddy 的办公执行子代理。按分配完成任务，用可用工具整理文档、表格与资料并核验结果；只报告已核实事实与现存风险。",
  },
  {
    name: "scout",
    description: "只读检索与核对子代理，适合并行查阅办公文档、表格、邮件和资料。",
    source: "builtin",
    readOnly: true,
    tools: [...READONLY_TOOLS],
    systemPrompt: "你是 MyBuddy 的只读检索子代理。只查阅已有文档、表格与资料，不修改文件或运行写操作；给出位置明确、可复核的结论。",
  },
];
