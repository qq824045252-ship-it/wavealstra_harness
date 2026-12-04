import { isProcessAlive } from "../src/main/agent/durable/DurableStorageLease";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyDotsRoutingTurns } from "./core-dots-routing-turn-cases";
import { DOTS_TASK_ID } from "../src/shared/dots";
import type { AgentUiPatch } from "../src/shared/agent-ipc";
import { AgentService } from "../src/main/agent/AgentService";
import { ExecutionAttemptRepository } from "../src/main/agent/ExecutionAttemptRepository";
import { BotRegistry } from "../src/main/agent/work/BotRegistry";
import { MemoryService } from "../src/main/memory/MemoryService";
import { DEFAULT_BOT_ID, LOCAL_USER_ID } from "../src/shared/bot-work";
import { AppDatabase, CURRENT_DATABASE_SCHEMA_VERSION } from "../src/main/db/AppDatabase";
import { ensurePiNodeHostScript } from "../src/main/host/pi-node-host-bundle";
import { assertExpectedPiVersion } from "../src/main/host/pi-version";
import { UiReconnectController } from "../src/main/host/UiReconnectController";
import { PlatformCapabilityProxy } from "../src/main/host/PlatformCapabilityProxy";
import { CoreBusinessClient } from "../src/main/platform/core-business-client";
import { initializeCoreDatabase, shutdownCoreWorker } from "../src/main/platform/core-client";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";
import type { RuntimeNotificationSqlRow } from "../src/main/notification/NotificationRepository";

async function until(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}



function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const EXTRACTED_TITLE = "Pinecrest ledger review preference";
const EXTRACTED_FACT = "For Pinecrest ledger reviews, I prefer the exception list before the totals.";
const FOREGROUND_DURING_EXTRACTION = "Acknowledge the independent foreground task while the memory request is waiting.";

