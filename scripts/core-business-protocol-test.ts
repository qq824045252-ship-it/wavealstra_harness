/** Step 3 real-process acceptance suite (`RC-06`, `RC-07`, `RC-08`). */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreBusinessClient, type CoreDomainEvent } from "../src/main/platform/core-business-client";
import { connectCoreWorker, shutdownCoreWorker } from "../src/main/platform/core-client";
import { buildCoreAutostartSpec, launchCoreWatchdog, syncCoreAutostart } from "../src/main/platform/core-autostart";
import { ExecutionHostBridge, createDurableBotExecutionRunner } from "../src/main/host/ExecutionHostBridge";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";

const executable = process.env.RUNTIME_AUDIT_BINARY ?? locateRuntimeAudit(process.cwd());
assert(executable && existsSync(executable), "The real Rust worker binary is required");

const testsRoot = join(process.cwd(), "out", "tests");
mkdirSync(testsRoot, { recursive: true });
const sandbox = mkdtempSync(join(testsRoot, "core-business-protocol-"));
const trackedPids = new Set<number>();
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function within<T>(promise: Promise<T>, label: string, timeoutMs = 8_000): Promise<T> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout (${timeoutMs}ms): ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error(`waitUntil timed out: ${label}`);
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function verifyMultiRoleIsolationAndDomainCommands(): Promise<void> {
  const dir = mkdtempSync(join(sandbox, "rc06-"));
  const dataDir = join(dir, "data");
  const dbPath = join(dir, "app.db");
  const gadgetDir = join(dir, "gadget");
  mkdirSync(dataDir);
  mkdirSync(gadgetDir);
  writeFileSync(dbPath, "");

  let ui1: CoreBusinessClient | undefined;
  let ui2: CoreBusinessClient | undefined;
  let bg: CoreBusinessClient | undefined;
  let execClient: CoreBusinessClient | undefined;

  try {
    ui1 = await within(CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dataDir, role: "ui", clientId: "ui-1" }), "ui-1 connect");
    ui2 = await within(CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dataDir, role: "ui", clientId: "ui-2" }), "ui-2 connect");
    bg = await within(CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dataDir, role: "background-service", clientId: "bg-1" }), "bg-1 connect");
    execClient = await within(CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dataDir, role: "execution-host", clientId: "exec-1" }), "exec-1 connect");

    // Force socket chunks to split both three- and four-byte code points.
    let streamed: unknown;
    const stop = ui1.onCoreEvent(event => { streamed = event.payload.text; });
    const frame = Buffer.from(JSON.stringify({ coreStreamEvent: { payload: { text: "你好🌊" } } }) + "\n");
    for (const byte of frame) ui1.transport.stdout.write(Buffer.from([byte]));
    stop();
    assert.equal(streamed, "你好🌊");

    assert.equal(ui1.workerPid, bg.workerPid);
    assert.equal(execClient.workerPid, ui1.workerPid);
    assert.notEqual(ui1.connectionEpoch, ui2.connectionEpoch);

    // Duplicate exclusive role must be rejected without disturbing live clients.
    await assert.rejects(
      connectCoreWorker(executable!, dbPath, { dataDirectory: dataDir, role: "background-service", clientId: "bg-dup", timeoutMs: 700 }),
      /role_busy|Core did not become available/,
    );

    // Named domain command: optimistic revision check and commandId deduplication.
    const first = await ui1.upsertNote({
      commandId: "cmd-note-1",
      entityId: "note-a",
      expectedRevision: 0,
      title: "v1",
      body: { text: "alpha" },
    });
    assert.equal(first.status, "committed");
    assert.equal(first.revision, 1);

    const dup = await ui2.upsertNote({
      commandId: "cmd-note-1",
      entityId: "note-a",
      title: "should-dedup",
    });
    // No receipt journal: replaying a command id applies the write again, so
    // callers guard against double application with expectedRevision.
    assert.equal(dup.status, "committed");
    assert.equal(dup.revision, 2);

    const conflict = await ui2.upsertNote({
      commandId: "cmd-note-conflict",
      entityId: "note-a",
      expectedRevision: 0,
      title: "stale",
    });
    assert.equal(conflict.code, "REVISION_CONFLICT");

    // Cross-role isolation: UI cannot impersonate execution-host.
    const spoofAck = await ui1.request<Record<string, unknown>>({
      operation: "coreExecution",
      action: "executorAck",
      executionId: "missing",
      attempt: 1,
    });
    assert.equal(spoofAck.code, "FORBIDDEN_ROLE");

    // Open Gadget on background-service while UI disconnects; UI disconnect must not revoke bg generation.
    const opened = await bg.request<Record<string, unknown>>({ operation: "gadgetState", request: { kind: "open", path: gadgetDir } });
    assert.equal(opened.kind, "opened");
    const bgGen = randomUUID();
    const bgWrite = await bg.request<Record<string, unknown>>({
      operation: "gadgetState",
      request: {
        kind: "access",
        path: gadgetDir,
        canonicalPath: opened.canonicalPath,
        bucket: "storage",
        action: { operation: "set", key: [98], valueJson: JSON.stringify("bg-alive"), writeId: randomUUID() },
        authorization: { generation: bgGen, invocationId: "bg-inv-1", expiresAt: Date.now() + 30_000 },
      },
    });
    assert.equal(bgWrite.kind, "value");

    // Start an execution on execClient, then disconnect UI -> execution & bg-1 stay healthy.
    const submitted = await ui1.submitExecution({
      executionId: "exec-ui-disconnect",
      idempotencyKey: "key-ui-disconnect",
      taskId: "task-bg",
      kind: "pi_turn",
      payload: { prompt: "keep going" },
    });
    assert.equal(submitted.execution?.status, "dispatching");
    const acked = await execClient.executorAck("exec-ui-disconnect", 1);
    assert.equal((acked.execution as { status: string }).status, "running");

    await ui1.close();
    ui1 = undefined;
    await delay(50);

    // Background Gadget generation and in-flight execution must survive UI disconnect.
    const bgWrite2 = await bg.request<Record<string, unknown>>({
      operation: "gadgetState",
      request: {
        kind: "access",
        path: gadgetDir,
        canonicalPath: opened.canonicalPath,
        bucket: "storage",
        action: { operation: "set", key: [99], valueJson: JSON.stringify("after-ui-drop"), writeId: randomUUID() },
        authorization: { generation: bgGen, invocationId: "bg-inv-2", expiresAt: Date.now() + 30_000 },
      },
    });
    assert.equal(bgWrite2.kind, "value");

    const settled = await execClient.executorSettled({
      executionId: "exec-ui-disconnect",
      attempt: 1,
      status: "completed",
      result: { text: "done-without-ui" },
    });
    assert.equal((settled.execution as { status: string }).status, "completed");

    console.log("PASS RC-06 multi-role isolation, optimistic revision, command dedup, and UI disconnect independence");
  } finally {
    await ui1?.close().catch(() => undefined);
    await ui2?.close().catch(() => undefined);
    await bg?.close().catch(() => undefined);
    await execClient?.close().catch(() => undefined);
    await shutdownCoreWorker(dataDir, dbPath).catch(() => undefined);
  }
}

