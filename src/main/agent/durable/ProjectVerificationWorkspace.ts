import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { lstat, readlink, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { MANIFEST_FILENAME } from "../../task/TaskExecutionWorkspace";
import { canonicalPathKey } from "../../platform/paths";

const exec = promisify(execFile);
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const MAX_FILES = 1200;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_BYTES = 12 * 1024 * 1024;
const generated = new Set([".git", ".hg", ".svn", "node_modules", "dist", "out", "build", ".next", "target", "__pycache__"]);
const verificationGenerated = new Set([".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", ".coverage", "htmlcov"]);

export interface ProjectVerificationWorkspaceState {
  cwd: string;
  root: string;
  head: string;
  clean: boolean;
  fileDigests: Map<string, string>;
  paths: string[];
  unknown: string[];
  coverageComplete: boolean;
  fingerprint: string;
}

export type ProjectCommitStart = { head: string; clean: boolean; ref: string };

async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  return (await exec("git", ["--no-optional-locks", "-C", cwd, ...args], {
    encoding: "buffer", windowsHide: true, timeout: 12_000, maxBuffer: 8 * 1024 * 1024, signal,
    env: { ...process.env, LC_ALL: "C" },
  })).stdout;
}

async function fileDigest(
  cwd: string,
  path: string,
  budget: { bytes: number },
  signal?: AbortSignal,
): Promise<{ digest: string; link?: boolean }> {
  const target = resolve(cwd, path);
  const rel = relative(cwd, target);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("outside workspace");
  try {
    const before = await lstat(target);
    if (before.isSymbolicLink()) return { digest: hash("link:" + await readlink(target)), link: true };
    if (!before.isFile() || canonicalPathKey(await realpath(target)) !== canonicalPathKey(target)) {
      throw new Error("non-regular file");
    }
    budget.bytes += before.size;
    let digest: string;
    if (before.size > MAX_FILE_BYTES || budget.bytes > MAX_BYTES) {
      const streamHash = createHash("sha256");
      for await (const chunk of createReadStream(target, { signal })) streamHash.update(chunk);
      digest = streamHash.digest("hex");
    } else {
      digest = hash(await readFile(target, { signal }));
    }
    const after = await lstat(target);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
      throw new Error("file changed during inspection");
    }
    return { digest };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { digest: "" };
    throw error;
  }
}

async function plainPaths(cwd: string, signal?: AbortSignal, verification = false): Promise<string[]> {
  const paths: string[] = [];
  async function visit(dir: string): Promise<void> {
    signal?.throwIfAborted();
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (paths.length > MAX_FILES) break;
      if (verification && verificationGenerated.has(item.name)) continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) {
        if (!generated.has(item.name)) await visit(path);
      } else {
        paths.push(relative(cwd, path).split(sep).join("/"));
      }
    }
  }
  await visit(cwd);
  return paths;
}

async function gitPaths(cwd: string, root: string, head: string, signal?: AbortSignal): Promise<string[]> {
  const scope = relative(root, cwd).split(sep).join("/") || ".";
  const [tracked, untracked] = await Promise.all([
    git(root, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", head, "--", scope], signal),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", scope], signal),
  ]);
  const decode = (bytes: Buffer) => bytes.toString("utf8").split("\0").filter(Boolean)
    .map(name => relative(cwd, resolve(root, name)).split(sep).join("/"));
  return [...decode(tracked), ...decode(untracked).filter(name => name !== MANIFEST_FILENAME)];
}

async function collect(
  cwd: string,
  root: string,
  head: string,
  signal?: AbortSignal,
  verification = false,
): Promise<{ files: Record<string, { digest: string; link?: boolean }>; unknown: string[] }> {
  const files: Record<string, { digest: string; link?: boolean }> = Object.create(null);
  const unknown: string[] = [];
  const budget = { bytes: 0 };
  try {
    const candidates = head
      ? await gitPaths(cwd, root, head, signal)
      : await plainPaths(cwd, signal, verification);
    const paths = [...new Set(candidates)].sort();
    if (paths.length > MAX_FILES) unknown.push("file count exceeds inspection limit");
    for (const path of paths.slice(0, MAX_FILES)) {
      signal?.throwIfAborted();
      try { files[path] = await fileDigest(cwd, path, budget, signal); }
      catch (error) { unknown.push(path + ": " + (error as Error).message); }
    }
  } catch (error) {
    signal?.throwIfAborted();
    unknown.push((error as Error).message);
  }
  return { files, unknown };
}

export async function projectCommitStart(directory: string, signal?: AbortSignal): Promise<ProjectCommitStart> {
  await git(directory, ["rev-parse", "--show-toplevel"], signal);
  const status = await git(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], signal);
  let head = "";
  try {
    head = (await git(directory, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], signal)).toString().trim();
  } catch (error) {
    if ((error as { code?: number }).code !== 1) throw error;
  }
  const ref = (await git(directory, ["rev-parse", "--symbolic-full-name", "HEAD"], signal)
    .catch(async error => {
      if (head) throw error;
      return git(directory, ["symbolic-ref", "HEAD"], signal);
    })).toString().trim();
  return { head, clean: !status.length, ref };
}

export async function projectVerificationWorkspace(directory: string, signal?: AbortSignal): Promise<ProjectVerificationWorkspaceState> {
  const cwd = await realpath(directory);
  let root: string;
  try {
    root = await realpath((await git(cwd, ["rev-parse", "--show-toplevel"], signal)).toString().trim());
  } catch (error) {
    if (!/not a git repository/iu.test(String((error as { stderr?: Buffer }).stderr ?? ""))) throw error;
    const state = await collect(cwd, cwd, "", signal, true);
    const unknown = [...state.unknown];
    if (Object.values(state.files).some(file => file.link)) unknown.push("Workspace input has an unmeasured link");
    const fileDigests = new Map(Object.entries(state.files).map(([path, file]) => [path, file.digest]));
    return {
      cwd, root: cwd, head: "", clean: false, unknown, fileDigests, paths: [...fileDigests.keys()],
      coverageComplete: unknown.length === 0,
      fingerprint: hash(JSON.stringify([cwd, [...fileDigests]])),
    };
  }
  const checkout = async () => (await git(root, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).toString().trim();
  const status = () => git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], signal);
  const [head, before] = await Promise.all([checkout(), status()]);
  const [state, index] = await Promise.all([
    collect(root, root, head, signal),
    git(root, ["ls-files", "-v", "--stage", "-z"], signal),
  ]);
  const [afterHead, after] = await Promise.all([checkout(), status()]);
  const unknown = [...state.unknown];
  if (head !== afterHead || !before.equals(after)) unknown.push("Git changed during inspection");
  if (index.toString().split("\0").some(entry => /^[a-zS] |^. (?:120000|160000) /u.test(entry)) ||
      Object.values(state.files).some(file => file.link)) {
    unknown.push("Git input has an unmeasured link, submodule, or index flag");
  }
  const fileDigests = new Map(Object.entries(state.files).map(([path, file]) => [path, file.digest]));
  return {
    cwd, root, head, clean: after.length === 0, fileDigests, paths: [...fileDigests.keys()], unknown,
    coverageComplete: unknown.length === 0,
    fingerprint: hash(JSON.stringify([cwd, root, head, hash(index), after.toString("base64"), [...fileDigests]])),
  };
}
