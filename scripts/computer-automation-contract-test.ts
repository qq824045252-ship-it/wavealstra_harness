import assert from "node:assert/strict";
import { WindowsComputerUseFixture as ComputerAutomationService } from "./windows-input-fixture";
import { WindowsComputerUseBackend } from "../src/main/platform/computer-use/windows/WindowsComputerUseBackend";
import { setHeldInputReleaser, waitForHeldInputRelease, onHeldInputReleased } from "../src/main/platform/computer-use/heldInput";
import { computerUseRunCoordinator } from "../src/main/capabilities/ComputerUseRunCoordinator";
import { computerUseOverlayService } from "../src/main/platform/computer-use/overlay";
import { requestWithWindowsFocusRecovery, type WindowsFocusRecoveryBudget } from "../src/main/platform/computer-use/windows/WindowsFocusRecovery";
import { isKnownWindowsShellOverlay } from "../src/main/platform/computer-use/windows/windowsShellOverlayPolicy";
import { resolveCaptureRect } from "../src/main/platform/computer-use/windows/WindowCaptureService";
import {
  WINDOWS_AUTOMATION_ERROR_CODES,
  WindowsAutomationError,
  normalizeWindowInfo,
  validateClientPoint,
  type ControlInfo,
  type WindowInfo,
} from "../src/main/platform/computer-use/protocol";
import { COMPUTER_EXEC_READONLY_ACTIONS, isComputerExecReadonly, isDangerousTool, isSideEffectTool } from "../src/shared/pi-event-mapper";

const requiredActions = [
  "attach_app",
  "status", "active_window", "list_windows", "inspect_window", "focus_window", "wait_for_window",
  "screenshot", "screenshot_window", "ocr_window", "inspect_controls", "find_control", "invoke_control", "set_control_value",
  "move_client", "click_client", "drag_client", "scroll_client",
  "mouse_down_client", "mouse_up_client", "key_down", "key_up", "paste_text", "drag_screen",
  "mouse_move", "mouse_click", "mouse_drag", "scroll", "key_press", "type_text",
];
const readonlyActions = [
  "attach_app",
  "status", "active_window", "list_windows", "inspect_window", "wait_for_window",
  "screenshot", "ocr_window", "inspect_controls", "find_control",
];

function windowFixture(overrides: Partial<WindowInfo> = {}): WindowInfo {
  return {
    handle: "1234",
    processId: 55,
    processName: "fixture",
    title: "Fixture",
    className: "FixtureClass",
    visible: true,
    minimized: false,
    foreground: true,
    windowRect: { left: -1800, top: 50, right: -800, bottom: 750, width: 1000, height: 700 },
    clientRect: { x: 0, y: 0, width: 1200, height: 800 },
    clientOrigin: { x: -1788, y: 82 },
    dpi: 144,
    scaleFactor: 1.5,
    monitorHandle: "9",
    monitorRect: { left: -1920, top: 0, right: 0, bottom: 1080, width: 1920, height: 1080 },
    ...overrides,
  };
}

function controlFixture(overrides: Partial<ControlInfo> = {}): ControlInfo {
  return {
    ref: "e7",
    runtimeId: "42.1234.7",
    automationId: "SubmitButton",
    name: "Submit",
    controlType: "Button",
    enabled: true,
    offscreen: false,
    keyboardFocusable: true,
    hasKeyboardFocus: false,
    clientBoundsDip: { x: 20, y: 40, width: 100, height: 32 },
    bounds: { left: 20, top: 40, width: 100, height: 32 },
    patterns: ["Invoke", "ScrollItem"],
    depth: 2,
    ...overrides,
  };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof WindowsAutomationError && error.code === code);
}

