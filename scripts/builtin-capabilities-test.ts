import { checkHttpRecognition } from "./recognition-http-check";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_BUILTIN_CAPABILITIES_CONFIG,
  type BuiltinCapabilitiesConfigDto,
} from "../src/shared/builtin-capabilities";
import { isSideEffectTool } from "../src/shared/pi-event-mapper";
import { resolveSessionToolSelection } from "../src/main/agent/PromptAssembly";
import {
  BuiltinCapabilityRuntime,
  type MediaCapabilityProvider,
  type SpeechCapabilityProvider,
  type VisionCapabilityProvider,
} from "../src/main/capabilities/BuiltinCapabilityRuntime";
import { createBuiltinCapabilityExtension } from "../src/main/capabilities/builtin-capability-extension";
import type { PlatformRpcClient } from "../src/main/host/PlatformRpcClient";
import { desktopChromeUserAgent } from "../src/main/browser/BrowserUserAgent";
import { decodePlatformPayload, encodePlatformPayload } from "../src/main/host/PlatformCapabilityPayload";
import { createVisionModelCapabilityProvider } from "../src/main/capabilities/VisionModelCapabilityProvider";
import { BuiltinCapabilityStore } from "../src/main/capabilities/BuiltinCapabilityStore";
import type { ArtifactDescriptor } from "../src/shared/artifact-types";

interface Tool {
  name: string;
  execute: (
    id: string,
    params: never,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ isError?: boolean; details?: unknown; content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }>;
}