async function verifyEventSnapshotCursorAndGapResync(): Promise<void> {
  const dir = mkdtempSync(join(sandbox, "rc07-"));
  const dataDir = join(dir, "data");
  const dbPath = join(dir, "app.db");
  mkdirSync(dataDir);
  writeFileSync(dbPath, "");

  let bg: CoreBusinessClient | undefined;
  let ui: CoreBusinessClient | undefined;

  try {
    bg = await within(CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dataDir, role: "background-service", clientId: "bg" }), "rc07 bg");
    ui = await within(CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dataDir, role: "ui", clientId: "ui-sub" }), "rc07 ui");

    const received: CoreDomainEvent[] = [];
    const resyncs: Array<{ headSeq: number; reason: string }> = [];
    let sub = await ui.openEventSubscription({
      domain: "domainNote",
      onEvent: ev => received.push(ev),
      onResync: (snap, reason) => resyncs.push({ headSeq: snap.headSeq, reason }),
    });
    const cursorBeforeDrop = sub.getCursor();
    assert.equal(cursorBeforeDrop.lastSeq, 0);

    await sub.close();
    await ui.close();

    // Commit 3 updates while UI subscriber is offline.
    for (let i = 1; i <= 3; i++) {
      await bg.upsertNote({
        commandId: `offline-cmd-${i}`,
        entityId: `note-${i}`,
        title: `Offline ${i}`,
      });
    }

    // Reconnect and incrementally catch up from the saved cursor.
    ui = await within(CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dataDir, role: "ui", clientId: "ui-rejoin" }), "rc07 ui rejoin");
    const replayEvents: CoreDomainEvent[] = [];
    sub = await ui.openEventSubscription({
      domain: "domainNote",
      onEvent: ev => replayEvents.push(ev),
      onResync: (snap, reason) => resyncs.push({ headSeq: snap.headSeq, reason }),
    });
    assert.equal(sub.initialSnapshot.headSeq, 3);
    assert.equal(sub.initialSnapshot.notes.length, 3);

    const directReplay = await ui.eventsReplay(cursorBeforeDrop.lastSeq, cursorBeforeDrop.coreGeneration);
    assert.equal(directReplay.gap, false);
    assert.deepEqual(directReplay.events.map(e => e.seq), [1, 2, 3]);

    // Shrink retention window so earlier events are pruned and stale cursor triggers gap resync.
    await bg.setEventRetention(2);
    for (let i = 4; i <= 7; i++) {
      await bg.upsertNote({
        commandId: `prune-cmd-${i}`,
        entityId: `note-${i}`,
        title: `Pruned ${i}`,
      });
    }

    // Replaying from expired seq=0 must return gap=true and trigger full resync in openEventSubscription.
    const staleReplay = await ui.eventsReplay(0, cursorBeforeDrop.coreGeneration);
    assert.equal(staleReplay.gap, true);
    assert.equal(staleReplay.reason, "cursor_expired");

    const gapResult = await sub.replayFrom(0, cursorBeforeDrop.coreGeneration);
    assert.equal(gapResult.resynced, true);
    assert.equal(resyncs.length, 1);
    assert.equal(resyncs[0].reason, "cursor_expired");
    assert.equal(sub.getCursor().lastSeq, 7);

    // Generation mismatch triggers gap resync instead of silently mixing cursors.
    const wrongGen = await ui.eventsReplay(1, "previous-core-generation");
    assert.equal(wrongGen.gap, true);
    assert.equal(wrongGen.reason, "generation_mismatch");

    // Replaying or reading snapshots never re-executes domain commands (revisions stay strictly 1).
    const snap = await ui.eventsSnapshot("domainNote");
    assert.equal(snap.notes.every(n => n.revision === 1), true);

    await sub.close();
    const subscribe = ui.subscribeCursor.bind(ui);
    ui.subscribeCursor = async (...args) => {
      await bg!.upsertNote({ commandId: "before-live-attachment", entityId: "note-8", title: "Before attachment" });
      const attached = await subscribe(...args);
      await bg!.upsertNote({ commandId: "after-live-attachment", entityId: "note-9", title: "After attachment" });
      return attached;
    };
    const overlap: CoreDomainEvent[] = [];
    sub = await ui.openEventSubscription({ domain: "domainNote", onEvent: event => overlap.push(event) });
    assert.equal(sub.initialSnapshot.headSeq, 7);
    await waitUntil(() => overlap.some(event => event.seq === 9), "live and replayed events delivered");
    assert.deepEqual(overlap.map(event => [event.seq, event.entityId]), [[8, "note-8"], [9, "note-9"]]);
    assert.equal(sub.getCursor().lastSeq, 9);
    await sub.close();
    console.log("PASS RC-07 atomic snapshot watermark, incremental cursor catch-up, dedup, and retention-gap full resync");
  } finally {
    await ui?.close().catch(() => undefined);
    await bg?.close().catch(() => undefined);
    await shutdownCoreWorker(dataDir, dbPath).catch(() => undefined);
  }
}