async function testFocusRecovery(): Promise<void> {
  const target = windowFixture({ foreground: false });
  const overlay = {
    handle: "880", processId: 88, processName: "ShellExperienceHost", className: "Windows.UI.Core.CoreWindow",
    processPath: "C:\\Windows\\SystemApps\\ShellExperienceHost_cw5n1h2txyewy\\ShellExperienceHost.exe",
    windowsDirectory: "C:\\Windows", visible: true, foreground: true,
  };
  assert.equal(isKnownWindowsShellOverlay(overlay), true);
  for (const invalid of [
    { ...overlay, processName: "ordinary-app" },
    { ...overlay, className: "Chrome_WidgetWin_1" },
    { ...overlay, processPath: "C:\\Users\\user\\ShellExperienceHost.exe" },
    { ...overlay, processPath: "" }, { ...overlay, foreground: false }, { ...overlay, processId: 0 },
  ]) assert.equal(isKnownWindowsShellOverlay(invalid), false, "class/name alone must not authorize Escape");

  function fixture(options: {
    foreground?: unknown; proofTarget?: WindowInfo; current?: WindowInfo; beforeInput?: boolean;
    noProof?: boolean; dismissed?: boolean; failRetry?: boolean; onDismiss?: () => void;
    beforeInputState?: unknown; afterInputState?: unknown; inspectFails?: boolean;
  } = {}) {
    const calls: string[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    let attempts = 0, effects = 0;
    const inputState = { owner: "__direct__", hostInstance: "focus-native-host", controls: [] };
    const fail = () => new WindowsAutomationError("FOCUS_FAILED", "controlled native focus failure", options.noProof ? {} : {
      focusAttempt: { beforeInput: options.beforeInput ?? true, targetWindow: options.proofTarget ?? target, foregroundWindow: options.foreground ?? overlay },
      ownedInputState: "beforeInputState" in options ? options.beforeInputState : inputState,
    });
    const params = { target: { windowHandle: target.handle, expectedProcessId: target.processId }, x: 10, y: 20 };
    const request = (async (action: string, supplied: unknown, _timeout?: number, signal?: AbortSignal) => {
      calls.push(action); signals.push(signal);
      if (action === "dismiss_shell_overlay") {
        assert.deepEqual((supplied as { overlay: unknown }).overlay, options.foreground ?? overlay);
        assert.equal((supplied as { inputOwner: string }).inputOwner, inputState.owner);
        assert.equal((supplied as { expectedInputHost: string }).expectedInputHost, inputState.hostInstance);
        options.onDismiss?.();
        return { dismissed: options.dismissed ?? true, ownedInputState: "afterInputState" in options ? options.afterInputState : inputState };
      }
      if (action === "inspect_window") {
        if (options.inspectFails) throw new WindowsAutomationError("WINDOW_NOT_FOUND", "target disappeared after Escape", { ownedInputState: { ...inputState, hostInstance: "unrelated-inspection-host" } });
        return options.current ?? target;
      }
      const replay = supplied as { target: { expectedFocusWindow?: WindowInfo } };
      const geometryPinned = action === "click_client";
      assert.deepEqual(supplied, {
        ...params,
        ...(attempts > 0 ? { inputOwner: inputState.owner, expectedInputHost: inputState.hostInstance } : {}),
        target: { ...params.target, ...(attempts > 0 && geometryPinned ? { expectedFocusWindow: target } : {}) },
      });
      if (attempts > 0 && geometryPinned) assert.strictEqual(replay.target.expectedFocusWindow, target);
      if (attempts > 0 && !geometryPinned) assert.equal(replay.target.expectedFocusWindow, undefined);
      if (++attempts === 1 || options.failRetry) throw fail();
      return { effect: ++effects };
    }) as Parameters<typeof requestWithWindowsFocusRecovery>[0];
    const run = (
      budget: WindowsFocusRecoveryBudget = { attempted: false },
      signal?: AbortSignal,
      action: "click_client" | "focus_window" | "invoke_control" = "click_client",
    ) => requestWithWindowsFocusRecovery(request, action, params as never, target, budget, signal);
    return { calls, signals, run, get effects() { return effects; } };
  }

  // Coordinate action: retries once with pinned geometry
  const success = fixture(), signal = new AbortController().signal, budget = { attempted: false };
  await success.run(budget, signal, "click_client");
  assert.deepEqual(success.calls, ["click_client", "dismiss_shell_overlay", "inspect_window", "click_client"]);
  assert.equal(success.effects, 1);
  assert.ok(success.signals.every((item) => item === signal));

  // Coordinate action rejects geometry shift during recovery
  const shifted = windowFixture({ foreground: false, clientRect: { x: 0, y: 0, width: 1220, height: 800 } });
  await expectCode(fixture({ current: shifted }).run({ attempted: false }, undefined, "click_client"), "STALE_OBSERVATION");

  // Semantic invoke_control tolerates geometry shift during shell-overlay recovery (not coordinate-based)
  const semanticShifted = fixture({ current: shifted });
  await semanticShifted.run({ attempted: false }, undefined, "invoke_control");
  assert.equal(semanticShifted.effects, 1, "semantic UIA action must not fail shell-overlay recovery due to window resize");

  // focus_window also tolerates geometry shift during shell-overlay recovery
  const focusShifted = fixture({ current: shifted });
  await focusShifted.run({ attempted: false }, undefined, "focus_window");
  assert.equal(focusShifted.effects, 1);

  // Non-overlay foreground must never trigger Escape
  const nonOverlay = fixture({ foreground: { ...overlay, processName: "notepad" } });
  await expectCode(nonOverlay.run(), "FOCUS_FAILED");
  assert.deepEqual(nonOverlay.calls, ["click_client"]);

  // Exhausted budget must not send a second Escape
  const second = fixture();
  await expectCode(second.run({ attempted: true }), "FOCUS_FAILED");
  assert.deepEqual(second.calls, ["click_client"]);

  // Missing Escape release receipt fails with HOST_PROTOCOL_ERROR
  const missingReceipt = fixture({ afterInputState: {} });
  await expectCode(missingReceipt.run(), "HOST_PROTOCOL_ERROR");
}

async function testWindowsOwnedInputAndTimeoutIsolation(): Promise<void> {
  const window = windowFixture();
  const taskId = "windows-owned-input";
  const own = new Set<string>();
  const physical = new Set<string>(["user:Control", "other-driver:right"]);
  const events: string[] = [];
  let releases = 0, receipts = 0;
  let started!: () => void;
  const releaseStarted = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const releaseGate = new Promise<void>(resolve => { finish = resolve; });
  const backend = new WindowsComputerUseBackend({
    waitForQuiescence: async () => {},
    request: async (action: string, params: { inputOwner: string; expectedInputHost?: string; controls?: string[] }) => {
      if (action === "inspect_window") return window;
      if (action === "list_windows") return [window];
      if (action === "key_down") { own.add("key:16:0:0"); physical.add("driver:Shift"); events.push("down"); }
      else if (action === "mouse_down_client") { own.add("mouse:left"); physical.add("driver:left"); events.push("mouse-down"); }
      else if (action === "release_owned_input") {
        releases++; events.push("release-start");
        assert.equal(params.expectedInputHost, "original-host");
        assert.deepEqual(new Set(params.controls), own, "cleanup may request only the original driver's recorded controls");
        started(); await releaseGate;
        own.clear(); physical.delete("driver:Shift"); physical.delete("driver:left"); events.push("up");
        return { inputReleased: true, ownedInputState: { owner: params.inputOwner, hostInstance: "original-host", controls: [] } };
      } else throw new Error(`Unexpected owned input fixture action: ${action}`);
      return { ownedInputState: { owner: params.inputOwner, hostInstance: "original-host", controls: [...own] } };
    },
  } as never);
  setHeldInputReleaser((owner, recovery) => backend.releaseHeldInput(owner, recovery));
  const unsubscribe = onHeldInputReleased((owner) => {
    if (owner !== taskId) return;
    assert(events.includes("up"), "no resource-release receipt may be broadcast before actual owned UP finishes");
    events.push("receipt"); receipts++;
  });
  try {
    await backend.execute({ action: "key_down", taskId, key: "Shift", windowHandle: window.handle, observeAfter: false });
    await backend.execute({ action: "mouse_down_client", taskId, x: 10, y: 10, windowHandle: window.handle, observeAfter: false });
    computerUseRunCoordinator.endTask(taskId);
    await releaseStarted;
    assert.equal(receipts, 0);
    assert(physical.has("driver:Shift"));
    const cleanup = waitForHeldInputRelease(taskId);
    finish(); await cleanup;
    assert.equal(receipts, 1);
    assert.deepEqual(events, ["down", "mouse-down", "release-start", "up", "receipt"]);
    assert.deepEqual(physical, new Set(["user:Control", "other-driver:right"]), "cleanup never releases user or other-driver controls");
    await backend.releaseHeldInput(taskId);
    assert.equal(releases, 1, "a repeated cleanup cannot emit a second UP for the same held generation");
  } finally { finish(); unsubscribe(); setHeldInputReleaser(undefined); computerUseRunCoordinator.endTask(taskId); }

  // Strict quarantine for SendInput actions when receipt is missing/uncertain
  for (const mode of ["missing", "wrong-owner", "transport-unknown", "changed-host", "incomplete"] as const) {
    let upCalls = 0;
    const uncertain = new WindowsComputerUseBackend({
      waitForQuiescence: async () => {},
      request: async (action: string, params: { inputOwner: string }) => {
        if (action === "inspect_window") return window;
        if (action === "list_windows") return [window];
        if (action === "key_down") {
          if (mode === "transport-unknown") throw new WindowsAutomationError("REQUEST_TIMEOUT", "unknown DOWN delivery");
          if (mode === "missing") return {};
          return { ownedInputState: { owner: mode === "wrong-owner" ? "foreign" : params.inputOwner, hostInstance: "original-host", controls: ["key:16:0:0"] } };
        }
        if (action === "release_owned_input") {
          upCalls++;
          return { inputReleased: true, ownedInputState: { owner: params.inputOwner, hostInstance: mode === "changed-host" ? "replacement-empty-host" : "original-host",
            controls: mode === "incomplete" ? ["key:16:0:0"] : [] } };
        }
        throw new Error(action);
      },
    } as never);
    const down = uncertain.execute({ action: "key_down", key: "Shift", windowHandle: window.handle, observeAfter: false });
    if (mode === "changed-host" || mode === "incomplete") await down;
    else await expectCode(down, mode === "transport-unknown" ? "REQUEST_TIMEOUT" : "HOST_PROTOCOL_ERROR");
    await expectCode(uncertain.releaseHeldInput(), "HOST_UNAVAILABLE");
    assert.equal(upCalls, mode === "changed-host" || mode === "incomplete" ? 1 : 0, "unknown DOWN cannot authorize a blind cleanup");
    await expectCode(uncertain.releaseHeldInput(), "HOST_UNAVAILABLE");
  }

  // P0 fix: Non-SendInput semantic/focus actions timing out without shell-overlay Escape MUST NOT brick the backend!
  let failInvokeWithTimeout = true;
  let clickSucceeded = 0;
  const resilient = new WindowsComputerUseBackend({
    waitForQuiescence: async () => {},
    request: async (action: string, params: { inputOwner?: string }) => {
      const owner = params.inputOwner ?? "__direct__";
      const receipt = { owner, hostInstance: "host-1", controls: [] };
      if (action === "inspect_window") return window;
      if (action === "list_windows") return [window];
      if (action === "find_control") return { window, control: controlFixture() };
      if (action === "invoke_control") {
        if (failInvokeWithTimeout) {
          failInvokeWithTimeout = false;
          throw new WindowsAutomationError("REQUEST_TIMEOUT", "simulated slow UIA invoke timeout");
        }
        return { window, control: controlFixture(), invokedPattern: "Invoke", ownedInputState: receipt };
      }
      if (action === "set_control_value") {
        throw new WindowsAutomationError("HOST_UNAVAILABLE", "simulated host crash during UIA set_control_value");
      }
      if (action === "click_client") {
        clickSucceeded += 1;
        return { ownedInputState: receipt };
      }
      throw new Error(`Unexpected action ${action}`);
    },
  } as never);

  await expectCode(
    resilient.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: "e7", observeAfter: false }),
    "REQUEST_TIMEOUT",
  );
  await expectCode(
    resilient.execute({ action: "set_control_value", windowHandle: window.handle, controlRef: "e7", text: "abc", observeAfter: false }),
    "HOST_UNAVAILABLE",
  );
  // Both subsequent SendInput and releaseHeldInput must remain healthy (not permanently quarantined)
  await resilient.execute({ action: "click_client", windowHandle: window.handle, x: 10, y: 10, observeAfter: false });
  assert.equal(clickSucceeded, 1, "SendInput must still work after non-SendInput UIA timeout/crash");
  const released = await resilient.releaseHeldInput();
  assert.deepEqual(released, { keys: [], buttons: [] });

  // Conversely, if invoke_control DOES fire shell-overlay Escape and loses its receipt, it MUST quarantine!
  const overlay = {
    handle: "880", processId: 88, processName: "ShellExperienceHost", className: "Windows.UI.Core.CoreWindow",
    processPath: "C:\\Windows\\SystemApps\\ShellExperienceHost_cw5n1h2txyewy\\ShellExperienceHost.exe",
    windowsDirectory: "C:\\Windows", visible: true, foreground: true,
  };
  const escapeUncertain = new WindowsComputerUseBackend({
    waitForQuiescence: async () => {},
    request: async (action: string, params: { inputOwner?: string }) => {
      const owner = params.inputOwner ?? "__direct__";
      const receipt = { owner, hostInstance: "host-esc", controls: [] };
      if (action === "inspect_window") return windowFixture({ foreground: false });
      if (action === "find_control") return { window: windowFixture({ foreground: false }), control: controlFixture() };
      if (action === "invoke_control") {
        throw new WindowsAutomationError("FOCUS_FAILED", "blocked by shell overlay", {
          focusAttempt: { beforeInput: true, targetWindow: windowFixture({ foreground: false }), foregroundWindow: overlay },
          ownedInputState: receipt,
        });
      }
      if (action === "dismiss_shell_overlay") {
        // Missing ownedInputState receipt after Escape!
        return { dismissed: true };
      }
      if (action === "click_client") return { ownedInputState: receipt };
      throw new Error(`Unexpected action ${action}`);
    },
  } as never);
  await expectCode(
    escapeUncertain.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: "e7", observeAfter: false }),
    "HOST_PROTOCOL_ERROR",
  );
  await expectCode(
    escapeUncertain.execute({ action: "click_client", windowHandle: window.handle, x: 10, y: 10, observeAfter: false }),
    "HOST_UNAVAILABLE",
  );
}

