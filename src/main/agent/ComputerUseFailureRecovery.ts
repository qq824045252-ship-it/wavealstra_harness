import type { ComputerExecInput, ComputerExecOutput } from "../platform/computer-use/protocol";
import { isComputerUseSideEffect } from "../capabilities/ComputerUsePolicy";
import { WindowsAutomationError, type AutomationErrorCode, type WindowInfo } from "../platform/computer-use/protocol";
import type { ConversationExecutionContext } from "./ConversationExecutionContext";
import type { ExecutionFailureRepository } from "./ExecutionFailureRepository";
import type { DesktopOperationOutcome } from "./DesktopOperationOutcome";

export interface ComputerUseRecoveryBridge {
  resolveContext: () => ConversationExecutionContext | undefined;
  failures: ExecutionFailureRepository;
}

const OPERATIONAL_CAUSE_CODES = [
  "computer-window-not-found", "computer-window-ambiguous", "computer-target-changed", "computer-window-not-visible",
  "computer-focus-failed", "computer-stale-observation", "computer-control-not-found", "computer-control-ambiguous",
  "computer-control-not-actionable", "computer-control-tree-unavailable", "computer-capture-failed", "computer-capture-spans-multiple-displays",
  "computer-point-outside-client", "computer-wait-timeout", "computer-host-unavailable", "computer-host-protocol-error",
  "computer-request-timeout",
  "computer-batch-incomplete", "computer-delivery-uncertain",
] as const;

const PRE_ACTION_CAUSE_CODES = [
  "computer-window-not-found", "computer-window-ambiguous", "computer-target-changed", "computer-window-not-visible",
  "computer-stale-observation", "computer-control-not-found", "computer-control-ambiguous", "computer-control-not-actionable",
  "computer-point-outside-client", "computer-wait-timeout",
] as const;
const PRE_ACTION_CODES = new Set<AutomationErrorCode>([
  "WINDOW_NOT_FOUND", "WINDOW_AMBIGUOUS", "TARGET_CHANGED", "WINDOW_NOT_VISIBLE", "STALE_OBSERVATION",
  "CONTROL_NOT_FOUND", "CONTROL_AMBIGUOUS", "CONTROL_NOT_ACTIONABLE", "POINT_OUTSIDE_CLIENT", "WAIT_TIMEOUT",
]);

function causeCodeFor(code: AutomationErrorCode): string {
  return `computer-${code.toLowerCase().replaceAll("_", "-")}`;
}

function normalized(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? encodeURIComponent(text.toLocaleLowerCase()) : undefined;
}

function selectorTarget(input: ComputerExecInput): string | undefined {
  if (input.windowHandle?.trim()) return `hwnd=${encodeURIComponent(input.windowHandle.trim())}`;
  const parts = [
    Number.isInteger(input.processId) ? `pid=${input.processId}` : undefined,
    normalized(input.className) ? `class=${normalized(input.className)}` : undefined,
    normalized(input.windowTitle) ? `title=${normalized(input.windowTitle)}` : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join("|") : undefined;
}

function asWindow(value: unknown): WindowInfo | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Partial<WindowInfo>;
  if (typeof row.handle === "string" && row.handle.trim() && Number.isFinite(row.processId)) return row as WindowInfo;
  return undefined;
}

function findWindow(value: unknown, depth = 0, seen = new Set<object>()): WindowInfo | undefined {
  if (!value || typeof value !== "object" || depth > 4) return undefined;
  const direct = asWindow(value);
  if (direct) return direct;
  const object = value as Record<string, unknown>;
  if (seen.has(object)) return undefined;
  seen.add(object);
  for (const key of ["targetAfter", "targetBefore", "window", "current", "observation", "after", "before", "details", "actionResult"]) {
    const found = findWindow(object[key], depth + 1, seen);
    if (found) return found;
  }
  return undefined;
}

export function computerUseRecoveryTarget(input: ComputerExecInput, evidence?: unknown): string {
  const action = actionName(input);
  const selector = selectorTarget(input);
  if (selector) return `computer:${action}:${selector}`;
  const window = findWindow(evidence);
  if (window) return `computer:${action}:hwnd=${encodeURIComponent(window.handle)}|pid=${window.processId}`;
  if (input.observationId?.trim()) return `computer:${action}:observation=${encodeURIComponent(input.observationId.trim())}`;
  return `computer:${action}:desktop`;
}

