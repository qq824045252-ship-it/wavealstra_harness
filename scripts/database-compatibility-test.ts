import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { inspectDatabaseCompatibility } from "../src/main/db/database-compatibility";
import { CURRENT_DATABASE_SCHEMA_VERSION } from "../src/shared/database-version";

const root = mkdtempSync(join(tmpdir(), "mybuddy-db-compat-"));
try {
  const missing = join(root, "missing.db");
  assert.deepEqual(inspectDatabaseCompatibility(missing), { status: "missing" });

  const current = join(root, "current.db");
  const currentDb = new Database(current);
  currentDb.pragma(`user_version = ${CURRENT_DATABASE_SCHEMA_VERSION}`);
  currentDb.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY)");
  currentDb.close();
  const ready = inspectDatabaseCompatibility(current);
  assert.equal(ready.status, "ready");
  if (ready.status !== "ready") throw new Error("expected ready");
  assert.equal(ready.version, CURRENT_DATABASE_SCHEMA_VERSION);

  const old = join(root, "old.db");
  const oldDb = new Database(old);
  oldDb.pragma("user_version = 1");
  oldDb.exec("CREATE TABLE legacy (id INTEGER PRIMARY KEY)");
  oldDb.close();
  const incompatible = inspectDatabaseCompatibility(old);
  assert.equal(incompatible.status, "incompatible");
  if (incompatible.status !== "incompatible") throw new Error("expected incompatible");
  assert.equal(incompatible.version, 1);
  assert.equal(incompatible.current, CURRENT_DATABASE_SCHEMA_VERSION);

  const garbage = join(root, "garbage.db");
  writeFileSync(garbage, "this is not a sqlite database");
  assert.equal(inspectDatabaseCompatibility(garbage).status, "unreadable");

  console.log("database-compatibility-test: PASS");
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
