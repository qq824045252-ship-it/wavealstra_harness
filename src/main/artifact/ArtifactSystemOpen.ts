import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import Database from "better-sqlite3";
import type { ArtifactDescriptor } from "../../shared/artifact-types";
import {
  DURABLE_ARTIFACT_ENTRY_KIND,
  durableArtifactRegistrationSchema,
  type DurableArtifactRegistration,
} from "../agent/durable/DurableArtifactReceipt";
import { canonicalPathKey } from "../platform/paths";
import type { ArtifactService } from "./ArtifactService";

export type ArtifactSystemOpenTarget =
  | { kind: "file"; path: string }
  | { kind: "snapshot"; snapshotPath: string; name: string };

const SKIP_DIRECTORY_NAMES = new Set(["node_modules", ".git", ".svn", ".hg"]);
const MAX_SCAN_DIRECTORIES = 30_000;
const MAX_SCAN_DEPTH = 10;

function canonicalFile(root: string, path: string): string | null {
  try {
    const target = realpathSync(path);
    const rel = relative(root, target);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

/**
 * A shell/Python move can relocate a task file without ArtifactFolderRelocation
 * seeing it. For an explicit system-open click, look for the unique basename
 * inside the artifact's registered workspace root before falling back to the
 * immutable saved snapshot.
 */
export async function findRelocatedWorkspaceFile(root: string, fileName: string): Promise<string | null> {
  const rootReal = await realpath(root).catch(() => null);
  if (!rootReal) return null;
  const wanted = fileName.toLocaleLowerCase();
  const matches: string[] = [];
  const stack: Array<{ directory: string; depth: number }> = [{ directory: rootReal, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && visited < MAX_SCAN_DIRECTORIES) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_SCAN_DIRECTORIES) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (current.depth < MAX_SCAN_DEPTH && !SKIP_DIRECTORY_NAMES.has(entry.name)) {
          stack.push({ directory: join(current.directory, entry.name), depth: current.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.toLocaleLowerCase() === wanted) {
        matches.push(join(current.directory, entry.name));
      }
    }
  }
  let best: { path: string; mtimeMs: number } | null = null;
  for (const match of matches) {
    const verified = canonicalFile(rootReal, match);
    if (!verified) continue;
    const info = await stat(verified).catch(() => null);
    if (!info?.isFile()) continue;
    if (!best || info.mtimeMs > best.mtimeMs) best = { path: verified, mtimeMs: info.mtimeMs };
  }
  return best?.path ?? null;
}

/** Resolve the latest trusted durable snapshot belonging to this artifact path. */
export function findDurableArtifactSnapshot(
  durableDirectory: string,
  descriptor: ArtifactDescriptor,
): { snapshotPath: string; name: string } | null {
  const sqlitePath = join(durableDirectory, "durable.sqlite");
  if (!existsSync(sqlitePath)) return null;
  const sourcePath = descriptor.source.type === "workspace-file" ? descriptor.source.entryFile : null;
  const sourceKey = sourcePath ? canonicalPathKey(sourcePath) : null;
  const sourceName = sourcePath ? basename(sourcePath) : (descriptor.title ?? "");
  const wantedName = sourceName.toLocaleLowerCase();
  let connection: Database.Database | null = null;
  try {
    connection = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    const rows = connection
      .prepare("SELECT record FROM entries WHERE record LIKE ? ORDER BY id DESC LIMIT 5000")
      .all(`%${DURABLE_ARTIFACT_ENTRY_KIND}%`) as Array<{ record: string }>;
    let best: { data: DurableArtifactRegistration; rank: number } | null = null;
    for (const row of rows) {
      let record: { kind?: unknown; data?: unknown };
      try { record = JSON.parse(row.record) as { kind?: unknown; data?: unknown }; }
      catch { continue; }
      if (record.kind !== DURABLE_ARTIFACT_ENTRY_KIND) continue;
      const parsed = durableArtifactRegistrationSchema.safeParse(record.data);
      if (!parsed.success) continue;
      const data = parsed.data;
      const toolMatch = Boolean(descriptor.createdByToolCallId && data.toolCallId === descriptor.createdByToolCallId);
      const pathMatch = Boolean(sourceKey && canonicalPathKey(data.path) === sourceKey);
      const nameMatch = Boolean(wantedName && basename(data.path).toLocaleLowerCase() === wantedName);
      if (!toolMatch && !pathMatch && !nameMatch) continue;
      const rank = (pathMatch ? 4 : 0) + (toolMatch ? 2 : 0) + (nameMatch ? 1 : 0);
      if (!best || rank > best.rank || (rank === best.rank && data.registeredAt > best.data.registeredAt)) {
        best = { data, rank };
      }
    }
    if (!best) return null;
    const snapshot = best.data.snapshotPath;
    if (!existsSync(snapshot) || !statSync(snapshot).isFile() || canonicalPathKey(realpathSync(snapshot)) !== canonicalPathKey(snapshot)) return null;
    return {
      snapshotPath: snapshot,
      name: descriptor.title?.trim() || basename(best.data.path) || sourceName,
    };
  } catch {
    return null;
  } finally {
    connection?.close();
  }
}

/**
 * Resolve what a "用系统应用打开" click should open. Current disk file wins;
 * if it was moved inside the workspace, use the unique relocated file; finally
 * fall back to the immutable durable snapshot captured at registration.
 */
export async function resolveArtifactSystemOpenTarget(input: {
  artifacts: Pick<ArtifactService, "get" | "entryPathOf">;
  artifactId: string;
  durableDirectory?: string | null;
}): Promise<ArtifactSystemOpenTarget | null> {
  const descriptor = input.artifacts.get(input.artifactId);
  if (!descriptor) return null;
  const direct = input.artifacts.entryPathOf(input.artifactId);
  if (direct) return { kind: "file", path: direct };
  if (descriptor.source.type !== "workspace-file") return null;
  const relocated = await findRelocatedWorkspaceFile(
    descriptor.source.rootDir,
    basename(descriptor.source.entryFile),
  );
  if (relocated) return { kind: "file", path: relocated };
  if (input.durableDirectory) {
    const snapshot = findDurableArtifactSnapshot(input.durableDirectory, descriptor);
    if (snapshot) return { kind: "snapshot", ...snapshot };
  }
  return null;
}
