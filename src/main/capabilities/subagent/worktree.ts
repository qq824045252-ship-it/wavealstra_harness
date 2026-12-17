import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, realpath, rename, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { canonicalPathKey } from "../../platform/paths";

export type SubagentIsolation = "auto" | "shared" | "worktree";

interface GitIsolationPolicyOptions {
  explicitWorktreeRequest?: boolean;
  /** Rechecked at the actual side-effect boundary, including recovered receipts. */
  authorizeGitIsolation?: () => boolean;
}

export interface PrepareSubagentWorkspaceOptions extends GitIsolationPolicyOptions {
  cwd: string;
  isolation?: SubagentIsolation;
  parallel: boolean;
  writable: boolean;
  baseDir: string;
  signal?: AbortSignal;
  /** Stable durable call identity; retries inspect the same provisioning receipt. */
  operationId?: string;
  branchNamespace?: "subagent" | "task";
}

export type PreparedSubagentWorkspace =
  | { kind: "shared"; cwd: string }
  | {
      kind: "worktree";
      cwd: string;
      root: string;
      repository: string;
      baseCommit: string;
      branch: string;
      receiptPath: string;
    };

type WorktreeWorkspace = Extract<PreparedSubagentWorkspace, { kind: "worktree" }>;

export function durableWorktreeAllocation(baseDir: string, operationId: string): string {
  return path.join(baseDir, `durable-${createHash("sha256").update(operationId).digest("hex")}`);
}