function actionName(input: ComputerExecInput): string { return input.actions?.length ? "batch" : input.action ?? "unknown"; }
function sideEffectingInput(input: ComputerExecInput): boolean {
  return Boolean(input.actions?.length) || isComputerUseSideEffect(input.action);
}

interface DeliveryEvidence {
  sideEffects?: "none" | "known" | "unknown";
  partial: boolean;
  completedSteps: number;
  completedClicks: number;
}

/** Inspect only delivery fields, not application trees or screenshot bytes. */
function deliveryEvidence(value: unknown): DeliveryEvidence {
  let delivered = false, notExecuted = false, uncertain = false, partial = false;
  let completedSteps = 0, completedClicks = 0;
  const seen = new Set<object>();
  const positive = (number: unknown): number => typeof number === "number" && Number.isFinite(number) && number > 0 ? number : 0;
  const visit = (entry: unknown, depth = 0): void => {
    if (!entry || typeof entry !== "object" || depth > 5 || seen.size >= 128 || seen.has(entry)) return;
    seen.add(entry);
    const record = entry as Record<string, unknown>;
    if (record.executed === true) delivered = true;
    else if (record.executed === false) notExecuted = true;
    else if (record.executed === "unknown") uncertain = true;
    if (record.executionUncertain === true) uncertain = true;
    if (record.clipboardChanged === true) delivered = true;
    completedSteps = Math.max(completedSteps, positive(record.completedSteps));
    completedClicks = Math.max(completedClicks, positive(record.completedClicks));
    if ([record.completedKeys, record.completedButtons].some(items => Array.isArray(items) && items.length > 0)) delivered = true;
    if ([record.unknownKeys, record.unknownButtons].some(items => Array.isArray(items) && items.length > 0)) uncertain = true;
    const batch = record.batch && typeof record.batch === "object" ? record.batch as Record<string, unknown> : undefined;
    if (batch) {
      if (batch.completed === false) partial = true;
      const steps = Array.isArray(batch.steps) ? batch.steps : [];
      let knownSteps = 0;
      for (const step of steps) {
        if (!step || typeof step !== "object") continue;
        const item = step as Record<string, unknown>;
        if (item.ok === false) partial = true;
        // Legacy Windows batch steps have ok but no executed field.
        if (item.ok === true && item.executed !== false && item.executed !== "unknown") knownSteps++;
        visit(item, depth + 2);
      }
      completedSteps = Math.max(completedSteps, knownSteps);
      visit(batch, depth + 1);
    }
    for (const key of ["details", "actionResult", "errorDetails"]) visit(record[key], depth + 1);
    if (Array.isArray(record.stepResults)) for (const result of record.stepResults.slice(0, 64)) visit(result, depth + 1);
  };
  visit(value);
  delivered ||= completedSteps > 0 || completedClicks > 0;
  return { sideEffects: uncertain ? "unknown" : delivered ? "known" : notExecuted ? "none" : undefined, partial, completedSteps, completedClicks };
}

function deliverySummary(evidence: DeliveryEvidence): string {
  const facts = [
    evidence.completedSteps ? `${evidence.completedSteps} completed input steps` : undefined,
    evidence.completedClicks ? `${evidence.completedClicks} completed clicks` : undefined,
    evidence.sideEffects === "unknown" ? "delivery remains uncertain" : undefined,
  ].filter(Boolean);
  return facts.length ? ` Evidence: ${facts.join("; ")}.` : "";
}

/**
 * Deduplication must not let an earlier no-effect error hide newly uncertain delivery. That rank
 * rule now lives in `recordIfAbsent` itself, so bookkeeping never has to read the failure list first
 * — in Core mode such a read is a fatal error on the tool's way out.
 */
function recordRecovery(bridge: ComputerUseRecoveryBridge, input: Parameters<ExecutionFailureRepository["recordIfAbsent"]>[0]): void {
  bridge.failures.recordIfAbsent(input);
}

/**
 * A fresh binding can clear a no-effect lookup failure, not a delivered prefix with the same code.
 * Matching on `sideEffects: "none"` keeps that distinction inside the write instead of reading it.
 */
