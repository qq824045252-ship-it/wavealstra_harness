/**
 * ACP 模型选择器隔离：选中 ACP 后只列该 ACP 的模型，不显示 MyBuddy 自带模型；
 * 切回非 ACP 恢复自带列表；无模型 / 未连接都有兜底文案。
 */
import assert from "node:assert/strict";
import {
  acpModelFallback,
  acpModelList,
  acpModelOption,
  acpCurrentModelId,
  resolveComposerModels,
} from "../src/renderer/src/lib/acpModels";
import type { ExternalAgentDescriptorDto } from "../src/shared/external-agent";
import type { ModelConfig } from "../src/renderer/src/types";

function agent(overrides: Partial<ExternalAgentDescriptorDto> = {}): ExternalAgentDescriptorDto {
  return {
    id: "codex",
    name: "Codex",
    protocol: "acp",
    available: true,
    availability: "ready",
    commandLabel: "codex acp",
    enabled: true,
    ...overrides,
  };
}

const withModels = agent({
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gpt-5",
      options: [
        { value: "gpt-5", name: "GPT-5" },
        { value: "gpt-5-mini", name: "GPT-5 mini" },
        { value: "gpt-5", name: "GPT-5 重复" },
        { value: "  ", name: "空值应跳过" },
      ],
    },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "chat", options: [{ value: "chat", name: "Chat" }] },
  ],
});

const ownModels: ModelConfig[] = [
  { id: "mybuddy/deepseek", name: "DeepSeek V4", vendor: "DeepSeek", supportsImages: false, supportsReasoning: true },
  { id: "mybuddy/qwen", name: "Qwen3", vendor: "Alibaba", supportsImages: false, supportsReasoning: false },
];

let passed = 0;
const ok = (cond: unknown, label: string): void => {
  assert.ok(cond, label);
  passed += 1;
};

// 1) 只取 model 类选项，去重且跳过空值
const option = acpModelOption(withModels);
ok(option?.id === "model", "选中 category=model 的选项，而不是 mode 选项");
const models = acpModelList(withModels);
ok(models.length === 2, `重复/空值被过滤，模型数 2 实际 ${models.length}`);
ok(models[0].id === "gpt-5" && models[0].name === "GPT-5", "模型 id/name 来自 options 的 value/name");

// 2) 无 configOptions / 无 model 选项 → 空列表
ok(acpModelList(agent()).length === 0, "没有 configOptions 时不给模型");
ok(acpModelOption(agent({ configOptions: [{ id: "mode", name: "Mode", type: "select", currentValue: "x", options: [{ value: "x", name: "X" }] }] })) === null,
  "只有非 model 选项时不算有模型");
ok(acpModelList(agent({ configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "", options: [] }] })).length === 0,
  "options 为空时不给模型");

// 3) 当前模型：用户保存的选择优先，否则用 currentValue
ok(acpCurrentModelId(withModels) === "gpt-5", "无保存选择时回落到 currentValue");
const saved = agent({ ...withModels, configSelections: { model: "gpt-5-mini" } });
ok(acpCurrentModelId(saved) === "gpt-5-mini", "用户保存的选择优先于 currentValue");

// 4) 选中 ACP：模型列表只来自 ACP，绝不混入自带模型
const acpChoice = resolveComposerModels({
  acp: withModels,
  acpSelected: true,
  ownModels,
  ownModelId: "mybuddy/deepseek",
  ownModelUnavailable: false,
});
ok(acpChoice.models.length === 2, "ACP 路由只列 ACP 的两个模型");
ok(acpChoice.models.every((model) => model.id.startsWith("gpt-")), "不出现 mybuddy 自带模型 id");
ok(!acpChoice.models.some((model) => model.id === "mybuddy/deepseek"), "自带模型被排除");
ok(acpChoice.modelId === "gpt-5", "当前模型 id 来自 ACP");
ok(acpChoice.label === "GPT-5", "触发按钮文案显示 ACP 模型名");
ok(acpChoice.fallback === null, "有模型时无兜底文案");

// 5) 切回非 ACP：恢复自带列表
const ownChoice = resolveComposerModels({
  acp: null,
  acpSelected: false,
  ownModels,
  ownModelId: "mybuddy/qwen",
  ownModelUnavailable: false,
});
ok(ownChoice.models === ownModels, "非 ACP 路由原样返回自带模型列表");
ok(ownChoice.label === "Qwen3", "非 ACP 文案保持自带模型名");

// 6) 兜底：未连接 / 未就绪 / 无模型
const disconnected = resolveComposerModels({
  acp: null,
  acpSelected: true,
  ownModels,
  ownModelId: "mybuddy/deepseek",
  ownModelUnavailable: false,
});
ok(disconnected.models.length === 0, "ACP 未连接时不显示任何模型（含自带模型）");
ok(disconnected.label === "ACP 未连接", `未连接兜底文案：${disconnected.label}`);
ok(disconnected.fallback === "ACP 未连接", "fallback 与文案一致");

const notReady = resolveComposerModels({
  acp: agent({ available: false, availability: "missing" }),
  acpSelected: true,
  ownModels,
  ownModelId: "mybuddy/deepseek",
  ownModelUnavailable: false,
});
ok(notReady.label === "ACP 未就绪", `未就绪兜底文案：${notReady.label}`);

const noModels = resolveComposerModels({
  acp: agent(),
  acpSelected: true,
  ownModels,
  ownModelId: "mybuddy/deepseek",
  ownModelUnavailable: false,
});
ok(noModels.models.length === 0, "ACP 未声明模型时列表为空");
ok(noModels.label === "该 ACP 未提供模型", `无模型兜底文案：${noModels.label}`);

// 7) 兜底函数直测
ok(acpModelFallback(null, []) === "ACP 未连接", "null agent → 未连接");
ok(acpModelFallback(agent({ available: false }), []) === "ACP 未就绪", "不可用 → 未就绪");
ok(acpModelFallback(agent(), []) === "该 ACP 未提供模型", "可用但无模型 → 未提供模型");
ok(acpModelFallback(agent(), models) === null, "有模型 → 无兜底");

// 8) 非 ACP 时自带「不可用」判定仍保留
const ownMissing = resolveComposerModels({
  acp: null,
  acpSelected: false,
  ownModels,
  ownModelId: "missing/id",
  ownModelUnavailable: true,
});
ok(ownMissing.label === "当前模型不可用", "非 ACP 的不可用文案不回归");
ok(ownMissing.title === "missing/id 不可用，请选择其他模型", "非 ACP 的不可用 title 不回归");

console.log(`PASS acp model isolation: ${passed} checks`);
