import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ConversationInteractionService } from "./ConversationInteractionService";
import type { ConversationExecutionContext } from "./ConversationExecutionContext";
import { projectLegacyExecutionControlHistory } from "./LegacyExecutionControlHistory";
import type { ConversationInteractionAnswer, ConversationInteractionRequest } from "../../shared/conversation-interaction";

export interface ConversationRuntimeBridge {
  resolveContext: () => ConversationExecutionContext | undefined;
  interaction: ConversationInteractionService;
  requestInteraction?: (context: ConversationExecutionContext, request: ConversationInteractionRequest,
    signal: AbortSignal, toolCallId: string) => Promise<ConversationInteractionAnswer>;
}

function result(text: string, details?: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], details: details ?? {} };
}
function failure(tool: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text" as const, text: `[${tool}] ${message}` }], isError: true as const, details: { error: message } };
}
function requireContext(bridge: ConversationRuntimeBridge): ConversationExecutionContext {
  const context = bridge.resolveContext();
  if (!context) throw new Error("当前没有可绑定的对话执行上下文");
  return context;
}

async function requestInteraction(bridge: ConversationRuntimeBridge, context: ConversationExecutionContext,
  request: ConversationInteractionRequest, signal: AbortSignal, toolCallId: string): Promise<ConversationInteractionAnswer> {
  if (bridge.requestInteraction) return bridge.requestInteraction(context, request, signal, toolCallId);
  const onAbort = () => bridge.interaction.cancelExecution(context.executionId, "当前执行已中止");
  signal?.addEventListener("abort", onAbort, { once: true });
  try { return await bridge.interaction.request(context, request); }
  finally { signal?.removeEventListener("abort", onAbort); }
}

export function createConversationRuntimeExtension(bridge: ConversationRuntimeBridge): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("context", (event) => {
      const messages = projectLegacyExecutionControlHistory(event.messages);
      return messages === event.messages ? undefined : { messages };
    });
    pi.registerTool({
      name: "request_user_input",
      label: "等待用户回答",
      description: "当继续执行确实需要用户确认、选择或文本输入时，必须真实调用本工具以显示专用内联 UI，并暂停直到用户回答；禁止在正文中输出 <request_user_input> 或 JSON 来模拟工具调用。",
      promptSnippet: "request_user_input(title, kind, ...) — 必须真实调用工具并等待用户回答；严禁输出 <request_user_input> 文本/JSON",
      parameters: Type.Object({
        title: Type.String({ minLength: 1, maxLength: 240 }),
        description: Type.Optional(Type.String({ maxLength: 1200 })),
        kind: Type.Union([
          Type.Literal("confirm"), Type.Literal("single_select"), Type.Literal("multi_select"),
          Type.Literal("short_text"), Type.Literal("long_text"),
        ]),
        options: Type.Optional(Type.Array(Type.Object({
          id: Type.String({ minLength: 1, maxLength: 100 }),
          label: Type.String({ minLength: 1, maxLength: 160 }),
          description: Type.Optional(Type.String({ maxLength: 500 })),
          recommended: Type.Optional(Type.Boolean()),
          disabled: Type.Optional(Type.Boolean()),
        }, { additionalProperties: false }), { maxItems: 20 })),
        minSelections: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
        maxSelections: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
        allowCustom: Type.Optional(Type.Boolean()),
        customPlaceholder: Type.Optional(Type.String({ maxLength: 160 })),
      }, { additionalProperties: false }),
      execute: async (id, params: ConversationInteractionRequest, signal: AbortSignal) => {
        try {
          const context = requireContext(bridge);
          if (signal?.aborted) throw new Error("当前执行已中止");
          const answer = await requestInteraction(bridge, context, params, signal, id);
          return result(`用户已回答：${JSON.stringify(answer)}`, { answer });
        } catch (error) {
          return failure("request_user_input", error);
        }
      },
    });
  };
}
