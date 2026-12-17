import assert from "node:assert/strict";
import { computerUseRunCoordinator } from "../src/main/capabilities/ComputerUseRunCoordinator";
import { setHeldInputReleaser } from "../src/main/platform/computer-use/heldInput";
import type { ResourceRecoveryAttempt } from "../src/shared/resource-recovery";
import { setImmediate as nextTurn } from "node:timers/promises";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";
import { createLinuxFixture, type LinuxFixture } from "./linux-native-backend-fixture";
import { ComputerUseError } from "../src/main/platform/computer-use/protocol";
import { YdotoolInput } from "../src/main/platform/computer-use/linux/ydotool";
import { LinuxComputerUseBackend } from "../src/main/platform/computer-use/linux/LinuxComputerUseBackend";
import { AtSpiClient } from "../src/main/platform/computer-use/linux/atspiClient";
import { validateComputerAction } from "../src/main/capabilities/ComputerUsePolicy";
import { computerUseToolCopy } from "../src/main/platform/computer-use/support";
import { clientDipToLogical } from "../src/main/platform/computer-use/linux/nativeHelpers";
import { logicalToOutputPixel, outputPixelToLogical, monitorForPoint, monitorLayoutId, parseHyprlandMonitors } from "../src/main/platform/computer-use/linux/hyprlandMonitors";
import { buildFocusScript, buildCursorMoveScript, buildMoveScript, createHyprlandDesktop, createHyprlandWindowControl, parseHyprlandWindows, hyprlandAddressFromHandle, HYPRLAND_LUA_CAPABILITY_PROBE } from "../src/main/platform/computer-use/linux/hyprlandWindows";
import { HyprlandEvents } from "../src/main/platform/computer-use/linux/hyprlandEvents";
import { createGrimScreenshotProvider } from "../src/main/platform/computer-use/linux/screenshotProvider";

let passed = 0;
async function check(name: string, run: (fixture: LinuxFixture) => Promise<void> | void, options: Parameters<typeof createLinuxFixture>[0] = {}): Promise<void> {
  const f = createLinuxFixture(options);
  try { await run(f); passed++; console.log(`PASS ${name}`); }
  finally { await f.backend.shutdown(); }
}
async function rejects(code: string, run: () => unknown | Promise<unknown>) {
  await assert.rejects(async () => run(), (error: unknown) => error instanceof ComputerUseError && error.code === code);
}
function hasEdge(f: LinuxFixture, token: string) { return f.state.edges.some(args => args.includes(token)); }

