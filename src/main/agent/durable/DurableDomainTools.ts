import { DOTS_TASK_ID, isDotsAutomaticInput } from "../../../shared/dots";
import { DOTS_DESKTOP_PREVIEW, DOTS_RESIDENT_MANAGE, DOTS_RESIDENT_READ } from "../../../shared/dots-settings";
import { GadgetPreviewEntry, gadgetPreviewIdentities } from "./DurableGadgetPreviewIdentity";
import { durableExtensionDiagnostics } from "./DurableToolDiagnostics";
import { AsyncLocalStorage } from "node:async_hooks";
import { ModelRegistry, type ModelRuntime, type ExtensionAPI, type ExtensionContext, type ToolDefinition, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { defineEntry, LiveDoc, type ToolRegistration, type Cursor, type EntryRecord, type ConversationId, type ToolHooks, type GenerationHooks, type Harness } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { bindNativeSummaryRuntime } from "../../capabilities/web-access/summary-model-scope";
import { storeResult, type StoredSearchData } from "../../capabilities/web-access/storage";
import { currentDurableInvocation, durableExecutionContext, withDurableExecution } from "./DurableExecutionContext";
import { durableForegroundInputs, durableSourceInput } from "./DurableInputProvenance";
import { checkCurrentToolInput } from "./DurableToolInputScope";
import { withModelInvocationSettings } from "../ModelInvocationAdmission";
import { createAgentSettingsManager } from "../../agent-shell-settings";
import { getMyBuddyDir } from "../../paths";
import { gadgetReadOutputSchema } from "../../gadget/GadgetSourceRead";
import { browserStructuredOutputSchema } from "../../capabilities/BrowserToolContract";

type NativeApi = Parameters<ToolRegistration["execute"]>[1];
type NativeContext = Parameters<ToolRegistration["execute"]>[2];
interface CapabilityContext { cwd: string; models: ModelRuntime; taskId?: string }

/** 扩展的 context 钩子（改写每次请求的模型上下文），由 Durable 的 beforeRequest 钩子执行。 */
export type DurableContextHook = (messages: readonly Message[]) => Promise<{ messages: readonly Message[] } | undefined> | { messages: readonly Message[] } | undefined;

/** 运行时交给前景 `afterResponse` 钩子的本轮收尾状态。 */
export type ForegroundResponseControl = {
  /** 循环守卫已判定本轮到此收尾：钩子不得覆写模型答复，也不得让 `onYield` 重新续跑。 */
  readonly skipContinuation: boolean;
};

/**
 * 前景 `afterResponse`：与 `GenerationHooks["afterResponse"]` 相同，另加一个可选的第 4 参数。
 * 运行时在记账（空错误计数、预算账单）完成后才计算并传入它，因此钩子能看出本轮是否还会续跑。
 */
export type ForegroundAfterResponse = (
  message: Parameters<GenerationHooks["afterResponse"]>[0],
  api: Parameters<GenerationHooks["afterResponse"]>[1],
  context: Parameters<GenerationHooks["afterResponse"]>[2],
  control?: ForegroundResponseControl,
) => void | Promise<void>;

export interface DurableDomainTools {
  tools: ToolRegistration[];
  toolHooks?: Partial<ToolHooks>;
  foregroundHooks?: Pick<GenerationHooks, "onYield"> & { afterResponse: ForegroundAfterResponse } & Pick<ToolHooks, "beforeTool"> & {
    afterTool?: (...args: [...Parameters<ToolHooks["afterTool"]>, commit?: Harness["commit"]]) => void | Promise<void>;
  };
  /** 供 DurableBotRuntime 在 beforeRequest 里按序执行；不由 ToolTask 执行，也不影响打开历史。 */
  contextHooks: DurableContextHook[];
}

/**
 * Reuse domain operations, not AgentSession. This bridge cannot install policy/event hooks;
 * the only hook it understands is `context` (request-context rewrite), which it forwards to
 * Durable's beforeRequest. Unknown hooks are logged and ignored: a hook landing in a shared
 * extension factory must never make a Bot conversation unopenable.
 */
export async function durableDomainTools(factories: readonly InlineExtension[], capabilities?: CapabilityContext): Promise<DurableDomainTools> {
  const settings = capabilities && createAgentSettingsManager(capabilities.cwd, getMyBuddyDir());
  const tools: ToolRegistration[] = [];
  const contextHooks: DurableContextHook[] = [];
  const invocation = new AsyncLocalStorage<{ native: NativeApi; context: NativeContext; conversationId: ConversationId; writes: Promise<unknown>[]; progress?: Promise<void>; progressError?: unknown }>();
  const api = new Proxy({
    registerTool(tool: ToolDefinition) {
      tools.push({ name: tool.name, description: tool.description, parameters: tool.parameters,
        ...(tool.name === "browser_exec" ? { structuredOutputSchema: browserStructuredOutputSchema } : tool.name === "gadget_read" ? { structuredOutputSchema: gadgetReadOutputSchema } : {}),
        // Data writes must never be repeated after a crash with an unknown outcome.
        replay: capabilities?.taskId && (tool.name === "request_user_input" || tool.name === "multi_model_consult") ? "safe" : "unsafe",
        execute: async (args, native, context) => {
          const conversationId = await presentationConversation(native, context);
          const invoke = () => invocation.run({ native, context, conversationId, writes: [] }, async () => {
            const extensionContext = capabilities ? await capabilityContext(native, context, capabilities, conversationId) : undefined;
            try {
              const current = checkCurrentToolInput();
              if (current) await current;
              const result = await tool.execute(native.callId, args, context.abortSignal,
                update => {
                  for (const block of update.content ?? []) if (block.type === "text") native.output(block.text);
                  if (update.details !== undefined) {
                    const current = invocation.getStore()!;
                    const details = JSON.parse(JSON.stringify(update.details));
                    current.progress = (current.progress ?? Promise.resolve()).then(() => native.details(details, context))
                      .catch(error => { current.progressError ??= error; });
                  }
                },
                extensionContext as Parameters<typeof tool.execute>[4]);
              context.abortSignal?.throwIfAborted();
              const details = result.details === undefined ? undefined : JSON.parse(JSON.stringify(result.details));
              if (!result.isError && capabilities?.taskId) for (const receipt of gadgetPreviewIdentities(tool.name, details)) {
                invocation.getStore()!.writes.push(native.commit(tx => tx.appendEntry(GadgetPreviewEntry, conversationId, { data: receipt }), context));
              }
              return { output: result.content, isError: result.isError,
                ...(tool.name === "dots_action" && currentDurableInvocation()?.terminateForeground && { control: { terminate: true } }),
                diagnostics: durableExtensionDiagnostics(result), details,
                ...((tool.name === "browser_exec" || tool.name === "gadget_read") ? { structuredOutput: { ...details, ...(details?.details?.outcome ? { outcome: details.details.outcome } : {}), isError: Boolean(result.isError) } } : {}) };
            } finally {
              const current = invocation.getStore()!;
              await Promise.all([...current.writes, current.progress]);
              if (current.progressError) throw current.progressError;
            }
          });
          const execute = () => settings ? withModelInvocationSettings(settings, invoke) : invoke();
          if (!capabilities?.taskId) return execute();
          const execution = await durableExecutionContext(capabilities.taskId, native, context);
          const cwd = (await native.agent(context)).cwd;
          if (!cwd) throw new Error("工具执行缺少宿主绑定的工作目录");
          const live = await native.snapshot(LiveDoc, conversationId, context);
          const runId = `durable-run:${capabilities.taskId}:${conversationId}:${live?.run?.first ?? live?.run?.inputs[0] ?? native.taskId}`;
          const personalWrite = capabilities.taskId === DOTS_TASK_ID && ["memory_create", "memory_update", "memory_promote", "memory_forget", "answer_rule_save"].includes(tool.name);
          // Ordinary tasks write memory from the same conversation; the provenance is only
          // used as evidence and as the "user actually asked to forget" gate.
          const memoryWrite = tool.name === "memory_create" || tool.name === "memory_update" || tool.name === "memory_forget";
          const goalCompletion = tool.name === "conversation_goal_get" || tool.name === "conversation_goal_propose_complete";
          const dotsForegroundTool = capabilities.taskId === DOTS_TASK_ID && (tool.name === "dots_action" || tool.name === DOTS_DESKTOP_PREVIEW || tool.name === DOTS_RESIDENT_READ || tool.name === DOTS_RESIDENT_MANAGE);
          const source = (goalCompletion || personalWrite || memoryWrite || dotsForegroundTool || tool.name === "conversation_goal_create" || (tool.name === "automation_exec" && capabilities.taskId === DOTS_TASK_ID))
            ? await durableSourceInput(native, context, conversationId, live?.run?.inputs ?? [], goalCompletion) : undefined;
          if (personalWrite && (!source || isDotsAutomaticInput(source.id))) throw new Error("更改个人记忆或对话规则需要本轮用户输入");
          const includeAttachments = tool.name === "dots_action" && args !== null && typeof args === "object"
            && "action" in args && (args.action === "follow_up" || args.action === "task");
          const foregroundInputs = dotsForegroundTool
            ? await durableForegroundInputs(native, context, conversationId, live?.run?.inputs ?? [], live?.run?.first, includeAttachments) : undefined;
          return withDurableExecution({ execution, cwd, runId, native, context, foregroundInputs, sourceUserMessageId: source?.id, sourceDisplayText: source?.text, sourceCreatedAt: source?.createdAt, presentationConversationId: conversationId,
            sourceOrigin: source && capabilities.taskId === DOTS_TASK_ID ? { conversationId, entryId: source.entryId } : undefined,
            memorySource: tool.name.startsWith("memory_") && source?.createdAt !== undefined ? { text: source.text, createdAt: source.createdAt,
              messageId: `durable:${capabilities.taskId}:${conversationId}:${source.entryId}` } : undefined }, execute);
        },
      });
    },
  }, { get(target, key) {
    if (key === "registerTool") return target.registerTool;
    if (capabilities) {
      // TUI commands/widgets are not a second workflow in Bot. Tool results are rendered from Durable.
      if (key === "registerShortcut" || key === "registerCommand") return () => {};
      if (key === "on") return (event: string, handler: (...args: unknown[]) => unknown) => {
        // Session lifecycle hooks have no Durable equivalent and are pure no-ops.
        if (["session_start", "session_tree", "session_shutdown"].includes(event)) return;
        if (event === "context") {
          contextHooks.push(async messages => {
            const result = await handler({ messages });
            const rewritten = (result as { messages?: unknown } | undefined)?.messages;
            return Array.isArray(rewritten) ? { messages: rewritten as Message[] } : undefined;
          });
          return;
        }
        // 兼容性防线：共享扩展工厂新增的钩子不能把 Bot 会话变成「打不开」。
        console.warn(`[Durable] 扩展钩子 ${event} 在 Bot 执行后端没有对应实现，已忽略（会话与工具保持可用）`);
      };
      if (key === "appendEntry") return (kind: string, data: unknown) => {
        const current = invocation.getStore();
        if (!current) throw new Error("Durable metadata must belong to a tool invocation");
        current.writes.push(current.native.commit(tx => tx.appendEntry(defineEntry(`mybuddy.${kind}`), current.conversationId,
          { data: JSON.parse(JSON.stringify(data)) }), current.context));
      };
    }
    throw new Error(`Durable domain extensions cannot use AgentSession API: ${String(key)}`);
  } }) as unknown as ExtensionAPI;
  for (const factory of factories) await (typeof factory === "function" ? factory : factory.factory)(api);
  return { tools, contextHooks };
}

/** Code Mode's private tool conversations share presentation data through their native owner chain. */
async function presentationConversation(native: NativeApi, context: NativeContext): Promise<ConversationId> {
  return native.commit(async tx => {
    let id = native.conversationId;
    for (;;) {
      const conversation = await tx.conversation(id);
      if (!conversation?.owner) return id;
      id = conversation.owner.conversationId;
    }
  }, context);
}

async function capabilityContext(native: NativeApi, context: NativeContext, options: CapabilityContext, conversationId: ConversationId): Promise<ExtensionContext> {
  const agent = await native.agent(context);
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await native.commit(tx => tx.scanEntries({ conversationId }, 500, cursor), context);
    entries.push(...page.items); cursor = page.next;
  } while (cursor);
  const branch = entries.filter(entry => entry.kind.startsWith("mybuddy.")).map(entry => ({
    type: "custom", id: String(entry.id), customType: entry.kind.slice(8), data: entry.data,
  }));
  for (const entry of branch) if (entry.customType === "web-search-results") {
    const data = entry.data as unknown as StoredSearchData;
    if (data?.id) storeResult(data.id, data);
  }
  const cwd = agent.cwd ?? options.cwd;
  const reader = { getBranch: () => branch, getSessionId: () => String(conversationId), getCwd: () => cwd };
  bindNativeSummaryRuntime(reader, options.models);
  return { cwd, hasUI: false,
    model: agent.model ? options.models.getModel(agent.model.provider === "azure-openai-responses" ? "azure" : agent.model.provider, agent.model.modelId) : undefined,
    modelRegistry: new ModelRegistry(options.models), sessionManager: reader,
    isProjectTrusted: () => true,
    ui: { notify: (message: string) => native.output(message), setWidget: () => {} },
  } as unknown as ExtensionContext;
}
