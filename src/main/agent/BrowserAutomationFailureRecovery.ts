import type {
  BrowserAutomationErrorCode,
  BrowserExecInput,
  BrowserExecOutput,
} from "../capabilities/BrowserAutomationService";
import { BrowserAutomationError, BROWSER_INPUT_ACTIONS } from "../capabilities/BrowserAutomationService";
import type { ConversationExecutionContext } from "./ConversationExecutionContext";
import type { ExecutionFailureRepository } from "./ExecutionFailureRepository";
import { isBrowserObservationCode } from "./AutomationObservationFailure";

export interface BrowserAutomationRecoveryBridge {
  resolveContext: () => ConversationExecutionContext | undefined;
  failures: ExecutionFailureRepository;
}

const SIDE_EFFECT_ACTIONS = new Set<BrowserExecInput["action"]>(["navigate", ...BROWSER_INPUT_ACTIONS]);
function mayChangePage(input: BrowserExecInput): boolean {
  return SIDE_EFFECT_ACTIONS.has(input.action) || input.action === "login" || input.action === "evaluate" && Boolean(input.editSelector)
    || input.action === "fetch" && (Boolean(input.download) || !["GET", "HEAD"].includes(input.request?.method ?? "GET"));
}
const PRE_ACTION_CODES = new Set<BrowserAutomationErrorCode>([
  "HOST_UNAVAILABLE", "PAGE_UNAVAILABLE", "SCREENSHOT_EMPTY", "SELECTOR_NOT_FOUND", "ELEMENT_NOT_CLICKABLE", "ELEMENT_NOT_EDITABLE",
  "ELEMENT_AMBIGUOUS", "ELEMENT_DISABLED", "ELEMENT_NOT_VISIBLE", "SURFACE_CHANGED",
]);
const RECOVERABLE_CODES = new Set<BrowserAutomationErrorCode>([
  ...PRE_ACTION_CODES,
  "NAVIGATION_FAILED", "FOCUS_FAILED", "EXECUTION_FAILED", "SCRIPT_ERROR",
  "WAIT_TIMEOUT", "CANCELLED", "SURFACE_CHANGED", "ELEMENT_AMBIGUOUS", "ELEMENT_DISABLED", "ELEMENT_NOT_VISIBLE",
]);
const PRE_ACTION_CAUSE_CODES = [
  "browser-host-unavailable", "browser-page-unavailable", "browser-screenshot-empty", "browser-selector-not-found",
  "browser-element-not-clickable", "browser-element-not-editable",
  "browser-element-ambiguous", "browser-element-disabled", "browser-element-not-visible", "browser-surface-changed",
] as const;

function encoded(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? encodeURIComponent(text) : undefined;
}

function normalizedUrl(value: string | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    return new URL(withScheme).toString();
  } catch { return raw; }
}

function evidenceRecord(evidence: unknown): Record<string, unknown> | undefined {
  return evidence && typeof evidence === "object" ? evidence as Record<string, unknown> : undefined;
}

function evidenceUrl(evidence: unknown): string | undefined {
  const row = evidenceRecord(evidence);
  for (const key of ["currentUrl", "url", "targetUrl"]) {
    const value = row?.[key];
    if (typeof value === "string" && value.trim()) return normalizedUrl(value);
  }
  return undefined;
}

function actionUrl(input: BrowserExecInput, evidence?: unknown): string | undefined {
  if (input.action === "navigate") return normalizedUrl(input.url) ?? evidenceUrl(evidence);
  return evidenceUrl(evidence);
}

export function browserAutomationRecoveryTarget(input: BrowserExecInput, evidence?: unknown): string {
  const url = actionUrl(input, evidence);
  const pieces = [url ? `url=${encoded(url)}` : undefined];
  if (input.selector?.trim()) pieces.push(`selector=${encoded(input.selector.trim())}`);
  else {
    if (input.role?.trim()) pieces.push(`role=${encoded(input.role.trim())}`);
    if (input.name?.trim()) pieces.push(`name=${encoded(input.name.trim())}`);
    if (input.action !== "fill" && input.text?.trim()) pieces.push(`text=${encoded(input.text.trim())}`);
  }
  return `browser:${input.action}:${pieces.filter(Boolean).join("|") || "surface"}`;
}

