import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import Database from "better-sqlite3";
import { BrowserAutomationService, BrowserAutomationError } from "../src/main/capabilities/BrowserAutomationService";
import { ExecutionFailureRepository } from "../src/main/agent/ExecutionFailureRepository";
import { PageCaptureError } from "../src/main/artifact/PageInspectionService";
import {
  browserAutomationRecoveryTarget,
  recordBrowserAutomationFailureRecovery,
  settleBrowserAutomationRecovery,
} from "../src/main/agent/BrowserAutomationFailureRecovery";

const db = new Database(":memory:");
db.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY); INSERT INTO tasks VALUES ('task');");
const failures = new ExecutionFailureRepository(db);
const ctx = { taskId: "task", executionId: "exec", assistantMessageId: "msg" };
const bridge = { resolveContext: () => ctx, failures };

function hostWith(options: { url?: string; loadError?: Error; captureError?: Error; script?: (code: string) => unknown } = {}) {
  let url = options.url ?? "https://example.test/form";
  const sent: unknown[] = [];
  const wc = {
    id: 1, isDestroyed: () => false,
    loadURL: async (target: string) => { if (options.loadError) throw options.loadError; url = target; },
    getURL: () => url,
    getTitle: () => "Fixture",
    executeJavaScript: async (code: string) => options.script?.(code) ?? ({ ok: true }),
    sendInputEvent: (event: unknown) => { sent.push(event); },
    capturePage: async () => ({ isEmpty: () => false, toPNG: () => Buffer.from("png") }),
  };
  const host = {
    getTaskTab: () => undefined,
    setTaskTab: () => false,
    available: true, activeTabId: "fixture", captureVersion: 0,
    getTabHost: () => host,
    listTabs: () => [],
    withAutomationSurface: async <T>(operation: () => Promise<T>) => operation(),
    inspectionWebContents: wc,
    get url() { return url; },
    navigateForAutomation: (target: string) => wc.loadURL(target),
    captureScreenshot: async ({ signal }: { signal?: AbortSignal }) => {
      if (signal?.aborted) throw new PageCaptureError("CANCELLED", "cancelled");
      if (options.captureError) throw options.captureError;
      return Buffer.from("png");
    },
  };
  return { host: host as any, wc, sent };
}

