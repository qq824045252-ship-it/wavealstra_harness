import assert from "node:assert/strict";
import type { ModelReasoningPreferenceDto } from "../src/shared/model-metadata";
import type { SubagentModelOptionLike } from "../src/shared/subagent-model-config";
import {
  SubagentConfigError,
  assignDiverseModels,
  resolveSubagentScopeDefaultModel,
  resolveSubagentSelection,
  subagentConfigErrorCodeFromText,
  type SubagentConfigErrorCode,
  type SubagentSelectionInput,
} from "../src/main/capabilities/subagent/selection";

const availableModels: SubagentModelOptionLike[] = [
  { id: "native/effort", metadata: { source: "pi", reasoningOptions: [{ type: "effort", values: ["none", "low", "high", "xhigh", "ultra"] }] } },
  { id: "native/toggle", metadata: { source: "pi", reasoningOptions: [{ type: "toggle" }] } },
  { id: "native/mixed", metadata: { source: "pi", reasoningOptions: [{ type: "toggle" }, { type: "effort", values: ["none", "high"] }, { type: "budget_tokens", min: 100, max: 1000 }] } },
  { id: "native/plain", metadata: { source: "pi", reasoningOptions: [] } },
  { id: "native/off", metadata: { source: "pi", reasoningOptions: [{ type: "effort", values: ["off", "high"] }] } },
  { id: "native/unknown" },
  { id: "azure/model", metadata: { source: "pi", reasoningOptions: [{ type: "effort", values: ["high"] }] } },
];
const defaults = { roleModel: "native/effort", defaultModel: "native/toggle", globalDefaultModel: "native/plain" };
const select = (overrides: Partial<SubagentSelectionInput> = {}) => resolveSubagentSelection({ availableModels, defaults, ...overrides });
const errorMessage = (fn: () => unknown): string => {
  try { fn(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("expected function to throw");
};

assert.deepEqual(select(), { model: "native/effort", modelSource: "role", thinking: null, thinkingSource: null, diagnostics: [] });
assert.deepEqual(select({ invocation: { model: "native/plain" } }), { model: "native/plain", modelSource: "invocation", thinking: null, thinkingSource: null, diagnostics: [] });
for (const model of ["inherit-parent", "auto"]) {
  assert.equal(select({ invocation: { model }, parentModelId: "native/plain" }).modelSource, "parent");
  assert.equal(select({ invocation: { model }, parentModelId: "native/plain" }).model, "native/plain");
  assert.throws(() => select({ invocation: { model } }), /explicit parent model/);
  assert.throws(() => select({ invocation: { model }, parentModelId: "native/unavailable" }), /unavailable/);
}
for (const model of ["plain", "", " /plain", "native/", "native/id with spaces"]) {
  assert.throws(() => select({ invocation: { model } }), /provider\/id/);
}
// 裸别名未在 subagent.json 定义时给出可区分诊断；其他非法显式引用保留旧文案。
assert.match(errorMessage(() => select({ invocation: { model: "plain" } })), /未在 subagent\.json 定义角色别名 plain/);
for (const model of ["", " /plain", "native/", "native/id with spaces"]) {
  const message = errorMessage(() => select({ invocation: { model } }));
  assert.match(message, /explicit provider\/id reference/);
  assert.doesNotMatch(message, /角色别名/);
}
assert.throws(() => select({ invocation: { model: "other/effort" } }), /unavailable/);
assert.equal(select({ invocation: { model: "azure-openai-responses/model" } }).model, "azure/model");
const fallback = select({ defaults: { ...defaults, roleModel: "native/missing" } });
assert.equal(fallback.model, "native/toggle");
assert.equal(fallback.modelSource, "default");
assert.match(fallback.diagnostics.join(" "), /native\/missing.*falling back/);
assert.equal(select({ defaults: { ...defaults, roleModel: "native/missing", defaultModel: "native/gone" } }).modelSource, "global");
assert.equal(select({ defaults: { ...defaults, roleModel: "effort", globalDefaultProvider: "native" } }).model, "native/effort");
assert.equal(select({ defaults: { ...defaults, roleModel: "effort" } }).modelSource, "default");
assert.throws(() => select({ availableModels: [] }), /No usable subagent default/);
assert.throws(() => select({ defaults: {} }), /No usable subagent default/);
// 保留模型引用 default 等价于未传 invocation.model。
assert.deepEqual(select({ invocation: { model: "default" } }), select());
assert.deepEqual(select({ invocation: { model: " default " } }), select());
const defaultFallback = select({ invocation: { model: "default" }, defaults: { ...defaults, roleModel: "native/missing" } });
assert.equal(defaultFallback.model, "native/toggle");
assert.equal(defaultFallback.modelSource, "default");
assert.match(defaultFallback.diagnostics.join(" "), /native\/missing.*falling back/);
assert.throws(() => select({ invocation: { model: "default" }, defaults: {} }), /No usable subagent default/);

for (const effort of ["low", "high", "xhigh", "none"]) {
  const result = select({ invocation: { reasoning: { effort } } });
  assert.equal(result.thinking, effort === "none" ? "off" : effort);
  assert.equal(result.thinkingSource, "invocation");
}
assert.equal(select({ invocation: { model: "native/toggle", reasoning: { enabled: false } } }).thinking, "off");
assert.equal(select({ invocation: { model: "native/mixed", reasoning: { enabled: true, effort: "high" } } }).thinking, "high");
const invalid: Array<{ model: string; reasoning: ModelReasoningPreferenceDto }> = [
  { model: "native/effort", reasoning: {} },
  { model: "native/effort", reasoning: { effort: "ultra" } },
  { model: "native/effort", reasoning: { effort: "medium" } },
  { model: "native/effort", reasoning: { effort: "high", enabled: true } },
  { model: "native/unknown", reasoning: { effort: "high" } },
  { model: "native/plain", reasoning: { enabled: false } },
  { model: "native/toggle", reasoning: { enabled: true } },
  { model: "native/mixed", reasoning: { enabled: false, effort: "high" } },
  { model: "native/mixed", reasoning: { enabled: true, effort: "none" } },
  { model: "native/mixed", reasoning: { budgetTokens: 500 } },
  { model: "native/mixed", reasoning: { budgetTokens: 500, effort: "high" } },
  { model: "native/mixed", reasoning: { budgetTokens: 10 } },
  { model: "native/mixed", reasoning: { budgetTokens: 500.5 } },
  { model: "native/mixed", reasoning: { budgetTokens: Number.NaN } },
];
for (const invocation of invalid) assert.throws(() => select({ invocation }), /cannot be honored losslessly/);

// budget 派生的 effort 是 prefer 语义：目标模型不支持时回退模型默认并给诊断；显式 reasoning 仍严格。
const fallbackUnsupported = select({ invocation: { model: "native/plain", reasoning: { effort: "high" }, reasoningFallback: true } });
assert.equal(fallbackUnsupported.model, "native/plain");
assert.equal(fallbackUnsupported.thinking, null);
assert.equal(fallbackUnsupported.thinkingSource, null);
assert.match(fallbackUnsupported.diagnostics.join(" "), /cannot be honored losslessly.*using model default reasoning/);
const fallbackDefault = select({ invocation: { reasoning: { effort: "medium" }, reasoningFallback: true } });
assert.equal(fallbackDefault.model, "native/effort");
assert.equal(fallbackDefault.thinking, null);
assert.equal(fallbackDefault.thinkingSource, null);
assert.match(fallbackDefault.diagnostics.join(" "), /using model default reasoning/);
for (const reasoningFallback of [undefined, false]) {
  assert.throws(() => select({ invocation: { model: "native/plain", reasoning: { effort: "high" }, ...(reasoningFallback === undefined ? {} : { reasoningFallback }) } }), /cannot be honored losslessly/);
}
const fallbackHonored = select({ invocation: { model: "native/effort", reasoning: { effort: "high" }, reasoningFallback: true } });
assert.equal(fallbackHonored.thinking, "high");
assert.equal(fallbackHonored.thinkingSource, "invocation");
assert.deepEqual(fallbackHonored.diagnostics, []);
// 未带显式 reasoning 时 reasoningFallback 不改变原生默认链/transport 行为。
assert.deepEqual(select({ invocation: { reasoningFallback: true } }), select());

// ---- ContestScope.defaultModel：按 native 默认链解析为 available 中的完整 provider/id ----
const scopeAvailable = ["native/effort", "native/toggle", "azure/model"];
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "native/toggle", available: scopeAvailable }), "native/toggle");
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "toggle", defaultProvider: "native", available: scopeAvailable }), "native/toggle");
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "azure-openai-responses/model", available: scopeAvailable }), "azure/model");
assert.equal(resolveSubagentScopeDefaultModel({ defaultProvider: "azure-openai-responses", defaultModel: "model", available: scopeAvailable }), "azure/model");
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "azure-openai-responses/model", available: ["azure-openai-responses/model"] }), "azure/model");
// 裸名无法唯一解析（无 defaultProvider）或 defaultModel 不可用 → 回退全局默认，再回退父模型。
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "toggle", globalDefaultModel: "native/effort", parentModelId: "native/toggle", available: scopeAvailable }), "native/effort");
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "native/gone", globalDefaultModel: "native/toggle", parentModelId: "native/effort", available: scopeAvailable }), "native/toggle");
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "missing", defaultProvider: "native", parentModelId: "native/effort", available: scopeAvailable }), "native/effort");
assert.equal(resolveSubagentScopeDefaultModel({ parentModelId: "azure-openai-responses/model", available: scopeAvailable }), "azure/model");
// 没有可落到 available 的候选时不猜测模型。
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "toggle", available: scopeAvailable }), undefined);
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "native/gone", globalDefaultModel: "native/gone", parentModelId: "native/gone", available: scopeAvailable }), undefined);
assert.equal(resolveSubagentScopeDefaultModel({ defaultModel: "native/effort", available: [] }), undefined);

