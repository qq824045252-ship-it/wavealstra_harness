/**
 * 登录后模型选用：对齐 pi `completeProviderAuthentication`。
 * /login 成功后，从 getAvailable 结果里挑该 provider 的默认模型（或该 provider 的第一项）。
 */

/** 与 pi-coding-agent `defaultModelPerProvider` 保持同步 */
export const DEFAULT_MODEL_PER_PROVIDER: Record<string, string> = {
  "amazon-bedrock": "us.anthropic.claude-opus-5-5",
  "ant-ling": "Ling-3.1-flash",
  "anthropic": "claude-opus-5-5",
  "openai": "gpt-6.2-sol",
  "azure": "gpt-6.2-sol",
  "openai-codex": "gpt-6.2-sol",
  "radius": "balanced",
  "nvidia": "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "deepseek": "deepseek-v4-pro",
  "google": "gemini-4-argon",
  "google-vertex": "gemini-4-argon",
  "github-copilot": "gpt-6.1-sol",
  "openrouter": "moonshotai/kimi-k2.7-code",
  "vercel-ai-gateway": "zai/glm-5.3",
  "xai": "grok-4.7",
  "groq": "openai/gpt-oss-120b",
  "cerebras": "gpt-oss-120b",
  "zai": "glm-5.3",
  "zai-coding-cn": "glm-5.3",
  "mistral": "mistral-medium-latest",
  "minimax": "MiniMax-M3",
  "minimax-cn": "MiniMax-M3",
  "moonshotai": "kimi-k2.7-code",
  "moonshotai-cn": "kimi-k2.7-code",
  "huggingface": "moonshotai/Kimi-K2.7-Code",
  "fireworks": "accounts/fireworks/models/kimi-k3",
  "together": "moonshotai/Kimi-K3",
  "baseten": "zai-org/GLM-5.3",
  "opencode": "kimi-k3.1-pro",
  "opencode-go": "kimi-k3.1-pro",
  "kimi-coding": "kimi-for-coding",
  "meta": "muse-spark-1.3",
  "cloudflare-workers-ai": "@cf/zai-org/glm-5.3",
  "cloudflare-ai-gateway": "workers-ai/@cf/zai-org/glm-5.3",
  "qwen-token-plan": "qwen3.8-max",
  "qwen-token-plan-cn": "qwen3.8-max",
  "qwen-token-plan-individual": "qwen3.8-max",
  "qwen-token-plan-individual-cn": "qwen3.8-max",
  "xiaomi": "mimo-v2.6-pro",
  "xiaomi-token-plan-cn": "mimo-v2.6-pro",
  "xiaomi-token-plan-ams": "mimo-v2.6-pro",
  "xiaomi-token-plan-sgp": "mimo-v2.6-pro",
};

export interface LoginSelectableModel {
  id: string;
  vendor?: string;
}

/**
 * 从登录后的可用模型里选出该 provider 应激活的模型。
 * 优先 `provider/defaultId`，否则该 provider 的第一项；没有该 provider 的模型则 undefined。
 */
export function pickDefaultModelAfterLogin(
  providerId: string,
  models: readonly LoginSelectableModel[],
): string | undefined {
  const pid = providerId.trim();
  if (!pid) return undefined;
  const prefix = `${pid}/`;
  const fromProvider = models.filter((model) => {
    if (model.vendor === pid) return true;
    return model.id === pid || model.id.startsWith(prefix);
  });
  if (fromProvider.length === 0) return undefined;
  const defaultId = DEFAULT_MODEL_PER_PROVIDER[pid];
  if (defaultId) {
    const exact = fromProvider.find(
      (model) => model.id === `${pid}/${defaultId}` || model.id === defaultId,
    );
    if (exact) return exact.id;
  }
  return fromProvider[0]?.id;
}

export function isLoginCancelledMessage(message: string): boolean {
  return /login cancelled|登录已取消|用户取消/i.test(message);
}