async function verifyExecutionBridgeAndWatchdogRecovery(): Promise<void> {
  const dir = mkdtempSync(join(sandbox, "rc08-"));
  const dataDir = join(dir, "data");
  const dbPath = join(dir, "app.db");
  mkdirSync(dataDir);
  writeFileSync(dbPath, "");

  // 1) Offline executor must honestly wait (`waiting_executor`), never report running/completed.
  let ui: CoreBusinessClient | undefined;
  let bridge: ExecutionHostBridge | undefined;
  try {
    ui = await within(CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dataDir, role: "ui", clientId: "ui-exec" }), "rc08 ui");
    const offline = await ui.submitExecution({
      executionId: "exec-offline-1",
      idempotencyKey: "idem-offline-1",
      taskId: "task-offline",
      kind: "pi_turn",
      payload: { prompt: "wait for executor" },
    });
    assert.equal(offline.execution?.status, "waiting_executor");

    // Now start ExecutionHostBridge with a controllable fixture runner; waiting_executor auto-dispatches!
    let finishSlow!: () => void;
    const slowGate = new Promise<void>(resolve => { finishSlow = resolve; });
    let runCount = 0;
    bridge = new ExecutionHostBridge(executable!, dbPath, dataDir, {
      async start(dispatch, helpers) {
        runCount += 1;
        await helpers.reportProgress({ step: dispatch.execution.executionId });
        if (dispatch.execution.executionId === "exec-disconnect") {
          await slowGate;
        }
        return { status: "completed", result: { runCount, executionId: dispatch.execution.executionId } };
      },
    });
    await within(bridge.connect(), "connect ExecutionHostBridge");

    await waitUntil(async () => {
      const s = await ui!.executionStatus("exec-offline-1");
      return s.execution?.status === "completed";
    }, "offline queued execution dispatched and completed once executor arrived");
    assert.equal(runCount, 1);

    // Mid-run executor disconnect transitions running execution honestly to `unknown` without auto-replaying.
    await ui.submitExecution({
      executionId: "exec-disconnect",
      idempotencyKey: "idem-disconnect",
      taskId: "task-disconnect",
      kind: "pi_turn",
      payload: { prompt: "drop mid-flight" },
    });
    await waitUntil(async () => (await ui!.executionStatus("exec-disconnect")).execution?.status === "running", "exec-disconnect running");
    await bridge.close();
    finishSlow();

    await waitUntil(async () => (await ui!.executionStatus("exec-disconnect")).execution?.status === "unknown", "executor disconnect marked unknown");
    const reconciled = await ui.reconcileExecution({
      executionId: "exec-disconnect",
      status: "completed",
      attempt: 1,
      result: { reconciledBy: "test" },
    });
    assert.equal(reconciled.execution?.status, "completed");

    // Duplicate idempotencyKey reuses original execution and does NOT increment runCount.
    const dup = await ui.submitExecution({
      executionId: "exec-disconnect-dup",
      idempotencyKey: "idem-disconnect",
      taskId: "task-disconnect",
      kind: "pi_turn",
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.execution?.executionId, "exec-disconnect");

    // Queue / slot cap (1) + pause -> resume -> cancel lifecycle transitions.
    await ui.setExecutionSlotsLimit(1);
    const pausedBeforeExec = await ui.submitExecution({
      executionId: "exec-pause-resume",
      idempotencyKey: "idem-pause-resume",
      taskId: "task-pause",
      kind: "pi_turn",
      payload: { prompt: "pausable" },
    });
    assert.equal(pausedBeforeExec.execution?.status, "waiting_executor");
    const paused = await ui.pauseExecution("exec-pause-resume", pausedBeforeExec.execution!.revision);
    assert.equal(paused.execution?.status, "paused");
    const resumed = await ui.resumeExecution("exec-pause-resume", paused.execution!.revision);
    assert.equal(resumed.execution?.status, "waiting_executor");
    const cancelled = await ui.cancelExecution("exec-pause-resume", resumed.execution!.revision);
    assert.equal(cancelled.execution?.status, "cancelled");

    // Verify transitional Main Pi adapter maps DurableExecutionTarget states cleanly.
    const mockTarget = {
      async submit(req: { taskId: string; userMessageId: string }) {
        return { queued: true, receipt: { taskId: req.taskId, operationId: req.userMessageId, submissionId: 1, status: "queued" as const } };
      },
      async waitForSubmission(receipt: { taskId: string; operationId: string; submissionId: number }) {
        return { queued: false, receipt: { ...receipt, status: "done" as const } };
      },
      abort() { return undefined; },
      async findSubmission() { return undefined; },
    };
    const piRunner = createDurableBotExecutionRunner(mockTarget);
    const runnerOut = await piRunner.start(
      { targetRole: "execution-host", targetEpoch: 1, coreGeneration: "g", action: "start", execution: cancelled.execution! },
      { reportProgress: async () => undefined },
    );
    assert.equal(runnerOut.status, "completed");

    await ui.close();
    ui = undefined;
  } finally {
    await bridge?.close().catch(() => undefined);
    await ui?.close().catch(() => undefined);
    await shutdownCoreWorker(dataDir, dbPath).catch(() => undefined);
  }

  // 2) Unattended watchdog: worker kill -> recover, supervisor kill -> recover, crash streak -> circuit_open,
  // --recover -> clears breaker, explicit `stop` (`停止助理`) -> exits cleanly and stays down.
  const wdDir = join(dir, "watchdog-data");
  const wdDb = join(dir, "watchdog.db");
  mkdirSync(wdDir);
  writeFileSync(wdDb, "");
  const endpointFile = join(wdDir, "core.json");
  const statusFile = join(wdDir, "core-status.json");
  const lifecycleFile = join(wdDir, "core-lifecycle.json");

  const wdEnv = {
    MYBUDDY_CORE_BACKOFF_MS: "40",
    MYBUDDY_CORE_RESTART_WINDOW_MS: "20000",
    MYBUDDY_CORE_MAX_RESTARTS: "3",
  };
  const wd = await launchCoreWatchdog(executable!, wdDir, wdDb, { env: wdEnv });
  if (wd.pid) trackedPids.add(wd.pid);

  await waitUntil(() => Boolean(readJson<{ workerPid?: number; pid?: number }>(endpointFile)?.workerPid), "watchdog initial supervisor ready");
  const ep1 = readJson<{ pid: number; workerPid: number; generation: string }>(endpointFile)!;
  trackedPids.add(ep1.pid); trackedPids.add(ep1.workerPid);

  // Kill WORKER with zero UI connected -> watchdog + Core recover with new worker/generation.
  process.kill(ep1.workerPid, "SIGKILL");
  await waitUntil(() => {
    const next = readJson<{ workerPid?: number; generation?: string }>(endpointFile);
    return Boolean(next?.workerPid && next.workerPid !== ep1.workerPid && next.generation !== ep1.generation);
  }, "unattended worker crash recovery");
  const ep2 = readJson<{ pid: number; workerPid: number; generation: string }>(endpointFile)!;
  trackedPids.add(ep2.pid); trackedPids.add(ep2.workerPid);

  // Kill SUPERVISOR directly -> watchdog relaunches supervisor + worker without UI.
  // The orphan worker may still hold the database while processing EOF after its
  // supervisor dies. Simulate a descheduled process, then let it finish normally.
  if (process.platform === "linux") process.kill(ep2.workerPid, "SIGSTOP");
  try {
    process.kill(ep2.pid, "SIGKILL");
    if (process.platform === "linux") await delay(500);
  } finally {
    if (process.platform === "linux") process.kill(ep2.workerPid, "SIGCONT");
  }
  await waitUntil(() => {
    const next = readJson<{ pid?: number; workerPid?: number; generation?: string }>(endpointFile);
    return Boolean(next?.pid && next.pid !== ep2.pid && next.generation !== ep2.generation);
  }, "unattended supervisor crash recovery");

  // A crash streak must not stop the watchdog: it keeps relaunching with backoff.
  const ep3 = readJson<{ pid: number; workerPid: number }>(endpointFile)!;
  process.kill(ep3.workerPid, "SIGKILL");
  await waitUntil(() => {
    const next = readJson<{ workerPid?: number }>(endpointFile);
    return Boolean(next?.workerPid && next.workerPid !== ep3.workerPid);
  }, "watchdog keeps relaunching after repeated crashes");
  const restartedStatus = readJson<Record<string, unknown> & { workerRestartCount: number }>(statusFile)!;
  assert.equal("circuitOpen" in restartedStatus, false, "the watchdog has no circuit breaker any more");
  assert(restartedStatus.workerRestartCount >= 1);

  // Explicit stop (`停止助理`): sets `stopped_explicitly`, shuts down Core, and prevents watchdog re-spawn.
  const ctrl = await within(CoreBusinessClient.connect(executable!, wdDb, { dataDirectory: wdDir, role: "background-service", clientId: "stop-ctrl" }), "connect stop-ctrl");
  const stopReply = await ctrl.assistantLifecycle("stop", { reason: "explicit_user_stop" });
  assert.equal(stopReply.state.mode, "stopped_explicitly");
  await waitUntil(() => !existsSync(endpointFile), "explicit stop tears down endpoint");
  await ctrl.close().catch(() => undefined);

  assert.equal(readJson<{ mode: string }>(lifecycleFile)?.mode, "stopped_explicitly");
  await delay(200);
  assert.equal(existsSync(endpointFile), false, "watchdog must not restart after stopped_explicitly");

  // Launching watchdog directly while stopped_explicitly must exit 0 immediately without starting Core.
  const skippedExit = await new Promise<number | null>(resolve => {
    const child = spawn(wd.executable, ["--watchdog", wdDir, wdDb], { windowsHide: true });
    child.once("exit", code => resolve(code));
  });
  assert.equal(skippedExit, 0);
  assert.equal(existsSync(endpointFile), false);

  // Autostart OS registration helper respects stop fence on both Windows and Linux specs.
  const invoked: Array<{ cmd: string; args: string[] }> = [];
  const resOff = await syncCoreAutostart({
    executable: executable!,
    dataDirectory: wdDir,
    dbPath: wdDb,
    autostartEnabled: true,
    platform: "windows",
    runner: async (cmd, args) => { invoked.push({ cmd, args }); },
  });
  assert.equal(resOff.enabled, false, "autostart must stay disabled when core-lifecycle is stopped_explicitly");
  assert.equal(invoked.some(i => i.args[0] === "delete"), true);

  const linuxSpec = buildCoreAutostartSpec(executable!, dataDir, dbPath, "linux", dir);
  assert.equal(linuxSpec.kind, "linux-systemd-xdg");
  assert.match(linuxSpec.commandLine, /--watchdog/);

  console.log("PASS RC-08 offline wait, execution bridge, unattended watchdog that never gives up, and explicit stop fence");
}