async function testGuardedTargetDecouplingAndRefBinding(): Promise<void> {
  let current = windowFixture();
  let foregroundHandle = current.handle;
  let lastInvokeParams: Record<string, unknown> | undefined;
  let lastClickParams: Record<string, unknown> | undefined;
  let lastTypeParams: Record<string, unknown> | undefined;

  const fakeHost = {
    pid: 777,
    request: async (action: string, params: Record<string, unknown>) => {
      if (action === "active_window") return windowFixture({ handle: foregroundHandle, foreground: true });
      if (action === "inspect_window") return current;
      if (action === "list_windows") return [current];
      if (action === "focus_window") {
        current = { ...current, foreground: true };
        foregroundHandle = current.handle;
        return { window: current };
      }
      if (action === "inspect_controls") return { window: current, controls: [controlFixture()], uiaAvailable: true, truncated: false };
      if (action === "find_control") return { window: current, matched: true, control: controlFixture() };
      if (action === "invoke_control") {
        lastInvokeParams = params;
        return { window: current, control: controlFixture(), invokedPattern: "Invoke" };
      }
      if (action === "click_client") {
        lastClickParams = params;
        return {};
      }
      if (action === "type_text") {
        lastTypeParams = params;
        return { targeted: true, completed: true };
      }
      throw new Error(`Unexpected action ${action}`);
    },
    shutdown: async () => undefined,
  };
  const fakeCapture = {
    capture: async () => ({ screenshot: new Uint8Array([1, 2, 3]), details: { mimeType: "image/jpeg", imageScale: 1, imageSize: { width: 100, height: 100 } } }),
  };
  const service = new ComputerAutomationService(fakeHost as never, fakeCapture as never);

  const inspected = await service.execute({ action: "inspect_window", windowHandle: current.handle });
  const obsId = inspected.observationId!;

  // Simulate user switching foreground AND resizing window by +40px
  current = windowFixture({
    foreground: false,
    clientRect: { x: 0, y: 0, width: current.clientRect.width + 40, height: current.clientRect.height + 20 },
  });
  foregroundHandle = "9999";

  // 1. Coordinate click_client MUST still reject geometry change with STALE_OBSERVATION
  await expectCode(service.execute({ action: "click_client", observationId: obsId, x: 10, y: 10, observeAfter: false }), "STALE_OBSERVATION");

  // 2. Read-only inspect_controls & find_control MUST succeed with same window identity despite resize & foreground change
  const controls = await service.execute({ action: "inspect_controls", observationId: obsId });
  assert.equal(controls.controls?.[0]?.ref, "e7");
  const found = await service.execute({ action: "find_control", observationId: obsId, controlRef: "e7" });
  assert.equal(found.matched, true);

  // 3. Semantic invoke_control MUST succeed despite resize & foreground change, and bind ref + runtimeId + background
  await service.execute({
    action: "invoke_control",
    observationId: obsId,
    controlRef: "e7",
    background: true,
    observeAfter: false,
  });
  assert.equal((lastInvokeParams?.selector as { controlRef?: string })?.controlRef, "e7");
  assert.equal((lastInvokeParams?.selector as { controlRuntimeId?: string })?.controlRuntimeId, "42.1234.7");
  assert.equal(lastInvokeParams?.background, true);

  // 4. focus_window MUST succeed even when foreground changed since observationId!
  const focused = await service.execute({ action: "focus_window", observationId: obsId });
  assert.equal(focused.window?.foreground, true);

  // 5. Keyboard type_text allows resize if still foreground, but rejects foreground switch!
  const fgObs = (await service.execute({ action: "inspect_window", windowHandle: current.handle })).observationId!;
  current = { ...current, clientRect: { x: 0, y: 0, width: current.clientRect.width + 50, height: current.clientRect.height } };
  await service.execute({ action: "type_text", observationId: fgObs, text: "hi", observeAfter: false });
  assert.equal(lastTypeParams?.text, "hi");
  current = { ...current, foreground: false };
  foregroundHandle = "8888";
  await expectCode(service.execute({ action: "type_text", observationId: fgObs, text: "hi", observeAfter: false }), "FOCUS_FAILED");

  // 6. Background click_client skips foreground check when geometry matches, rejects when geometry changes
  const bgWindow = windowFixture({ foreground: false });
  current = bgWindow;
  foregroundHandle = "7777";
  const bgObs = (await service.execute({ action: "inspect_window", windowHandle: current.handle })).observationId!;
  foregroundHandle = "6666"; // foreground changed again
  await service.execute({ action: "click_client", observationId: bgObs, x: 15, y: 25, background: true, observeAfter: false });
  assert.equal(lastClickParams?.background, true);
  current = { ...bgWindow, clientRect: { x: 0, y: 0, width: bgWindow.clientRect.width + 20, height: bgWindow.clientRect.height } };
  await expectCode(
    service.execute({ action: "click_client", observationId: bgObs, x: 15, y: 25, background: true, observeAfter: false }),
    "STALE_OBSERVATION",
  );

  // 7. Identity change (different className) STILL rejects even for semantic/read-only actions
  current = windowFixture({ className: "DifferentClass" });
  await expectCode(service.execute({ action: "inspect_controls", observationId: obsId }), "STALE_OBSERVATION");
  await expectCode(service.execute({ action: "invoke_control", observationId: obsId, controlRef: "e7" }), "STALE_OBSERVATION");
}