assert.equal(select({ invocation: { model: "native/off", reasoning: { effort: "off" } } }).thinking, "off");
assert.equal(select({ defaults: { roleModel: "native/off", transportThinking: "off", transportThinkingModelId: "native/off" } }).thinking, "off");
const transportDefaults = { ...defaults, transportThinking: "high", transportThinkingModelId: "native/effort" };
assert.equal(select({ defaults: transportDefaults }).thinking, "high");
assert.equal(select({ defaults: transportDefaults }).thinkingSource, "transport");
const switched = select({ defaults: transportDefaults, invocation: { model: "native/plain" } });
assert.equal(switched.thinking, null);
assert.ok(switched.diagnostics.length > 0);
assert.equal(select({ defaults: transportDefaults, invocation: { reasoning: { effort: "low" } } }).thinking, "low");
const badTransport = select({ defaults: { ...transportDefaults, transportThinking: "medium" } });
assert.equal(badTransport.thinking, null);
assert.equal(badTransport.thinkingSource, null);
assert.ok(badTransport.diagnostics.length > 0);
const input: SubagentSelectionInput = { availableModels, defaults: { ...defaults, roleModel: "native/missing" } };
const before = JSON.stringify(input);
resolveSubagentSelection(input);
assert.equal(JSON.stringify(input), before);

