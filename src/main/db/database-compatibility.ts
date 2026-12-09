import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { CURRENT_DATABASE_SCHEMA_VERSION } from "../../shared/database-version";

export type DatabaseCompatibility =
  | { status: "missing" }
  | { status: "ready"; version: number }
  | { status: "incompatible"; version: number; current: number }
  | { status: "unreadable"; error: string };

/**
 * Read-only probe used before `new AppDatabase()`, so an incompatible file is
 * surfaced to the user instead of being reset behind their back. AppDatabase
 * still owns the backup + rebuild; this only decides whether to ask first.
 */
export function inspectDatabaseCompatibility(dbPath: string): DatabaseCompatibility {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return { status: "missing" };
  let probe: Database.Database | undefined;
  try {
    probe = new Database(dbPath, { readonly: true, fileMustExist: true });
    const version = Number(probe.pragma("user_version", { simple: true }));
    if (!Number.isInteger(version)) {
      return { status: "unreadable", error: `user_version 不是整数：${String(version)}` };
    }
    return version === CURRENT_DATABASE_SCHEMA_VERSION
      ? { status: "ready", version }
      : { status: "incompatible", version, current: CURRENT_DATABASE_SCHEMA_VERSION };
  } catch (error) {
    return { status: "unreadable", error: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      probe?.close();
    } catch {
      /* probe close is best-effort */
    }
  }
}
