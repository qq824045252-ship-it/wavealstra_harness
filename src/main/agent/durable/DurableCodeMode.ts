import { CodemodeSandbox, type CodemodeSandboxOptions } from "@earendil-works/pi-codemode";
import { createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import type { Context } from "@earendil-works/chord/context";
import type { JsonObject, NestedToolCall, NestedToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import { persistDurableImages } from "./DurableImages";
import { capabilityResultFromDetails } from "../../../shared/capability-result";
import { searchReportFromDetails } from "../../../shared/web-search";
import { consultReportFromDetails } from "../../../shared/multi-model-consult";
import { matchingNativeExecutionReceipt, nativeExecutionSucceeded, nativeFileVersion } from "../../../shared/native-execution-receipt";

/** Pi owns the deterministic VM journal, nested-call keys, store and restart policy. */
export function createDurableCodeMode(
  tools: () => readonly ToolRegistration[],
  assets: Pick<CodemodeSandboxOptions, "wasm" | "workerUrl"> = {},
  imageDirectory?: string,
  prepareTools?: (code: string, context: Parameters<ToolRegistration["execute"]>[2]) => Promise<readonly ToolRegistration[]>,
): ToolRegistration {
  // Construction is lazy: a sandbox starts a worker only when a script is invoked.
  const definition = createCodemodeTool({ sandbox: new CodemodeSandbox(assets), models: false });
  const available = tools().map(tool => `${tool.name}: ${tool.description}\nParameters: ${JSON.stringify(tool.parameters)}`).join("\n");
  return { ...definition, description: `${definition.description}\n\nAvailable tools:\n${available}`, execute: async (args, api, context) => {
    if (!args || typeof args !== "object" || !("code" in args) || typeof args.code !== "string") throw new Error("Code Mode requires code");
    await prepareTools?.(args.code, context);
    const sandbox = new CodemodeSandbox(assets);
    const presentations = new Map<string, JsonObject>();
    const fileOperations: JsonObject[] = [];
    let order = 0;
    const proxy = new Proxy(api, { get(target, key) {
      if (key === "executeTool") return async (...input: [string, JsonObject, Context, { key?: string; wait?: boolean }?]) => {
        const [tool, args, callContext, callOptions] = input;
        const start = ++order;
        const raw = await (target.executeTool as (...a: typeof input) => Promise<NestedToolExecutionResult | NestedToolCall>)(tool, args, callContext, callOptions);
        if ("result" in raw && typeof raw.result === "function") return raw;
        const result = raw as NestedToolExecutionResult;
        const callId = callOptions?.key && `${target.callId}/${callOptions.key}`;
        const identity = { conversationId: target.conversationId, toolTaskId: result.taskId, toolName: tool, callId };
        const executionReceipt = callId ? matchingNativeExecutionReceipt(result, identity) : undefined;
        const version = nativeFileVersion(executionReceipt);
        if ((tool === "read" || tool === "write" || tool === "edit") && args && typeof args === "object" && "path" in args && typeof args.path === "string")
          fileOperations.push({ tool, requestedPath: args.path,
            path: executionReceipt?.fileReadAttempt?.target ?? executionReceipt?.fileChange?.target ?? args.path,
            ...(version && { version }), start, finish: ++order, isError: !nativeExecutionSucceeded(result, identity) });
        const capabilityResult = capabilityResultFromDetails(tool, result.details);
        const webSearch = searchReportFromDetails(result.details);
        const consult = consultReportFromDetails(result.details);
        if (callOptions?.key && (capabilityResult || webSearch || consult || executionReceipt)) {
          presentations.set(callOptions.key, JSON.parse(JSON.stringify({ ...(capabilityResult ? { capabilityResult } : {}),
            ...(webSearch ? { webSearch } : {}), ...(consult ? { consult } : {}), ...(executionReceipt ? { executionReceipt } : {}) })) as JsonObject);
        }
        return result;
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    try {
      let result = await createCodemodeTool({ sandbox, models: false }).execute({ code: args.code }, proxy, context);
      if (fileOperations.length && result.details && typeof result.details === "object" && !Array.isArray(result.details))
        result = { ...result, details: { ...result.details, fileOperations } };
      if (presentations.size && result.details && typeof result.details === "object" && !Array.isArray(result.details)
        && Array.isArray(result.details.calls)) {
        result = { ...result, details: { ...result.details, calls: result.details.calls.map(call => {
          if (!call || typeof call !== "object" || Array.isArray(call)) return call;
          return { ...call, ...presentations.get(`c${call.id}`) };
        }) } };
      }
      if (!result.output?.some(item => item.type === "image")) return result;
      const details = result.details && typeof result.details === "object" && !Array.isArray(result.details) ? result.details as JsonObject : {};
      if (!imageDirectory) {
        // Without a directory there is nowhere to point the script at the bytes; keeping the
        // raw image items made the sandbox receive an opaque object it rendered as `{}`.
        const saved = typeof details.path === "string" ? details.path : undefined;
        return { ...result, output: result.output.map(item => item.type === "image"
          ? { type: "text" as const, text: `[图片 ${item.mimeType}${saved ? ` 已保存到 ${saved}` : " 未落盘"}]` }
          : item), details: { ...details, ...(saved ? { imagePaths: [saved] } : {}) } };
      }
      const images = await persistDurableImages(result.output, imageDirectory);
      return { ...result, output: images.content, details: { ...details, imagePaths: images.paths } };
    } finally {
      await sandbox.close();
    }
  } };
}