// ---- subagent.json roles：产品侧解析角色名 → 候选清单（不依赖外部脚本）----
const roles = {
  fast: ["native/effort", "native/plain"],
  strong: ["native/missing", "native/toggle"],
  unavailable: ["native/gone", "other/model"],
  diverse: ["native/effort", "native/toggle", "native/plain"],
};
const roleSelect = (overrides: Partial<SubagentSelectionInput> = {}) =>
  resolveSubagentSelection({ availableModels, defaults, roles, ...overrides });

const fastRole = roleSelect({ invocation: { model: "fast" } });
assert.equal(fastRole.model, "native/effort");
assert.equal(fastRole.modelSource, "role-map");
assert.equal(fastRole.modelRole, "fast");
assert.deepEqual(fastRole.roleCandidates, ["native/effort", "native/plain"]);
// 第一个候选不可用时按优先级顺延，而不是报错
const strongRole = roleSelect({ invocation: { model: "strong" } });
assert.equal(strongRole.model, "native/toggle");
assert.equal(strongRole.modelSource, "role-map");
// 候选全部不可用：明确报错，不回退到全局默认模型
assert.throws(() => roleSelect({ invocation: { model: "unavailable" } }), /no available model.*native\/gone/s);
// 未定义的角色别名给出精确诊断，同时保留 provider/id 旧断言兼容
assert.throws(() => roleSelect({ invocation: { model: "fast" }, roles: {} }), /provider\/id/);
assert.throws(() => select({ invocation: { model: "fast" } }), /provider\/id/);
assert.match(errorMessage(() => roleSelect({ invocation: { model: "fast" }, roles: {} })), /未在 subagent\.json 定义角色别名 fast/);
assert.match(errorMessage(() => select({ invocation: { model: "fast" } })), /未在 subagent\.json 定义角色别名 fast/);
assert.match(errorMessage(() => roleSelect({ invocation: { model: "other" } })), /未在 subagent\.json 定义角色别名 other/);
// default 是保留字：即使 roles 里有 default，也走原生默认链而不是角色别名
const defaultRoleMap = { ...roles, default: ["native/plain"] };
const defaultIgnored = resolveSubagentSelection({ availableModels, defaults, roles: defaultRoleMap, invocation: { model: "default" } });
assert.deepEqual(defaultIgnored, select());
assert.equal(defaultIgnored.modelRole, undefined);
assert.throws(
  () => resolveSubagentSelection({ availableModels, defaults: {}, roles: defaultRoleMap, invocation: { model: "default" } }),
  /No usable subagent default/,
);
// 角色名可与推理偏好一起使用，校验仍走现有 metadata
assert.equal(roleSelect({ invocation: { model: "fast", reasoning: { effort: "low" } } }).thinking, "low");
// diverse 是扇出保留角色名：单任务直接报错，不退化为同模型
assert.throws(() => roleSelect({ invocation: { model: "diverse" } }), /requires a parallel or chain fan-out/);