function resolveNoEffectFailures(bridge: ComputerUseRecoveryBridge, taskId: string, target: string, codes: readonly string[]): void {
  if (codes.length) bridge.failures.resolveMatching(taskId, { target, causeCodes: codes, sideEffects: "none" });
}

function recoveryGuidance(error: WindowsAutomationError): string {
  const details = error.details && typeof error.details === "object" ? error.details as Record<string, unknown> : undefined;
  const recovery = details?.computerUseRecovery && typeof details.computerUseRecovery === "object"
    ? details.computerUseRecovery as Record<string, unknown> : undefined;
  if (typeof recovery?.guidance === "string" && recovery.guidance.trim()) return recovery.guidance.trim();
  const fallback: Partial<Record<AutomationErrorCode, string>> = {
    WINDOW_NOT_FOUND: "Re-observe the available windows and re-plan against the intended application; do not replay input to a different window.",
    WINDOW_AMBIGUOUS: "Use HWND/PID or a more specific class/title to bind exactly one window before retrying.",
    STALE_OBSERVATION: "Discard the stale observation and re-observe the same stable window identity before acting again.",
    CONTROL_NOT_FOUND: "Re-inspect structured controls in the same target window before selecting a replacement control.",
    CONTROL_AMBIGUOUS: "Refine the control selector with automationId/runtimeId/controlType before retrying.",
    POINT_OUTSIDE_CLIENT: "Discard the old coordinates and obtain fresh structured client bounds for the same target window.",
    REQUEST_TIMEOUT: "Re-observe the same target first. The original action may have reached the application, so do not blindly replay it.",
    HOST_UNAVAILABLE: "Restore the platform automation driver, then re-observe the intended target before continuing.",
    FOCUS_FAILED: "Re-observe foreground state and bind the same intended window before another input action.",
    WAIT_TIMEOUT: "Re-list or re-observe windows and decide whether the expected state is still reachable.",
  };
  return fallback[error.code] ?? "Re-observe the same intended target and re-plan. Do not blindly repeat the failing input action.";
}

