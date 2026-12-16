export type GoalCheckOutcome = "passed" | "assertion_failed" | "blocked_same_failure" | "infrastructure_failed" | "inputs_changed"
  | "tool_error" | "command_failed" | "workspace_changed" | "workspace_unverified" | "empty_suite" | "silent_measurement";

export type PstackCheckIdentity = {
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
  desktopReport?: { reportPath: string; reportSha256: string; inputFingerprint: string; caseIds: string[] };
};