async function testP1AndP2Behaviors(): Promise<void> {
  // 1. resolveCaptureRect: clips single-display / DWM border overhang, rejects genuine multi-display span
  const leftMonitor = { left: -1920, top: 0, right: 0, bottom: 1080, width: 1920, height: 1080 };
  const rightMonitor = { left: 0, top: 0, right: 1920, bottom: 1080, width: 1920, height: 1080 };
  const dwmOverhang = { left: -8, top: -8, right: 1928, bottom: 1088, width: 1936, height: 1096 };
  const clippedDwm = resolveCaptureRect(dwmOverhang, rightMonitor, [leftMonitor, rightMonitor]);
  assert.equal(clippedDwm.clippedToMonitor, true);
  assert.deepEqual(clippedDwm.target, rightMonitor, "8px DWM shadow overhang into adjacent monitor must clip cleanly");

  const partialOffscreenSingle = { left: 1600, top: 100, right: 2100, bottom: 700, width: 500, height: 600 };
  const clippedEdge = resolveCaptureRect(partialOffscreenSingle, rightMonitor, [rightMonitor]);
  assert.equal(clippedEdge.clippedToMonitor, true);
  assert.deepEqual(clippedEdge.target, { left: 1600, top: 100, right: 1920, bottom: 700, width: 320, height: 600 });

  const genuineDualSpan = { left: -400, top: 100, right: 600, bottom: 700, width: 1000, height: 600 };
  assert.throws(
    () => resolveCaptureRect(genuineDualSpan, rightMonitor, [leftMonitor, rightMonitor]),
    (err: unknown) => err instanceof WindowsAutomationError && err.code === "CAPTURE_SPANS_MULTIPLE_DISPLAYS",
  );

  // 2. Redundant inspect_window elimination + move_window/resize_window + restoreForeground cursor + waitForIdleMs + background-first screenshot fallback
  let current = windowFixture({ foreground: false, windowRect: { left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300 } });
  const rpcLog: string[] = [];
  const cursorPos = { x: 777, y: 555 };
  const restoredCursors: Array<{ x: number; y: number }> = [];
  const idleWaitCalls: Array<{ minIdleMs?: number; maxWaitMs?: number }> = [];

  const fakeHost = {
    pid: 888,
    request: async (action: string, params: Record<string, unknown>) => {
      rpcLog.push(action);
      if (action === "active_window") return windowFixture({ handle: "5555", foreground: true });
      if (action === "get_cursor") return cursorPos;
      if (action === "set_cursor") { const pt = { x: Number(params.x), y: Number(params.y) }; restoredCursors.push(pt); return pt; }
      if (action === "wait_for_idle") { idleWaitCalls.push(params as { minIdleMs?: number; maxWaitMs?: number }); return { idleMs: 800, waitedMs: 10, satisfied: true }; }
      if (action === "inspect_window") {
        const t = params.target as { windowHandle?: string } | undefined;
        if (t?.windowHandle === "5555") return windowFixture({ handle: "5555", foreground: true });
        return current;
      }
      if (action === "list_windows") return [current, windowFixture({ handle: "5555", foreground: true })];
      if (action === "focus_window") {
        const t = params.target as { windowHandle?: string } | undefined;
        if (t?.windowHandle === "5555") return { window: windowFixture({ handle: "5555", foreground: true }) };
        current = { ...current, foreground: true };
        return { window: current };
      }
      if (action === "move_window") {
        const x = Number(params.x), y = Number(params.y);
        current = { ...current, windowRect: { left: x, top: y, right: x + current.windowRect.width, bottom: y + current.windowRect.height, width: current.windowRect.width, height: current.windowRect.height } };
        return { window: current, moved: true };
      }
      if (action === "resize_window") {
        const w = Number(params.width), h = Number(params.height);
        current = { ...current, windowRect: { ...current.windowRect, right: current.windowRect.left + w, bottom: current.windowRect.top + h, width: w, height: h } };
        return { window: current, resized: true };
      }
      if (action === "capture_window_background") {
        throw new WindowsAutomationError("CAPTURE_FAILED", "simulated PrintWindow unsupported");
      }
      if (action === "click_client") return {};
      throw new Error(`Unexpected action ${action}`);
    },
    shutdown: async () => undefined,
  };
  let fgCaptureCalls = 0;
  const fakeCapture = {
    capture: async () => {
      fgCaptureCalls++;
      return { screenshot: new Uint8Array([9, 8, 7]), details: { mimeType: "image/jpeg", imageScale: 1, imageSize: { width: 400, height: 300 } } };
    },
  };
  const service = new ComputerAutomationService(fakeHost as never, fakeCapture as never);

  // Redundant inspect_window eliminated: click_client(observeAfter: false) fires inspect_window exactly ONCE
  rpcLog.length = 0;
  await service.execute({ action: "click_client", windowHandle: current.handle, x: 10, y: 10, observeAfter: false });
  assert.equal(rpcLog.filter((a) => a === "inspect_window").length, 1, "click_client must not re-inspect after guardedTarget");

  // move_window and resize_window work natively on Windows
  const moved = await service.execute({ action: "move_window", windowHandle: current.handle, windowX: 250, windowY: 180, observeAfter: false });
  assert.equal(moved.verified, true);
  assert.equal(moved.window?.windowRect.left, 250);
  const resized = await service.execute({ action: "resize_window", windowHandle: current.handle, windowWidth: 640, windowHeight: 480, observeAfter: false });
  assert.equal(resized.verified, true);
  assert.equal(resized.window?.windowRect.width, 640);
  await expectCode(service.execute({ action: "resize_window", windowHandle: current.handle, windowWidth: 0, windowHeight: 100 }), "POINT_OUTSIDE_CLIENT");

  // Default background-first screenshot_window on non-foreground window: tries background, falls back to foreground display crop
  current = { ...current, foreground: false };
  rpcLog.length = 0;
  fgCaptureCalls = 0;
  const fallbackShot = await service.execute({ action: "screenshot_window", windowHandle: current.handle });
  assert.equal(fallbackShot.focusedFallback, true, "must fall back to foreground capture when background PrintWindow fails");
  assert.equal(fgCaptureCalls, 1);
  assert.ok(rpcLog.includes("capture_window_background"), "must try background capture before focusing");
  assert.ok(rpcLog.includes("focus_window"), "must focus on fallback");

  // Explicit background: true never steals focus when capture fails
  current = { ...current, foreground: false };
  rpcLog.length = 0;
  await expectCode(service.execute({ action: "screenshot_window", windowHandle: current.handle, background: true }), "CAPTURE_FAILED");
  assert.equal(rpcLog.includes("focus_window"), false, "strict background=true must never call focus_window");

  // restoreForeground saves & restores cursor position + foreground window, and waitForIdleMs invokes wait_for_idle
  rpcLog.length = 0;
  restoredCursors.length = 0;
  idleWaitCalls.length = 0;
  await service.execute({
    action: "click_client",
    windowHandle: current.handle,
    x: 20,
    y: 20,
    observeAfter: false,
    restoreForeground: true,
    waitForIdleMs: 900,
  });
  assert.deepEqual(restoredCursors.at(-1), cursorPos, "restoreForeground must restore the user's cursor position");
  assert.equal(idleWaitCalls.at(-1)?.maxWaitMs, 900, "waitForIdleMs must invoke wait_for_idle before foreground input");

  // 3. captureAfter on default background-executed invoke_control must attempt background capture (NOT fail "lost foreground")
  current = { ...current, foreground: false };
  const bgCaptureHost = {
    pid: 889,
    request: async (action: string) => {
      rpcLog.push(action);
      if (action === "inspect_window") return current;
      if (action === "list_windows") return [current];
      if (action === "find_control") return { window: current, matched: true, control: controlFixture() };
      if (action === "invoke_control") return { window: current, control: controlFixture(), invokedPattern: "Invoke", backgroundExecuted: true };
      if (action === "set_control_value") return { window: current, control: controlFixture(), valueSet: true, backgroundExecuted: true };
      if (action === "capture_window_background") throw new WindowsAutomationError("CAPTURE_FAILED", "simulated background capture probe");
      throw new Error(`Unexpected action ${action}`);
    },
    shutdown: async () => undefined,
  };
  const bgCaptureService = new ComputerAutomationService(bgCaptureHost as never, fakeCapture as never);
  rpcLog.length = 0;
  const invokeWithCapture = await bgCaptureService.execute({
    action: "invoke_control",
    windowHandle: current.handle,
    controlRef: "e7",
    captureAfter: true,
  });
  assert.ok(rpcLog.includes("capture_window_background"), "captureAfter on backgroundExecuted invoke_control must use background capture path");
  assert.notEqual(
    (invokeWithCapture.captureError as { message?: string } | undefined)?.message,
    "Target lost foreground before post-action capture",
  );

  // 4. Semantic batch (set_control_value + invoke_control) runs in one batch without coordinate/foreground guard failure
  rpcLog.length = 0;
  const semanticBatch = await bgCaptureService.execute({
    windowHandle: current.handle,
    settleMs: 0,
    actions: [
      { action: "set_control_value", controlRef: "e7", text: "batch-hello" },
      { action: "invoke_control", automationId: "SubmitButton" },
    ],
  });
  assert.equal(semanticBatch.batch?.completed, true);
  assert.equal(semanticBatch.batch?.steps.length, 2);
  assert.equal(semanticBatch.backgroundExecuted, true);
  assert.ok(rpcLog.includes("set_control_value") && rpcLog.includes("invoke_control"));

  // 5. Quiet overlay: explicit background: true must not flash overlay border
  const origPresentDesktop = computerUseOverlayService.presentDesktop;
  const origPresent = computerUseOverlayService.present;
  let overlayFlashes = 0;
  computerUseOverlayService.presentDesktop = () => { overlayFlashes++; };
  computerUseOverlayService.present = () => { overlayFlashes++; };
  try {
    const bgTaskId = "quiet-bg-overlay";
    const bgInput = { action: "invoke_control" as const, taskId: bgTaskId, windowHandle: current.handle, controlRef: "e7", background: true };
    computerUseRunCoordinator.prepare(bgInput);
    computerUseRunCoordinator.presentTarget(bgInput, current, "acting");
    computerUseRunCoordinator.complete(bgInput, { action: "invoke_control", backgroundExecuted: true });
    assert.equal(overlayFlashes, 0, "background: true actions must not flash full-screen overlay");
    computerUseRunCoordinator.endTask(bgTaskId);
  } finally {
    computerUseOverlayService.presentDesktop = origPresentDesktop;
    computerUseOverlayService.present = origPresent;
  }
}