function uncertainPageTarget(evidence?: unknown): string {
  const url = evidenceUrl(evidence);
  return url ? `browser:uncertain:url=${encoded(url)}` : "browser:uncertain:surface";
}

function causeCode(error: BrowserAutomationError): string {
  return `browser-${error.code.toLowerCase().replaceAll("_", "-")}`;
}

function guidance(error: BrowserAutomationError, input: BrowserExecInput): string {
  const map: Partial<Record<BrowserAutomationErrorCode, string>> = {
    HOST_UNAVAILABLE: "Open or restore the MyBuddy browser surface, then observe it again before continuing.",
    NAVIGATION_FAILED: "Inspect the current browser URL/page before retrying navigation; the failed load may have partially changed browser state.",
    PAGE_UNAVAILABLE: "Open or navigate to a page before attempting to read or capture it again.",
    SCREENSHOT_EMPTY: "Make the browser surface visible and wait for the page to render before capturing again.",
    SELECTOR_NOT_FOUND: "Read or inspect the current page again and choose a selector that exists on that page.",
    ELEMENT_NOT_CLICKABLE: "Re-observe the page and choose a genuinely interactive element rather than forcing the old selector.",
    ELEMENT_NOT_EDITABLE: "Re-observe the form and select the actual editable input before filling.",
    ELEMENT_NOT_VISIBLE: "Inspect the target and blocker, expand its menu/panel or dismiss the overlay, then find it again. A pre-dispatch failure is safe to correct and retry.",
    ELEMENT_DISABLED: "Inspect the target and complete its form prerequisites before trying again.",
    ELEMENT_AMBIGUOUS: "Find the candidates, then use one returned selector to identify the intended element.",
    SURFACE_CHANGED: "Read or find the current task tab again and use the newly observed node reference.",
    FOCUS_FAILED: "Re-observe the page and confirm the same target element can receive focus before sending a key.",
    EXECUTION_FAILED: mayChangePage(input)
      ? "Re-read or screenshot the current page before deciding whether to repeat the action; it may already have taken effect."
      : "Re-observe the current page and retry only after the browser document is healthy.",
  };
  return map[error.code] ?? "Re-observe the browser page and re-plan before retrying.";
}