const mainOnlyRule = /use\s+[`'"]?main[`'"]?\s+as\s+the\s+only\s+active\s+local\s+branch/i;
const worktreeProhibition = /do\s+not\s+create\s+additional\s+branches\s+or\s+worktrees|禁止.{0,12}(?:新分支|worktree|工作树)/i;
const explicitRequestException = /\bdo\s+not\s+create\s+additional\s+branches\s+or\s+worktrees\s+unless\s+the\s+user\s+explicitly\s+requests\s+them(?=\.(?:\s|$)|\s*$)/gi;

/**
 * Only the policy half. Whether this directory can host a worktree is a different question, and the
 * preflight answers it per item: an auto+parallel+write-capable plan on a non-Git directory is
 * rejected before start with `requires a Git working tree`, which is the contract durable-subagent-test
 * pins (`preflight must fail before any child conversation exists`). Answering both halves here would
 * turn that refusal into a silent shared batch.
 */
export async function repositoryAllowsGitIsolation(cwd: string, options: GitIsolationPolicyOptions = {}): Promise<boolean> {
  if (options.authorizeGitIsolation?.() === false) return false;
  let directory = path.resolve(cwd);
  for (;;) {
    try {
      const instructions = await readFile(path.join(directory, "AGENTS.md"), "utf8");
      const remainingRules = options.explicitWorktreeRequest ? instructions.replace(explicitRequestException, "") : instructions;
      const hasExplicitRequestException = remainingRules !== instructions;
      if (worktreeProhibition.test(remainingRules) || (mainOnlyRule.test(instructions) && !hasExplicitRequestException)) {
        return false;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return true;
    directory = parent;
  }
}

export async function assertGitIsolationAllowed(cwd: string, options?: GitIsolationPolicyOptions): Promise<void> {
  if (!await repositoryAllowsGitIsolation(cwd, options)) throw new Error("当前 Work 或仓库禁止创建分支/worktree；请明确采用有效并发 1 的 shared 计划");
}
type WorkspaceReceipt = WorktreeWorkspace & { sourceCwd: string } & (
  | { state: "intent" | "ready" }
  | { state: "failed" | "cancelled"; error: string }
);

export class SubagentWorkspaceProvisionError extends Error {
  readonly root: string;
  readonly receiptPath: string;

  constructor(workspace: WorktreeWorkspace, cause: unknown, receiptError?: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const persistence = receiptError === undefined ? "" : ` Receipt update failed: ${String(receiptError)}.`;
    super(`Subagent worktree provisioning failed: ${detail}. Retained path: ${workspace.root}. Receipt: ${workspace.receiptPath}.${persistence}`, { cause });
    this.name = "SubagentWorkspaceProvisionError";
    this.root = workspace.root;
    this.receiptPath = workspace.receiptPath;
  }
}

function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", cwd, ...args], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(signal.reason);
      else if (error) reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`, { cause: error }));
      else resolve(stdout.trimEnd());
    });
    // Wait for execFile's exit callback before recording cancellation.
    const abort = (): void => { child.kill(); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function writeReceipt(receipt: WorkspaceReceipt): Promise<void> {
  const temporary = `${receipt.receiptPath}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx");
  try {
    await file.writeFile(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, receipt.receiptPath);
}

export async function prepareSubagentWorkspace(options: PrepareSubagentWorkspaceOptions): Promise<PreparedSubagentWorkspace> {
  const { signal } = options;
  signal?.throwIfAborted();
  const cwd = await realpath(options.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error(`Subagent cwd is not a directory: ${cwd}`);
  signal?.throwIfAborted();
  const isolated = options.isolation === "worktree"
    || ((options.isolation ?? "auto") === "auto" && options.parallel && options.writable);
  if (!isolated) return { kind: "shared", cwd };
  await assertGitIsolationAllowed(cwd, options);

  let repository: string;
  try {
    repository = await realpath(await git(cwd, ["rev-parse", "--show-toplevel"], signal));
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`Subagent worktree isolation requires a Git working tree: ${cwd}`, { cause: error });
  }
  const baseCommit = await git(repository, ["rev-parse", "--verify", "HEAD^{commit}"], signal);
  const relativeCwd = path.relative(repository, cwd);
  if (path.isAbsolute(relativeCwd) || relativeCwd === ".." || relativeCwd.startsWith(`..${path.sep}`)) {
    throw new Error(`Subagent cwd is outside its Git repository: ${cwd}`);
  }
  if (!options.operationId && await git(repository, ["status", "--porcelain=v1", "--untracked-files=all"], signal)) {
    throw new Error(`Subagent worktree isolation requires a clean repository, including untracked files: ${repository}. Commit or stash changes, or explicitly select shared isolation.`);
  }
  signal?.throwIfAborted();
  await mkdir(path.resolve(options.baseDir), { recursive: true });
  const baseDir = await realpath(options.baseDir);
  const allocation = options.operationId
    ? durableWorktreeAllocation(baseDir, options.operationId)
    : await mkdtemp(path.join(baseDir, "subagent-"));
  if (options.operationId) {
    await mkdir(allocation, { recursive: true });
    const receiptPath = path.join(allocation, "receipt.json");
    let receiptText: string | undefined;
    try { receiptText = await readFile(receiptPath, "utf8"); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (receiptText !== undefined) {
      const saved: unknown = JSON.parse(receiptText);
      if (!saved || typeof saved !== "object" || !("sourceCwd" in saved)
        || typeof saved.sourceCwd !== "string" || canonicalPathKey(saved.sourceCwd) !== canonicalPathKey(cwd)
        || !("root" in saved) || typeof saved.root !== "string"
        || canonicalPathKey(saved.root) !== canonicalPathKey(path.join(allocation, "worktree"))
        || !("cwd" in saved) || typeof saved.cwd !== "string"
        || canonicalPathKey(saved.cwd) !== canonicalPathKey(path.join(allocation, "worktree", relativeCwd))
        || !("repository" in saved) || typeof saved.repository !== "string"
        || canonicalPathKey(saved.repository) !== canonicalPathKey(repository)
        || !("baseCommit" in saved) || typeof saved.baseCommit !== "string"
        || !("branch" in saved) || typeof saved.branch !== "string"
        || !("state" in saved)) throw new Error(`Invalid subagent workspace receipt: ${receiptPath}`);
      if (saved.state !== "ready") {
        // An interrupted git operation is a side effect with an uncertain outcome. Never repeat it.
        throw new Error(`Subagent workspace provisioning needs reconciliation: ${receiptPath} (${String(saved.state)})`);
      }
      if (canonicalPathKey(await realpath(saved.root)) !== canonicalPathKey(saved.root)
        || canonicalPathKey(await realpath(saved.cwd)) !== canonicalPathKey(saved.cwd)) {
        throw new Error(`Subagent workspace path changed: ${receiptPath}`);
      }
      if (canonicalPathKey(path.resolve(await git(saved.cwd, ["rev-parse", "--show-toplevel"], signal))) !== canonicalPathKey(saved.root)) {
        throw new Error(`Subagent workspace no longer belongs to its receipt: ${receiptPath}`);
      }
      return { kind: "worktree", cwd: saved.cwd, root: saved.root, repository, baseCommit: saved.baseCommit, branch: saved.branch, receiptPath };
    }
  }
  if (await git(repository, ["status", "--porcelain=v1", "--untracked-files=all"], signal)) {
    throw new Error(`Subagent worktree isolation requires a clean repository, including untracked files: ${repository}. Commit or stash changes, or explicitly select shared isolation.`);
  }
  const root = path.join(allocation, "worktree");
  const workspace: WorktreeWorkspace = {
    kind: "worktree",
    cwd: path.join(root, relativeCwd),
    root,
    repository,
    baseCommit,
    branch: `${options.branchNamespace ?? "subagent"}/${randomUUID()}`,
    receiptPath: path.join(allocation, "receipt.json"),
  };
  const receipt = { ...workspace, sourceCwd: cwd };
  try {
    await writeReceipt({ ...receipt, state: "intent" });
    signal?.throwIfAborted();
    if (await git(repository, ["status", "--porcelain=v1", "--untracked-files=all"], signal)) {
      throw new Error(`Repository became dirty before worktree creation: ${repository}`);
    }
    await assertGitIsolationAllowed(cwd, options);
    await git(repository, ["worktree", "add", "-b", workspace.branch, "--", root, baseCommit], signal);
    workspace.root = await realpath(root);
    workspace.cwd = await realpath(workspace.cwd);
    signal?.throwIfAborted();
    await writeReceipt({ ...workspace, sourceCwd: cwd, state: "ready" });
    signal?.throwIfAborted();
    return workspace;
  } catch (error) {
    let receiptError: unknown;
    try {
      await writeReceipt({
        ...workspace,
        sourceCwd: cwd,
        state: signal?.aborted ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    } catch (failure) {
      receiptError = failure;
    }
    throw new SubagentWorkspaceProvisionError(workspace, error, receiptError);
  }
}
