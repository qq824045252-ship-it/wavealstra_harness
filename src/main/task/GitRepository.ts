import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Walk upward from a directory to the nearest Git worktree root (.git file or directory). */
export function findGitRepositoryRoot(cwd: string): string | undefined {
  if (!cwd) return undefined;
  try {
    let current = resolve(cwd);
    if (!statSync(current).isDirectory()) return undefined;
    while (true) {
      if (existsSync(join(current, ".git"))) return current;
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  } catch {
    return undefined;
  }
}

export function isGitRepositoryDirectory(cwd: string): boolean {
  return Boolean(findGitRepositoryRoot(cwd));
}

/** True only when the directory itself contains a .git entry (file or directory). */
export function isGitRepositoryRoot(cwd: string): boolean {
  if (!cwd) return false;
  try {
    const dir = resolve(cwd);
    if (!statSync(dir).isDirectory()) return false;
    return existsSync(join(dir, ".git"));
  } catch {
    return false;
  }
}
