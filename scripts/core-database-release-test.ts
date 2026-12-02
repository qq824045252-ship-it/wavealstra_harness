import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppDatabase, CURRENT_DATABASE_SCHEMA_VERSION } from "../src/main/db/AppDatabase";
import { initializeCoreDatabase, shutdownCoreWorker } from "../src/main/platform/core-client";
import { preparePackagedCoreDatabase } from "../src/main/platform/core-package-upgrade";
import { locateRuntimeAudit } from "../src/main/platform/runtime-audit";

const executable = process.env.RUNTIME_AUDIT_BINARY ?? locateRuntimeAudit(process.cwd());
assert(executable, "The production Core worker is required");
const temp = await mkdtemp(join(tmpdir(), "mybuddy-database-release-"));
const dataDirectory = join(temp, ".mybuddy");
// The canonical database is app.db; everything the DuckDB era left behind is legacy.
const databasePath = join(dataDirectory, "app.db");
const legacyDatabasePath = join(dataDirectory, "app.duckdb");
const stampPath = join(dataDirectory, "database-release.json");
const userFile = join(dataDirectory, "task-workspaces", "kept", "source.txt");
const oldDurableDatabase = join(dataDirectory, "durable", "a".repeat(64), "durable.sqlite");
const firstRelease = "0.1.200";
const nextRelease = "0.1.201";
const thirdRelease = "0.1.202";
let appDb: AppDatabase | undefined;

function createOldSqlite(filename: string): void {
  const sqlite = new DatabaseSync(filename);
  try {
    sqlite.exec("CREATE TABLE old_data AS SELECT 'must not be copied' AS value");
  } finally {
    sqlite.close();
  }
}

/** DuckDB wrote its magic at offset 8, which is how the cutover recognises a legacy file. */
async function createLegacyDuckDb(filename: string): Promise<void> {
  const bytes = Buffer.alloc(4096);
  bytes.write("DUCK", 8);
  await writeFile(filename, bytes);
}

async function openDatabase(): Promise<AppDatabase> {
  return AppDatabase.open(databasePath, {
    readonly: true,
    runtimeAuditExecutable: executable,
    runtimeAuditSupervised: true,
  });
}

async function closeDatabase(): Promise<void> {
  await appDb?.runtimeAuditReader?.close();
  appDb?.close();
  appDb = undefined;
}

async function readStamp(): Promise<{ releaseVersion: string; databaseGeneration: string }> {
  return JSON.parse(await readFile(stampPath, "utf8"));
}