try {
  for (const code of ["SELECTOR_NOT_FOUND", "ELEMENT_NOT_CLICKABLE", "ELEMENT_NOT_EDITABLE", "ELEMENT_AMBIGUOUS", "ELEMENT_DISABLED", "ELEMENT_NOT_VISIBLE", "SURFACE_CHANGED", "WAIT_TIMEOUT"] as const) {
    assert.equal(recordBrowserAutomationFailureRecovery(bridge, { action: "click", role: "button", name: "开启新对话" }, new BrowserAutomationError(code, "re-observe locally", { outcome: { dispatch: "not_started", effect: "none" } })), false, `${code}: tool-local observation corrections must not become persistent human recovery`);
  }
  assert.equal(failures.list("task").length,0);
  const unavailable = new BrowserAutomationService(() => null);
  await assert.rejects(unavailable.execute({ action: "status" }),
    (error: unknown) => error instanceof BrowserAutomationError && error.code === "HOST_UNAVAILABLE");
  const hostError = new BrowserAutomationError("HOST_UNAVAILABLE", "not mounted");
  const clickInput = { action: "click" as const, selector: "#save" };
  assert(recordBrowserAutomationFailureRecovery(bridge, clickInput, hostError));
  const hostFailure = failures.list("task").find((item) => item.causeCode === "browser-host-unavailable")!;
  assert.equal(hostFailure.target, "browser:click:surface");
  assert.equal(hostFailure.sideEffects, "none");

  const invalid = hostWith();
  const invalidService = new BrowserAutomationService(() => invalid.host);
  await assert.rejects(invalidService.execute({ action: "navigate", url: "file:///tmp/x" }),
    (error: unknown) => error instanceof BrowserAutomationError && error.code === "INVALID_URL");
  assert.equal(recordBrowserAutomationFailureRecovery(bridge, { action: "navigate", url: "file:///tmp/x" }, new BrowserAutomationError("INVALID_URL", "bad")), false,
    "bad Agent URL input must not create a user recovery notice");

  const previewDir = mkdtempSync(join(tmpdir(), "browser-local-url-"));
  try {
    const previewPath = join(previewDir, "本地 preview #1.html");
    writeFileSync(previewPath, "<title>local preview</title>");
    const previewUrl = pathToFileURL(previewPath).href;
    const navigated = await invalidService.execute({ action: "navigate", url: previewUrl });
    assert.equal(navigated.url, previewUrl, "encoded local preview uses the same browser host");
    for (const bad of [pathToFileURL(previewDir).href, "file://network-share/private.html", "javascript:alert(1)", "data:text/html,not-a-file"]) {
      await assert.rejects(invalidService.execute({ action: "navigate", url: bad }),
        (error: unknown) => error instanceof BrowserAutomationError && error.code === "INVALID_URL");
      assert.equal(invalid.wc.getURL(), previewUrl, "invalid URL does not disturb current preview");
    }
  } finally { rmSync(previewDir, { recursive: true, force: true }); }

  const nav = hostWith({ loadError: new Error("ERR_CONNECTION_RESET") });
  const navService = new BrowserAutomationService(() => nav.host);
  let navError: BrowserAutomationError | undefined;
  try { await navService.execute({ action: "navigate", url: "https://example.test/next" }); }
  catch (error) { if (error instanceof BrowserAutomationError) navError = error; else throw error; }
  assert.equal(navError?.code, "NAVIGATION_FAILED");
  const navInput = { action: "navigate" as const, url: "https://example.test/next" };
  assert(recordBrowserAutomationFailureRecovery(bridge, navInput, navError));
  const navFailure = failures.list("task").find((item) => item.causeCode === "browser-navigation-failed")!;
  assert.equal(navFailure.phase, "execute");
  assert.equal(navFailure.sideEffects, "unknown");
  settleBrowserAutomationRecovery(bridge, navInput, { action: "navigate", url: "https://example.test/next", title: "Next" });
  assert(failures.list("task").find((item) => item.id === navFailure.id)?.resolvedAt, "same target URL success establishes final navigation state");

  const refused = hostWith({ loadError: new Error("ERR_CONNECTION_REFUSED (-102) loading localhost") });
  await assert.rejects(new BrowserAutomationService(() => refused.host).execute({ action: "navigate", url: "http://127.0.0.1:50878/?v=2" }),
    (error: unknown) => error instanceof BrowserAutomationError && error.code === "NAVIGATION_FAILED"
      && error.message.includes("ERR_CONNECTION_REFUSED") && error.message.includes("gadget_open")
      && (error.details as { reason?: string }).reason === "local-server-unavailable",
    "refused preview explains the dead local server and recovery without an external browser");

  // Production preflight refuses actions without observed node identity.
  const unobserved = hostWith();
  await assert.rejects(new BrowserAutomationService(() => unobserved.host).execute(clickInput),
    (error: unknown) => error instanceof BrowserAutomationError && error.code === "SURFACE_CHANGED");
  assert.equal(unobserved.sent.length, 0);

  const missingError = new BrowserAutomationError("SELECTOR_NOT_FOUND", "selector not found", { outcome: { dispatch: "not_started", effect: "none" }, currentUrl: "https://example.test/form" });
  assert.equal(recordBrowserAutomationFailureRecovery(bridge, clickInput, missingError), false);
  settleBrowserAutomationRecovery(bridge, clickInput, { action: "click", url: "https://example.test/form" });
  assert(failures.list("task").find(item => item.id === hostFailure.id)?.resolvedAt);

  for (const code of ["SELECTOR_NOT_FOUND", "ELEMENT_NOT_CLICKABLE", "ELEMENT_NOT_EDITABLE", "ELEMENT_AMBIGUOUS", "ELEMENT_DISABLED", "ELEMENT_NOT_VISIBLE", "SURFACE_CHANGED", "WAIT_TIMEOUT"] as const) {
    const currentUrl = `https://example.test/uncertain/${code}`;
    assert(recordBrowserAutomationFailureRecovery(bridge, clickInput, new BrowserAutomationError(code, "unconfirmed dispatched input", { outcome: { dispatch: "dispatched", effect: "unknown" }, currentUrl })));
    const failure = failures.list("task").find(item => !item.resolvedAt && item.target === `browser:uncertain:url=${encodeURIComponent(currentUrl)}`);
    assert(failure,`${code}: unknown effects remain visible`);assert.equal(failure.sideEffects,"unknown");
    settleBrowserAutomationRecovery(bridge,clickInput,{action:"click",url:currentUrl,outcome:{dispatch:"dispatched",effect:"confirmed"}});
    assert.equal(failures.list("task").find(item=>item.id===failure.id)?.resolvedAt,undefined,"a later action cannot retroactively confirm the earlier unknown action");
  }
  const flyoutInput = { action: "click" as const, role: "link", name: "凭证汇总表" };
  assert(recordBrowserAutomationFailureRecovery(bridge, flyoutInput, hostError));
  settleBrowserAutomationRecovery(bridge, flyoutInput, { action: "click", sourceUrl: "https://example.test/books", url: "https://example.test/report" });
  assert(!failures.list("task").some(item => !item.resolvedAt && item.causeCode === "browser-host-unavailable"), "semantic locators also settle restored host availability");
  const historical=failures.record({ ...ctx, causeCode:"browser-selector-not-found",phase:"observe",recovery:"recoverable",sideEffects:"none",message:"old role=button failed, custom span clicked successfully",nextAction:"find",target:"old-button" });
  assert(!failures.list("task").some(item=>item.id===historical.id),"existing observation-only cards obey the current policy too");
  assert.deepEqual(db.prepare("SELECT resolved_at, dismissed_at FROM execution_failures WHERE id=?").get(historical.id),{resolved_at:null,dismissed_at:null},"classification preserves history without pretending it resolved or changing the user's dismissal");
  const evaluation = { action: "evaluate" as const, expression: "document.querySelector('#absent').hidden" };
  const beforeDispatch = { outcome: { dispatch: "not_started", effect: "none" } };
  assert.equal(recordBrowserAutomationFailureRecovery(bridge, evaluation, new BrowserAutomationError("SCRIPT_ERROR", "missing node", beforeDispatch)), false);
  assert(recordBrowserAutomationFailureRecovery(bridge, { ...evaluation, editSelector: "#memo" }, new BrowserAutomationError("SCRIPT_ERROR", "uncertain edit", {
    currentUrl: "https://example.test/edit", outcome: { dispatch: "dispatched", effect: "unknown" },
  })));
  assert(failures.list("task").some(item => item.message.includes("uncertain edit") && item.sideEffects === "unknown"));
  const oldScriptFailure = { ...ctx, causeCode: "browser-execution-failed", phase: "observe" as const, recovery: "recoverable" as const, sideEffects: "none" as const,
    target: "browser:evaluate:url=preview", message: "Browser automation evaluate failed (EXECUTION_FAILED): Error: Cannot read properties of null (reading 'hidden')", nextAction: "Re-observe" };
  const oldScript = failures.record(oldScriptFailure);
  const rendererFailure = failures.record({ ...oldScriptFailure, message: "Browser automation evaluate failed (EXECUTION_FAILED): renderer closed" });
  const uncertainEdit = failures.record({ ...oldScriptFailure, phase: "execute", sideEffects: "unknown" });
  const visible = failures.list("task").map(item => item.id);
  assert(!visible.includes(oldScript.id) && visible.includes(rendererFailure.id) && visible.includes(uncertainEdit.id));
  const requiresUser=failures.record({...ctx,causeCode:"browser-selector-not-found",phase:"observe",recovery:"requires-user-action",sideEffects:"none",message:"explicitly requires user",nextAction:"user action"});
  assert(failures.list("task").some(item=>item.id===requiresUser.id),"classification does not hide explicit user-action requests");

  for (const code of ["EXECUTION_FAILED", "WAIT_TIMEOUT", "CANCELLED"] as const) {
    const error = new BrowserAutomationError(code, "lost action receipt", { outcome: { dispatch: "dispatched", effect: "unknown" }, currentUrl: "https://example.test/form" });
    assert(recordBrowserAutomationFailureRecovery(bridge, clickInput, error));
    const failure = failures.list("task").find(item => !item.resolvedAt && item.causeCode === `browser-${code.toLowerCase().replaceAll("_", "-")}`)!;
    assert.equal(failure.sideEffects, "unknown");
    settleBrowserAutomationRecovery(bridge, clickInput, { action: "click", url: "https://example.test/form" });
    assert.equal(failures.list("task").find(item => item.id === failure.id)?.resolvedAt, undefined, "later click never reconciles an uncertain earlier click");
  }
  const preflightTimeout = new BrowserAutomationError("WAIT_TIMEOUT", "target check pending", { outcome: { dispatch: "not_started", effect: "none" } });
  assert.equal(recordBrowserAutomationFailureRecovery(bridge, { action: "fill", selector: "#pending" }, preflightTimeout),false);
  const fetchInput = { action: "fetch" as const, request: { method: "POST" as const }, tabId: "tab-a" };
  const unclear = new BrowserAutomationError("WAIT_TIMEOUT", "response missing after dispatch", {
    outcome: { dispatch: "dispatched", effect: "unknown" }, currentUrl: "https://example.test/form",
  });
  for (const callId of ["fetch-a", "fetch-a", "fetch-b"]) {
    assert(recordBrowserAutomationFailureRecovery(bridge, fetchInput, unclear, callId));
  }
  const beforeRead = failures.list("task").filter(item => !item.resolvedAt && item.sideEffects === "unknown");
  assert.equal(beforeRead.filter(item => item.message.includes("response missing after dispatch")).length, 2,
    "each dispatched call has its own recovery row and repeated reporting of the exact call is idempotent");
  for (const action of ["read", "screenshot"] as const) {
    for (const tabId of ["tab-a", "tab-b"]) {
      settleBrowserAutomationRecovery(bridge, { action, tabId }, { action, tabId, url: "https://example.test/form" });
    }
  }
  assert.deepEqual(failures.list("task").filter(item => !item.resolvedAt && item.sideEffects === "unknown"), beforeRead,
    "a generic observation leaves dispatched unknown effects unresolved, including historical rows");

  const beforeInvocationErrors = failures.list("task").length;
  // Screenshot producer/identity behavior is exercised by the real BrowserHost
  // visual-input and runtime integration fixtures; this test owns recovery policy.
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(invalidService.execute({ action: "screenshot" }, cancelled.signal), (error: unknown) => error instanceof Error && error.name === "AbortError");
  assert.equal(recordBrowserAutomationFailureRecovery(bridge, clickInput, new BrowserAutomationError("INVALID_SELECTOR", "bad css")), false);
  assert.equal(recordBrowserAutomationFailureRecovery(bridge, { action: "fill", selector: "#x" }, new BrowserAutomationError("INVALID_INPUT", "text too long")), false);
  assert.equal(failures.list("task").length, beforeInvocationErrors);

  assert.equal(browserAutomationRecoveryTarget({ action: "navigate", url: "example.test/a" }), "browser:navigate:url=https%3A%2F%2Fexample.test%2Fa");
  assert.equal(browserAutomationRecoveryTarget({ action: "click", selector: "#save" }, { currentUrl: "https://example.test/a" }),
    "browser:click:url=https%3A%2F%2Fexample.test%2Fa|selector=%23save");

  const builtin = await readFile("src/main/capabilities/builtin-capability-extension.ts", "utf8");
  const assembler = await readFile("src/main/agent/SessionExtensionAssembler.ts", "utf8");
  assert(builtin.includes("settleBrowserAutomationRecovery(bridge.browserRecovery, input, result)"));
  assert(builtin.includes("recordBrowserAutomationFailureRecovery(bridge.browserRecovery, input, error, tc)"));
  assert(assembler.includes("browserRecovery: { resolveContext: input.resolveConversationContext, failures: this.deps.executionFailures }"));

  // Recovery bookkeeping must never escape the tool call it annotates. In Core mode the dedupe read
  // happens inside the Rust write, so a Core that refuses the write is warned about, never thrown.
  const attempted: string[] = [];
  const brokenFailures = new ExecutionFailureRepository(undefined, {
    executionFailures: async () => { throw new Error("执行失败记录需要通过 Rust Core 读取或写入"); },
    dismissExecutionFailure: async () => undefined,
    writeExecutionFailures: async (request: Record<string, unknown>) => {
      attempted.push(String(request.kind));
      throw new Error("执行失败记录需要通过 Rust Core 读取或写入");
    },
  });
  const brokenBridge = { resolveContext: () => ctx, failures: brokenFailures } as never;
  assert.equal(
    recordBrowserAutomationFailureRecovery(brokenBridge, { action: "status" } as never, new BrowserAutomationError("HOST_UNAVAILABLE", "gone")),
    true,
    "the note is queued even while Core refuses the write",
  );
  settleBrowserAutomationRecovery(brokenBridge, { action: "status" } as never, { action: "status", detail: "ready" } as never);
  await brokenFailures.flush();
  assert(attempted.includes("recordIfAbsent"), "the write reached Core instead of a local read");
  console.log("browser automation recovery: PASS (typed errors, safe press targeting, navigation reconciliation, selector preflight, uncertain-side-effect re-observation, invocation filtering, main-session wiring, resilient recovery writes)");
} finally { db.close(); }
