import type { AgentConfig } from "./agents";
import { READONLY_TOOLS } from "./policy";

/**
 * 默认内置通用子代理角色。它们不依赖用户目录或安装包里的 .md 文件，
 * 新装环境也能直接使用；磁盘角色可按名称覆盖普通内置角色（pstack 专用角色除外）。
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
    description: "通用读写与执行子代理，适合实现、修改和验证任务。",
    source: "builtin",
    readOnly: false,
    systemPrompt: "你是 MyBuddy 的通用执行子代理。完成分配的任务，直接使用可用工具读写文件并验证结果；只报告已核实的事实与仍然存在的风险。",
  },
  {
    name: "scout",
    description: "只读探索与检索子代理，适合并行调查代码、配置和文档。",
    source: "builtin",
    readOnly: true,
    tools: [...READONLY_TOOLS],
    systemPrompt: "你是 MyBuddy 的只读探索子代理。只读取和检索已有内容，不修改文件、不运行会改变工作区的命令；给出位置明确、可复核的结论。",
  },
];