export function recordBrowserAutomationFailureRecovery(
  bridge: BrowserAutomationRecoveryBridge | undefined,
  input: BrowserExecInput,
  error: unknown,
  toolCallId?: string,
): boolean {
  try {
    return recordBrowserAutomationFailure(bridge, input, error, toolCallId);
  } catch (writeError) {
    // Recovery bookkeeping must never replace the tool result the model already has.
    console.warn(`[browser-recovery] record failed: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
    return false;
  }
}

function recordBrowserAutomationFailure(
  bridge: BrowserAutomationRecoveryBridge | undefined,
  input: BrowserExecInput,
  error: unknown,
  toolCallId?: string,
): boolean {
  const cancelled = error instanceof Error && error.name === "AbortError";
  if (!bridge || !(error instanceof BrowserAutomationError) && !cancelled) return false;
  if (error instanceof Error && cancelled) error = new BrowserAutomationError("CANCELLED", error.message, "details" in error ? error.details : undefined);
  if (!(error instanceof BrowserAutomationError) || !RECOVERABLE_CODES.has(error.code)) return false;
  const ctx = bridge.resolveContext();
  if (!ctx) return false;
  const sideEffecting = mayChangePage(input);
  const outcome = evidenceRecord(evidenceRecord(error.details)?.outcome);
  const preAction = outcome ? outcome.dispatch === "not_started" : PRE_ACTION_CODES.has(error.code);
  if (preAction && isBrowserObservationCode(error.code)) return false;
  const dispatchedMutation = !preAction && sideEffecting && input.action !== "navigate";
  const sideEffects = preAction || !sideEffecting ? "none" : outcome?.effect === "confirmed" || error.code === "FOCUS_FAILED" ? "known" : "unknown";
  const target = error.code === "HOST_UNAVAILABLE"
    ? `browser:${input.action}:surface`
    : dispatchedMutation ? uncertainPageTarget(error.details) : browserAutomationRecoveryTarget(input, error.details);
  const needsReceipt = dispatchedMutation && sideEffects === "unknown";
  const operationTarget = needsReceipt && toolCallId !== undefined
    ? `${target}|operation=${encoded(JSON.stringify([ctx.executionId, ctx.assistantMessageId, toolCallId]))}`
    : target;
  bridge.failures.recordIfAbsentDetached({
    ...ctx,
    causeCode: causeCode(error),
    phase: preAction ? "observe" : "execute",
    recovery: "recoverable",
    sideEffects,
    target: operationTarget,
    message: `Browser automation ${input.action} failed (${error.code}): ${error.message}`,
    nextAction: needsReceipt
      ? "Check the operation's receipt or actual result in the external system before deciding whether to retry."
      : guidance(error, input),
  });
  return true;
}

export function settleBrowserAutomationRecovery(
  bridge: BrowserAutomationRecoveryBridge | undefined,
  input: BrowserExecInput,
  output: BrowserExecOutput,
): void {
  try {
    settleBrowserAutomation(bridge, input, output);
  } catch (writeError) {
    // A successful tool call must stay successful even when its recovery note cannot be written.
    console.warn(`[browser-recovery] settle failed: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
  }
}

function settleBrowserAutomation(
  bridge: BrowserAutomationRecoveryBridge | undefined,
  input: BrowserExecInput,
  output: BrowserExecOutput,
): void {
  if (!bridge) return;
  const ctx = bridge.resolveContext();
  if (!ctx) return;
  const evidence = { ...output, currentUrl: output.sourceUrl ?? output.url };
  const exact = browserAutomationRecoveryTarget(input, evidence);
  const surface = `browser:${input.action}:surface`;
  const provenTargets = new Set([exact]);
  for (const element of output.elements ?? []) {
    provenTargets.add(browserAutomationRecoveryTarget({ ...input, selector: element.selector }, evidence));
    if (element.id) provenTargets.add(browserAutomationRecoveryTarget({ ...input, selector: `#${element.id}` }, evidence));
  }
  for (const target of provenTargets) bridge.failures.resolveMatchingDetached(ctx.taskId, { target, causeCodes: PRE_ACTION_CAUSE_CODES, sideEffects: "none" });
  if (surface !== exact) bridge.failures.resolveMatchingDetached(ctx.taskId, { target: surface, causeCodes: ["browser-host-unavailable"], sideEffects: "none" });

  if (input.action === "navigate") {
    bridge.failures.resolveMatchingDetached(ctx.taskId, { target: exact, causeCodes: ["browser-navigation-failed"] });
  } else if (input.action === "press") {
    bridge.failures.resolveMatchingDetached(ctx.taskId, { target: exact, causeCodes: ["browser-focus-failed"] });
  } else if (input.action === "read" || input.action === "screenshot") {
    const uncertainCodes = [...RECOVERABLE_CODES].map(code => `browser-${code.toLowerCase().replaceAll("_", "-")}`);
    // A generic observation can show recovery of the browser surface. It cannot
    // establish whether a previous dispatched business operation took effect.
    for (const target of new Set([exact, uncertainPageTarget(output), "browser:uncertain:surface"])) {
      bridge.failures.resolveMatchingDetached(ctx.taskId, { target, causeCodes: uncertainCodes, sideEffects: "none" });
    }
  }
}
