import type { NestedToolExecutionResult } from "@earendil-works/pi-durable";
import { z } from "zod";
import { hasNativeExecutionReceipt, matchingNativeExecutionReceipt } from "../../../shared/native-execution-receipt";
import type { ProjectVerificationWorkspaceState } from "./ProjectVerificationWorkspace";

export type ProjectCheckOutcome =
  | "passed"
  | "command_failed"
  | "tool_error"
  | "workspace_changed"
  | "workspace_unverified"
  | "empty_suite"
  | "silent_measurement";

export interface ProjectCheckIdentity {
  version: 1;
  workflowRun: number;
  operationTaskId: number;
  toolTaskId: number;
  shell: string;
  beforeFingerprint: string;
  afterFingerprint: string;
  beforeCheckoutSha?: string;
  afterCheckoutSha?: string;
  checkoutSha?: string;
  executionId?: string;
  attemptId?: string;
}

type MeasuredWorkspace = Pick<ProjectVerificationWorkspaceState, "fingerprint" | "coverageComplete" | "paths" | "fileDigests" | "unknown">;

export function checkWorkspaceStamp(workspace: MeasuredWorkspace, checkoutSha?: string) {
  return {
    fingerprint: workspace.fingerprint,
    coverageComplete: workspace.coverageComplete,
    paths: workspace.paths,
    fileDigests: Object.fromEntries(workspace.fileDigests),
    unknown: workspace.unknown,
    ...(checkoutSha && { checkoutSha }),
  };
}

type CheckWorkspaceStamp = ReturnType<typeof checkWorkspaceStamp>;

export type ProjectCheckReceipt = (
  | { outcome: "passed" }
  | { outcome: Exclude<ProjectCheckOutcome, "passed">; error: string; changedPaths?: string[] }
) & {
  checkIdentity: ProjectCheckIdentity;
  command: string;
  passed: boolean;
  exitCode: number | null;
  unchanged: boolean;
  emptySuite: boolean;
  fingerprint: string;
  toolTaskId: number;
  output: { output: string; truncated: boolean };
};

const shellResult = z.object({ exitCode: z.number().int(), output: z.string(), truncated: z.boolean() });

function verificationOutcome(
  before: CheckWorkspaceStamp,
  after: CheckWorkspaceStamp,
  exitCode: number | null,
  toolError: boolean,
  emptySuite: boolean,
  silentMeasurement: boolean,
): { outcome: "passed" } | { outcome: Exclude<ProjectCheckOutcome, "passed">; error: string; changedPaths?: string[] } {
  if (exitCode === null || (exitCode === 0 && toolError)) {
    return { outcome: "tool_error", error: "The check did not return a successful tool receipt. Inspect the tool diagnostics." };
  }
  if (exitCode !== 0) {
    return { outcome: "command_failed", error: `The check exited with code ${exitCode}. Inspect the command output.` };
  }
  if (!before.coverageComplete || !after.coverageComplete) {
    const issues = [...new Set([...before.unknown, ...after.unknown])].slice(0, 3);
    return {
      outcome: "workspace_unverified",
      error: "The check exited successfully. Workspace inspection was incomplete. Resolve the inspection problems before relying on this result. " + issues.join(". "),
    };
  }
  if (before.fingerprint !== after.fingerprint) {
    const changedPaths = [...new Set([...before.paths, ...after.paths])]
      .filter(path => before.fileDigests[path] !== after.fileDigests[path]).slice(0, 12);
    return {
      outcome: "workspace_changed",
      changedPaths,
      error: "The check exited successfully. The workspace changed while it ran. If the check generated build or test artifacts, clean them or exclude them (for example with .gitignore) before verifying. " +
        (changedPaths.length ? "Inspect the changed paths before checking a stable snapshot. " + changedPaths.join(", ") :
          "Inspect concurrent workspace changes before checking a stable snapshot."),
    };
  }
  if (emptySuite) return { outcome: "empty_suite", error: "The test runner executed zero tests. Select the project's actual check." };
  if (silentMeasurement) return { outcome: "silent_measurement", error: "The observed program returned no output." };
  return { outcome: "passed" };
}

export function projectCheckReceipt(input: {
  taskId: string;
  conversationId: number;
  workflowRun: number;
  operationTaskId: number;
  shell: string;
  command: string;
  measurement: boolean;
  before: CheckWorkspaceStamp;
  after: CheckWorkspaceStamp;
  result: NestedToolExecutionResult;
}): ProjectCheckReceipt {
  const { taskId, conversationId, workflowRun, operationTaskId, shell, command, measurement, before, after, result } = input;
  const toolTaskId = Number(result.taskId);
  const shellValue = shellResult.safeParse(result.structuredOutput).data;
  const exitCode = shellValue?.exitCode ?? null;
  const output = shellValue?.output ?? "";
  const native = matchingNativeExecutionReceipt(result, { taskId, conversationId, toolTaskId, toolName: shell });
  const validNative = native && (native.exitCode ?? null) === exitCode &&
    (native.status === "passed") === (exitCode === 0 && !result.isError) && native.transport === "returned" &&
    native.settlement === "consumed" && native.status !== "inconclusive";
  const counts = [...output.matchAll(/^\s*(?:ℹ|#)?\s*tests\s+(\d+)\s*$|\b(?:ran|collected)\s+(\d+)\s+(?:tests?|items?)\b/gim)]
    .map(match => Number(match[1] ?? match[2]));
  const emptySuite = counts.length ? counts.every(total => total === 0) : /\bno tests (?:were |have been )?(?:found|collected|run)\b/i.test(output);
  const checkoutChanged = before.checkoutSha !== after.checkoutSha;
  const unchanged = before.coverageComplete && after.coverageComplete && before.fingerprint === after.fingerprint && !checkoutChanged;
  let outcome = hasNativeExecutionReceipt(result.details) && !validNative
    ? { outcome: "tool_error" as const, error: "The native shell receipt did not confirm this check's execution." }
    : verificationOutcome(before, after, exitCode, result.isError, emptySuite, measurement && !output.trim());
  if (outcome.outcome === "passed" && checkoutChanged) {
    outcome = { outcome: "workspace_changed", error: "The checkout commit changed while the check ran. Verify the current checkout." };
  }
  const observation = shellValue ? output : result.diagnostics.map(item => item.message).join("\n");
  const excerpt = observation.length > 1600 ? observation.slice(0, 900) + "\n[…]\n" + observation.slice(-650) : observation;
  const checkIdentity: ProjectCheckIdentity = {
    version: 1,
    workflowRun,
    operationTaskId,
    toolTaskId,
    shell,
    beforeFingerprint: before.fingerprint,
    afterFingerprint: after.fingerprint,
    ...(before.checkoutSha && { beforeCheckoutSha: before.checkoutSha }),
    ...(after.checkoutSha && { afterCheckoutSha: after.checkoutSha }),
    ...(unchanged && after.checkoutSha && { checkoutSha: after.checkoutSha }),
    ...(native && { executionId: native.executionId, ...(native.attemptId && { attemptId: native.attemptId }) }),
  };
  return {
    ...outcome,
    checkIdentity,
    command,
    exitCode,
    toolTaskId,
    unchanged,
    emptySuite,
    fingerprint: after.fingerprint,
    passed: outcome.outcome === "passed",
    output: { output: excerpt, truncated: excerpt !== observation || shellValue?.truncated === true },
  };
}