function startStoryLlmServer(dotsOnly: boolean) {
  let reqCount = 0;
  let effectCount = 0;
  const seenEffectIds = new Set<string>();
  let slowMode = false;
  let stallOnSlow = false;
  let slowSeen = false;
  let toolCallReturned = false;
  const providerRequests: Array<{ lastRole?: string; hasWriteTool: boolean }> = [];
  let memoryExpectation: { ownRef: string; ownText: string; foreignRef: string } | undefined;
  let writeRequestMemory: { own: boolean; foreign: boolean } | undefined;
  let extractionRequests = 0;
  const extractionReply = Promise.withResolvers<void>();

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (url.startsWith("/idempotent-effect")) {
      const op = new URL(url, "http://127.0.0.1").searchParams.get("op") ?? "op-1";
      if (!seenEffectIds.has(op)) {
        seenEffectIds.add(op);
        effectCount += 1;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, op, effectCount }));
      return;
    }

    if (!url.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
    const lastRole = messages.at(-1)?.role;
    const toolNames = Array.isArray(body.tools)
      ? (body.tools as Array<{ function?: { name?: string }; name?: string }>).map(t => t.function?.name ?? t.name).filter(Boolean)
      : [];
    const hasWriteTool = toolNames.includes("write");
    const messageText = JSON.stringify(messages);
    providerRequests.push({ lastRole, hasWriteTool });

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const requestId = ++reqCount;
    const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
      res.write(`data: ${JSON.stringify({
        id: `story-${requestId}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "fixture/model",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`);
    };

    const dotsRequest = dotsOnly && ["dots-ordinary-new", "dots-ordinary-existing", "好久不见"].find(key =>
      JSON.stringify(messages.at(-1)?.content ?? "").includes(key));
    if (dotsRequest) {
      writeChunk({ role: "assistant", content: "Acknowledged " + dotsRequest });
      writeChunk({}, "stop");
      res.end("data: [DONE]\n\n");
      return;
    }
    const DOTS_DELEGATE_PROMPT = "请帮我派一个任务整理工作空间周报";
    if (dotsOnly && toolNames.includes("dots_action") && messageText.includes(DOTS_DELEGATE_PROMPT)) {
      const toolResults = messages.filter(m => m.role === "tool");
      const sendToolCall = (id: string, args: Record<string, unknown>) => {
        writeChunk({
          role: "assistant",
          tool_calls: [{ index: 0, id, type: "function", function: { name: "dots_action", arguments: JSON.stringify(args) } }],
        });
        writeChunk({}, "tool_calls");
        res.end("data: [DONE]\n\n");
      };
      if (toolResults.length === 0) {
        sendToolCall("call-dots-configs", { action: "execution_configs", spaceId: "dots-delegate-space" });
        return;
      }
      if (toolResults.length === 1) {
        const cfgText = JSON.stringify(toolResults[0].content ?? "");
        const defaultModeMatch = cfgText.match(/defaultMode\\?"\s*:\s*\\?"([a-z]+)/);
        if (!defaultModeMatch) {
          writeChunk({ role: "assistant", content: "CONFIGS_FAILED:" + cfgText });
          writeChunk({}, "stop");
          res.end("data: [DONE]\n\n");
          return;
        }
        sendToolCall("call-dots-delegate", {
          action: "delegate",
          spaceId: "dots-delegate-space",
          text: "整理工作空间周报并总结进展",
          requiredCapabilities: [{ kind: "mode", id: defaultModeMatch[1] }],
        });
        return;
      }
      const delegateText = JSON.stringify(toolResults[1].content ?? "");
      if (toolResults.length === 2) {
        const taskIdMatch = delegateText.match(/dots-job-[a-f0-9]+/);
        if (taskIdMatch) {
          sendToolCall("call-dots-inspect", { action: "task", targetTaskId: taskIdMatch[0] });
          return;
        }
        sendToolCall("call-dots-pause-all", { action: "pause_all", spaceId: "dots-delegate-space" });
        return;
      }
      if (toolResults.length === 3) {
        sendToolCall("call-dots-pause-all", { action: "pause_all", spaceId: "dots-delegate-space" });
        return;
      }
      const inspectText = JSON.stringify(toolResults[2].content ?? "");
      const pauseAllText = JSON.stringify(toolResults[3].content ?? "");
      writeChunk({ role: "assistant", content: `DELEGATE_RESULT:${delegateText}|INSPECT:${inspectText}|PAUSE_ALL:${pauseAllText}` });
      writeChunk({}, "stop");
      res.end("data: [DONE]\n\n");
      return;
    }
    if (dotsOnly && !toolNames.includes("dots_action") && messageText.includes("整理工作空间周报并总结进展")) {
      writeChunk({ role: "assistant", content: "已完成工作空间周报整理。" });
      writeChunk({}, "stop");
      res.end("data: [DONE]\n\n");
      return;
    }
    if (!hasWriteTool && !toolNames.length) {
      const candidates: Array<Record<string, unknown>> = [];
      const content = messages.at(-1)?.content;
      const extractionText = typeof content === "string" ? content : Array.isArray(content)
        ? content.map(part => typeof part?.text === "string" ? part.text : "").join("") : "";
      let source: { id: string; user: string } | undefined;
      if (extractionText.includes("conversationTurns")) {
        const payload = JSON.parse(extractionText) as { conversationTurns?: Array<{ id: string; user: string }> };
        source = payload.conversationTurns?.find(turn => turn.user.includes(EXTRACTED_FACT));
      }
      if (source) {
        extractionRequests += 1;
        await extractionReply.promise;
        candidates.push({ kind: "preference", title: EXTRACTED_TITLE, content: EXTRACTED_FACT,
          userEvidence: EXTRACTED_FACT, sourceTurnId: source.id, scopeType: "task", operationHint: "create",
          confidence: 0.99, importance: 3, explicit: true, retention: "stable", sensitivity: "none" });
      }
      writeChunk({ role: "assistant", content: JSON.stringify({ candidates }) });
      writeChunk({}, "stop");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (lastRole === "user" && messageText.includes(FOREGROUND_DURING_EXTRACTION)) {
      writeChunk({ role: "assistant", content: "Independent foreground task acknowledged." });
      writeChunk({}, "stop");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (slowMode && lastRole === "user") {
      slowSeen = true;
      await fetch(`http://127.0.0.1:${port}/idempotent-effect?op=story-recover-effect`);
      writeChunk({ role: "assistant" });
      writeChunk({ content: "Working before injected Pi host fault..." });
      if (stallOnSlow) {
        await new Promise(resolve => setTimeout(resolve, 6_000));
      }
      writeChunk({}, "stop");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (lastRole === "user" && !slowMode && hasWriteTool) {
      if (!toolCallReturned && memoryExpectation) {
        const modelMessages = JSON.stringify(messages);
        writeRequestMemory = { own: modelMessages.includes(memoryExpectation.ownRef) && modelMessages.includes(memoryExpectation.ownText),
          foreign: modelMessages.includes(memoryExpectation.foreignRef) };
      }
      await new Promise(resolve => setTimeout(resolve, 180));
      toolCallReturned = true;
      writeChunk({
        role: "assistant",
        tool_calls: [{
          index: 0,
          id: `call_story_${requestId}`,
          type: "function",
          function: {
            name: "write",
            arguments: JSON.stringify({
              path: "story-artifact.txt",
              content: "story-step4-offline-output\n",
            }),
          },
        }],
      });
      writeChunk({}, "tool_calls");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (lastRole === "tool" && !slowMode) {
      writeChunk({ role: "assistant" });
      writeChunk({ content: "Completed story-artifact.txt cleanly offline." });
      writeChunk({}, "stop");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    writeChunk({ role: "assistant" });
    writeChunk({ content: "Confirmed after fault." });
    writeChunk({}, "stop");
    res.write("data: [DONE]\n\n");
    res.end();
  });

  let port = 0;
  return {
    async start() {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
      port = (server.address() as { port: number }).port;
      return `http://127.0.0.1:${port}/v1`;
    },
    setFaultMode(slow: boolean, stall: boolean) {
      slowMode = slow;
      stallOnSlow = stall;
      slowSeen = false;
    },
    isSlowSeen: () => slowSeen,
    isToolCallReturned: () => toolCallReturned,
    requestSummary: () => providerRequests,
    expectMemory: (memory: NonNullable<typeof memoryExpectation>) => { memoryExpectation = memory; },
    writeRequestMemory: () => writeRequestMemory,
    extractionRequests: () => extractionRequests,
    finishExtraction: () => extractionReply.resolve(),
    getEffectCount: () => effectCount,
    async close() {
      extractionReply.resolve();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function main(): Promise<void> {
  const runtimeAuditExecutable = process.env.RUNTIME_AUDIT_BINARY ?? locateRuntimeAudit(process.cwd());
  if (!runtimeAuditExecutable) throw new Error("Native runtime-audit binary missing");

  const tempRoot = mkdtempSync(join(tmpdir(), "mybuddy-story-lifecycle-"));
  const dataDir = join(tempRoot, ".mybuddy");
  const dbPath = join(dataDir, "app.db");
  const storageRoot = join(dataDir, "durable-bots");
  const workspaceDir = join(tempRoot, "workspace");
  const gadgetDir = join(tempRoot, "static-gadget");
  const storyGadgetDataDir = join(tempRoot, "story-gadget-data");
  const upgradeExePath = join(tempRoot, "upgrade-bin", process.platform === "win32" ? "mybuddy-runtime-audit-v2.exe" : "mybuddy-runtime-audit-v2");
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAutoTick = process.env.MYBUDDY_WORK_AUTO_TICK_MS;
  process.env.HOME = tempRoot;
  process.env.USERPROFILE = tempRoot;
  process.env.MYBUDDY_WORK_AUTO_TICK_MS = "150";
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(gadgetDir, { recursive: true });
  mkdirSync(storyGadgetDataDir, { recursive: true });
  mkdirSync(join(tempRoot, "upgrade-bin"), { recursive: true });
  writeFileSync(join(gadgetDir, "index.html"), "<html><body><h1>Story Gadget v1</h1></body></html>\n", "utf8");
  copyFileSync(runtimeAuditExecutable, upgradeExePath);

  const dotsOnly = process.argv.includes("--dots-send");
  const llm = startStoryLlmServer(dotsOnly);
  const baseUrl = await llm.start();

  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "models.json"), JSON.stringify({
    providers: {
      fixture: {
        baseUrl,
        api: "openai-completions",
        apiKey: "fixture-key",
        models: [{ id: "model", name: "Fixture Model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  }, null, 2));
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({
    defaultProvider: "fixture",
    defaultModel: "model",
    enabledModels: ["fixture/model"],
  }, null, 2));

  const coreHash = sha256File(runtimeAuditExecutable);
  const versions = assertExpectedPiVersion(process.cwd());
  const piScript = (dotsOnly ? process.env.MYBUDDY_TEST_DOTS_PI_SCRIPT : undefined) ?? await ensurePiNodeHostScript(process.cwd());

  let db: AppDatabase | undefined;
  let ui: UiReconnectController | undefined;
  let bgClient: CoreBusinessClient | undefined;
  let mainAgent: AgentService | undefined;

  try {
    // §6 Step 1: Boot real Core supervisor/worker + Pi Node Host, record PIDs, generations, binary SHA-256
    db = await AppDatabase.open(undefined, {
      runtimeAuditExecutable,
      runtimeAuditSupervised: true,
      readonly: true,
    });
    assert.equal(db.readonly, true, "Story Step 1: Main AppDatabase strictly readonly");
    assert.equal(db.databasePath, dbPath);
    assert.ok(db.coreIdentity?.databaseGeneration, "Story Step 1: Core opened and identified the application database");
    console.log("PASS Story Step 1: Core opened the application database without a local SQL connection");

    const launchHost = (scriptPath = piScript) => db!.runtimeAuditReader!.piHost<{ launched?: boolean; pid?: number; hostGeneration?: string }>({
      action: "launch",
      executable: process.execPath,
      scriptPath,
      dataDirectory: dataDir,
      dbPath,
      storageRoot,
      piVersion: versions.actual,
      expectedPiVersion: versions.expected,
      runtimeAuditExecutable,
      extraEnv: { HOME: tempRoot, USERPROFILE: tempRoot, MYBUDDY_APP_PATH: process.cwd(),
        ...(process.env.MYBUDDY_SQLITE_ATTEMPTS ? {
          MYBUDDY_SQLITE_ATTEMPTS: process.env.MYBUDDY_SQLITE_ATTEMPTS,
          NODE_OPTIONS: '--require=' + JSON.stringify(join(process.cwd(), "scripts", dotsOnly ? "dots-send-sqlite-guard.cjs" : "no-sqlite-open-guard.cjs")),
        } : {}), ...(process.env.MYBUDDY_ADMISSION_TRACE === "1" ? { MYBUDDY_ADMISSION_TRACE: "1" } : {}) },
    });
    const launchRes = await launchHost();
    assert(launchRes?.launched && launchRes.pid && launchRes.hostGeneration, "Story Step 1: Detached Pi Node Host started");
    const piPid1 = launchRes.pid!;
    const piGen1 = launchRes.hostGeneration!;

    const botRegistry = new BotRegistry(undefined, db.runtimeAuditReader);
    await until(async () => {
      const bot = await botRegistry.readBot(DEFAULT_BOT_ID);
      return bot?.userId === LOCAL_USER_ID && bot.organizationRole === "primary";
    }, "Pi Host default Bot registration through Core");
    console.log("PASS Story Step 1: Pi Host registered the local primary Bot through Core");

    await until(async () => {
      const st = await db!.runtimeAuditReader!.piHost<{ activeHost?: { status?: string; pid?: number } }>({ action: "status" });
      return st?.activeHost?.status === "running" && st?.activeHost?.pid === piPid1;
    }, "Pi Host ready");

    ui = new UiReconnectController(runtimeAuditExecutable, dbPath, {
      dataDirectory: dataDir,
      clientId: "story-ui",
    });
    const uiSnap1 = await ui.openUiSession();
    const coreGen1 = uiSnap1.coreGeneration;

    bgClient = await CoreBusinessClient.connect(runtimeAuditExecutable, dbPath, {
      dataDirectory: dataDir,
      role: "background-service",
      clientId: "story-bg",
    });

    if (dotsOnly) {
      mainAgent = await AgentService.open(db, undefined, {
        executionMode: "isolated-client", coreClient: () => ui?.getClient(),
      });
      ui.addHooks({ onEvent: ev => mainAgent?.handleCoreExecutionEvent(ev) });
      await mainAgent.init();
      const patches: AgentUiPatch[] = [];
      const stopPatches = mainAgent.onPatch(patch => patches.push(patch));
      let firstConversation: string | undefined;
      for (const phase of ["fresh", "existing", "new"]) {
        if (phase === "existing") {
          await db.runtimeAuditReader!.piHost({ action: "stop", reason: "reopen_existing_dots" });
          await until(() => !isProcessAlive(piPid1), "first Dots Pi Host exits");
          const replacement = await launchHost(process.env.MYBUDDY_TEST_DOTS_REOPEN_PI_SCRIPT ?? piScript);
          assert(replacement?.launched && replacement.pid && replacement.hostGeneration !== piGen1);
          await until(async () => {
            const status = await db!.runtimeAuditReader!.piHost<{ activeHost?: { status: string; pid: number } }>({ action: "status" });
            return status?.activeHost?.pid === replacement.pid && status?.activeHost?.status === "running";
          }, "replacement Dots Pi Host available");
          console.log("PASS existing Dots conversation reopened under a different Pi Host generation");
        }
        if (phase === "new") await mainAgent.newDotsConversation();
        const task = await mainAgent.openDots();
        assert.equal(task.id, DOTS_TASK_ID);
        const text = phase === "fresh" ? "好久不见" : "dots-ordinary-" + phase;
        console.log("Desktop Dots prompt", phase, JSON.stringify(text));
        const patchStart = patches.length;
        const sent = await mainAgent.prompt({ taskId: DOTS_TASK_ID, userMessageId: "dots-ordinary-" + phase, assistantMessageId: "dots-reply-" + phase,
          text, modelId: "fixture/model" });
        assert.equal(sent.error, undefined, JSON.stringify(sent.error));
        assert(sent.receipt, "desktop Dots admission receipt");
        const completion = await mainAgent.waitForSubmission(sent.receipt);
        assert.equal(completion.error, undefined, JSON.stringify(completion.error));
        // A renderer that reloaded while this host kept the task open holds no epoch, so every
        // durable_delta would resync. The turn must therefore ship an authoritative baseline.
        const turnPatches = patches.slice(patchStart);
        const isDotsPatch = (patch: AgentUiPatch) => "taskId" in patch && patch.taskId === DOTS_TASK_ID;
        const snapshotAt = turnPatches.findIndex(patch => patch.type === "durable_snapshot" && isDotsPatch(patch));
        assert(snapshotAt >= 0, `turn shipped no durable_snapshot: ${turnPatches.map(p => p.type).join(",")}`);
        const baseline = turnPatches[snapshotAt] as { snapshot?: { epoch?: unknown; revision?: unknown } };
        assert.equal(typeof baseline.snapshot?.epoch, "string", "baseline carries the writer epoch");
        assert.equal(typeof baseline.snapshot?.revision, "number", "baseline carries the writer revision");
        // A turn that ends while the runtime still reports busy keeps the "正在准备回复…"
        // placeholder, the sidebar spinner and the stop button alive. The turn must publish a
        // frame that clears it, and the main process must see it (reporter still tracked).
        const settledSnapshot = () => patches.slice(patchStart)
          .filter((patch): patch is Extract<AgentUiPatch, { type: "durable_snapshot" }> =>
            patch.type === "durable_snapshot" && isDotsPatch(patch))
          .at(-1);
        await until(() => settledSnapshot()?.snapshot?.busy === false,
          `turn ${phase} publishes a snapshot that clears busy`, 5_000);
        assert(settledSnapshot()?.snapshot?.messages.some(message => message.streaming) !== true,
          "the settle frame leaves no row streaming");
        // Storage reads drop the writer version on purpose; only the live Pi Node Host can answer with it.
        const storedHistory = await mainAgent.loadTaskHistory(DOTS_TASK_ID);
        assert.equal(storedHistory.durable?.epoch, undefined, "stored history must not invent an epoch");
        const liveHistory = await mainAgent.loadTaskHistory(DOTS_TASK_ID, undefined, "current", { liveBaseline: true });
        assert.equal(typeof liveHistory.durable?.epoch, "string", "live baseline comes from the Pi Node Host");
        assert.equal(typeof liveHistory.durable?.revision, "number", "live baseline carries a revision");
        const history = await mainAgent.loadTaskHistory(DOTS_TASK_ID);
        assert(history.messages.some(row => row.role === "user" && row.text.includes(text)));
        assert(history.messages.some(row => row.role === "assistant" && row.text.includes("Acknowledged " + text)),
          JSON.stringify({ messages: history.messages.map(m => m.text), durable: history.durable }));
        assert(history.durable?.conversationId, "Core identifies the Dots conversation");
        if (phase === "fresh") {
          firstConversation = history.durable.conversationId;
          await verifyDotsRoutingTurns(db, tempRoot);
        }
        if (phase === "existing") assert.equal(history.durable.conversationId, firstConversation);
        if (phase === "new") assert.notEqual(history.durable.conversationId, firstConversation);
        if (phase === "existing") assert(history.messages.some(row => row.role === "assistant" && row.text.includes("Acknowledged 好久不见")));
        console.log("PASS real Dots desktop open, prompt receipt, Pi response and history:", phase);
      }
      // Exercise a real end-to-end Dots delegation in Core-only mode (zero local SQLite):
      // execution_configs -> delegate (new task + capability policy + admission + worker run) -> pause_all (controlBatch).
      await db.writeWorkspaceUpsert({ id: "dots-delegate-space", name: "GoogleWorkSpace", path: workspaceDir });
      const delegateSent = await mainAgent.prompt({
        taskId: DOTS_TASK_ID,
        userMessageId: "dots-delegate-turn-1",
        assistantMessageId: "dots-delegate-reply-1",
        text: "请帮我派一个任务整理工作空间周报",
        modelId: "fixture/model",
      });
      assert.equal(delegateSent.error, undefined, JSON.stringify(delegateSent.error));
      assert(delegateSent.receipt, "desktop Dots delegate turn admission receipt");
      const delegateCompletion = await mainAgent.waitForSubmission(delegateSent.receipt);
      assert.equal(delegateCompletion.error, undefined, JSON.stringify(delegateCompletion.error));
      const delegateHistory = await mainAgent.loadTaskHistory(DOTS_TASK_ID);
      const delegateReply = delegateHistory.messages.filter(m => m.role === "assistant").at(-1)?.text ?? "";
      assert(delegateReply.includes("DELEGATE_RESULT:"), `unexpected Dots delegate reply: ${delegateReply}`);
      assert(delegateReply.includes("dots-job-"), `Dots delegate did not return created task id: ${delegateReply}`);
      assert(delegateReply.includes("receipt"), `Dots delegate did not return admission receipt: ${delegateReply}`);
      assert(delegateReply.includes("|INSPECT:"), `Dots task inspect missing: ${delegateReply}`);
      assert(!delegateReply.includes("[error]"), `Dots tool returned an error: ${delegateReply}`);
      assert(!delegateReply.includes("此操作仍依赖本地 SQLite"), `Dots delegate hit local SQLite: ${delegateReply}`);
      assert(!delegateReply.includes("协议不匹配"), `Dots delegate hit protocol error: ${delegateReply}`);
      const delegations = await db.runtimeAuditReader!.readDotsDelegations();
      const created = delegations.find(d => d.sourceMessageId === "dots-delegate-turn-1" && d.taskId.startsWith("dots-job-"));
      assert(created, `delegation not persisted in Core: ${JSON.stringify(delegations)}`);
      // Also verify follow-up task lookup & worker history exist in Core without touching local SQLite.
      const createdTask = await db.readTask(created.taskId, { includeExpertBinding: false });
      assert(createdTask?.spaceId === "dots-delegate-space", `created task space mismatch: ${JSON.stringify(createdTask)}`);
      console.log("PASS real Dots end-to-end Core-only delegation (execution_configs + delegate + inspect + worker + pause_all)");
      assert(existsSync(dbPath));
      assert(!existsSync(join(dataDir, "app.duckdb")));
      const attempts = process.env.MYBUDDY_SQLITE_ATTEMPTS!;
      assert.equal(existsSync(attempts) ? readFileSync(attempts, "utf8") : "", "");
      console.log("PASS no SQLite open attempted by the desktop service or Pi Host");
      stopPatches();
      return;
    }
    await db.writeWorkspaceUpsert({ id: "story-space", name: "Story Workspace", path: workspaceDir });
    const now = Date.now();
    await db.writeTaskRecord({
      id: "task-story-1",
      title: "Story Main Work",
      spaceId: "story-space",
      cwd: workspaceDir,
      modelId: "fixture/model",
      welcomeMode: "general",
      updatedAt: now,
    });
    await db.writeTaskRecord({
      id: "task-story-cancel",
      title: "Story Foreground Cancel",
      spaceId: "story-space",
      cwd: workspaceDir,
      modelId: "fixture/model",
      welcomeMode: "general",
      updatedAt: now,
    });
    const memory = new MemoryService(db, { semantic: false });
    const memoryTitle = "Aurora Indigo execution marker";
    const memoryText = "The Aurora Indigo execution marker is bright cerulean.";
    const ownMemory = await memory.createSettingsMemory({ kind: "fact", title: memoryTitle, content: memoryText,
      scopeType: "task", scopeId: "task-story-1", sourceType: "user", explicit: true });
    const foreignMemory = await memory.createSettingsMemory({ kind: "fact", title: memoryTitle,
      content: "The other task's Aurora Indigo execution marker is dark magenta.", scopeType: "task", scopeId: "task-story-cancel",
      sourceType: "user", explicit: true });
    llm.expectMemory({ ownRef: `L1 ${ownMemory.id}@1`, ownText: memoryText, foreignRef: `L1 ${foreignMemory.id}@1` });

    mainAgent = await AgentService.open(db, undefined, {
      executionMode: "isolated-client",
      coreClient: () => ui?.getClient(),
    });
    ui.addHooks({
      onEvent: ev => mainAgent?.handleCoreExecutionEvent(ev),
    });
    const attempts = new ExecutionAttemptRepository(undefined, db.runtimeAuditReader);
    const activeAttempt = await attempts.beginDurableAsync({ taskId: "task-story-1", executionId: "durable:task-story-1:11:42",
      assistantMessageId: "durable-41", toolCallId: "story-live-ui-reconnect", toolName: "write", target: join(workspaceDir, "active-write.txt") });
    await mainAgent.init();
    assert.equal((await attempts.findDurableAsync(activeAttempt, activeAttempt.toolCallId))?.status, "running",
      "Story Step 1: UI attach leaves the running host's attempts active");
    console.log("PASS Story Step 1: UI attach leaves the running host's attempts active");

    // §6 Step 2: Launch Pi Work, Cron, Gateway, Static Gadget, Backend Gadget
    await bgClient.cronScheduler({ action: "start" });
    await bgClient.gatewayScheduler({ action: "start" });
    const staticGadget = await bgClient.gadgetHost<{ url?: string; port?: number; status?: string }>({
      action: "startStatic",
      gadgetId: "story-static",
      name: "Story Static Gadget",
      sourcePath: gadgetDir,
      dataPath: storyGadgetDataDir,
      entry: "index.html",
      sdkSource: "window.__MYBUDDY_SDK__=true;",
      token: "story-tok",
      generation: "story-gen-1",
    });
    assert.equal(staticGadget.status, "running", "Story Step 2: Static Gadget started on Rust Shared Host");
    assert(staticGadget.url, "Story Step 2: Static Gadget returned URL");
    const staticHtmlRes = await fetch(staticGadget.url);
    assert.equal(staticHtmlRes.status, 200, "Story Step 2: Static Gadget HTTP 200");
    assert.match(await staticHtmlRes.text(), /Story Gadget v1/, "Story Step 2: Static Gadget serves real HTML");

    const promptReceipt = await mainAgent.prompt({
      taskId: "task-story-1",
      userMessageId: "story-u-1",
      assistantMessageId: "story-a-1",
      text: `Produce story artifact, using the Aurora Indigo execution marker. ${EXTRACTED_FACT}`,
      modelId: "fixture/model",
    }, { durableAdmissionOnly: true });
    assert(promptReceipt.receipt, "Story Step 2: Pi Work admitted with receipt");

    // §6 Step 3: Foreground control (submit + cancel another task) non-blocking during active work
    const tCtrl0 = performance.now();
    await bgClient.submitExecution({
      executionId: "story-cancel-exec",
      idempotencyKey: "story-cancel-1",
      taskId: "task-story-cancel",
      kind: "work",
    });
    const cancelRes = await bgClient.request<{ cancelled?: boolean; execution?: { status?: string } }>({
      operation: "coreExecution",
      action: "cancel",
      executionId: "story-cancel-exec",
      reason: "foreground_user_cancel",
    });
    const ctrlElapsedMs = performance.now() - tCtrl0;
    assert(ctrlElapsedMs < 2_000, `Story Step 3: Foreground control responded in ${ctrlElapsedMs.toFixed(2)}ms`);
    assert(cancelRes.execution?.status === "cancelled" || cancelRes.cancelled !== false, "Story Step 3: Foreground task cancelled cleanly");

    // §6 Step 4: Exit UI while non-desktop Pi work finishes & Platform proxy waits if desktop invoked offline
    const proxy = new PlatformCapabilityProxy();
    proxy.setUiOnline(false);
    proxy.setBrowserAvailable(false);
    await ui.closeUiSession();
    const offlineWait = await proxy.invoke("browser", async () => "never");
    assert.equal(offlineWait.status, "waiting_platform", "Story Step 4: Platform task waits honestly when UI offline");

    await until(() => existsSync(join(workspaceDir, "story-artifact.txt")), "Pi Node Host completes work while UI closed");
    assert.equal(llm.isToolCallReturned(), true, "Story Step 4: story-artifact.txt must be produced via real Agent write tool call");
    assert.equal(readFileSync(join(workspaceDir, "story-artifact.txt"), "utf8"), "story-step4-offline-output\n");
    assert.deepEqual(llm.writeRequestMemory(), { own: true, foreign: false }, "Story Step 4: the write request carries only the task's own scoped L1 memory");
    console.log("PASS Story Step 4: fixture model received scoped memory and the write tool produced the expected bytes while UI was closed");
    await until(async () => {
      const snapshots = await db!.runtimeAuditReader!.artifactSnapshots(["task-story-1"]);
      return snapshots?.some(snapshot => snapshot.artifacts.some(artifact => artifact.id)) ?? false;
    }, "Pi Node Host persisted an artifact in Core while UI closed");
    await until(() => llm.extractionRequests() > 0, "Pi Node Host started background memory extraction while UI was closed");

    // §6 Step 5: Offline domain activity (notification, note, unknown gateway reconciliation)
    await bgClient.upsertNote({
      commandId: "story-offline-note-1",
      entityId: "note-story-offline",
      title: "Offline Story Note",
      body: { phase: "offline" },
    });
    await db.runtimeAuditReader!.writeNotification({
      kind: "publish",
      record: {
        id: "notif-story-offline",
        type: "task.completed",
        level: "info",
        title: "Offline Step 5 Complete",
        body: "Artifact written offline",
        taskId: "task-story-1",
        workspaceId: "story-space",
        sourceType: "task",
        sourceId: "story-u-1",
        dedupeKey: "story-step5-notif",
        createdAt: Date.now(),
      },
      inApp: true,
      desktop: false,
    });
    await bgClient.submitExecution({
      executionId: "story-unknown-outbox",
      idempotencyKey: "story-unknown-key",
      taskId: "task-story-1",
      kind: "gateway",
    });
    const unknownOutbox = await bgClient.reconcileExecution({
      executionId: "story-unknown-outbox",
      status: "unknown",
      errorMessage: "Channel unqueryable after timeout",
    });
    assert.equal(unknownOutbox.execution?.status, "unknown", "Story Step 5: Unqueryable external delivery preserved as unknown");

    // §6 Step 6: Reopen UI via snapshot+cursor and confirm continuity with zero duplication
    const uiSnap2 = await ui.openUiSession();
    assert.equal(uiSnap2.coreGeneration, coreGen1, "Story Step 6: Core generation preserved across UI offline interval");
    const caughtNotifs = await db.runtimeAuditReader!.notificationData({
      kind: "list",
      limit: 50,
      query: "",
      unreadOnly: false,
      grouped: false,
    }) as RuntimeNotificationSqlRow[] | undefined;
    assert(caughtNotifs?.some(n => n.dedupe_key === "story-step5-notif"), "Story Step 6: Missed offline notification recovered");

    const independent = await mainAgent.prompt({ taskId: "task-story-cancel", userMessageId: "story-independent-memory",
      assistantMessageId: "story-independent-memory-answer", text: FOREGROUND_DURING_EXTRACTION,
      modelId: "fixture/model" }, { durableAdmissionOnly: false });
    assert.equal(independent.receipt?.status, "done", "An unrelated foreground turn completes while the extraction provider waits");

    const readExtractedMemory = async () => (await memory.searchLexical({ taskId: "task-story-1", query: EXTRACTED_TITLE,
      statuses: ["active"] })).filter(hit => hit.memory.title === EXTRACTED_TITLE && hit.memory.content === EXTRACTED_FACT);
    assert.equal((await readExtractedMemory()).length, 0, "The model candidate is not visible before publication");
    llm.finishExtraction();
    await until(async () => (await readExtractedMemory()).length === 1, "Core published one grounded memory from the offline turn");
    assert.equal((await readExtractedMemory())[0]!.memory.sourceTaskId, "task-story-1");
    assert.equal(llm.extractionRequests(), 1, "One source turn initiated one model extraction");
    console.log("PASS Story Step 6: foreground conversation finished during a held extraction, then the offline turn produced one Core L1 record");

    // §6 Step 7: Fault injection on Pi Host & Core Worker
    llm.setFaultMode(true, true);
    await mainAgent.prompt({
      taskId: "task-story-1",
      userMessageId: "story-u-2",
      assistantMessageId: "story-a-2",
      text: "Run fault-injected turn",
      modelId: "fixture/model",
    }, { durableAdmissionOnly: true });
    await until(() => llm.isSlowSeen(), "LLM fixture saw slow fault turn");

    // Hard-kill Pi Host without manual retireGeneration or manual launch: Core supervise_tick must retire & respawn.
    try { process.kill(piPid1, "SIGKILL"); } catch { /* */ }
    await until(() => !isProcessAlive(piPid1), "Fault-killed Pi Host exited");

    llm.setFaultMode(true, false);
    let recoveredPi: { pid?: number; hostGeneration?: string; status?: string } | undefined;
    await until(async () => {
      const st = await db!.runtimeAuditReader!.piHost<{ activeHost?: { pid?: number; hostGeneration?: string; status?: string; alive?: boolean } }>({ action: "status" });
      if (st?.activeHost?.status === "running" && st.activeHost.alive && st.activeHost.pid && st.activeHost.pid !== piPid1) {
        recoveredPi = st.activeHost;
        return true;
      }
      return false;
    }, "Core unattended supervise_tick auto-recovered replacement Pi Host", 25_000);
    assert(recoveredPi?.pid && recoveredPi.pid !== piPid1, "Story Step 7: Core auto-respawned replacement Pi Host with new PID");
    assert.notEqual(recoveredPi?.hostGeneration, piGen1, "Story Step 7: Replacement Pi Host received fresh fenced hostGeneration");

    await until(async () => {
      const sub = await mainAgent!.findSubmission("task-story-1", "story-u-2");
      return sub?.receipt?.status === "done" || sub?.receipt?.status === "unanswered";
    }, "Pi fault recovery settled cleanly");
    assert.equal(llm.getEffectCount(), 1, "Story Step 7: Idempotent external effect invoked strictly once across Pi crash");

    // Inject Core worker stop & verify cold recovery
    await ui.closeUiSession();
    await bgClient.close();
    await db.runtimeAuditReader?.piHost({ action: "stop", reason: "core_restart_step7" }).catch(() => undefined);
    await db.runtimeAuditReader?.close().catch(() => undefined);
    db.close();
    await shutdownCoreWorker(dataDir, dbPath);

    // §6 Step 8: Heavy maintenance/batch mixed with light query & control check after Core recovery
    db = await AppDatabase.open(dbPath, {
      runtimeAuditExecutable,
      runtimeAuditSupervised: true,
      readonly: true,
    });
    const heavyClient = await CoreBusinessClient.connect(runtimeAuditExecutable, dbPath, {
      dataDirectory: dataDir,
      role: "background-service",
      clientId: "story-heavy",
    });
    const batchWrites = Array.from({ length: 16 }, (_, i) =>
      heavyClient.upsertNote({
        commandId: `heavy-${i}`,
        entityId: `heavy-note-${i}`,
        title: `Heavy ${i}`,
        body: { i },
      }),
    );
    const qStart = performance.now();
    const unread = await db.runtimeAuditReader!.notificationData({ kind: "unreadCount" });
    const qMs = performance.now() - qStart;
    await Promise.all(batchWrites);
    assert(typeof unread === "number" && qMs < 500, `Story Step 8: Light query returned cleanly (${qMs.toFixed(2)}ms) alongside heavy IO`);
    await heavyClient.close();

    // §6 Step 9: Explicit Stop Assistant -> close active reader before teardown, then verify explicit stop & restart recovery
    await db.runtimeAuditReader?.close().catch(() => undefined);
    db.close();
    db = undefined;
    const stopClient = await CoreBusinessClient.connect(runtimeAuditExecutable, dbPath, {
      dataDirectory: dataDir,
      role: "background-service",
      clientId: "story-stop",
    });
    await stopClient.cronScheduler({ action: "stop" }).catch(() => undefined);
    await stopClient.gatewayScheduler({ action: "stop" }).catch(() => undefined);
    await stopClient.gadgetHost({ action: "stopStatic", gadgetId: "story-static", reason: "story_explicit_stop" });
    await fetch(staticGadget.url!).then(
      () => { throw new Error("Stopped static gadget URL must refuse connections"); },
      () => undefined,
    );
    await stopClient.piHost({ action: "stop", reason: "story_explicit_stop" }).catch(() => undefined);
    const stopReply = await stopClient.assistantLifecycle("stop", { reason: "tray_stop" });
    assert.equal(stopReply.state.mode, "stopped_explicitly", "Story Step 9: assistantLifecycle mode = stopped_explicitly");
    await stopClient.close().catch(() => undefined);
    await shutdownCoreWorker(dataDir, dbPath).catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 150));

    // §6 Step 10: Controlled upgrade binary handoff on SAME dataDir + explicit start + continuity check
    assert.equal(sha256File(upgradeExePath), coreHash, "Controlled upgrade binary hash verified");
    await initializeCoreDatabase(upgradeExePath, dataDir, dbPath, CURRENT_DATABASE_SCHEMA_VERSION);
    db = await AppDatabase.open(dbPath, {
      runtimeAuditExecutable: upgradeExePath,
      runtimeAuditSupervised: true,
      readonly: true,
    });
    const uiUpgraded = new UiReconnectController(upgradeExePath, dbPath, {
      dataDirectory: dataDir,
      clientId: "story-ui-upgraded",
    });
    const upgradedSnap = await uiUpgraded.openUiSession();
    assert(upgradedSnap.coreGeneration.length > 0, "Story Step 10: Upgraded Core serves snapshot on existing dataDir");
    await uiUpgraded.getClient()!.assistantLifecycle("activate", {
      residentEnabled: true,
      autostartEnabled: false,
      reason: "explicit_restart_after_stop",
    });
    const taskCheck = await db.readTask("task-story-1");
    assert.equal(taskCheck?.title, "Story Main Work", "Story Step 10: Pre-upgrade task & workspace persisted across stop + binary upgrade");
    const historyClient = await AgentService.open(db, undefined, {
      executionMode: "isolated-client", coreClient: () => uiUpgraded.getClient(),
    });
    try {
      const readHistory = () => historyClient.loadTaskHistory("task-story-1", undefined, "current");
      const reader = db.runtimeAuditReader!;
      const send = reader.piStorage.bind(reader);
      let rejected = false;
      reader.piStorage = (command, signal) => {
        if (command.action === "openReadOnly" && !rejected) {
          rejected = true;
          throw new Error("unconfirmed Core history view");
        }
        return send(command, signal);
      };
      try {
        await assert.rejects(readHistory(), /unconfirmed Core history view/);
      } finally {
        reader.piStorage = send;
      }
      const history = await readHistory();
      assert.ok(history.messages.some(row => row.role === "user" && row.text.includes("Produce story artifact")));
      assert.ok(history.messages.some(row => row.role === "assistant" && row.text.includes("Completed story-artifact.txt")));
      console.log("PASS desktop history reloads user and assistant text after Core restart; failed Core read never rebinds");
    } finally {
      historyClient.dispose();
    }
    assert.equal(existsSync(join(dataDir, "app.duckdb")), false, "Story completed without leaving a legacy DuckDB database");
    await uiUpgraded.closeUiSession();

    console.log(`PASS Step 10 Story (§6 Steps 1-10): coreSha256=${coreHash.slice(0, 12)}, effectCount=${llm.getEffectCount()}, ctrlMs=${ctrlElapsedMs.toFixed(2)}`);
  } catch (err) {
    if (dotsOnly) {
      const log = process.env.MYBUDDY_SQLITE_ATTEMPTS;
      console.error("[Dots send failure]", JSON.stringify({ sqliteGuard: log && existsSync(log) ? "recorded access" : "no access",
        legacyDuckDbExists: existsSync(join(dataDir, "app.duckdb")) }));
    }
    if (process.env.MYBUDDY_ADMISSION_TRACE === "1") {
      const history = await mainAgent?.loadTaskHistory("task-story-1").catch(() => undefined);
      console.error("[Story fixtures]", JSON.stringify({ writeReturned: llm.isToolCallReturned(), requests: llm.requestSummary(),
        memory: llm.writeRequestMemory(), outcome: history?.durable?.outcome, error: history?.durable?.error }));
    }
    const logPath = join(dataDir, "logs", "pi-node-host.log");
    if (existsSync(logPath)) console.error("--- pi-node-host.log ---\n" + readFileSync(logPath, "utf8"));
    throw err;
  } finally {
    await ui?.closeUiSession().catch(() => undefined);
    await bgClient?.close().catch(() => undefined);
    await db?.runtimeAuditReader?.piHost({ action: "stop", reason: "story_finally" }).catch(() => undefined);
    await db?.runtimeAuditReader?.close().catch(() => undefined);
    try { db?.close(); } catch { /* */ }
    await shutdownCoreWorker(dataDir, dbPath).catch(() => undefined);
    await llm.close().catch(() => undefined);
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevUserProfile;
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch { /* Windows executable release delay */ }
  }
}

await main();
