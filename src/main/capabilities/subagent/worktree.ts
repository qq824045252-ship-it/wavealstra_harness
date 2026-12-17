import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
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

export type WorktreeWorkspace = Extract<PreparedSubagentWorkspace, { kind: "worktree" }>;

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

async function pathExists(target: string): Promise<boolean> {
  try { await stat(target); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error;
  }
}

async function worktreeListPaths(repository: string, signal?: AbortSignal): Promise<string[] | undefined> {
  try {
    const listing = await git(repository, ["worktree", "list", "--porcelain"], signal);
    return listing.split(/\r?\n/).filter(line => line.startsWith("worktree ")).map(line => path.resolve(line.slice("worktree ".length)));
  } catch {
    return undefined;
  }
}

async function branchExists(repository: string, branch: string, signal?: AbortSignal): Promise<boolean> {
  try { return Boolean((await git(repository, ["branch", "--list", branch], signal)).trim()); }
  catch { return true; } // Unknown side effect: fail closed and preserve for reconciliation.
}

/**
 * A failed/cancelled receipt can self-heal only when both filesystem and Git
 * prove that worktree creation never landed (no directory, no registered
 * worktree path, no branch). Anything else remains an uncertain operation.
 */
async function receiptHasNoGitSideEffects(
  receipt: Pick<WorktreeWorkspace, "repository" | "root" | "branch">,
  signal?: AbortSignal,
): Promise<boolean> {
  if (await pathExists(receipt.root)) return false;
  const listed = await worktreeListPaths(receipt.repository, signal);
  if (listed === undefined) return false;
  if (listed.some(candidate => canonicalPathKey(candidate) === canonicalPathKey(receipt.root))) return false;
  return !(await branchExists(receipt.repository, receipt.branch, signal));
}

export interface CleanupSubagentWorktreeOptions {
  /** Explicitly discard uncommitted changes/unmerged commits and force metadata cleanup. */
  force?: boolean;
  /** Defaults to safe branch deletion; force also permits -D when needed. */
  deleteBranch?: boolean;
  signal?: AbortSignal;
}

export interface CleanupSubagentWorktreeResult {
  removedRoot: boolean;
  deletedBranch: boolean;
  removedAllocation: boolean;
}

/**
 * Remove one worktree after confirming it contains no unmerged work unless
 * `force` is explicit. Clean, empty worktrees and their temporary branches are
 * collected; dirty worktrees and commits beyond baseCommit are retained by
 * default for parent/user review.
 */
export async function cleanupSubagentWorktree(
  workspace: WorktreeWorkspace,
  options: CleanupSubagentWorktreeOptions = {},
): Promise<CleanupSubagentWorktreeResult> {
  const signal = options.signal;
  signal?.throwIfAborted();
  if (workspace.kind !== "worktree") throw new Error("Expected a worktree workspace");
  const rootExists = await pathExists(workspace.root);
  let dirty = false;
  let unmerged = false;
  if (rootExists) {
    dirty = Boolean((await git(workspace.root, ["status", "--porcelain=v1", "--untracked-files=all"], signal)).trim());
  }
  if (await branchExists(workspace.repository, workspace.branch, signal)) {
    try {
      const count = Number(await git(workspace.repository, ["rev-list", "--count", `${workspace.baseCommit}..${workspace.branch}`], signal));
      unmerged = Number.isFinite(count) && count > 0;
    } catch {
      unmerged = true;
    }
  }
  if ((dirty || unmerged) && !options.force) {
    const why = dirty && unmerged ? "uncommitted changes and unmerged commits"
      : dirty ? "uncommitted changes" : "unmerged commits";
    throw new Error(`Subagent worktree retained because it has ${why}: ${workspace.root}`);
  }

  let removedRoot = false;
  if (rootExists) {
    try {
      await git(workspace.repository, ["worktree", "remove", ...(options.force ? ["--force"] : []), "--", workspace.root], signal);
    } catch (error) {
      if (!options.force) throw error;
      await rm(workspace.root, { recursive: true, force: true });
      await git(workspace.repository, ["worktree", "prune"], signal).catch(() => undefined);
    }
    removedRoot = !(await pathExists(workspace.root));
  } else {
    await git(workspace.repository, ["worktree", "prune"], signal).catch(() => undefined);
  }

  let deletedBranch = false;
  if (options.deleteBranch !== false && await branchExists(workspace.repository, workspace.branch, signal)) {
    try {
      await git(workspace.repository, ["branch", options.force ? "-D" : "-d", "--", workspace.branch], signal);
      deletedBranch = true;
    } catch (error) {
      if (options.force) throw error;
      // A branch with no commits beyond baseCommit is empty even if `-d`
      // cannot prove merge status against a moved repository HEAD.
      if (!unmerged) {
        try { await git(workspace.repository, ["branch", "-D", "--", workspace.branch], signal); deletedBranch = true; }
        catch { deletedBranch = false; }
      }
    }
  }

  let removedAllocation = false;
  const allocation = path.dirname(workspace.root);
  const receiptParent = path.dirname(workspace.receiptPath);
  if (path.basename(workspace.root) === "worktree" && canonicalPathKey(allocation) === canonicalPathKey(receiptParent)) {
    await rm(allocation, { recursive: true, force: true });
    removedAllocation = !(await pathExists(allocation));
  } else {
    await rm(workspace.receiptPath, { force: true });
  }
  return { removedRoot, deletedBranch, removedAllocation };
}