async function main() {
  await check("window metadata is independent of unavailable AT-SPI and screenshot providers", async f => {
    f.state.treeUnavailable = true; f.state.captureFailure = true;
    const read = await f.observe();
    assert.equal(read.window?.handle, f.handle); assert.ok(read.observationId); assert.equal(f.state.inspectCalls, 0); assert.equal(f.state.captureCalls, 0);
    const active = await f.backend.execute({ action: "active_window" }); assert.equal(active.window?.handle, f.handle);
  });
  await check("missing ydotool fails closed with executed:false and leaves read-only actions usable", async f => {
    await assert.rejects(() => f.backend.execute({ action: "key_press", key: "Shift", windowHandle: f.handle }), (error: unknown) => {
      assert.ok(error instanceof ComputerUseError);
      assert.equal(error.code, "HOST_UNAVAILABLE");
      assert.equal((error.details as { executed?: unknown } | undefined)?.executed, false);
      return true;
    });
    await f.backend.execute({ action: "status" });
    await f.backend.execute({ action: "list_windows" });
    await f.backend.execute({ action: "active_window" });
    const observed = await f.observe();
    await f.backend.execute({ action: "move_client", windowHandle: f.handle, observationId: observed.observationId, x: 20, y: 20 });
    const release = await f.backend.releaseHeldInput("missing-owner");
    assert.deepEqual({ keys: release.keys, buttons: release.buttons }, { keys: [], buttons: [] });
    assert.equal((f.backend as unknown as { recoveryPending: boolean }).recoveryPending, false);
  }, { input: new YdotoolInput({ available: () => false }) });

  await check("proven pre-dispatch failure rolls back the held-key reservation", async f => {
    const calls: string[][] = [];
    let fail = true;
    const input = new YdotoolInput({ available: () => true, probeBeforeInput: false, runner: async args => {
      calls.push([...args]);
      if (fail && args[0] === "key" && args.includes("42:1")) {
        fail = false;
        throw new ComputerUseError("HOST_UNAVAILABLE", "pre-dispatch rejected", { executed: false });
      }
    } });
    const backend = new LinuxComputerUseBackend({
      compositor: f.compositor, atspi: f.atspi, input,
      screenshotProvider: { probe: async () => ({ available: true, verified: false, checkedAt: 0 }), capture: async () => { throw new Error("unused"); } },
      now: () => f.state.time, sleep: async () => {}, pasteViaClipboard: async () => {},
    });
    try {
      await assert.rejects(() => backend.execute({ action: "key_press", key: "Shift", windowHandle: f.handle }), (error: unknown) => {
        assert.ok(error instanceof ComputerUseError);
        assert.equal((error.details as { executed?: unknown } | undefined)?.executed, false);
        return true;
      });
      const result = await backend.execute({ action: "key_press", key: "Shift", windowHandle: f.handle });
      assert.equal(result.executed, true);
      assert.deepEqual(calls, [["key", "42:1"], ["key", "42:1"], ["key", "42:0"]]);
      assert.equal((backend as unknown as { recoveryPending: boolean }).recoveryPending, false);
      assert.equal((backend as unknown as { heldKeys: Map<number, string> }).heldKeys.size, 0);
    } finally {
      await backend.shutdown();
    }
  });

  await check("recoveryPending blocks only input actions and surfaces the cleanup root cause", async f => {
    const calls: string[][] = [];
    let allow = false;
    const input = new YdotoolInput({ available: () => true, probeBeforeInput: false, runner: async args => {
      calls.push([...args]);
      if (!allow && args[0] === "key" && args[1] === "42:1") throw new ComputerUseError("HOST_UNAVAILABLE", "down result unknown", { executed: "unknown" });
      if (!allow && args[0] === "key" && args[1] === "42:0") throw new ComputerUseError("HOST_UNAVAILABLE", "cleanup daemon missing", { executed: false });
    } });
    const backend = new LinuxComputerUseBackend({
      compositor: f.compositor, atspi: f.atspi, input,
      screenshotProvider: { probe: async () => ({ available: true, verified: false, checkedAt: 0 }), capture: async () => ({ screenshot: new Uint8Array([1, 2, 3]), screenshotMimeType: "image/png", imageScale: 1, imageSize: { width: 600, height: 500 }, captureRegion: { x: -1500, y: 80, width: 600, height: 500 }, coordinateSpace: "hyprland-logical" }) },
      now: () => f.state.time, sleep: async () => {}, pasteViaClipboard: async () => {},
    });
    const cleanupCalls = () => calls.filter(args => args[0] === "key" && args[1] === "42:0").length;
    try {
      await assert.rejects(() => backend.execute({ action: "key_press", key: "Shift", windowHandle: f.handle }));
      assert.equal(cleanupCalls(), 1);
      const status = await backend.execute({ action: "status" });
      const keyboard = (status.capabilities as { keyboard?: { available?: boolean; reason?: string } } | undefined)?.keyboard;
      assert.equal(keyboard?.available, false);
      assert.match(keyboard?.reason ?? "", /cleanup daemon missing/);
      assert.match(String(status.detail), /cleanup daemon missing/);
      await backend.execute({ action: "list_windows" });
      await backend.execute({ action: "active_window" });
      await backend.execute({ action: "screenshot", windowHandle: f.handle });
      await backend.execute({ action: "inspect_window", windowHandle: f.handle });
      assert.equal(cleanupCalls(), 1, "read-only actions must not call recoverInputs");
      await assert.rejects(() => backend.execute({ action: "key_press", key: "A", windowHandle: f.handle }), (error: unknown) => {
        assert.ok(error instanceof ComputerUseError);
        assert.equal(error.code, "HOST_UNAVAILABLE");
        assert.match(error.message, /输入清理尚未完成/);
        assert.match(error.message, /cleanup daemon missing/);
        return true;
      });
      const observed = await backend.execute({ action: "inspect_window", windowHandle: f.handle });
      await assert.rejects(() => backend.execute({ action: "click_client", windowHandle: f.handle, observationId: observed.observationId, x: 20, y: 20 }), (error: unknown) => {
        assert.ok(error instanceof ComputerUseError);
        assert.match(error.message, /cleanup daemon missing/);
        return true;
      });
      allow = true;
      const recovered = await backend.execute({ action: "key_press", key: "A", windowHandle: f.handle });
      assert.equal(recovered.executed, true);
      assert.equal((backend as unknown as { recoveryPending: boolean }).recoveryPending, false);
    } finally {
      allow = true;
      await backend.shutdown();
    }
  });

  await check("YdotoolInput probes ydotoold before the first event and reports executed:false", async f => {
    const calls: string[][] = [];
    const input = new YdotoolInput({ available: () => true, probeBeforeInput: true, runner: async args => {
      calls.push([...args]);
      if (args[0] === "debug") throw new ComputerUseError("HOST_UNAVAILABLE", "failed to connect to ydotoold", { executed: false });
    } });
    const backend = new LinuxComputerUseBackend({ compositor: f.compositor, atspi: f.atspi, input, now: () => f.state.time, sleep: async () => {} });
    try {
      await assert.rejects(() => backend.execute({ action: "key_press", key: "Shift", windowHandle: f.handle }), (error: unknown) => {
        assert.ok(error instanceof ComputerUseError);
        assert.equal(error.code, "HOST_UNAVAILABLE");
        assert.equal((error.details as { executed?: unknown } | undefined)?.executed, false);
        return true;
      });
      assert.deepEqual(calls, [["debug"]], "failed daemon probe must not reach the key event");
      assert.equal((backend as unknown as { heldKeys: Map<number, string> }).heldKeys.size, 0);
      assert.equal((backend as unknown as { recoveryPending: boolean }).recoveryPending, false);
    } finally { await backend.shutdown(); }
  });

  await check("status refresh updates PATH dependencies installed while running", async f => {
    const temporary = mkdtempSync(join(tmpdir(), "mybuddy-cu-path-"));
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = temporary;
      const before = await f.backend.execute({ action: "status" });
      assert.ok((before.missingDependencies as string[]).includes("ydotool"));
      writeFileSync(join(temporary, "ydotool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const after = await f.backend.execute({ action: "status" });
      assert.equal((after.missingDependencies as string[]).includes("ydotool"), false, "status must refresh PATH dependencies");
    } finally {
      process.env.PATH = previousPath;
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  await check("negative origin and fractional scale use client logical translation", f => {
    assert.equal(hyprlandAddressFromHandle(f.handle), f.handle);
    assert.deepEqual(clientDipToLogical(f.window, 40, 50), { x: -1460, y: 130 });
    assert.deepEqual(logicalToOutputPixel(f.state.monitors[0], { x: -1460, y: 130 }), { x: 175, y: 162.5 });
    assert.deepEqual(outputPixelToLogical(f.state.monitors[0], { x: 175, y: 162.5 }), { x: -1460, y: 130 });
    const rotated = parseHyprlandMonitors([{ id: 3, name: "rotated", x: 1200, y: -100, width: 1200, height: 1920, scale: 1.5, transform: 1 }])[0];
    assert.deepEqual(rotated.logicalRect, { x: 1200, y: -100, width: 1280, height: 800 });
    const fractional = parseHyprlandMonitors([{ id: 4, name: "rounded", x: -2000, y: -100, width: 1920, height: 1080, scale: 1.35, transform: 0 }])[0];
    assert.deepEqual(fractional.logicalRect, { x: -2000, y: -100, width: 1422, height: 800 });
    assert.throws(() => outputPixelToLogical(fractional, { x: 1919.9, y: 0 }), ComputerUseError);
    assert.throws(() => monitorForPoint([fractional], { x: -578, y: 0 }), ComputerUseError);
    assert.notEqual(monitorLayoutId(f.state.monitors), monitorLayoutId([rotated]));
    assert.throws(() => monitorForPoint(f.state.monitors, { x: 1300, y: 20 }), ComputerUseError);
    assert.throws(() => clientDipToLogical(f.window, 600, 0), ComputerUseError);
  });
  await check("both client and screen inputs reject unbound coordinates before movement", async f => {
    for (const action of ["click_client", "mouse_click", "mouse_move", "drag_screen"] as const) await rejects("STALE_OBSERVATION", () => f.backend.execute({ action, windowHandle: f.handle, x: 30, y: 30, x2: 50, y2: 50 }));
    assert.equal(f.state.moves.length, 0); assert.equal(f.state.edges.length, 0);
  });
  await check("stale scale, geometry and recycled address cannot execute coordinates", async f => {
    let observed = await f.observe(); f.state.layoutId = "layout-changed";
    await rejects("STALE_OBSERVATION", () => f.backend.execute({ action: "click_client", observationId: observed.observationId, x: 40, y: 40 }));
    f.state.layoutId = f.window.layoutId; observed = await f.observe(); f.window.clientOrigin.x++;
    await rejects("STALE_OBSERVATION", () => f.backend.execute({ action: "click_client", observationId: observed.observationId, x: 40, y: 40 }));
    observed = await f.observe(); f.window.identityToken = "lifetime:2";
    await rejects("TARGET_CHANGED", () => f.backend.execute({ action: "click_client", observationId: observed.observationId, x: 40, y: 40 }));
    assert.equal(f.state.moves.length, 0); assert.equal(f.state.edges.length, 0);
  });
  await check("observation TTL covers an agent turn and uncertified client mapping fails closed", async f => {
    // 30 秒短于一次模型往返：真实会话里 inspect_window → inspect_controls/click_client 必然过期。
    const observed = await f.observe(); f.state.time += 90_001;
    await f.backend.execute({ action: "click_client", observationId: observed.observationId, x: 40, y: 40 });
    assert.ok(f.state.edges.length, "an observation must survive more than 30s of model latency");
    assert.equal(f.state.edges.length, 2, "one click is one down/up pair");
    // 超过寿命仍然 fail closed。
    const aged = await f.observe(); f.state.time += 5 * 60_000 + 1;
    await rejects("STALE_OBSERVATION", () => f.backend.execute({ action: "click_client", observationId: aged.observationId, x: 40, y: 40 }));
    f.window.clientGeometryVerified = false;
    await rejects("STALE_OBSERVATION", () => f.coordinates("mouse_click", { x: -1460, y: 120 }));
    assert.equal(f.state.edges.length, 2, "no extra edges after the closed failures");
  });
  await check("long press moves before DOWN and preserves requested hold duration", async f => {
    const order: string[] = []; f.state.moveHook = () => { order.push("move"); }; f.state.inputHook = args => { order.push(args.join(" ")); };
    await f.coordinates("click_client", { holdMs: 250 });
    assert.deepEqual(order, ["move", "click 0x40", "click 0x80"]); assert.ok(f.state.sleepCalls.includes(250)); assert.equal(f.state.captureCalls, 0);
  });
  await check("triple click emits exactly three complete button pairs", async f => {
    await f.coordinates("click_client", { clickCount: 3 });
    assert.deepEqual(f.state.edges, [["click", "0x40"], ["click", "0x80"], ["click", "0x40"], ["click", "0x80"], ["click", "0x40"], ["click", "0x80"]]);
  });
  await check("drag duration is scheduled over intermediate verified cursor positions", async f => {
    const output = await f.coordinates("drag_client", { x2: 160, y2: 100, durationMs: 240, steps: 4 });
    assert.equal(output.actualDurationMs, 240); assert.equal(f.state.moves.length, 5);
    assert.deepEqual(f.state.moves.map(point => point.time), [1000, 1060, 1120, 1180, 1240]);
    assert.deepEqual(f.state.moves[4], { x: -1340, y: 180, time: 1240 });
    assert.deepEqual(f.state.edges, [["click", "0x40"], ["click", "0x80"]]);
  });
  await check("focus loss after cursor readback prevents button DOWN", async f => {
    f.state.moveHook = () => { f.state.activeHandle = "0x999"; };
    await rejects("FOCUS_FAILED", () => f.coordinates("click_client"));
    assert.equal(f.state.moves.length, 1); assert.equal(f.state.edges.length, 0);
  });
  await check("held modifiers persist across successful calls and are task-owned", async f => {
    await f.backend.execute({ action: "key_down", key: "Shift", windowHandle: f.handle, taskId: "owner-a" });
    await f.observe("owner-a"); assert.ok(hasEdge(f, "42:1")); assert.ok(!hasEdge(f, "42:0"));
    await rejects("HOST_UNAVAILABLE", () => f.backend.execute({ action: "key_press", key: "A", windowHandle: f.handle, taskId: "owner-b" }));
    assert.ok(!hasEdge(f, "42:0"));
    await f.backend.releaseHeldInput("owner-b"); assert.ok(!hasEdge(f, "42:0"));
    await f.backend.execute({ action: "key_up", key: "Shift", taskId: "owner-a" }); assert.ok(hasEdge(f, "42:0"));
  });
  await check("timed-out queued recovery cannot release keys held by a later recovery generation", async f => {
    await f.backend.execute({ action: "key_down", key: "Shift", windowHandle: f.handle, taskId: "recovery-owner" });
    let unblock!: () => void, started!: () => void;
    const barrier = new Promise<void>(done => { unblock = done; });
    const begun = new Promise<void>(done => { started = done; });
    f.state.snapshotHook = async () => { started(); await barrier; };
    const occupyingQueue = f.observe("recovery-owner"); await begun;
    const controller = new AbortController();
    const attempt: ResourceRecoveryAttempt = { token: 9, attempt: 4, signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted() };
    const cancelledCleanup = f.backend.releaseHeldInput("recovery-owner", attempt);
    const rejected = assert.rejects(cancelledCleanup, /recovery timed out/);
    controller.abort(new Error("recovery timed out"));
    unblock(); await occupyingQueue; await rejected;
    assert.equal(hasEdge(f, "42:0"), false, "cancelled recovery checks identity after queue admission and before the UP edge");
    f.state.snapshotHook = undefined;
    const next = new AbortController();
    await f.backend.releaseHeldInput("recovery-owner", { token: 9, attempt: 5, signal: next.signal, assertCurrent: () => next.signal.throwIfAborted() });
    assert.equal(f.state.edges.filter(args => args.includes("42:0")).length, 1);
  });
  await check("held button remains through a separate move and releases without a live target", async f => {
    await f.coordinates("mouse_down_client"); assert.ok(!hasEdge(f, "0x80"));
    await f.coordinates("move_client", { x: 100, y: 60 }); assert.ok(!hasEdge(f, "0x80"));
    f.state.windows = [];
    await f.backend.execute({ action: "mouse_up_client" }); assert.ok(hasEdge(f, "0x80"));
  });
  await check("Ctrl scroll actually wraps wheel events in temporary owned modifier edges", async f => {
    await f.coordinates("scroll_client", { notches: -3, modifiers: ["ctrl"] });
    assert.deepEqual(f.state.edges, [["key", "29:1"], ["mousemove", "--wheel", "-x", "0", "-y", "-3"], ["key", "29:0"]]);
  });
  await check("cancellation during drag releases held button and never continues path", async f => {
    const observed = await f.observe(); const controller = new AbortController();
    f.state.sleepHook = () => controller.abort();
    await rejects("REQUEST_CANCELLED", () => f.backend.execute({ action: "drag_client", observationId: observed.observationId, x: 40, y: 40, x2: 170, y2: 70, durationMs: 600, steps: 6 }, controller.signal));
    assert.equal(f.state.moves.length, 1); assert.ok(hasEdge(f, "0x80"));
  });
  await check("stopping an active desktop owner releases its held input before another queued owner runs", async f => {
    const owner = "retirement-stop-owner", other = "retirement-parallel-owner";
    setHeldInputReleaser(taskId => f.backend.releaseHeldInput(taskId));
    try {
      await f.backend.execute({ action: "key_down", key: "Shift", windowHandle: f.handle, taskId: owner });
      const observed = await f.observe(owner);
      let unblock!: () => void, entered!: () => void;
      const barrier = new Promise<void>(resolve => { unblock = resolve; });
      const begun = new Promise<void>(resolve => { entered = resolve; });
      f.state.sleepHook = async () => { entered(); await barrier; };
      const first = f.backend.execute({ action: "drag_client", taskId: owner, observationId: observed.observationId,
        x: 40, y: 40, x2: 170, y2: 70, durationMs: 600, steps: 6 });
      const rejected = rejects("REQUEST_CANCELLED", () => first);
      await begun;
      const next = f.backend.execute({ action: "key_down", key: "Control", windowHandle: f.handle, taskId: other });
      const cleanup = computerUseRunCoordinator.cancelAndWait(owner);
      unblock();
      await rejected; await next;
      const receipt = await cleanup;
      assert.equal(receipt.inputReleased, true); assert.equal(receipt.queueDrained, true);
      const edges = f.state.edges.map(args => args.join(" "));
      assert(edges.indexOf("key 42:0") < edges.indexOf("key 29:1"));
      assert(edges.indexOf("click 0x80") < edges.indexOf("key 29:1"));
      assert.equal(edges.includes("key 29:0"), false, "old cleanup cannot release the next owner's held modifier");
      assert.equal(f.state.moves.length, 1, "stopped drag must not execute the remaining path");
      await rejects("REQUEST_CANCELLED", () => f.backend.execute({ action: "key_press", key: "A", windowHandle: f.handle, taskId: owner }));
      await computerUseRunCoordinator.cancelAndWait(other);
      assert.equal(hasEdge(f, "29:0"), true);
    } finally {
      computerUseRunCoordinator.endTask(owner); computerUseRunCoordinator.endTask(other);
      setHeldInputReleaser(undefined);
    }
  });
  await check("partial DOWN failure has a reserved cleanup edge before next transaction", async f => {
    f.state.inputHook = args => { if (args.includes("42:1")) throw new ComputerUseError("HOST_UNAVAILABLE", "fixture lost ACK", { executed: "unknown" }); };
    await rejects("HOST_UNAVAILABLE", () => f.backend.execute({ action: "key_down", key: "Shift", windowHandle: f.handle }));
    assert.deepEqual(f.state.edges, [["key", "42:1"], ["key", "42:0"]]);
  });
  await check("the transaction queue spans movement, hold and readback", async f => {
    const observed = await f.observe(); let unblock!: () => void; let moving!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; }); const begun = new Promise<void>(resolve => { moving = resolve; });
    f.state.moveHook = async () => { moving(); await gate; };
    const first = f.backend.execute({ action: "click_client", observationId: observed.observationId, x: 40, y: 40, observeAfter: true });
    await begun; const snapshots = f.state.snapshotCalls;
    const second = f.observe(); await nextTurn(); assert.equal(f.state.snapshotCalls, snapshots);
    unblock(); await first; await second; assert.equal(f.state.edges.at(-1)?.[1], "0x80");
  });
  await check("computer_exec validation is asynchronous and shares the 1–8 step ComputerUseError contract", async f => {
    const steps = Array.from({ length: 9 }, () => ({ action: "key_press" as const, key: "A" }));
    assert.throws(() => validateComputerAction({ actions: steps }), (error: unknown) =>
      error instanceof ComputerUseError && error.code === "HOST_PROTOCOL_ERROR" && /1–8/.test(error.message));
    let protocol!: Promise<unknown>;
    assert.doesNotThrow(() => { protocol = f.backend.execute({ action: "status", actions: [{ action: "key_press", key: "A" }] }); });
    await assert.rejects(protocol, (error: unknown) => error instanceof ComputerUseError && error.code === "HOST_PROTOCOL_ERROR");
    let nine!: Promise<unknown>;
    assert.doesNotThrow(() => { nine = f.backend.execute({ actions: steps }); });
    await assert.rejects(nine, (error: unknown) =>
      error instanceof ComputerUseError && error.code === "HOST_PROTOCOL_ERROR" && /1–8/.test(error.message));
  });

  await check("batch preflight rejects invalid later steps before any event", async f => {
    const observed = await f.observe();
    await rejects("HOST_PROTOCOL_ERROR", () => f.backend.execute({ observationId: observed.observationId, actions: [{ action: "key_press", key: "A" }, { action: "drag_client", x: 10, y: 10 }] }));
    assert.equal(f.state.edges.length, 0); assert.equal(f.state.moves.length, 0);
  });
  await check("AT-SPI refs cannot cross task ownership or observation provenance", async f => {
    const read = await f.inspect("ref-owner"); const runtimeId = read.controls![0].runtimeId;
    await rejects("STALE_OBSERVATION", () => f.backend.execute({ action: "set_control_value", windowHandle: f.handle, controlRuntimeId: runtimeId, text: "bad", taskId: "other-owner" }));
    const newer = await f.observe("ref-owner");
    await rejects("STALE_OBSERVATION", () => f.backend.execute({ action: "click_client", windowHandle: f.handle, observationId: newer.observationId, controlRuntimeId: runtimeId, x: 40, y: 40, taskId: "ref-owner" }));
    assert.equal(f.state.setValueCalls, 0); assert.equal(f.state.edges.length, 0);
  });
  await check("coordinate control input revalidates fresh bounds before any event", async f => {
    const read = await f.inspect();
    f.state.readControlHook = control => ({ ...control, boundsReliable: false });
    await rejects("STALE_OBSERVATION", () => f.backend.execute({ action: "click_client", windowHandle: f.handle, observationId: read.observationId, controlRuntimeId: read.controls![0].runtimeId, x: 40, y: 40 }));
    assert.equal(f.state.moves.length, 0); assert.equal(f.state.edges.length, 0);
    const semantic = await f.backend.execute({ action: "set_control_value", windowHandle: f.handle, controlRuntimeId: read.controls![0].runtimeId, text: "你好🌍" });
    assert.equal(semantic.verified, true); assert.equal(f.state.text, "你好🌍"); assert.equal(f.state.captureCalls, 0);
  });
  await check("set_control_value focuses and replaces Electron Text-only controls through keyboard/clipboard", async f => {
    f.state.text = "old content that must be replaced";
    f.state.controls = [{ runtimeId: "electron-text-only", controlType: "Edit", name: "Unicode input", enabled: true, offscreen: false, keyboardFocusable: true, hasKeyboardFocus: false, patterns: ["TextPattern"], text: f.state.text, boundsReliable: false, interfaces: ["org.a11y.atspi.Accessible", "org.a11y.atspi.Component", "org.a11y.atspi.Text"], states: ["editable", "focusable", "sensitive", "visible"] } as any];
    f.state.inputHook = args => {
      if (args.includes("29:1") && args.includes("30:1")) f.state.replaceOnPaste = true;
      if (args.includes("29:1") && args.includes("47:1")) {
        const pasted = f.state.clipboard.at(-1) ?? "";
        f.state.text = f.state.replaceOnPaste ? pasted : f.state.text + pasted;
        f.state.replaceOnPaste = false;
      }
    };
    const read = await f.inspect();
    const control = read.controls!.find(item => item.name === "Unicode input")!;
    const value = "中文输入 🧪 café Ω\n第二行";
    const result = await f.backend.execute({ action: "set_control_value", windowHandle: f.handle, controlRuntimeId: control.runtimeId, text: value });
    assert.equal(f.state.atspiFocusCalls, 1);
    assert.equal(f.state.setValueCalls, 0);
    assert.deepEqual(f.state.clipboard, [value]);
    assert.equal(f.state.text, value);
    assert.equal(result.executed, true);
    assert.equal(result.verified, true);
    assert.equal(result.textReadback, value);
    assert.deepEqual(f.state.edges, [["key", "29:1", "30:1"], ["key", "30:0", "29:0"], ["key", "29:1", "47:1"], ["key", "47:0", "29:0"]]);
    assert.equal(f.state.captureCalls, 0);
  });
  await check("Unicode insertion uses clipboard and preserves semantic uncertainty", async f => {
    const result = await f.backend.execute({ action: "type_text", windowHandle: f.handle, text: "中文 e\u0301 😀" });
    assert.equal(f.state.clipboard[0], "中文 e\u0301 😀"); assert.equal(result.pasted, true); assert.equal(result.verified, false); assert.equal(f.state.captureCalls, 0);
    assert.deepEqual(f.state.edges, [["key", "29:1", "47:1"], ["key", "47:0", "29:0"]]);
  });
  await check("type_text never overwrites clipboard when ydotool is unavailable", async f => {
    const input = new YdotoolInput({ available: () => false });
    const backend = new LinuxComputerUseBackend({
      compositor: f.compositor, atspi: f.atspi, input,
      now: () => f.state.time, sleep: async () => {},
      pasteViaClipboard: text => { f.state.clipboard.push(text); },
    });
    try {
      await assert.rejects(() => backend.execute({ action: "type_text", windowHandle: f.handle, text: "must not reach clipboard" }), (error: unknown) => {
        assert.ok(error instanceof ComputerUseError);
        assert.equal(error.code, "HOST_UNAVAILABLE");
        assert.equal((error.details as { executed?: unknown } | undefined)?.executed, false);
        return true;
      });
      assert.deepEqual(f.state.clipboard, [], "unavailable input must fail before touching clipboard");

      f.state.text = "existing";
      f.state.controls = [{ runtimeId: "electron-text-only", controlType: "Edit", name: "Unicode input", enabled: true, offscreen: false, keyboardFocusable: true, hasKeyboardFocus: false, patterns: ["TextPattern"], text: f.state.text, boundsReliable: false, interfaces: ["org.a11y.atspi.Accessible", "org.a11y.atspi.Component", "org.a11y.atspi.Text"], states: ["editable", "focusable", "sensitive", "visible"] } as any];
      const inspection = await backend.execute({ action: "inspect_controls", windowHandle: f.handle });
      const control = inspection.controls?.[0];
      assert.ok(control);
      await assert.rejects(() => backend.execute({ action: "set_control_value", windowHandle: f.handle, controlRuntimeId: control.runtimeId, text: "must not replace" }), (error: unknown) => {
        assert.ok(error instanceof ComputerUseError);
        assert.equal((error.details as { executed?: unknown } | undefined)?.executed, false);
        return true;
      });
      assert.deepEqual(f.state.clipboard, []);
      assert.equal(f.state.atspiFocusCalls, 0, "no focus side effect before clipboard/tool readiness");
    } finally { await backend.shutdown(); }
  });

  await check("clipboard paste probes ydotoold before overwriting user clipboard", async f => {
    const calls: string[][] = [];
    const input = new YdotoolInput({ available: () => true, probeBeforeInput: true, runner: async args => {
      calls.push([...args]);
      if (args[0] === "debug") throw new ComputerUseError("HOST_UNAVAILABLE", "failed to connect to ydotoold", { executed: false });
    } });
    const backend = new LinuxComputerUseBackend({
      compositor: f.compositor, atspi: f.atspi, input,
      now: () => f.state.time, sleep: async () => {},
      pasteViaClipboard: text => { f.state.clipboard.push(text); },
    });
    try {
      await assert.rejects(() => backend.execute({ action: "type_text", windowHandle: f.handle, text: "must not overwrite" }), (error: unknown) => {
        assert.ok(error instanceof ComputerUseError);
        assert.equal(error.code, "HOST_UNAVAILABLE");
        assert.equal((error.details as { executed?: unknown } | undefined)?.executed, false);
        return true;
      });
      assert.deepEqual(f.state.clipboard, [], "daemon probe failure must happen before clipboard side effect");
      assert.deepEqual(calls, [["debug"]]);
    } finally { await backend.shutdown(); }
  });

  await check("type_text uses Ctrl+Shift+V for terminal windows and reports clipboard side effect", async f => {
    f.window.className = "Alacritty";
    f.window.processName = "alacritty";
    const result = await f.backend.execute({ action: "type_text", windowHandle: f.handle, text: "echo hi" });
    assert.equal(result.pasted, true);
    assert.equal(result.pasteChord, "Ctrl+Shift+V");
    assert.equal(result.clipboardRestored, false);
    assert.equal(f.state.clipboard.at(-1), "echo hi");
    assert.deepEqual(f.state.edges, [["key", "29:1", "42:1", "47:1"], ["key", "47:0", "42:0", "29:0"]]);
  });

  await check("batch refreshes observationId from re-observing steps", async f => {
    const observed = await f.observe();
    const backend = f.backend as unknown as {
      perform: (stepInput: { observationId?: string; action?: string }, owner: string, signal: AbortSignal) => Promise<unknown>;
      remember: (window: unknown, owner: string) => string;
    };
    const original = backend.perform.bind(f.backend);
    const seen: Array<string | undefined> = [];
    let refreshed = "";
    backend.perform = async (stepInput, owner, signal) => {
      seen.push(stepInput.observationId);
      if (seen.length === 1) {
        refreshed = backend.remember(f.window, owner);
        return { action: stepInput.action, window: f.window, observationId: refreshed, executed: true, verified: false, detail: "fixture re-observation" };
      }
      return await original(stepInput, owner, signal);
    };
    try {
      const result = await f.backend.execute({
        observationId: observed.observationId,
        actions: [{ action: "key_press", key: "A" }, { action: "key_press", key: "B" }],
      });
      assert.equal(result.batch?.completed, true);
      assert.notEqual(refreshed, observed.observationId);
      assert.deepEqual(seen, [observed.observationId, refreshed], "later batch steps must receive the refreshed observationId");
      assert.equal(f.state.edges.length, 2, "only the second step should emit events");
    } finally {
      delete (f.backend as unknown as { perform?: unknown }).perform;
    }
  });

  await check("diagnostics probe separately without a screenshot or input event", async f => {
    f.state.captureFailure = true;
    const status = await f.backend.execute({ action: "status" });
    assert.equal((status.capabilities as any).accessibility.available, true); assert.equal((status.capabilities as any).screenshot.available, false);
    assert.equal(f.state.captureCalls, 0); assert.deepEqual(f.state.edges, [["debug"]]);
    const count = f.state.snapshotCalls; f.backend.status(); f.backend.status(); assert.equal(f.state.snapshotCalls, count);
  });
  await check("Linux diagnostics document task-scoped lifetimes, OCR boundary and Chromium accessibility", async f => {
    const description = computerUseToolCopy("linux").description;
    assert.match(description, /observation_id.*5 分钟.*task_id/);
    assert.match(description, /app_session_id.*10 分钟.*task_id/);
    assert.match(description, /ocr_window.*OCR_UNAVAILABLE/);
    assert.match(description, /--force-renderer-accessibility/);
    await assert.rejects(() => f.backend.execute({ action: "ocr_window", windowHandle: f.handle }), (error: unknown) =>
      error instanceof ComputerUseError && error.code === "OCR_UNAVAILABLE" && /不提供/.test(error.message));
  });

  await check("status exposes an unconfirmed AT-SPI quarantine fence in the accessibility capability", async f => {
    const atspi = new AtSpiClient();
    (atspi as unknown as { quarantineFailure?: unknown }).quarantineFailure = {
      child: {},
      error: new ComputerUseError("HOST_UNAVAILABLE", "无法确认旧 AT-SPI worker 已停止"),
    };
    const backend = new LinuxComputerUseBackend({
      compositor: f.compositor, atspi,
      input: new YdotoolInput({ available: () => false }),
      now: () => f.state.time, sleep: async () => {},
    });
    const status = backend.status();
    assert.equal(status.capabilities?.accessibility?.available, false);
    assert.match(status.capabilities?.accessibility?.reason ?? "", /无法确认旧 AT-SPI worker 已停止/);
    assert.match(status.detail, /AT-SPI worker 隔离尚未完成/);
    (atspi as unknown as { quarantineFailure?: unknown }).quarantineFailure = undefined;
  });

  await check("Lua cursor/focus APIs use exact opaque addresses and verified cursor readback", async f => {
    assert.match(buildFocusScript(f.handle), /hl\.dsp\.focus/); assert.match(buildCursorMoveScript({ x: -5, y: 7 }), /hl\.dsp\.cursor\.move/);
    const calls: string[][] = [];
    const desktop = createHyprlandDesktop(async args => { calls.push(args); if (args[1] === "version") return JSON.stringify({ version: "0.56.2" }); if (args[0] === "repl" && args[1] === HYPRLAND_LUA_CAPABILITY_PROBE) return "wavealstra-lua-1"; if (args[0] === "repl") return "moved"; if (args[1] === "cursorpos") return JSON.stringify({ x: -3, y: 7 }); throw new Error(`unexpected ${args.join(" ")}`); }, { events: { connected: true, revision: 0, async connect() {}, identity: address => `life:${address}`, async shutdown() {} } });
    await rejects("HOST_PROTOCOL_ERROR", () => desktop.movePointer({ x: -5, y: 7 }));
    assert.ok(calls.some(args => args[0] === "repl")); assert.ok(calls.some(args => args[1] === "cursorpos")); await desktop.shutdown?.();
  });
  await check("window control validates expected pid and lifecycle identity before mutation", async f => {
    assert.match(buildMoveScript(f.handle, -1200, 80, 1001), /tonumber\(w\.pid\) == 1001/);
    const calls: string[][] = [];
    const control = createHyprlandWindowControl(async args => {
      calls.push([...args]);
      if (args[0] === "repl" && args[1].includes("tonumber(w.pid) == 999")) return "changed";
      throw new Error(`unexpected ${args.join(" ")}`);
    });
    await rejects("TARGET_CHANGED", () => control.move(f.handle, 10, 10, undefined, { ...f.window, processId: 999 }));
    assert.equal(calls.length, 1);

    let snapshots = 0;
    const desktop = { ...f.compositor, async snapshot(signal?: AbortSignal) { snapshots += 1; return await f.compositor.snapshot(signal); } };
    const controlWithProbe = createHyprlandWindowControl(async args => {
      if (args[0] === "repl" && args[1].includes('return "moved"')) return "moved";
      if (args[0] === "repl" && args[1].includes("tonumber(w.pid) == 1001")) return "0,80,600,500,true";
      throw new Error(`unexpected ${args.join(" ")}`);
    }, { desktop });
    await controlWithProbe.move(f.handle, 10, 10, undefined, f.window);
    assert.equal(snapshots, 2, "desktop probe/snapshot must verify identity before and after mutation");
    await rejects("TARGET_CHANGED", () => controlWithProbe.move(f.handle, 10, 10, undefined, { ...f.window, identityToken: "stale:0" }));
  });

  await check("compositor stable IDs close socket delivery races and visibility blocks input", async f => {
    let stableId = "1abc";
    const client = () => ({ address: f.handle, stableId, pid: 10, class: "Fixture", title: "Fixture", mapped: true, visible: true, acceptsInput: true, at: [-1500, 80], size: [600, 500], monitor: 1, workspace: { id: 1 }, xwayland: false, floating: true });
    const rawMonitors = [{ id: 1, name: "DP-1", x: -1600, y: 0, width: 2000, height: 1500, scale: 1.25, transform: 0, activeWorkspace: { id: 1 } }];
    const desktop = createHyprlandDesktop(async args => {
      if (args[1] === "version") return JSON.stringify({ version: "0.56.2" });
      if (args[0] === "repl") return "wavealstra-lua-1";
      if (args[1] === "monitors") return JSON.stringify(rawMonitors);
      if (args[1] === "clients") return JSON.stringify([client()]);
      if (args[1] === "activewindow") return JSON.stringify({ address: f.handle });
      throw new Error(`unexpected ${args.join(" ")}`);
    }, { events: { connected: true, revision: 0, async connect() {}, identity: address => `same-event-epoch:${address}`, async shutdown() {} } });
    const before = await desktop.snapshot(); stableId = "1abd";
    const after = await desktop.snapshot(); assert.notEqual(before.windows[0].identityToken, after.windows[0].identityToken);
    const parsed = parseHyprlandWindows([{ ...client(), visible: false, acceptsInput: false }], parseHyprlandMonitors(rawMonitors), f.handle)[0];
    assert.equal(parsed.visible, false); assert.equal(parsed.acceptsInput, false);
    f.window.acceptsInput = false;
    await rejects("CONTROL_NOT_ACTIONABLE", () => f.coordinates("click_client")); assert.equal(f.state.edges.length, 0);
    assert.match(buildMoveScript(f.handle, -1200, 80), /action = "set"/); await desktop.shutdown?.();
  });
  await check("screenshot capability does not keep an old successful verified flag after failure", async f => {
    let fail = false; const png = Buffer.alloc(24); Buffer.from("89504e470d0a1a0a", "hex").copy(png); png.writeUInt32BE(600, 16); png.writeUInt32BE(500, 20);
    const provider = createGrimScreenshotProvider({ available: () => true, runner: async () => { if (fail) throw new Error("forced capture failure"); return png; } });
    await provider.capture({ snapshot: await f.compositor.snapshot(), window: f.window }); assert.equal((await provider.probe()).verified, true);
    fail = true; await rejects("CAPTURE_FAILED", () => provider.capture({ snapshot: { windows: f.state.windows, monitors: f.state.monitors, layoutId: f.state.layoutId, observedAt: f.state.time }, window: f.window }));
    assert.equal((await provider.probe()).verified, false);
  });
  await check("grim receives mutually exclusive -g geometry for window, screen and full captures", async f => {
    const calls: string[][] = [];
    const png = (width: number, height: number) => {
      const bytes = Buffer.alloc(24);
      Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
      bytes.writeUInt32BE(width, 16);
      bytes.writeUInt32BE(height, 20);
      return bytes;
    };
    const provider = createGrimScreenshotProvider({
      available: () => true,
      runner: async args => {
        calls.push([...args]);
        const match = /^(-?\d+),(-?\d+) (\d+)x(\d+)$/.exec(args[1] ?? "");
        if (!match) throw new Error(`unexpected grim geometry: ${args.join(" ")}`);
        return png(Number(match[3]), Number(match[4]));
      },
    });
    const snapshot = await f.compositor.snapshot();
    await provider.capture({ snapshot, window: f.window });
    await provider.capture({ snapshot, screenId: "DP-left" });
    await provider.capture({ snapshot });
    for (const args of calls) assert.equal(args.includes("-g") && args.includes("-o"), false, `-g/-o must not coexist: ${args.join(" ")}`);
    assert.deepEqual(calls[0], ["-g", "-1500,80 600x500", "-s", "1", "-t", "png", "-"]);
    assert.deepEqual(calls[1], ["-g", "-1600,0 1600x960", "-s", "1", "-t", "png", "-"]);
    assert.deepEqual(calls[2], ["-g", "-1600,0 2800x960", "-s", "1", "-t", "png", "-"]);
  });

  await check("windowtitlev2 storms do not advance snapshot revision and snapshot succeeds in one pass", async f => {
    class EventSocket extends EventEmitter {
      destroyed = false; connecting = true;
      destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } return this; }
    }
    const sockets: EventSocket[] = [];
    const events = new HyprlandEvents({
      path: "/test/windowtitle/socket2",
      connectSocket: () => {
        const socket = new EventSocket(); sockets.push(socket);
        queueMicrotask(() => { socket.connecting = false; socket.emit("connect"); });
        return socket as unknown as Socket;
      },
    });
    const rawMonitors = [{ id: 1, name: "DP-1", x: -1600, y: 0, width: 2000, height: 1500, scale: 1.25, transform: 0, activeWorkspace: { id: 1 } }];
    const rawClient = { address: f.handle, stableId: "1abc", pid: 1001, class: "Fixture", title: "Fixture", mapped: true, visible: true, acceptsInput: true, at: [-1500, 80], size: [600, 500], monitor: 1, workspace: { id: 1 }, xwayland: false, floating: true };
    const calls: string[][] = [];
    try {
      await events.connect();
      const desktop = createHyprlandDesktop(async args => {
        calls.push(args);
        if (args[1] === "version") return JSON.stringify({ version: "0.56.2" });
        if (args[0] === "repl" && args[1] === HYPRLAND_LUA_CAPABILITY_PROBE) return "wavealstra-lua-1";
        if (args[1] === "monitors") return JSON.stringify(rawMonitors);
        if (args[1] === "clients") {
          sockets[0].emit("data", Buffer.from("windowtitlev2>>abc,Title One\nwindowtitle>>abc,Title Two\n"));
          return JSON.stringify([rawClient]);
        }
        if (args[1] === "activewindow") return JSON.stringify({ address: f.handle });
        throw new Error(`unexpected ${args.join(" ")}`);
      }, { events });
      const revision = events.revision;
      const snapshot = await desktop.snapshot();
      assert.equal(events.revision, revision, "windowtitle/windowtitlev2 must not invalidate snapshots");
      assert.equal(snapshot.windows[0]?.handle, f.handle);
      assert.equal(calls.filter(args => args[1] === "clients").length, 1, "snapshot must not retry on title events");
      await desktop.shutdown?.();
    } finally { await events.shutdown(); }
  });

  await check("socket2 window lifetime changes invalidate reused identical addresses", async () => {
    class EventSocket extends EventEmitter {
      destroyed = false; connecting = true;
      destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } return this; }
    }
    const sockets: EventSocket[] = [];
    let disconnected = 0;
    const events = new HyprlandEvents({
      path: "/test/hyprland/socket2", onDisconnect: () => { disconnected++; },
      connectSocket: () => {
        const socket = new EventSocket(); sockets.push(socket);
        queueMicrotask(() => { socket.connecting = false; socket.emit("connect"); });
        return socket as unknown as Socket;
      },
    });
    try {
      await events.connect(); const before = events.identity("0x123"); assert.ok(before);
      sockets[0].emit("data", Buffer.from("closewindow>>123\nopenwindow>>123,1,Fixture,Fixture\n"));
      const after = events.identity("0x123"); assert.ok(after); assert.notEqual(before, after);
      sockets[0].destroy(); assert.equal(events.identity("0x123"), undefined); assert.equal(disconnected, 1);
      await events.connect(); assert.notEqual(events.identity("0x123"), after);
      // A stale socket cannot invalidate a reconnected stream.
      const reconnected = events.identity("0x123"); sockets[0].emit("close");
      assert.equal(events.identity("0x123"), reconnected);
    } finally { await events.shutdown(); }
  });
  console.log(`\n${passed} Linux native backend behavior checks passed (mock desktop; no GUI acceptance claim).`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