export function recordComputerUseFailureRecovery(bridge: ComputerUseRecoveryBridge | undefined, input: ComputerExecInput, error: unknown): boolean {
  try {
    return recordComputerUseFailureRecoveryInner(bridge, input, error);
  } catch (writeError) {
    // A tool that already failed must report its own failure, not the bookkeeping one.
    console.warn(`[computer-recovery] record failed: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
    return false;
  }
}

function recordComputerUseFailureRecoveryInner(bridge: ComputerUseRecoveryBridge | undefined, input: ComputerExecInput, error: unknown): boolean {
  if (!bridge || !(error instanceof WindowsAutomationError) || error.code === "REQUEST_CANCELLED") return false;
  const ctx = bridge.resolveContext();
  if (!ctx) return false;
  const target = computerUseRecoveryTarget(input, error.details);
  const evidence = deliveryEvidence(error.details);
  const outcome = computerOperationError(input, error, evidence);
  const { sideEffects } = outcome;
  // A read-only ambiguous selector is actionable by the model using its candidates.
  if (input.action === "find_control" && !input.actions?.length && error.code === "CONTROL_AMBIGUOUS" && sideEffects === "none" && !evidence.partial) return false;
  recordRecovery(bridge, {
    ...ctx,
    causeCode: outcome.causeCode,
    phase: (PRE_ACTION_CODES.has(error.code) || !sideEffectingInput(input)) && sideEffects === "none" ? "observe" : "execute",
    recovery: "recoverable",
    sideEffects,
    target,
    message: `Computer Use ${actionName(input)} failed (${error.code}): ${error.message}${deliverySummary(evidence)}`,
    nextAction: sideEffects !== "none" ? `${recoveryGuidance(error)} Already-delivered input may exist; preserve its prefix and do not replay the operation.` : recoveryGuidance(error),
  });
  return true;
}

function computerOperationError(input: ComputerExecInput, error: WindowsAutomationError, evidence: DeliveryEvidence): DesktopOperationOutcome {
  const sideEffects = evidence.sideEffects ?? (PRE_ACTION_CODES.has(error.code) || !sideEffectingInput(input) ? "none" : "unknown");
  return { status: sideEffects === "unknown" || evidence.partial ? "inconclusive" : "failed", sideEffects, causeCode: causeCodeFor(error.code) };
}

export function computerOperationErrorOutcome(input: ComputerExecInput, error: unknown): DesktopOperationOutcome | undefined {
  if (error instanceof WindowsAutomationError) return computerOperationError(input, error, deliveryEvidence(error.details));
  return undefined;
}

function verificationState(output: ComputerExecOutput): { post?: string; visual?: string; semantic?: string } {
  const run = output.computerUseRun && typeof output.computerUseRun === "object" ? output.computerUseRun as Record<string, unknown> : undefined;
  const verification = run?.verification && typeof run.verification === "object" ? run.verification as Record<string, unknown> : undefined;
  return {
    post: output.observationStatus === "failed" ? "unavailable" : typeof verification?.postObservation === "string" ? verification.postObservation : output.observation ? "verified" : undefined,
    visual: output.captureError || output.captureStatus === "failed" ? "failed" : typeof verification?.visualVerification === "string" ? verification.visualVerification : output.screenshot ? "captured" : undefined,
    semantic: output.semanticOutcome?.status,
  };
}

function computerOperationResult(input: ComputerExecInput, output: ComputerExecOutput) {
  const evidence = deliveryEvidence(output);
  const state = verificationState(output);
  const sideEffects = evidence.sideEffects ?? (sideEffectingInput(input) ? "known" : "none");
  const observationFailed = state.post === "unavailable" || state.visual === "failed";
  const causeCode = evidence.partial ? "computer-batch-incomplete"
    : evidence.sideEffects === "unknown" ? "computer-delivery-uncertain"
    : observationFailed ? "computer-post-verification-unavailable"
    : state.semantic === "not_evaluable" ? "computer-semantic-verification-unavailable"
    : state.semantic === "failed" ? "computer-semantic-verification-failed"
    : undefined;
  const outcome: DesktopOperationOutcome | undefined = causeCode ? {
    status: causeCode === "computer-semantic-verification-failed" ? "failed" : "inconclusive",
    sideEffects,
    causeCode,
  } : undefined;
  return { evidence, state, sideEffects, observationFailed, outcome };
}

/** A completed input with a conclusive UI readback can be replanned in the tool loop.
 * Keep mixed/unknown results and any incomplete input in recovery. */
export function isComputerUseObservationFeedback(output: ComputerExecOutput): boolean {
  const outcome = output.semanticOutcome;
  if (!outcome?.checks?.length || (outcome.status !== "failed" && outcome.status !== "not_evaluable")) return false;
  const state = verificationState(output);
  if (state.post !== "verified" || state.visual === "failed" || output.verificationError || !asWindow(output.observation?.targetBefore ?? output.observation?.targetAfter)
    || output.verified === false) return false;
  if (output.action === "batch" && (!output.batch?.completed || !output.batch.steps?.length || !output.batch.steps.every(step => step.ok))) return false;
  const evidence = deliveryEvidence(output);
  if (evidence.partial || evidence.sideEffects === "unknown") return false;
  if (outcome.status === "failed") return outcome.checks.some(check => check.status === "failed")
    && outcome.checks.every(check => check.status === "passed" || check.status === "failed");
  // Older tools dropped a nested control selector at the wire boundary. This
  // particular verifier diagnostic is correctable without sending input again.
  const missingSelector = (check: typeof outcome.checks[number]) => check.status === "not_evaluable"
    && (check.kind === "control_present" || check.kind === "control_absent") && check.evidence === "control expectation is missing a selector";
  return outcome.checks.some(missingSelector) && outcome.checks.every(check => check.status === "passed" || missingSelector(check));
}

export function settleComputerUseResultRecovery(bridge: ComputerUseRecoveryBridge | undefined, input: ComputerExecInput, output: ComputerExecOutput): DesktopOperationOutcome | undefined {
  try {
    return settleComputerUseResultRecoveryInner(bridge, input, output);
  } catch (writeError) {
    // A successful tool call must stay successful even when its recovery note cannot be written.
    console.warn(`[computer-recovery] settle failed: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
    // The outcome itself is pure evidence about the tool result, so it survives a failed ledger write.
    return computerOperationResult(input, output).outcome;
  }
}

function settleComputerUseResultRecoveryInner(bridge: ComputerUseRecoveryBridge | undefined, input: ComputerExecInput, output: ComputerExecOutput): DesktopOperationOutcome | undefined {
  const { evidence, state, sideEffects, observationFailed, outcome } = computerOperationResult(input, output);
  if (!bridge) return outcome;
  const ctx = bridge.resolveContext();
  if (!ctx) return outcome;
  const target = computerUseRecoveryTarget(input, output);
  const action = actionName(input);
  const sideEffecting = sideEffectingInput(input);
  const incomplete = evidence.partial || evidence.sideEffects === "unknown" || output.verified === false;
  // A later successful call proves pre-action binding/selector failures are repaired. It does NOT, by itself,
  // reconcile a prior delivered prefix, even if its error code normally describes a precondition.
  if (!incomplete && !observationFailed) {
    resolveNoEffectFailures(bridge, ctx.taskId, target, PRE_ACTION_CAUSE_CODES);
    if (!sideEffecting) resolveNoEffectFailures(bridge, ctx.taskId, target, OPERATIONAL_CAUSE_CODES);
  }

  const verifyCodes = ["computer-post-verification-unavailable", "computer-semantic-verification-failed", "computer-semantic-verification-unavailable"];
  if (evidence.partial || evidence.sideEffects === "unknown") {
    recordRecovery(bridge, { ...ctx, causeCode: evidence.partial ? "computer-batch-incomplete" : "computer-delivery-uncertain", phase: "execute", recovery: "recoverable",
      sideEffects, target, message: `Computer Use ${action} ${evidence.partial ? "stopped before all steps completed" : "returned without confirmed delivery"}.${deliverySummary(evidence)}`,
      nextAction: "Keep the completed prefix and inspect the same target. Do not replay the batch or an uncertain input; reconcile its effects before planning another action." });
  }
  if (observationFailed) {
    recordRecovery(bridge, { ...ctx, causeCode: "computer-post-verification-unavailable", phase: "verify", recovery: "recoverable",
      sideEffects, target, message: `Computer Use ${action} returned, but post-action observation or visual verification was unavailable.`,
      nextAction: "Re-observe the same target before deciding whether another input action is necessary; do not infer success from the attempted action alone." });
  } else if (!incomplete) {
    bridge.failures.resolveMatching(ctx.taskId, { target, causeCodes: ["computer-post-verification-unavailable"] });
  }

  if (isComputerUseObservationFeedback(output)) return outcome;
  const checkEvidence = output.semanticOutcome?.checks.filter(check => check.status !== "passed")
    .map(check => `${check.kind}（${check.evidence}）`).join("，");
  if (state.semantic === "failed") {
    recordRecovery(bridge, { ...ctx, causeCode: "computer-semantic-verification-failed", phase: "verify", recovery: "recoverable",
      sideEffects, target, message: `桌面操作 ${action} 的结果未达到预期。${checkEvidence ?? ""}`,
      nextAction: "请先核对同一窗口的当前状态，再决定下一步。已送达的输入可能已经生效。" });
  } else if (state.semantic === "not_evaluable") {
    recordRecovery(bridge, { ...ctx, causeCode: "computer-semantic-verification-unavailable", phase: "verify", recovery: "recoverable",
      sideEffects, target, message: `桌面操作 ${action} 的结果还无法核实。${checkEvidence ?? ""}`,
      nextAction: "请重新读取同一窗口或控件的状态，再决定下一步。" });
  } else if (state.semantic === "passed" && !incomplete && !observationFailed) {
    bridge.failures.resolveMatching(ctx.taskId, { target, causeCodes: ["computer-semantic-verification-failed", "computer-semantic-verification-unavailable"] });
  }

  if (!incomplete && !observationFailed && state.semantic === "passed") {
    bridge.failures.resolveMatching(ctx.taskId, { target, causeCodes: verifyCodes });
    // Explicit postcondition success is the first point where a prior side-effecting transport uncertainty may be cleared.
    bridge.failures.resolveMatching(ctx.taskId, { target, causeCodes: OPERATIONAL_CAUSE_CODES });
  }
  return outcome;
}
