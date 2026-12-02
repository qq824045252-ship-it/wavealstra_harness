import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { CoreBusinessClient } from "./core-business-client";
import { readCoreLifecycleFile } from "./core-autostart";
import {
  ATTEMPT_TIMEOUT_MS,
  CONNECT_TIMEOUT_MS,
  RELEASE_VERSION,
  connectEndpoint,
  fingerprint,
  immutableBinaryPath,
  initializeCoreDatabase,
  pause,
  readEndpoint,
  samePath,
  waitForCoreDatabaseOwnership,
  type CoreEndpoint,
} from "./core-client";
import { RuntimeAuditUnknownOperationError } from "./runtime-audit";

/**
 * Package-upgrade lifecycle: stop a live Core, verify the previous release and rebuild the
 * database only when the packaged release changed. It lives beside core-client instead of in it
 * because it needs the business client, the autostart lifecycle file and the runtime error class;
 * static imports here leave core-client free of reverse edges (the former dynamic imports formed a
 * runtime dependency cycle with these three modules).
 */

async function optionalRegularFile(path: string) {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile()) throw new Error(`升级数据库要求使用普通文件：${path}`);
    return metadata;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function isCurrentDatabaseRelease(directory: string, database: string, releaseVersion: string): Promise<boolean> {
  const stamp = join(directory, "database-release.json");
  const [databaseFile, stampFile] = await Promise.all([optionalRegularFile(database), optionalRegularFile(stamp)]);
  if (!stampFile) return false;
  if (stampFile.size > 4096) throw new Error("数据库版本记录过大，无法确认升级");
  const saved = JSON.parse(await readFile(stamp, "utf8")) as { releaseVersion?: unknown; databaseGeneration?: unknown; sqliteCutoverRecorded?: unknown } | null;
  if (typeof saved?.releaseVersion !== "string" || !RELEASE_VERSION.test(saved.releaseVersion) ||
      typeof saved.databaseGeneration !== "string" || !saved.databaseGeneration.trim() || Object.keys(saved).some(key => !["releaseVersion", "databaseGeneration", "sqliteCutoverRecorded"].includes(key)) ||
      (saved.sqliteCutoverRecorded !== undefined && typeof saved.sqliteCutoverRecorded !== "boolean")) {
    throw new Error("数据库版本记录无效，无法确认升级");
  }
  return Boolean(databaseFile?.size) && saved.sqliteCutoverRecorded === true && saved.releaseVersion === releaseVersion;
}

async function stopPriorCoreForUpgrade(endpoint: CoreEndpoint, executable: string, directory: string): Promise<void> {
  const transport = await connectEndpoint(endpoint, undefined, ATTEMPT_TIMEOUT_MS, { role: "ui", clientId: `package-upgrade-${process.pid}` }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") return undefined;
    throw error;
  });
  // A stale descriptor does not prove ownership is free. The initializer will
  // still have to acquire both guards before touching any database file.
  if (!transport) return;
  const prior = CoreBusinessClient.attachAuthenticated(transport);
  let stopUnconfirmed: Error | undefined;
  try {
    const original = immutableBinaryPath(directory, endpoint.binaryHash);
    if (await fingerprint(original) !== endpoint.binaryHash) throw new Error("升级前 Core 可执行文件身份校验失败");
    const status = await prior.piHost<{ hosts?: Array<{ pid: number; status: string; dbPath: string }> }>({ action: "status" });
    if (!Array.isArray(status.hosts)) throw new Error("Core 未确认旧 Pi 宿主列表");
    const hosts = status.hosts.filter(host => ["launching", "starting", "bootstrapping", "running"].includes(host.status));
    if (hosts.some(host => !Number.isSafeInteger(host.pid) || host.pid < 0 || host.pid === process.pid ||
        typeof host.dbPath !== "string" || !samePath(host.dbPath, endpoint.dbPath))) throw new Error("升级前 Pi 宿主归属未确认");
    const stopped = await prior.piHost<{ stopped?: number }>({ action: "stop", reason: "package_upgrade" });
    if (typeof stopped.stopped !== "number" || !Number.isSafeInteger(stopped.stopped) || stopped.stopped < 0) {
      throw new Error("Core 未确认旧 Pi 宿主已停止");
    }
    const stillRunning = ({ pid }: { pid: number }) => {
      if (!pid) return false;
      try { process.kill(pid, 0); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    };
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    while (hosts.some(stillRunning)) {
      if (Date.now() >= deadline) throw new Error("旧 Pi 宿主在升级前未退出");
      await pause(40);
    }
    try {
      const reply = await prior.assistantLifecycle("stop", { reason: "package_upgrade" });
      if (reply.status !== "ok" || reply.state.mode !== "stopped_explicitly") throw new Error("Core 未确认升级停机");
    } catch (error) {
      if (!(error instanceof RuntimeAuditUnknownOperationError)) throw error;
      stopUnconfirmed = error;
    }
  } finally {
    await prior.close();
  }
  await waitForCoreDatabaseOwnership(executable, directory, Date.now() + CONNECT_TIMEOUT_MS);
  if (stopUnconfirmed) {
    const lifecycle = await readCoreLifecycleFile(directory);
    if (lifecycle.mode !== "stopped_explicitly" || lifecycle.reason !== "package_upgrade") throw stopUnconfirmed;
  }
}

/** The guarded Rust initializer clears the pre-SQLite stores once and preserves the
 * current database when the packaged release changes. It alone writes the release stamp. */
export async function preparePackagedCoreDatabase(executable: string, dataDirectory: string, expectedVersion: number,
  releaseVersion: string): Promise<void> {
  if (!RELEASE_VERSION.test(releaseVersion)) throw new Error("MyBuddy 应用版本无效，无法确认升级");
  if (!(await stat(executable)).isFile()) throw new Error("Rust 核心程序缺失，无法检查发行版本数据库");
  await access(executable, constants.X_OK);
  const requestedDirectory = resolve(dataDirectory);
  if (basename(requestedDirectory) !== ".mybuddy") throw new Error("升级数据库要求使用 MyBuddy 数据目录");
  await mkdir(requestedDirectory, { recursive: true });
  let ancestor = requestedDirectory;
  for (;;) {
    if (!(await lstat(ancestor)).isDirectory()) throw new Error("升级数据库要求使用普通 MyBuddy 数据目录");
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const directory = await realpath(requestedDirectory);
  const database = join(directory, "app.db");
  if (await isCurrentDatabaseRelease(directory, database, releaseVersion)) return;
  const previous = await readEndpoint(directory, database);
  if (previous) {
    if (await isCurrentDatabaseRelease(directory, database, releaseVersion)) return;
    await optionalRegularFile(previous.dbPath);
    await stopPriorCoreForUpgrade(previous, executable, directory);
  }
  await initializeCoreDatabase(executable, requestedDirectory, join(requestedDirectory, "app.db"), expectedVersion, releaseVersion);
}
