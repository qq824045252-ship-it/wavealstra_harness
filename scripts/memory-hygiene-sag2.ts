import { homedir } from "node:os";
import { join } from "node:path";
import { DOTS_TASK_ID } from "../src/shared/dots";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { SagChunkStore, DOTS_SAG_SCOPE } from "../src/main/memory/sag";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const dbFlagIdx = args.indexOf("--db");
const dbPath = dbFlagIdx >= 0 && args[dbFlagIdx + 1]
  ? args[dbFlagIdx + 1]!
  : join(homedir(), ".mybuddy", "app.db");

const STALE_AUTO_DAYS = 14;
const cutoffMs = Date.now() - STALE_AUTO_DAYS * 86_400_000;

const db = new AppDatabase(dbPath);
try {
  const conn = db.connection;

  const ordinaryPending = conn.prepare(
    `SELECT COUNT(1) AS n FROM memory_turns
     WHERE task_id <> ? AND extraction_state IN ('pending', 'failed')`,
  ).get(DOTS_TASK_ID) as { n: number };

  const staleAutoRecords = conn.prepare(
    `SELECT COUNT(1) AS n FROM memory_records m
     WHERE m.status = 'active'
       AND m.explicit = 0
       AND m.kind IN ('progress', 'open_question', 'risk')
       AND m.updated_at < ?
       AND NOT EXISTS (
         SELECT 1 FROM memory_scopes s
         WHERE s.memory_id = m.id AND (s.scope_type = 'global' OR (s.scope_type = 'task' AND s.scope_id = ?))
       )`,
  ).get(cutoffMs, DOTS_TASK_ID) as { n: number };

  const dotsTurns = conn.prepare(
    "SELECT COUNT(1) AS n FROM memory_turns WHERE task_id = ?",
  ).get(DOTS_TASK_ID) as { n: number };

  console.log(`[memory-hygiene-sag2] mode=${apply ? "APPLY" : "DRY-RUN"} db=${dbPath}`);
  console.log(`  - non-Dots pending/failed memory_turns to mark skipped: ${ordinaryPending.n}`);
  console.log(`  - stale (> ${STALE_AUTO_DAYS}d) auto-extracted progress/open_question/risk to archive: ${staleAutoRecords.n}`);
  console.log(`  - Dots historical turns eligible for zero-LLM SAG2 backfill: ${dotsTurns.n}`);

  if (!apply) {
    console.log("Dry-run only. Re-run with --apply to commit changes.");
    process.exit(0);
  }

  const now = Date.now();
  const result = conn.transaction(() => {
    const skipped = conn.prepare(
      `UPDATE memory_turns
       SET extraction_state = 'skipped', extracted_at = COALESCE(extracted_at, ?)
       WHERE task_id <> ? AND extraction_state IN ('pending', 'failed')`,
    ).run(now, DOTS_TASK_ID).changes;

    const archived = conn.prepare(
      `UPDATE memory_records
       SET status = 'archived', updated_at = ?
       WHERE status = 'active'
         AND explicit = 0
         AND kind IN ('progress', 'open_question', 'risk')
         AND updated_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM memory_scopes s
           WHERE s.memory_id = memory_records.id AND (s.scope_type = 'global' OR (s.scope_type = 'task' AND s.scope_id = ?))
         )`,
    ).run(now, cutoffMs, DOTS_TASK_ID).changes;

    return { skipped, archived };
  })();

  const store = new SagChunkStore(db);
  const backfilled = store.backfillFromMemoryTurns(DOTS_TASK_ID, DOTS_SAG_SCOPE, "dots_turn", 5000);
  console.log(
    `[memory-hygiene-sag2] DONE: skipped_turns=${result.skipped}, archived_records=${result.archived}, sag_backfilled=${backfilled.upserted}/${backfilled.scanned}`,
  );
} finally {
  db.close();
}