try {
  await mkdir(dirname(userFile), { recursive: true });
  await mkdir(dirname(oldDurableDatabase), { recursive: true });
  await writeFile(userFile, "keep project files");
  const legacyHooks = join(dataDirectory, "native-hooks.sqlite");
  await createLegacyDuckDb(legacyDatabasePath);
  await createLegacyDuckDb(`${legacyDatabasePath}.wal`);
  createOldSqlite(legacyHooks);
  createOldSqlite(oldDurableDatabase);
  await writeFile(`${oldDurableDatabase}-shm`, "old shared memory companion");
  await preparePackagedCoreDatabase(executable, dataDirectory, CURRENT_DATABASE_SCHEMA_VERSION, firstRelease);
  const firstStamp = await readStamp();
  assert.equal(firstStamp.releaseVersion, firstRelease);
  assert(firstStamp.databaseGeneration);
  for (const removed of [
    legacyDatabasePath,
    `${legacyDatabasePath}.wal`,
    legacyHooks,
    oldDurableDatabase,
    `${oldDurableDatabase}-shm`,
  ]) {
    await assert.rejects(readFile(removed), { code: "ENOENT" });
  }
  assert.equal(await readFile(userFile, "utf8"), "keep project files");

  appDb = await openDatabase();
  assert.equal(appDb.coreIdentity?.databaseGeneration, firstStamp.databaseGeneration);
  await appDb.writeTaskRecord({
    id: "keep-across-upgrades",
    title: "Current release task",
    cwd: dirname(userFile),
    updatedAt: Date.now(),
  });
  await preparePackagedCoreDatabase(executable, dataDirectory, CURRENT_DATABASE_SCHEMA_VERSION, firstRelease);
  assert.deepEqual(await readStamp(), firstStamp);
  assert.equal((await appDb.readTask("keep-across-upgrades"))?.title, "Current release task");
  await closeDatabase();

  // A legacy-named file introduced after the cutover is not swept on upgrades.
  createOldSqlite(oldDurableDatabase);
  const lateLegacyBytes = await readFile(oldDurableDatabase);
  for (const release of [nextRelease, thirdRelease]) {
    await preparePackagedCoreDatabase(executable, dataDirectory, CURRENT_DATABASE_SCHEMA_VERSION, release);
    const stamp = await readStamp();
    assert.equal(stamp.releaseVersion, release);
    assert.equal(stamp.databaseGeneration, firstStamp.databaseGeneration);
    appDb = await openDatabase();
    assert.equal(appDb.coreIdentity?.databaseGeneration, firstStamp.databaseGeneration);
    assert.equal((await appDb.readTask("keep-across-upgrades"))?.title, "Current release task");
    assert.deepEqual(await readFile(oldDurableDatabase), lateLegacyBytes);
    assert.equal(await readFile(userFile, "utf8"), "keep project files");
    await closeDatabase();
  }

  await shutdownCoreWorker(dataDirectory, databasePath);
  // Losing the release stamp brings back the cleanup, which must stay idempotent:
  // it removes recognised legacy files again and never touches the current data.
  await rm(stampPath);
  await createLegacyDuckDb(legacyDatabasePath);
  await preparePackagedCoreDatabase(executable, dataDirectory, CURRENT_DATABASE_SCHEMA_VERSION, thirdRelease);
  const restamped = await readStamp();
  assert.equal(restamped.databaseGeneration, firstStamp.databaseGeneration);
  await assert.rejects(readFile(legacyDatabasePath), { code: "ENOENT" });
  await assert.rejects(readFile(oldDurableDatabase), { code: "ENOENT" });
  appDb = await openDatabase();
  assert.equal((await appDb.readTask("keep-across-upgrades"))?.title, "Current release task");
  await closeDatabase();
  await shutdownCoreWorker(dataDirectory, databasePath);

  // A development tree that never ran the packaged cutover must still
  // preflight every legacy path and run the cleanup exactly once.
  const development = join(temp, "development", ".mybuddy");
  await mkdir(join(development, "durable"), { recursive: true });
  const devDatabase = join(development, "app.db");
  const devLegacy = join(development, "app.duckdb");
  await initializeCoreDatabase(executable, development, devDatabase, CURRENT_DATABASE_SCHEMA_VERSION);
  await createLegacyDuckDb(devLegacy);
  const outside = join(temp, "outside");
  const linkedDirectory = join(development, "durable", "b".repeat(64));
  await mkdir(outside);
  createOldSqlite(join(outside, "durable.sqlite"));
  const outsideData = await readFile(join(outside, "durable.sqlite"));
  await symlink(outside, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(preparePackagedCoreDatabase(executable, development, CURRENT_DATABASE_SCHEMA_VERSION, "0.1.203"));
  await assert.rejects(readFile(join(development, "database-release.json")), { code: "ENOENT" });
  await readFile(devLegacy);
  await rm(linkedDirectory);
  await preparePackagedCoreDatabase(executable, development, CURRENT_DATABASE_SCHEMA_VERSION, thirdRelease);
  await assert.rejects(readFile(devLegacy), { code: "ENOENT" });
  assert.deepEqual(await readFile(join(outside, "durable.sqlite")), outsideData);

  // A stamp from a release that never recorded the cutover is not trusted:
  // the first start after it runs the cleanup once and records it.
  const previous = join(temp, "previous", ".mybuddy");
  const previousDatabase = join(previous, "app.db");
  await mkdir(previous, { recursive: true });
  await initializeCoreDatabase(executable, previous, previousDatabase, CURRENT_DATABASE_SCHEMA_VERSION);
  const previousApp = await AppDatabase.open(previousDatabase, {
    readonly: true,
    runtimeAuditExecutable: executable,
    runtimeAuditSupervised: true,
  });
  const previousGeneration = previousApp.coreIdentity!.databaseGeneration;
  await previousApp.runtimeAuditReader!.close();
  previousApp.close();
  await shutdownCoreWorker(previous, previousDatabase);
  const previousStamp = join(previous, "database-release.json");
  await writeFile(previousStamp, JSON.stringify({ releaseVersion: thirdRelease, databaseGeneration: previousGeneration }));
  const later = join(previous, "app.duckdb");
  await createLegacyDuckDb(later);
  await preparePackagedCoreDatabase(executable, previous, CURRENT_DATABASE_SCHEMA_VERSION, thirdRelease);
  const adopted = JSON.parse(await readFile(previousStamp, "utf8"));
  assert.equal(adopted.sqliteCutoverRecorded, true);
  assert.equal(adopted.databaseGeneration, previousGeneration);
  await assert.rejects(readFile(later), { code: "ENOENT" });
  await preparePackagedCoreDatabase(executable, previous, CURRENT_DATABASE_SCHEMA_VERSION, thirdRelease);
  assert.equal(JSON.parse(await readFile(previousStamp, "utf8")).databaseGeneration, previousGeneration);

  // A canonical database that is not SQLite must be preserved, never rebuilt.
  const damaged = join(temp, "damaged", ".mybuddy");
  await mkdir(damaged, { recursive: true });
  const damagedDatabase = join(damaged, "app.db");
  const damagedBytes = Buffer.alloc(4096);
  damagedBytes.write("DUCK", 8);
  await writeFile(damagedDatabase, damagedBytes);
  const damagedLegacy = join(damaged, "app.duckdb");
  createOldSqlite(damagedLegacy);
  const oldBytes = await readFile(damagedLegacy);
  await assert.rejects(preparePackagedCoreDatabase(executable, damaged, CURRENT_DATABASE_SCHEMA_VERSION, thirdRelease));
  assert.deepEqual(await readFile(damagedDatabase), damagedBytes);
  assert.deepEqual(await readFile(damagedLegacy), oldBytes);
  await assert.rejects(readFile(join(damaged, "database-release.json")), { code: "ENOENT" });
  console.log("PASS damaged canonical database and its unverified legacy neighbor are both preserved");
  console.log("PASS packaged Core clears legacy DuckDB stores and preserves current data across two upgrades and a stamp-less restart");
} finally {
  await closeDatabase().catch(() => undefined);
  await shutdownCoreWorker(dataDirectory, databasePath).catch(() => undefined);
  await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