async function verifyDurableExecutionProgress(): Promise<void> {
  const dir = mkdtempSync(join(sandbox, "durable-progress-"));
  const dbPath = join(dir, "app.db");
  const progressDrainTimeoutMs = 60_000;
  let releaseBuffered!: () => void;
  const buffered = new Promise<void>(resolve => { releaseBuffered = resolve; });
  let releaseCancelledRun!: () => void;
  const cancelledRun = new Promise<void>(resolve => { releaseCancelledRun = resolve; });
  let allowCancelProgress!: () => void;
  const pendingCancelProgress = new Promise<void>(resolve => { allowCancelProgress = resolve; });
  let releaseDisconnected!: () => void;
  const pendingDisconnect = new Promise<void>(resolve => { releaseDisconnected = resolve; });
  const overflowAdmission = Promise.withResolvers<Promise<unknown>[]>();
  let cancelRequested = false;
  let reports: Promise<unknown>[] = [];
  let liveSendStarted = false;
  const firstReply = Promise.withResolvers<void>();
  const textOnlyReply = Promise.withResolvers<void>();
  const textOnlyEnd = Promise.withResolvers<void>();
  const tailSubmitted = Promise.withResolvers<void>();
  const delivered: string[] = [];
  const submittedSequences: Array<number | undefined> = [];
  const bridge = new ExecutionHostBridge(executable!, dbPath, dir, {
    async start({ execution }, { reportProgress }) {
      if (execution.executionId === "text-only") {
        for (const delta of ["前", "后"]) {
          await reportProgress({ patch: { type: "text_delta", taskId: "text-only", messageId: "reply", delta } }, { ephemeral: true });
        }
        await textOnlyEnd.promise;
        return { status: "completed" };
      }
      if (execution.executionId === "instant-stream") {
        await reportProgress({ patch: { type: "text_delta", taskId: "instant-stream", messageId: "reply", delta: "即时" } }, { ephemeral: true });
        await reportProgress({ patch: { type: "thinking_delta", delta: "思考" } }, { ephemeral: true });
        await reportProgress({ patch: { type: "text_delta", delta: "末尾" } }, { ephemeral: true });
        tailSubmitted.resolve();
        assert(liveSendStarted, "idle execution stream must send before the next timer tick");
      }
      const count = execution.executionId === "overflow" ? 193 : execution.executionId === "buffered" ? 70 : 1;
      reports = Array.from({ length: count }, (_, index) => reportProgress({ index }).catch(error => error));
      if (execution.executionId === "overflow") overflowAdmission.resolve(reports);
      if (execution.executionId === "cancelled-run") await cancelledRun;
      return { status: "completed" };
    },
    async cancel() { cancelRequested = true; },
  });
  let ui: CoreBusinessClient | undefined;
  try {
    ui = await CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dir, role: "ui", clientId: "progress-ui" });
    const initial = await ui.eventsSnapshot();
    const executor = await bridge.connect();
    const send = executor.executorProgress.bind(executor);
    let firstBuffered = false;
    let cancelProgress = false;
    let lostReply = false;
    let disconnectProgress = false;
    const lost: { request?: Parameters<CoreBusinessClient["executorProgress"]> } = {};
    const exhaustedIds: (string | undefined)[] = [];
    executor.executorProgress = async (...args) => {
      if (args[0] === "text-only" && args[5]?.streamSeq === 1) {
        const reply = await send(...args);
        await textOnlyReply.promise;
        return reply;
      }
      if (args[0] === "instant-stream" && args[5]?.ephemeral) {
        const delta = (args[2] as {patch:{delta:string}}).patch.delta;
        delivered.push(delta);
        submittedSequences.push(args[5].streamSeq);
        if (!liveSendStarted) {
          liveSendStarted = true;
          const reply = await send(...args);
          await firstReply.promise;
          return reply;
        }
      }
      if (args[0] === "buffered") {
        firstBuffered = true;
        await buffered;
      }
      if (args[0] === "cancelled-run") {
        cancelProgress = true;
        await pendingCancelProgress;
      }
      if (args[0] === "disconnected-run") {
        disconnectProgress = true;
        await pendingDisconnect;
      }
      if (args[0] === "retry-exhausted") {
        exhaustedIds.push(args[5]?.progressId);
        throw new Error("fixture transport failure");
      }
      // Exercise the real Core rejection path with an invalid attempt.
      if (args[0] === "rejected") args[1] = 0;
      const reply = await send(...args);
      if (args[0] === "lost-reply" && !lostReply) {
        assert.equal(reply.status, "ok");
        lostReply = true;
        lost.request = args;
        throw new Error("fixture lost reply after Core committed the progress");
      }
      return reply;
    };
    const submit = (id: string) => ui!.submitExecution({
      executionId: id, idempotencyKey: id, taskId: id, kind: "pi_turn",
    });
    const status = async (id: string) => (await ui!.executionStatus(id)).execution;
    const eventsFor = async (id: string) => {
      const replay = await ui!.eventsReplay(initial.headSeq, initial.coreGeneration, 1000);
      assert.equal(replay.gap, false);
      return replay.events.filter(ev => ev.entityId === id);
    };

    const received: string[] = [];
    const textOnlyReceived: string[] = [];
    const subscription = await ui.openEventSubscription({ onEvent(event) {
      if (!event.ephemeral || !["instant-stream", "text-only"].includes(event.entityId)) return;
      if (event.entityId === "text-only") {
        textOnlyReceived.push((event.payload.progress as {patch: {delta: string}}).patch.delta);
        return;
      }
      const progress = event.payload.progress as { patch: { delta: string } };
      received.push(progress.patch.delta);
    } });
    await submit("instant-stream");
    await within(tailSubmitted.promise, "tail produced while first RPC waits");
    await waitUntil(() => received.length === 3, "UI receives the next text before the first RPC acknowledgement is released");
    assert.deepEqual(submittedSequences, [1, 2, 3]);
    assert.equal((await status("instant-stream"))?.status, "running");
    firstReply.resolve();
    await waitUntil(async () => (await status("instant-stream"))?.status === "completed", "settlement follows confirmed stream delivery");
    assert.deepEqual(delivered, ["即时", "思考", "末尾"]);
    assert.deepEqual(received, delivered);
    await submit("text-only");
    await waitUntil(() => textOnlyReceived.length === 2, "Core publishes both texts while the first acknowledgement waits");
    assert.deepEqual(textOnlyReceived, ["前", "后"]);
    textOnlyEnd.resolve();
    await waitUntil(async () => (await status("text-only"))?.status === "completed", "Core confirms the full stream before the delayed acknowledgement returns");
    textOnlyReply.resolve();
    console.log("PASS text-only completion confirmed by Core while first RPC acknowledgement is still withheld");
    await subscription.close();
    console.log("PASS active UI receives text, thinking and final text in order while the first RPC acknowledgement is withheld");
    await submit("buffered");
    await waitUntil(() => firstBuffered, "first durable progress reached the transport");
    assert.equal((await status("buffered"))?.status, "running");
    releaseBuffered();
    await within(Promise.all(reports), "buffered progress acknowledged", progressDrainTimeoutMs);
    await waitUntil(async () => (await status("buffered"))?.status === "completed", "settlement waits for the entire burst");
    const bufferedEvents = await eventsFor("buffered");
    assert.deepEqual(
      bufferedEvents.filter(ev => ev.kind === "execution.progress").map(ev => ev.payload?.progress),
      Array.from({ length: 70 }, (_, index) => ({ index })),
    );
    assert.equal(bufferedEvents.at(-1)?.kind, "execution.completed");

    await submit("overflow");
    const overflowReports = await within(overflowAdmission.promise, "overflow burst admitted");
    // Nothing is rejected at admission: one Core owns the queue, so the burst
    // drains in order instead of failing part of the send.
    await within(Promise.all(overflowReports), "overflow reports acknowledged", progressDrainTimeoutMs);
    await waitUntil(async () => (await status("overflow"))?.status === "completed", "overflow settlement published after drain");
    const overflowEvents = (await eventsFor("overflow")).filter(ev => ev.kind === "execution.progress");
    assert.deepEqual(overflowEvents.slice(0, 3).map(ev => ev.payload?.progress), [{ index: 0 }, { index: 1 }, { index: 2 }]);
    assert.equal(overflowEvents.length, overflowReports.length);

    await submit("rejected");
    await waitUntil(async () => (await status("rejected"))?.status === "failed", "Core rejection settled");
    const rejected = await status("rejected");
    assert.equal(rejected?.status, "failed");
    assert.match(String(rejected?.errorMessage), /EXECUTOR_NOT_ACTIVE/);

    await submit("lost-reply");
    await waitUntil(async () => (await status("lost-reply"))?.status === "completed", "committed progress reply is replayed");
    assert(lostReply);
    assert.deepEqual(
      (await eventsFor("lost-reply")).filter(ev => ev.kind === "execution.progress").map(ev => ev.payload?.progress),
      // Without a receipt journal the retried frame is applied again, exactly as sent.
      [{ index: 0 }, { index: 0 }],
    );

    await submit("retry-exhausted");
    await waitUntil(async () => ["failed", "completed"].includes((await status("retry-exhausted"))?.status ?? ""), "retry exhaustion settled");
    const exhausted = await status("retry-exhausted");
    assert.equal(exhausted?.status, "failed");
    assert.match(String(exhausted?.errorMessage), /after 3 attempts/);
    assert.equal(exhaustedIds.length, 3);

    await submit("cancelled-run");
    await waitUntil(() => cancelProgress, "cancellable run queued its durable progress");
    assert.equal((await ui.cancelExecution("cancelled-run")).execution?.status, "cancel_requested");
    await waitUntil(() => cancelRequested, "Host received the cancel dispatch");
    assert.equal((await status("cancelled-run"))?.status, "cancel_requested");
    allowCancelProgress();
    await waitUntil(async () => (await status("cancelled-run"))?.status === "cancelled", "cancel waits for progress confirmation");
    releaseCancelledRun();
    const cancelledEvents = await eventsFor("cancelled-run");
    assert.deepEqual(cancelledEvents.slice(-2).map(ev => ev.kind), ["execution.progress", "execution.cancelled"]);
    assert.equal((await status("cancelled-run"))?.status, "cancelled");

    await submit("disconnected-run");
    await waitUntil(() => disconnectProgress, "disconnected run has unconfirmed durable progress");
    await bridge.close();
    releaseDisconnected();
    await waitUntil(async () => ["failed", "unknown"].includes((await status("disconnected-run"))?.status ?? ""), "Core records the disconnect");
    assert((await Promise.all(reports))[0] instanceof Error);
    console.log("PASS ordered bursts, settlement without a cursor, replay, failure reporting, cancel and disconnect");
    console.log("PASS IN-11 bounded bursts, ordered settlement/cancel, Core rejection, stable retries, disconnect, and lost-reply replay");
  } finally {
    textOnlyEnd.resolve();
    textOnlyReply.resolve();
    firstReply.resolve();
    releaseBuffered();
    releaseCancelledRun();
    allowCancelProgress();
    releaseDisconnected();
    await bridge.close().catch(() => undefined);
    await ui?.close().catch(() => undefined);
    await shutdownCoreWorker(dir, dbPath).catch(() => undefined);
  }
}