function fakeApi(): { api: ExtensionAPI; tools: Tool[] } {
  const tools: Tool[] = [];
  return {
    tools,
    api: {
      registerTool: (tool: never) => tools.push(tool as unknown as Tool),
      registerCommand: () => undefined,
      registerShortcut: () => undefined,
      on: () => undefined,
      appendEntry: () => undefined,
      sendMessage: () => undefined,
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    } as unknown as ExtensionAPI,
  };
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "mybuddy-capabilities-"));
  try {
    const config: BuiltinCapabilitiesConfigDto = structuredClone(DEFAULT_BUILTIN_CAPABILITIES_CONFIG);
    config.vision.model = "fake/vision-model";
    config.imageGeneration.provider = "fake";
    config.videoGeneration.provider = "fake";
    config.speechToText.provider = "fake";
    config.textToSpeech.provider = "fake";
    const runtime = new BuiltinCapabilityRuntime({
      store: { read: () => structuredClone(config), write: (next) => structuredClone(next) },
      credentials: { has: () => true, get: () => "secret", set: () => undefined, clear: () => undefined },
    });
    let visionCalls = 0;
    const vision: VisionCapabilityProvider = {
      id: "default", label: "Fake Vision",
      describe: async (input) => {
        visionCalls++;
        return { provider: "fake", descriptions: input.imagePaths.map((imagePath) => ({ imagePath, text: "delegated image" })) };
      },
    };
    const media: MediaCapabilityProvider = {
      id: "fake", label: "Fake Media",
      generateImage: async () => ({ provider: "fake", items: [{ bytes: Buffer.from("png"), mimeType: "image/png", fileName: "result.png" }] }),
      generateVideo: async () => ({ provider: "fake", items: [{ bytes: Buffer.from("mp4"), mimeType: "video/mp4", fileName: "result.exe" }] }),
    };
    const speech: SpeechCapabilityProvider = {
      id: "fake", label: "Fake Speech",
      speechToText: async () => ({ provider: "fake", text: "hello" }),
      textToSpeech: async () => ({ provider: "fake", items: [{ bytes: Buffer.from("mp3"), mimeType: "audio/mpeg", fileName: "speech.mp3" }] }),
    };
    runtime.registerProvider("vision", vision);
    runtime.registerProvider("media", media);
    runtime.registerProvider("speech", speech);
    runtime.setBrowserAvailable(true);

    let visionTestRequest: unknown;
    const runtimeVisionProvider = createVisionModelCapabilityProvider({
      getRuntime: () => ({
        getAvailable: async () => [{ id: "vision-model", name: "Vision Model", input: ["text", "image"] }],
        completeSimple: async (_model: unknown, request: unknown) => {
          visionTestRequest = request;
          return { stopReason: "stop", content: [{ type: "text", text: "OK" }] };
        },
      } as never),
      getSelectedModel: () => "fake/vision-model",
    });
    const visionTestDetail = await runtimeVisionProvider.test?.();
    assert.match(visionTestDetail ?? "", /图像理解模型实测可用/);
    const visionTestContent = (((visionTestRequest as { messages?: Array<{ content?: Array<{ type?: string; mimeType?: string }> }> })?.messages?.[0]?.content) ?? []);
    assert(visionTestContent.some((part) => part.type === "image" && part.mimeType === "image/png"), "Vision capability check must perform a real PNG image request");

    const degradedConfig = structuredClone(config);
    degradedConfig.vision.model = undefined;
    const degradedRuntime = new BuiltinCapabilityRuntime({
      store: { read: () => structuredClone(degradedConfig), write: (next) => structuredClone(next) },
      credentials: { has: () => true, get: () => "secret", set: () => undefined, clear: () => undefined },
    });
    degradedRuntime.registerProvider("vision", vision);
    const degradedStatus = degradedRuntime.snapshot().capabilities.find((item) => item.id === "vision");
    assert.equal(degradedStatus?.state, "degraded", "missing delegated model must be degraded rather than falsely ready");
    const degradedCheck = await degradedRuntime.test("vision");
    assert.equal(degradedCheck.ok, true);
    assert.equal(degradedCheck.state, "degraded");

    const unavailableRuntime = new BuiltinCapabilityRuntime({
      store: { read: () => structuredClone(config), write: (next) => structuredClone(next) },
      credentials: { has: () => true, get: () => "secret", set: () => undefined, clear: () => undefined },
    });
    unavailableRuntime.registerProvider("media", {
      ...media,
      isAvailable: () => false,
      availabilityDetail: () => "OAuth required",
    });
    const unavailableImageStatus = unavailableRuntime.snapshot().capabilities.find((item) => item.id === "image-generation");
    assert.equal(unavailableImageStatus?.state, "needs-configuration");
    assert.equal(unavailableImageStatus?.detail, "OAuth required");
    const unavailableApi = fakeApi();
    createBuiltinCapabilityExtension({
      taskId: "task-unavailable-image",
      taskRoot: root,
      runtime: unavailableRuntime,
      browser: { available: false } as never,
      artifactService: () => null,
      getProducerMessageId: () => undefined,
      getIsolationLevel: () => "guarded",
    })(unavailableApi.api);
    assert(!unavailableApi.tools.some((tool) => tool.name === "image_generate"), "unavailable image provider must not register image_generate");

    const descriptors: ArtifactDescriptor[] = [];
    const emittedPaths: string[] = [];
    const artifactService = {
      register: async (input: { taskId: string; kind: ArtifactDescriptor["kind"]; title?: string; mimeType?: string; workspaceFile: { entryFile: string; rootDir: string } }) => {
        const descriptor: ArtifactDescriptor = {
          id: `art-${descriptors.length + 1}`,
          taskId: input.taskId,
          kind: input.kind,
          source: { type: "workspace-file", entryFile: input.workspaceFile.entryFile, rootDir: input.workspaceFile.rootDir },
          version: 1,
          capabilities: {},
          title: input.title,
          mimeType: input.mimeType,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        descriptors.push(descriptor);
        return descriptor;
      },
    };
    const browser = {
      available: true,
      execute: async (input: { action: string }) => input.action === "screenshot"
        ? { action: "screenshot", screenshot: Buffer.from("png") }
        : { action: input.action, detail: "ok" },
    };
    let skillAssessCalls = 0;
    let skillCreateCalls = 0;
    const { api, tools } = fakeApi();
    createBuiltinCapabilityExtension({
      taskId: "task-native",
      taskRoot: root,
      runtime,
      browser: browser as never,
      artifactService: () => artifactService as never,
      markArtifactEmitted: (filePath) => emittedPaths.push(filePath),
      getProducerMessageId: () => "message-1",
      getIsolationLevel: () => "guarded",
      skillAuthoring: {
        assess: async (intent) => { skillAssessCalls += 1; return { decision: "no-skill", reason: intent }; },
        create: async (intent, forceCreate) => { skillCreateCalls += 1; return { created: Boolean(forceCreate), intent }; },
      },
    })(api);

    const names = tools.map((tool) => tool.name);
    for (const name of [
      "web_search", "fetch_content", "source_check", "get_search_content", "describe_image", "image_generate", "video_generate",
      "speech_to_text", "text_to_speech", "browser_exec", "runtime_probe", "execute_code",
      "skill_authoring_assess", "skill_authoring_create",
    ]) assert(names.includes(name), `missing native tool ${name}`);

    const skillAssess = tools.find((tool) => tool.name === "skill_authoring_assess")!;
    const skillCreate = tools.find((tool) => tool.name === "skill_authoring_create")!;
    assert.equal((await skillAssess.execute("tc-skill-assess", { intent: "一次性解释" } as never)).isError, undefined);
    assert.equal((await skillCreate.execute("tc-skill-create", { intent: "重复能力", force_create: true } as never)).isError, undefined);
    assert.equal(skillAssessCalls, 1);
    assert.equal(skillCreateCalls, 1);

    assert(!names.includes("terminal"), "the duplicate terminal alias must not be exposed to new sessions");

    const executeCodeTool = tools.find((tool) => tool.name === "execute_code")!;
    const shellCodeResult = await executeCodeTool.execute(
      "tc-execute-shell",
      {
        language: "shell",
        code: "printf 'EXEC_SHELL_OK\\n'\npython - <<'PY'\nprint('EXEC_UNICODE_OK_中文')\nPY",
        timeout: 15,
      } as never,
    );
    const shellCodeText = shellCodeResult.content?.map((part) => part.text ?? "").join("\n") ?? "";
    assert.match(shellCodeText, /EXEC_SHELL_OK/);
    assert.match(shellCodeText, /EXEC_UNICODE_OK_中文/);

    if (process.platform === "win32") {
      const powerShellCodeResult = await executeCodeTool.execute(
        "tc-execute-powershell",
        { language: "powershell", code: "Write-Output 'EXEC_POWERSHELL_OK'", timeout: 15 } as never,
      );
      assert.match(
        powerShellCodeResult.content?.map((part) => part.text ?? "").join("\n") ?? "",
        /EXEC_POWERSHELL_OK/,
      );
    }

    const sampleImage = join(root, "sample.png");
    writeFileSync(sampleImage, Buffer.from("fake-image"));
    const multimodalCtx = { model: { provider: "fake", id: "multimodal", input: ["text", "image"] } };
    const textOnlyCtx = { model: { provider: "fake", id: "text-only", input: ["text"] } };
    const describe = tools.find((tool) => tool.name === "describe_image")!;
    const nativeDescribe = await describe.execute(
      "tc-describe-native",
      { image_path: sampleImage } as never,
      undefined,
      undefined,
      multimodalCtx,
    );
    assert.equal(nativeDescribe.isError, undefined);
    assert(nativeDescribe.content?.some((part) => part.type === "image"), "multimodal main model must receive image content directly");
    assert.equal(visionCalls, 0, "native multimodal route must not call delegated Vision");
    assert.equal((nativeDescribe.details as { vision?: { route?: string } })?.vision?.route, "native-multimodal");

    const delegatedDescribe = await describe.execute(
      "tc-describe-delegated",
      { image_path: sampleImage } as never,
      undefined,
      undefined,
      textOnlyCtx,
    );
    assert.equal(delegatedDescribe.isError, undefined);
    assert.equal(visionCalls, 1, "text-only main model must call delegated Vision");
    assert.equal((delegatedDescribe.details as { vision?: { route?: string } })?.vision?.route, "delegated-vision");
    assert(!delegatedDescribe.content?.some((part) => part.type === "image"), "text-only main model must not receive raw image content");

    const image = tools.find((tool) => tool.name === "image_generate")!;
    const video = tools.find((tool) => tool.name === "video_generate")!;
    const tts = tools.find((tool) => tool.name === "text_to_speech")!;
    const screenshot = tools.find((tool) => tool.name === "browser_exec")!;
    assert.equal((await image.execute("tc-image", { prompt: "image" } as never)).isError, undefined);
    assert.equal((await video.execute("tc-video", { prompt: "video" } as never)).isError, undefined);
    assert.equal((await tts.execute("tc-tts", { text: "hello" } as never)).isError, undefined);
    const nativeScreenshot = await screenshot.execute(
      "tc-shot-native",
      { action: "screenshot" } as never,
      undefined,
      undefined,
      multimodalCtx,
    );
    assert.equal(nativeScreenshot.isError, undefined);
    assert(nativeScreenshot.content?.some((part) => part.type === "image"), "multimodal screenshot must be returned as image content");
    assert.equal((nativeScreenshot.details as { vision?: { route?: string } })?.vision?.route, "native-multimodal");
    assert.equal(visionCalls, 1, "native screenshot must not invoke delegated Vision");

    const delegatedScreenshot = await screenshot.execute(
      "tc-shot-delegated",
      { action: "screenshot" } as never,
      undefined,
      undefined,
      textOnlyCtx,
    );
    assert.equal(delegatedScreenshot.isError, undefined);
    assert.equal((delegatedScreenshot.details as { vision?: { route?: string } })?.vision?.route, "delegated-vision");
    assert.equal(visionCalls, 2, "text-only screenshot must invoke delegated Vision exactly once");
    assert(!delegatedScreenshot.content?.some((part) => part.type === "image"), "delegated screenshot must return text instead of raw image to text-only model");
    assert.deepEqual(descriptors.map((item) => item.kind), ["image", "video", "audio", "image", "image"]);
    assert.equal(emittedPaths.length, descriptors.length, "registered native media paths must be marked emitted for same-turn snapshot dedupe");
    assert.deepEqual(emittedPaths, descriptors.map((item) => item.source.type === "workspace-file" ? item.source.entryFile : ""));
    for (const item of descriptors) {
      assert.equal(item.source.type, "workspace-file");
      if (item.source.type === "workspace-file") assert(existsSync(item.source.entryFile));
    }
    const videoArtifact = descriptors.find((item) => item.kind === "video");
    assert(videoArtifact?.source.type === "workspace-file" && videoArtifact.source.entryFile.endsWith(".mp4"));

    const disabledConfig = structuredClone(config);
    disabledConfig.web.enabled = false;
    disabledConfig.vision.enabled = false;
    disabledConfig.imageGeneration.enabled = false;
    disabledConfig.videoGeneration.enabled = false;
    disabledConfig.speechToText.enabled = false;
    disabledConfig.textToSpeech.enabled = false;
    disabledConfig.browser.enabled = false;
    disabledConfig.diagnostics = { enabled: false };
    disabledConfig.execution.terminalEnabled = false;
    disabledConfig.execution.codeExecutionEnabled = false;
    const disabledRuntime = new BuiltinCapabilityRuntime({
      store: { read: () => structuredClone(disabledConfig), write: (next) => structuredClone(next) },
      credentials: { has: () => true, get: () => "secret", set: () => undefined, clear: () => undefined },
    });
    disabledRuntime.registerProvider("vision", vision);
    disabledRuntime.registerProvider("media", media);
    disabledRuntime.registerProvider("speech", speech);
    const disabledApi = fakeApi();
    createBuiltinCapabilityExtension({
      taskId: "task-disabled",
      taskRoot: root,
      runtime: disabledRuntime,
      browser: { available: false } as never,
      artifactService: () => null,
      getProducerMessageId: () => undefined,
      getIsolationLevel: () => "guarded",
    })(disabledApi.api);
    assert.deepEqual(disabledApi.tools.map((tool) => tool.name), []);

    const configPath = join(root, "fresh", "capabilities.json");
    const store = new BuiltinCapabilityStore(configPath);
    const stored = structuredClone(DEFAULT_BUILTIN_CAPABILITIES_CONFIG);
    stored.web.enabled = false;
    store.write(stored);
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).web.enabled, false);
    assert.equal(existsSync(`${configPath}.tmp`), false);
    writeFileSync(configPath, JSON.stringify({
      schemaVersion: 1,
      web: { enabled: true },
      vision: { enabled: true },
      imageGeneration: { enabled: true },
      videoGeneration: { enabled: true },
      speechToText: { enabled: true },
      textToSpeech: { enabled: true },
      browser: { enabled: true },
      execution: { terminalEnabled: true, codeExecutionEnabled: true },
      subagent: { enabled: true },
    }), "utf8");
    assert.equal(store.read().imageGeneration.provider, DEFAULT_BUILTIN_CAPABILITIES_CONFIG.imageGeneration.provider, "schema v1 config without image adapter must inherit product Codex adapter");
    assert.equal(store.read().imageGeneration.model, DEFAULT_BUILTIN_CAPABILITIES_CONFIG.imageGeneration.model);
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 99, web: { enabled: false } }), "utf8");
    assert.equal(store.read().web.enabled, true, "unknown schema must reset to current defaults");

    const mainSource = readFileSync(join(process.cwd(), "src/main/index.ts"), "utf8");
    const preloadSource = readFileSync(join(process.cwd(), "src/preload/index.ts"), "utf8");
    const preloadTypes = readFileSync(join(process.cwd(), "src/preload/index.d.ts"), "utf8");
    for (const channel of [
      "getBuiltinCapabilities", "saveBuiltinCapabilities", "saveBuiltinCredential", "testBuiltinCapability",
    ]) {
      assert(mainSource.includes(`ipcMain.handle(AgentIpc.${channel}`), `missing Main IPC handler ${channel}`);
      assert(preloadSource.includes(`AgentIpc.${channel}`), `missing preload bridge ${channel}`);
      assert(preloadTypes.includes(`${channel}:`), `missing preload type ${channel}`);
    }
    const settingsSource = readFileSync(join(process.cwd(), "src/renderer/src/components/settings/SettingsModal.tsx"), "utf8");
    assert(settingsSource.includes('tab === "extensions" && <CapabilitiesTab />'));
    const agentSource = readFileSync(join(process.cwd(), "src/main/agent/AgentService.ts"), "utf8");
    assert(!agentSource.includes("loadUserExtensionFactories("), "product session must not load arbitrary disk extensions");
    const imagePreparation = agentSource.slice(agentSource.indexOf("prepareImages: async request =>"), agentSource.indexOf("thinking: (task, request) =>"));
    assert(imagePreparation.includes("this.durableModels?.getModel(") && imagePreparation.includes("modelSupportsImageInput(model)"), "attachment image routing must inspect the resolved Durable model");
    const durableSource = readFileSync(join(process.cwd(), "src/main/agent/durable/DurableBotService.ts"), "utf8");
    assert(durableSource.includes("prepareImages({ ...request, modelId: modelKey(model) })"), "attachment routing receives the configured model after catalog repair");
    assert(agentSource.includes("routeVisionForPaths({"), "text-only attachment routing must use delegated Vision fallback");
    const extensionAssemblerSource = readFileSync(join(process.cwd(), "src/main/agent/SessionExtensionAssembler.ts"), "utf8");
    assert(!extensionAssemblerSource.includes("loadLegacyCapabilityFactories("), "session assembler must not load legacy disk capabilities");
    assert(!extensionAssemblerSource.includes("user-extension-loader"), "session assembler must not reference disk extension loader");
    assert(tools.some((tool) => tool.name === "web_search"), "WebAccess must register its search tool in the product capability extension");
    assert(!existsSync(join(process.cwd(), "src/main/agent/user-extension-loader.ts")), "legacy user extension loader must be deleted");
    const pathsSource = readFileSync(join(process.cwd(), "src/main/paths.ts"), "utf8");
    assert(!pathsSource.includes("getExtensionsDir"), "runtime must not expose ~/.mybuddy/extensions as executable surface");

    assert.equal(isSideEffectTool("browser_exec", { action: "read" }), false);
    assert.equal(isSideEffectTool("browser_exec", { action: "click" }), true);
    assert.equal(isSideEffectTool("runtime_probe", { action: "read" }), false);
    assert.equal(isSideEffectTool("runtime_probe", { action: "mark" }), false);
    assert.equal(isSideEffectTool("video_generate", {}), true);
    const readonly = resolveSessionToolSelection("readonly", { mode: "soft", prefer: [], demote: [], deny: [] });
    assert(!readonly.excludeTools?.includes("video_generate"), "old readonly cannot hide enabled video tools");
    assert(!readonly.excludeTools?.includes("execute_code"), "old readonly cannot hide enabled execution tools");

    // 宿主进程（PiNodeHost）没有 Electron 运行时：桌面/界面/浏览器动作只能经 Core
    // 转给 Electron 主进程，结果里的截图必须先转 base64 才能过 JSON frame。
    const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const wirePayload = JSON.parse(JSON.stringify(encodePlatformPayload({ action: "screenshot", screenshot: pngBytes }))) as {
      screenshot?: unknown; screenshotBase64?: string;
    };
    assert.equal(wirePayload.screenshot, undefined, "platform payload must not ship a Uint8Array body over JSON");
    assert.deepEqual([...((decodePlatformPayload(wirePayload) as { screenshot: Uint8Array }).screenshot)],
      [...pngBytes], "encoded platform screenshots restore to the exact original bytes");

    const platformCalls: Array<{ domain: string; action: string; payload: Record<string, unknown>; hasSignal: boolean }> = [];
    let platformOutcome: unknown = { status: "completed", result: { action: "status", from: "platform" } };
    const platformRpc = {
      invoke: async (domain: string, action: string, payload: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
        platformCalls.push({ domain, action, payload, hasSignal: options?.signal !== undefined });
        return platformOutcome as never;
      },
    } as unknown as PlatformRpcClient;
    const bridgeDefaults = {
      taskId: "task-platform-host",
      taskRoot: root,
      nativeExecution: true,
      runtime,
      browser: {
        available: false,
        execute: () => { throw new Error("host sessions must not call the Electron-less local browser surface"); },
      } as never,
      artifactService: () => null,
      getProducerMessageId: () => undefined,
      getIsolationLevel: () => "guarded",
    };
    const hostApi = fakeApi();
    createBuiltinCapabilityExtension({ ...bridgeDefaults, platformRpc })(hostApi.api);
    const hostTools = new Set(hostApi.tools.map(tool => tool.name));
    assert(hostTools.has("computer_exec") && hostTools.has("ui_exec") && hostTools.has("browser_exec"),
      "host sessions must register desktop/UI/browser tools that route through Electron Main");
    const localApi = fakeApi();
    createBuiltinCapabilityExtension(bridgeDefaults)(localApi.api);
    assert(!localApi.tools.some(tool => tool.name === "ui_exec") && !localApi.tools.some(tool => tool.name === "browser_exec"),
      "without the platform bridge a host has no UI/browser surface to advertise");
    const runTool = async (name: string, params: unknown) => {
      const tool = hostApi.tools.find(item => item.name === name);
      assert(tool, `host session must register ${name}`);
      return await tool!.execute("call-1", params as never, undefined, undefined, undefined);
    };
    const desktop = await runTool("computer_exec", { action: "list_windows" });
    assert.equal((desktop.details as { from?: string } | undefined)?.from, "platform",
      "computer_exec must execute in Electron Main instead of the Electron-less host");
    assert.equal(platformCalls.at(-1)?.domain, "computer", "desktop actions travel over the computer domain");
    assert.equal(platformCalls.at(-1)?.hasSignal, true, "the tool signal must reach the platform call so cancellation propagates");
    assert.equal((platformCalls.at(-1)!.payload as { action?: string }).action, "list_windows",
      "desktop payload carries the requested action for Electron Main");
    await runTool("ui_exec", { action: "snapshot", target: "app" });
    assert.equal(platformCalls.at(-1)?.domain, "ui", "ui_exec must route to the ui platform domain");
    await runTool("browser_exec", { action: "tabs" });
    assert.equal(platformCalls.at(-1)?.domain, "browser", "browser_exec must route to the browser platform domain");
    const browserPayload = platformCalls.at(-1)!.payload as { taskId?: string; taskRoot?: string };
    assert.equal(browserPayload.taskId, "task-platform-host",
      "browser actions must carry the hosting task: Electron Main has no durable invocation of its own");
    assert.equal(browserPayload.taskRoot, root, "the hosting task root travels with the browser action");
    await runTool("browser_exec", { action: "handoff", tabId: "tab-1", reason: "login" });
    assert.equal(platformCalls.at(-1)?.domain, "browser", "a login handoff travels over the browser platform domain");
    assert.equal(platformCalls.at(-1)?.action, "handoff", "the handoff stays a handoff inside Electron Main");
    const handoffPayload = platformCalls.at(-1)!.payload as { tabId?: string; requestKey?: string; assistantMessageId?: string };
    assert.equal(handoffPayload.tabId, "tab-1", "handoff carries the tab Electron Main must pause");
    assert.equal(typeof handoffPayload.requestKey, "string",
      "handoff carries a stable key so a replayed call reuses one confirmation card");
    if (hostTools.has("runtime_probe")) {
      await runTool("runtime_probe", { action: "read" });
      assert.equal(platformCalls.at(-1)?.domain, "ui", "the runtime probe reads the Electron window through the ui domain");
      assert.equal(platformCalls.at(-1)?.action, "runtime_probe", "the probe keeps its action name inside the ui domain");
    }
    platformOutcome = { status: "waiting_platform", capability: "desktop", code: "PLATFORM_OFFLINE", reason: "Electron Main offline" };
    const offline = await runTool("computer_exec", { action: "list_windows" });
    assert.equal(offline.isError, true, "an offline platform must fail the tool call instead of pretending it ran");
    const offlineText = JSON.stringify(offline);
    assert(offlineText.includes("未执行") && offlineText.includes("桌面窗口"),
      "offline platform failure must say nothing ran and the desktop window is required");

    // The embedded browser must not advertise the shell that hosts it.
    const electronUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) wavealstra_harness/0.1.110 Chrome/140.0.0.0 Electron/44.5.1 Safari/537.36";
    const cleaned = desktopChromeUserAgent(electronUa, "wavealstra_harness");
    assert.equal(cleaned, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
      "the embedded browser reports a plain desktop Chrome user agent");
    assert(!cleaned.includes("Electron") && !cleaned.includes("wavealstra_harness"),
      "neither the Electron marker nor the app name survives in the user agent");
    assert(desktopChromeUserAgent("MyBuddy/1.0", "MyBuddy").startsWith("Chrome/"),
      "a user agent without a Chrome token still ends up usable");

    await checkHttpRecognition(root);
    console.log("builtin capabilities: ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