async function main(): Promise<void> {
  await testFocusRecovery();
  await testWindowsOwnedInputAndTimeoutIsolation();
  await testGuardedTargetDecouplingAndRefBinding();
  await testP1AndP2Behaviors();

  for (const action of requiredActions) {
    if (action === "screenshot_window") {
      assert.equal(isComputerExecReadonly({ action }), false, "foreground window capture is a side effect");
      assert.equal(isSideEffectTool("computer_exec", { action }), true);
      assert.equal(isDangerousTool("computer_exec", { action }), true);
      assert.equal(isComputerExecReadonly({ action, ensure_foreground: false }), true, "already-foreground capture can be readonly");
      assert.equal(isComputerExecReadonly({ action, background: true }), true, "PrintWindow background capture is readonly");
      assert.equal(isSideEffectTool("computer_exec", { action, ensure_foreground: false }), false);
      continue;
    }
    const readonly = readonlyActions.includes(action);
    assert.equal(COMPUTER_EXEC_READONLY_ACTIONS.has(action), readonly, `readonly mismatch: ${action}`);
    assert.equal(isSideEffectTool("computer_exec", { action }), !readonly, `side-effect mismatch: ${action}`);
    assert.equal(isDangerousTool("computer_exec", { action }), !readonly, `dangerous mismatch: ${action}`);
  }

  const normalized = normalizeWindowInfo(windowFixture());
  assert.equal(normalized.windowRect.left, -1800, "negative display coordinates must be preserved");
  assert.equal(normalized.scaleFactor, 1.5);
  assert.deepEqual(validateClientPoint(normalized, 100, 100), { xPhysical: 150, yPhysical: 150 });
  assert.throws(() => validateClientPoint(normalized, 801, 100), (error: unknown) => error instanceof WindowsAutomationError && error.code === "POINT_OUTSIDE_CLIENT");
  const at125 = windowFixture({ dpi: 120, scaleFactor: 1.25, clientRect: { x: 0, y: 0, width: 1000, height: 750 } });
  assert.deepEqual(validateClientPoint(at125, 400, 200), { xPhysical: 500, yPhysical: 250 });

  for (const code of ["WINDOW_AMBIGUOUS", "CONTROL_AMBIGUOUS", "STALE_OBSERVATION", "FOCUS_FAILED", "CAPTURE_FAILED", "REQUEST_CANCELLED"]) {
    assert.ok(WINDOWS_AUTOMATION_ERROR_CODES.includes(code as never), `missing stable error code ${code}`);
  }

  // Full backend contract checks (window pinning, observation, capture, batch, app session, input primitives)
  let current = windowFixture();
  let sideEffectCalled = false;
  let clickCount = 0;
  let lastSideEffectTarget: Record<string, unknown> | undefined;
  let lastClickParams: Record<string, unknown> | undefined;
  function resetClickParams(): void { lastClickParams = undefined; }
  let lastDragParams: Record<string, unknown> | undefined;
  let lastScrollParams: Record<string, unknown> | undefined;
  let lastKeyAction: string | undefined;
  let closeOnNextClick = false;
  let windowClosed = false;
  let loseObservationAfterNextClick = false;
  let observationUnavailable = false;
  const fakeHost = {
    pid: 777,
    request: async (action: string, params: Record<string, unknown>) => {
      if (action === "inspect_window") {
        const target = params.target as { windowTitle?: string } | undefined;
        if (target?.windowTitle === "ambiguous") throw new WindowsAutomationError("WINDOW_AMBIGUOUS", "duplicate", { candidates: [current, current] });
        return current;
      }
      if (action === "list_windows") {
        if (observationUnavailable) throw new Error("simulated post-action host failure");
        return windowClosed ? [] : [current];
      }
      if (action === "focus_window") return { window: current };
      if (action === "click_client") {
        sideEffectCalled = true;
        clickCount += 1;
        lastSideEffectTarget = params.target as Record<string, unknown>;
        lastClickParams = params;
        if (closeOnNextClick) windowClosed = true;
        if (loseObservationAfterNextClick) observationUnavailable = true;
        return {};
      }
      if (action === "drag_client" || action === "drag_screen") { lastDragParams = params; return {}; }
      if (action === "scroll_client") { lastScrollParams = params; return {}; }
      if (action === "key_press" || action === "key_down" || action === "key_up") { lastKeyAction = action; return {}; }
      throw new Error(`Unexpected fake action ${action}`);
    },
    shutdown: async () => undefined,
  };
  let capturedClientOnly: boolean | undefined;
  const fakeCapture = {
    capture: async (_window: WindowInfo, clientOnly?: boolean) => {
      capturedClientOnly = clientOnly;
      return { screenshot: new Uint8Array([1]), details: {} };
    },
  };
  const service = new ComputerAutomationService(fakeHost as never, fakeCapture as never);

  await expectCode(service.execute({ action: "inspect_window", windowTitle: "ambiguous" }), "WINDOW_AMBIGUOUS");
  const titleMutable = await service.execute({ action: "inspect_window", windowHandle: current.handle });
  current = windowFixture({ title: "Fixture - changed title" });
  sideEffectCalled = false;
  await service.execute({ action: "click_client", observationId: titleMutable.observationId, x: 10, y: 10, observeAfter: false });
  assert.equal(sideEffectCalled, true, "normal title changes must not invalidate an observation");

  current = windowFixture();
  const consistent = await service.execute({ action: "inspect_window", windowHandle: current.handle });
  await expectCode(service.execute({
    action: "click_client", windowTitle: "Different target", observationId: consistent.observationId, x: 10, y: 10,
  }), "STALE_OBSERVATION");

  sideEffectCalled = false;
  await assert.rejects(service.execute({ action: "mouse_click", x: 10, observeAfter: false }), /x\/y 必须同时提供/);
  await service.execute({ action: "click_client", windowTitle: current.title, x: 10, y: 10, observeAfter: false });
  assert.equal(sideEffectCalled, true);
  assert.deepEqual(lastSideEffectTarget, { windowHandle: current.handle, expectedProcessId: current.processId, className: current.className });

  await service.execute({ action: "screenshot_window", windowHandle: current.handle, ensureForeground: false });
  assert.equal(capturedClientOnly, true);
  await service.execute({ action: "screenshot_window", windowHandle: current.handle, ensureForeground: false, clientOnly: false });
  assert.equal(capturedClientOnly, false);

  const focusedWithoutOptionalObservation = await service.execute({ action: "focus_window", windowHandle: current.handle, observeAfter: false });
  assert.equal(focusedWithoutOptionalObservation.observation?.focusPreserved, true);

  const capturedAfterAction = await service.execute({ action: "click_client", windowHandle: current.handle, x: 10, y: 10, captureAfter: true, observeAfter: false });
  assert.equal(capturedAfterAction.captureStatus, "captured");
  assert.ok(capturedAfterAction.screenshot);

  closeOnNextClick = true;
  const closedDuringCapture = await service.execute({ action: "click_client", windowHandle: current.handle, x: 10, y: 10, captureAfter: true });
  assert.equal(closedDuringCapture.captureStatus, "failed");
  assert.equal((closedDuringCapture.captureError as { code?: string }).code, "CAPTURE_FAILED");
  assert.equal(closedDuringCapture.observation?.closedWindows?.length, 1);

  closeOnNextClick = false;
  windowClosed = false;
  loseObservationAfterNextClick = true;
  const lostPostObservation = await service.execute({ action: "click_client", windowHandle: current.handle, x: 10, y: 10 });
  assert.equal(lostPostObservation.observationStatus, "failed");
  assert.equal((lostPostObservation.observationError as { code?: string }).code, "POST_ACTION_OBSERVATION_FAILED");
  loseObservationAfterNextClick = false;
  observationUnavailable = false;

  const filteredWindows = await service.execute({ action: "list_windows", windowTitle: "fix" });
  assert.equal(filteredWindows.windows?.length, 1);
  assert.equal((filteredWindows.windows?.[0] as { windowRect?: unknown }).windowRect, undefined);
  assert.ok((filteredWindows.windows?.[0] as { clientRect?: unknown }).clientRect);

  clickCount = 0;
  const batch = await service.execute({
    actions: [{ action: "click_client", x: 10, y: 10 }, { action: "click_client", x: 20, y: 20 }],
    windowHandle: current.handle,
    settleMs: 0,
  });
  assert.equal(batch.action, "batch");
  assert.equal(clickCount, 2);
  assert.equal(batch.batch?.steps.length, 2);

  let batchError: unknown;
  try {
    await service.execute({
      actions: [{ action: "click_client", x: 10, y: 10 }, { action: "drag_client", x: 10, y: 10 }],
      windowHandle: current.handle,
      settleMs: 0,
    });
  } catch (error) { batchError = error; }
  const batchFailure = batchError as { message?: string; details?: { batch?: { completedSteps?: number } } };
  assert.match(String(batchFailure.message), /批量第 2 步失败/);
  assert.equal(batchFailure.details?.batch?.completedSteps, 1);

  const attached = await service.execute({ action: "attach_app", windowTitle: current.title });
  assert.ok(attached.appSessionId);
  resetClickParams();
  await service.execute({ action: "click_client", appSessionId: attached.appSessionId, x: 10, y: 10, observeAfter: false });
  assert.equal((lastClickParams?.target as { windowHandle?: string })?.windowHandle, current.handle);
  await expectCode(service.execute({ action: "click_client", appSessionId: "missing-session", x: 1, y: 1 }), "STALE_OBSERVATION");

  await service.execute({ action: "click_client", windowHandle: current.handle, x: 10, y: 10, clickCount: 2, modifiers: ["ctrl", "shift"], observeAfter: false });
  assert.equal(lastClickParams?.clickCount, 2);
  assert.deepEqual(lastClickParams?.modifiers, [17, 16]);
  await service.execute({ action: "drag_client", windowHandle: current.handle, x: 0, y: 0, x2: 20, y2: 20, steps: 30, durationMs: 500, observeAfter: false });
  assert.equal(lastDragParams?.steps, 30);
  await service.execute({ action: "scroll_client", windowHandle: current.handle, notches: -3, observeAfter: false });
  assert.equal(lastScrollParams?.notches, -3);
  await service.execute({ action: "key_down", windowHandle: current.handle, key: "Shift", observeAfter: false });
  assert.equal(lastKeyAction, "key_down");
  await service.execute({ action: "key_up", windowHandle: current.handle, key: "Shift", observeAfter: false });
  assert.equal(lastKeyAction, "key_up");

  console.log(`computer automation contract PASS (${requiredActions.length} actions, runtime behavior verified: focus recovery, owned input timeout isolation, decoupled guardedTarget, ref binding, batch, app session, input primitives)`);
}

void main();