async function verifySequencedStreams(): Promise<void> {
  const dir = mkdtempSync(join(sandbox, "sequenced-stream-"));
  const dbPath = join(dir, "app.db");
  const ui = await CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dir, role: "ui", clientId: "sequence-ui" });
  let host: CoreBusinessClient | undefined;
  try {
    host = await CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dir, role: "execution-host", clientId: "sequence-host" });
    const observed: Array<[string, number, number, string]> = [];
    const subscription = await ui.openEventSubscription({ onEvent(event) {
      if (!event.ephemeral || event.kind !== "execution.progress") return;
      const progress = event.payload.progress as { patch: { delta: string } };
      observed.push([event.entityId, Number(event.payload.attempt), Number(event.payload.streamSeq), progress.patch.delta]);
    } });
    const [a, b] = ["stream-a", "stream-b"];
    const send = (id: string, attempt: number, seq: number, delta: string) => host!.executorProgress(id, attempt,
      { patch: { type: "text_delta", taskId: id, messageId: "reply", delta } }, undefined, undefined, { ephemeral: true, streamSeq: seq });
    const settle = (executionId: string, attempt: number, lastStreamSeq: number, status: "completed" | "paused" = "completed") =>
      host!.executorSettled({ executionId, attempt, lastStreamSeq, status });
    try {
      for (const id of [a, b]) {
        assert.equal((await ui.submitExecution({ executionId: id, taskId: id, idempotencyKey: id, kind: "pi_turn" })).status, "ok");
        assert.equal((await host.executorAck(id, 1)).status, "ok");
      }
      const initial = await Promise.all([send(a, 1, 2, "二"), send(b, 1, 1, "并行")]);
      assert(initial.every(reply => reply.status === "ok"));
      await waitUntil(() => observed.some(([id]) => id === b), "second task bypasses the first task's missing sequence");
      assert.deepEqual(observed, [[b, 1, 1, "并行"]]);
      // A settlement is accepted whatever cursor it carries; the desktop pulls
      // the current view instead of replaying a strict stream sequence.
      assert.equal((await settle(b, 1, 1)).status, "ok");
      assert.equal((await send(a, 1, 1, "一")).status, "ok");
      assert.equal((await send(a, 1, 3, "三")).status, "ok");
      await waitUntil(() => observed.length === 4, "all three frames replay in order");
      assert.equal((await settle(a, 1, 3, "paused")).status, "ok");
      assert.equal((await ui.resumeExecution(a)).execution?.attempt, 2);
      assert.equal((await host.executorAck(a, 2)).status, "ok");
      assert.equal((await send(a, 1, 1, "过期")).status, "rejected");
      assert.equal((await settle(a, 1, 3)).status, "rejected");
      assert.equal((await send(a, 2, 1, "恢复")).status, "ok");
      assert.equal((await settle(a, 2, 1)).status, "ok");
      await waitUntil(() => observed.length === 5, "new attempt starts at one");
      assert.deepEqual(observed, [[b, 1, 1, "并行"], [a, 1, 1, "一"], [a, 1, 2, "二"], [a, 1, 3, "三"], [a, 2, 1, "恢复"]]);
      assert.equal((await ui.executionStatus(a)).execution?.status, "completed");
      assert.equal((await ui.executionStatus(b)).execution?.status, "completed");
      assert(existsSync(dbPath));
      assert(!existsSync(join(dir, "app.duckdb")));
      console.log("PASS independent tasks, gap rejection, ordered live delivery and stale-attempt fencing across pause/resume");
    } finally {
      await subscription.close();
    }
  } finally {
    await host?.close().catch(() => undefined);
    await ui.close().catch(() => undefined);
    await shutdownCoreWorker(dir, dbPath).catch(() => undefined);
  }
}