/**
 * Retention-window GC for subagent worktrees. Stale allocations (including
 * failed/cancelled residuals) are force-removed only after the configured
 * window; merged/dirty review material inside the window is untouched.
 */
export async function pruneStaleSubagentWorktrees(
  baseDir: string,
  maxAgeMs = 7 * 24 * 60 * 60 * 1000,
  options: { signal?: AbortSignal; now?: () => number } = {},
): Promise<{ removed: string[]; retained: string[] }> {
  const removed: string[] = [];
  const retained: string[] = [];
  const base = await realpath(baseDir).catch(() => undefined);
  if (!base) return { removed, retained };
  const now = options.now?.() ?? Date.now();
  let entries;
  try { entries = await readdir(base, { withFileTypes: true }); }
  catch { return { removed, retained }; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !(entry.name.startsWith("durable-") || entry.name.startsWith("subagent-"))) continue;
    const allocation = path.join(base, entry.name);
    const receiptPath = path.join(allocation, "receipt.json");
    let receipt: (WorkspaceReceipt & { sourceCwd?: string }) | undefined;
    try { receipt = JSON.parse(await readFile(receiptPath, "utf8")) as WorkspaceReceipt; }
    catch { continue; }
    if (!receipt || typeof receipt !== "object" || typeof receipt.root !== "string" || typeof receipt.cwd !== "string"
      || typeof receipt.repository !== "string" || typeof receipt.baseCommit !== "string" || typeof receipt.branch !== "string") {
      retained.push(allocation); continue;
    }
    const expectedRoot = path.join(allocation, "worktree");
    if (canonicalPathKey(receipt.root) !== canonicalPathKey(expectedRoot)) { retained.push(allocation); continue; }
    let mtime = 0;
    try { mtime = (await stat(receiptPath)).mtimeMs; } catch { retained.push(allocation); continue; }
    if (now - mtime < maxAgeMs) { retained.push(allocation); continue; }
    try {
      await cleanupSubagentWorktree({
        kind: "worktree", cwd: receipt.cwd, root: receipt.root, repository: receipt.repository,
        baseCommit: receipt.baseCommit, branch: receipt.branch, receiptPath,
      }, { force: true, deleteBranch: true, signal: options.signal });
      removed.push(allocation);
    } catch {
      retained.push(allocation);
    }
  }
  return { removed, retained };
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
      const savedReceipt = saved as WorkspaceReceipt;
      if (savedReceipt.state !== "ready") {
        const settledFailure = savedReceipt.state === "failed" || savedReceipt.state === "cancelled";
        if (!settledFailure || !await receiptHasNoGitSideEffects(savedReceipt, signal)) {
          // An interrupted git operation is a side effect with an uncertain outcome. Never repeat it.
          throw new Error(`Subagent workspace provisioning needs reconciliation: ${receiptPath} (${String(savedReceipt.state)})`);
        }
        // Both the worktree directory and Git registration/branch are absent:
        // this is a residual receipt from a pre-git failure, safe to recreate.
        await rm(receiptPath, { force: true });
      } else {
        if (canonicalPathKey(await realpath(savedReceipt.root)) !== canonicalPathKey(savedReceipt.root)
          || canonicalPathKey(await realpath(savedReceipt.cwd)) !== canonicalPathKey(savedReceipt.cwd)) {
          throw new Error(`Subagent workspace path changed: ${receiptPath}`);
        }
        if (canonicalPathKey(path.resolve(await git(savedReceipt.cwd, ["rev-parse", "--show-toplevel"], signal))) !== canonicalPathKey(savedReceipt.root)) {
          throw new Error(`Subagent workspace no longer belongs to its receipt: ${receiptPath}`);
        }
        return { kind: "worktree", cwd: savedReceipt.cwd, root: savedReceipt.root, repository, baseCommit: savedReceipt.baseCommit, branch: savedReceipt.branch, receiptPath };
      }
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
