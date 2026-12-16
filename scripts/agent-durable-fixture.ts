import assert from "node:assert/strict";
import { join } from "node:path";
import { getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { AppDatabase } from "../src/main/db/AppDatabase";
import type { AgentPromptRequest } from "../src/shared/agent-ipc";

type FixtureResponse = AssistantMessage["content"] | { content: AssistantMessage["content"]; errorMessage: string };

/** Only the provider boundary is deterministic; admission, native storage, tools and product projections are real. */
export async function createAgentDurableFixture(root: string, db: AppDatabase,
  respond: (request: TranscriptContext, signal?: AbortSignal) => FixtureResponse | Promise<FixtureResponse> = () => [{ type: "text", text: "[]" }],
  options: {deferRecovery?: boolean; modelVariants?: string[]} = {}) {
  const { ModelRuntime, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { AgentService } = await import("../src/main/agent/AgentService");
  const { TaskExecutionWorkspace } = await import("../src/main/task/TaskExecutionWorkspace");
  const requests: Array<{ instructions: string; tools: string[]; input: TranscriptContext; modelId: string }> = [];
  const modelIds = ["model", ...options.modelVariants ?? []];
  const models = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null,
    modelsStorePath: join(root, "models-cache.json"), allowModelNetwork: false, refreshOnCreate: false });
  models.registerProvider("fixture", { api: "openai-completions", apiKey: "isolated-fixture", baseUrl: "http://127.0.0.1:1",
    models: modelIds.map(id => ({ id, name: id === "model" ? "Fixture" : id,
      reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
    streamSimple: (model, input, options) => {
      const stream = createAssistantMessageEventStream();
      const tools = getCurrentTools(input.messages).map(tool => tool.name);
      if (tools.length) requests.push({ instructions: getCurrentSystemPrompt(input.messages), tools, input, modelId: `${model.provider}/${model.id}` });
      queueMicrotask(async () => {
        const response = await respond(input, options?.signal);
        const content = Array.isArray(response) ? response : response.content;
        const errorMessage = Array.isArray(response) ? undefined : response.errorMessage;
        const stopReason = errorMessage !== undefined ? "error" : content.some(part => part.type === "toolCall") ? "toolUse" : "stop";
        const message: AssistantMessage = { role: "assistant", content, stopReason, provider: model.provider, model: model.id, api: model.api,
          timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        if (stopReason === "error") {
          stream.push({ type: "error", reason: "error", error: { ...message, errorMessage } });
        } else {
          stream.push({ type: "done", reason: stopReason, message });
        }
        stream.end();
      });
      return stream;
    },
  });
  await models.refresh({ allowNetwork: false });
  const settings = SettingsManager.create(root, join(root, ".mybuddy"));
  settings.setDefaultModelAndProvider("fixture", "model"); settings.setEnabledModels(modelIds.map(id => `fixture/${id}`));
  await settings.flush();
  const settingsError = settings.drainErrors()[0];
  if (settingsError) throw settingsError.error;
  const agent = new AgentService(db, new TaskExecutionWorkspace(join(root, "task-workspaces")), { models });
  await agent.init();
  await agent.updateAppSettings({ defaultModelId: "fixture/model" });
  if (!options.deferRecovery) await agent.resumePersistedTasks();
  return {
    agent, models, requests,
    prompt: async (input: AgentPromptRequest) => {
      const accepted = await agent.prompt({ ...input, modelId: "fixture/model" });
      assert(accepted.receipt, "native admission returns a receipt");
      const settled = await agent.waitForSubmission(accepted.receipt);
      assert.equal(settled.receipt?.status, "done");
      await agent.loadTaskHistory(input.taskId);
      return settled;
    },
    skills: () => [...(requests.at(-1)?.instructions.split("## Skills\n").at(-1) ?? "").matchAll(/^- ([^:]+): .*\((.+)\)$/gm)]
      .map(match => ({ name: match[1]!, filePath: match[2]! })),
    close: async () => { await agent.closeDurableBots(); agent.dispose(); },
  };
}