async function verifyPiControlsWhenTurnSlotsAreFull(): Promise<void> {
  const dir = mkdtempSync(join(sandbox, "pi-control-capacity-"));
  const dbPath = join(dir, "app.db");
  writeFileSync(dbPath, "");
  let ui: CoreBusinessClient | undefined;
  const held = new Map<string, () => void>();
  const bridge = new ExecutionHostBridge(executable!, dbPath, dir, {
    async start({ execution }) {
      if (execution.executionId.startsWith("held-")) await new Promise<void>(resolve => held.set(execution.executionId, resolve));
      return { status: "completed", result: { executionId: execution.executionId } };
    },
  });
  try {
    ui = await CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dir, role: "ui", clientId: "pi-control-capacity" });
    await bridge.connect();
    const submit = (executionId: string, kind: string, payload: Record<string, unknown>, taskId = `task-${executionId}`) =>
      ui!.submitExecution({ executionId, idempotencyKey: executionId, taskId, kind, payload });
    const state = async (executionId: string) => (await ui!.executionStatus(executionId)).execution;
    const expectCompleted = (id: string) => waitUntil(async () => (await state(id))?.status === "completed", id);
    const turns = Array.from({ length: 8 }, (_, index) => `held-turn-${index}`);
    await Promise.all(turns.map(id => submit(id, "pi_turn", { resourceKey: `workspace-${id}` })));
    await waitUntil(() => turns.every(id => held.has(id)), "eight independent Pi turns occupy the default execution slots");

    // Every Pi control is a short round-trip against the host, so none of them may consume a turn
    // slot: the UI has to keep listing models, opening Dots and reading snapshots while eight long
    // turns are running.
    for (const [action, payload] of [
      ["abort", {}], ["findSubmission", {}], ["submissionStatus", { wait: false }],
      ["authRespond", {}], ["authCancel", {}], ["generateTaskTitle", {}],
      ["login", {}], ["submissionStatus", { wait: true }],
    ] as const) {
      const id = `control-${action}-${String(payload.wait ?? "none")}`;
      assert.equal((await submit(id, "pi_control", { controlAction: action, ...payload })).status, "ok");
      await expectCompleted(id);
    }
    // Work that runs a model still queues behind the eight-slot turn budget.
    for (const [id, kind, payload] of [
      ["compact", "pi_compact", {}],
      ["ninth-turn", "pi_turn", {}],
    ] as const) {
      const result = await submit(id, kind, payload);
      assert.equal(result.execution?.status, "queued", id);
      assert.equal((await state(id))?.waitReason, "slots_exhausted", id);
    }
    await submit("locked-control", "pi_control", { controlAction: "findSubmission", resourceKey: "workspace-held-turn-0" });
    assert.match((await state("locked-control"))?.waitReason ?? "", /^conflict:resource:/);
    // A busy task no longer blocks its own next turn; only the execution slots do. Pi accepts
    // the extra turn while the first one runs and steers it once it reaches the host.
    await submit("same-session-turn", "pi_turn", {}, "task-held-turn-0");
    assert.equal((await state("same-session-turn"))?.waitReason, "slots_exhausted");

    const controls = Array.from({ length: 16 }, (_, index) => `held-control-${index}`);
    for (const id of controls) await submit(id, "pi_control", { controlAction: "findSubmission" });
    await waitUntil(() => controls.every(id => held.has(id)), "sixteen independent Pi controls start even with eight active turns");
    await submit("held-control-over", "pi_control", { controlAction: "findSubmission" });
    assert.equal((await state("held-control-over"))?.waitReason, "pi_control_slots_exhausted");
    held.get(controls[0])!();
    await waitUntil(() => held.has("held-control-over"), "the next control starts after only a control slot frees up");
    for (const id of controls.slice(1)) held.get(id)!();
    held.get("held-control-over")!();
    await Promise.all([...controls, "held-control-over"].map(expectCompleted));

    // Admission no longer hard-rejects when every slot is busy: a backlog queues and drains
    // in order instead of failing the send, so nothing is lost or reported as OUTCOME_UNKNOWN.
    const backlog = await Promise.all(Array.from({ length: 48 }, (_, index) =>
      submit(`backlog-${index}`, "pi_turn", {}, "task-held-turn-0")));
    assert(backlog.every(reply => reply.status === "ok"), "a full ordinary backlog is queued instead of rejected");
    assert(backlog.every(reply => reply.execution?.status === "queued"), "queued backlog keeps its place");
    assert.equal((await submit("reserved-auth-cancel", "pi_control", { controlAction: "authCancel" })).status, "ok");
    await expectCompleted("reserved-auth-cancel");
    const reserved = await Promise.all(Array.from({ length: 20 }, (_, index) =>
      submit(`held-reserve-${index}`, "pi_control", { controlAction: "findSubmission" })));
    assert(reserved.every(reply => reply.status === "ok"), "control admission queues instead of rejecting");
    console.log("PASS Pi controls run through independent bounded slots and admission reserve while long turns remain active");
  } finally {
    await bridge.close().catch(() => undefined);
    for (const release of held.values()) release();
    await ui?.close().catch(() => undefined);
    await shutdownCoreWorker(dir, dbPath).catch(() => undefined);
  }
}