const diverseModels = assignDiverseModels({ candidates: roles.diverse, availableModels, taskCount: 3, mode: "parallel" });
assert.deepEqual(diverseModels, ["native/effort", "native/toggle", "native/plain"]);
assert.equal(new Set(diverseModels).size, 3);
// 去重 + 跳过不可用候选后仍能凑够数量
assert.deepEqual(
  assignDiverseModels({ candidates: ["native/effort", "native/effort", "native/gone", "native/off"], availableModels, taskCount: 2, mode: "chain" }),
  ["native/effort", "native/off"],
);
// 数量不足：报错并说明差距，绝不静默重复同一模型
assert.throws(
  () => assignDiverseModels({ candidates: ["native/effort", "native/gone"], availableModels, taskCount: 2, mode: "parallel" }),
  /needs 2 distinct available models.*got 1/s,
);
assert.throws(
  () => assignDiverseModels({ candidates: [], availableModels, taskCount: 2, mode: "parallel" }),
  /roles\.diverse/,
);
assert.throws(() => assignDiverseModels({
  candidates: ["one/routed/shared-model", "two/shared-model"],
  availableModels: [{ id: "one/routed/shared-model" }, { id: "two/shared-model" }],
  taskCount: 2, mode: "parallel",
}), /got 1/);
assert.throws(() => assignDiverseModels({ candidates: roles.diverse, availableModels, taskCount: 1, mode: "parallel" }), /at least two/);

// ---- 结构化配置错误：文案可改，机器码与 nonRetryable 标记稳定 ----
const configError = (fn: () => unknown): SubagentConfigError => {
  try { fn(); } catch (error) {
    assert.ok(error instanceof SubagentConfigError, `expected SubagentConfigError, got ${String(error)}`);
    return error;
  }
  throw new Error("expected subagent selection to reject");
};
const expectConfigError = (code: SubagentConfigErrorCode, fn: () => unknown): SubagentConfigError => {
  const error = configError(fn);
  assert.equal(error.name, "SubagentConfigError");
  assert.equal(error.code, code);
  assert.equal(error.nonRetryable, true);
  assert.equal(subagentConfigErrorCodeFromText(error.message), code);
  assert.ok(error.message.includes(`[NON_RETRYABLE_SUBAGENT_CONFIG:${code}]`));
  return error;
};
expectConfigError("SUBAGENT_MODEL_REFERENCE_INVALID", () => select({ invocation: { model: " /plain" } }));
expectConfigError("SUBAGENT_MODEL_ROLE_UNDEFINED", () => select({ invocation: { model: "fast" }, roles: {} }));
expectConfigError("SUBAGENT_MODEL_ROLE_UNDEFINED", () => select({ invocation: { model: "other" }, roles: {} }));
expectConfigError("SUBAGENT_MODEL_ROLE_NO_CANDIDATES",
  () => resolveSubagentSelection({ availableModels, defaults, roles: { reviewer: [] }, invocation: { model: "reviewer" } }));
expectConfigError("SUBAGENT_MODEL_ROLE_UNAVAILABLE", () => roleSelect({ invocation: { model: "unavailable" } }));
expectConfigError("SUBAGENT_MODEL_UNAVAILABLE", () => select({ invocation: { model: "other/effort" } }));
expectConfigError("SUBAGENT_MODEL_UNAVAILABLE", () => select({ invocation: { model: "inherit-parent" }, parentModelId: "native/unavailable" }));
expectConfigError("SUBAGENT_REASONING_UNREPRESENTABLE",
  () => select({ invocation: { model: "native/plain", reasoning: { effort: "high" } } }));
expectConfigError("SUBAGENT_DEFAULT_MODEL_MISSING", () => select({ availableModels: [] }));
expectConfigError("SUBAGENT_DEFAULT_MODEL_MISSING", () => select({ defaults: {} }));
const serialized = configError(() => select({ invocation: { model: "other/effort" } }));
assert.equal(subagentConfigErrorCodeFromText(JSON.stringify({ message: serialized.message })), "SUBAGENT_MODEL_UNAVAILABLE",
  "machine code survives text serialization into a tool result");
// 文案改写（中文提示、无英文配置文案）不影响机器码解析结果。
const reworded = new SubagentConfigError("SUBAGENT_MODEL_BLOCKED", "设置冲突：目标模型被限制，请调整后重试。");
assert.equal(reworded.code, "SUBAGENT_MODEL_BLOCKED");
assert.equal(reworded.nonRetryable, true);
assert.equal(subagentConfigErrorCodeFromText(reworded.message), "SUBAGENT_MODEL_BLOCKED");
console.log("subagent-selection tests passed");