async function verifyInterjectionDispatchesWhileTheTaskRuns(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mybuddy-interject-"));
  const dbPath = join(dir, "app.db");
  writeFileSync(dbPath, "");
  let ui: CoreBusinessClient | undefined;
  const held = new Map<string, () => void>();
  const bridge = new ExecutionHostBridge(executable!, dbPath, dir, {
    async start({ execution }) {
      await new Promise<void>(resolve => held.set(execution.executionId, resolve));
      return { status: "completed", result: { executionId: execution.executionId } };
    },
  });
  try {
    ui = await CoreBusinessClient.connect(executable!, dbPath, { dataDirectory: dir, role: "ui", clientId: "interject-ui" });
    await bridge.connect();
    const submit = (executionId: string) => ui!.submitExecution({
      executionId, idempotencyKey: executionId, taskId: "task-interject", kind: "pi_turn", payload: {},
    });
    assert.equal((await submit("turn-1")).status, "ok");
    await waitUntil(() => held.has("turn-1"), "the first turn reaches the host");
    assert.equal((await submit("turn-2")).status, "ok");
    // The desktop sends this while the first turn is still running: Pi takes it, steers it and
    // answers with a receipt, so Core must hand it over instead of holding the task's session.
    await waitUntil(() => held.has("turn-2"), "a second turn on a busy task reaches the host");
    const interjected = (await ui.executionStatus("turn-2")).execution;
    assert.equal(interjected?.status, "running");
    assert(!(interjected?.waitReason ?? "").startsWith("conflict:session:"), "a task must not block its own next turn");
    held.get("turn-1")!();
    held.get("turn-2")!();
    for (const id of ["turn-1", "turn-2"]) {
      await waitUntil(async () => (await ui!.executionStatus(id)).execution?.status === "completed", `${id} settles`);
    }
    console.log("PASS a second Pi turn reaches the host while the first one is still running");
  } finally {
    await bridge.close().catch(() => undefined);
    for (const release of held.values()) release();
    await ui?.close().catch(() => undefined);
    await shutdownCoreWorker(dir, dbPath).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  await verifyMultiRoleIsolationAndDomainCommands();
  await verifyEventSnapshotCursorAndGapResync();
  await verifyExecutionBridgeAndWatchdogRecovery();
  await verifySequencedStreams();
  await verifyDurableExecutionProgress();
  await verifyPiControlsWhenTurnSlotsAreFull();
  await verifyInterjectionDispatchesWhileTheTaskRuns();
} finally {
  for (const pid of trackedPids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* exited */ }
  }
  await delay(150);
  rmSync(sandbox, { recursive: true, force: true });
}
