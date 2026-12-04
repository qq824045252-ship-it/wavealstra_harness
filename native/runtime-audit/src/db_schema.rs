//! Rust-owned SQLite application database initialization, schema verification, one-time
//! legacy cutover, seed materialization, and startup maintenance (`Step 4`, `DB-01`, `DB-05`, `DB-06`).

use crate::core_lease;
use crate::database::{
    SCHEMA_VERSION, SqliteEngine, SqlitePoolConfig, patch_json_fields, table_exists,
};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::json;
use std::{
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

#[path = "database_release.rs"]
mod database_release;

pub const DEFAULT_DOTS_RULE_CONFIG: &str = r#"{"title":"默认调度策略","include":[],"exclude":[],"instruction":"按本轮请求和已知任务状态选择直答或委派。","evidenceFile":"","enabled":true,"projectId":null,"sourceMemoryId":null,"policy":{"version":1,"routeMode":"auto","foregroundReadLimits":{"characters":24000,"sources":4,"calls":6},"trackingPolicy":{"milestones":true,"heartbeatMs":null,"silenceMs":120000}}}"#;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitDatabaseReport {
    pub schema_version: u32,
    pub rebuilt: bool,
    pub deleted_files: Vec<String>,
    pub materialized: bool,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// Opens the canonical SQLite database (`app.db`) under Core's OS guards (`core.lock` +
/// `core-worker.lock`), removes legacy DuckDB and per-store databases once, and materializes the
/// canonical schema plus startup seeds/repairs without resetting data this build can read.
pub fn initialize_database(
    data_dir: &Path,
    db_path: &Path,
    _expected_version: u32,
    release_version: Option<&str>,
) -> crate::Result<InitDatabaseReport> {
    let release = release_version
        .map(|version| database_release::DatabaseRelease::verify(data_dir, db_path, version))
        .transpose()?;
    let guard_directory = release.as_ref().map_or(data_dir, |release| release.root.as_path());
    let _guards = core_lease::initialization_guards(guard_directory)
        .map_err(|e| format!("Core database ownership guard unavailable: {e}"))?;
    let Some(release) = release else {
        return open_and_materialize(db_path).map(|(report, _)| report);
    };
    // The stamp is written only after successful initialization. A stamp that
    // records the cutover also proves the legacy-store cleanup already ran; a
    // stamp without that record predates it, so the cleanup runs exactly once.
    let stamp = release.read_stamp()?;
    let changed = !release.matches(stamp.as_ref());
    let recorded = stamp.as_ref().is_some_and(|stamp| stamp.sqlite_cutover_recorded);
    let deleted = if recorded {
        release.verify_current_database(true)?;
        Vec::new()
    } else {
        release.remove_legacy_databases()?
    };
    let canonical = release.root.join("app.db");
    let (mut report, generation) = open_and_materialize(&canonical)?;
    if changed || stamp.as_ref().is_some_and(|stamp| stamp.database_generation != generation) {
        release.publish(generation)?;
    }
    report.materialized |= changed;
    report.deleted_files = deleted;
    Ok(report)
}

fn open_and_materialize(db_path: &Path) -> crate::Result<(InitDatabaseReport, String)> {
    if let Some(parent) = db_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    let (engine, open_report) =
        SqliteEngine::open_or_initialize(db_path, SqlitePoolConfig::default())?;
    let mut writer = engine.checkout_writer(std::time::Duration::from_secs(10))?;
    materialize_seeds_and_repairs(writer.conn_mut())?;
    drop(writer);
    drop(engine);
    Ok((InitDatabaseReport {
        schema_version: SCHEMA_VERSION as u32,
        rebuilt: open_report.rebuilt,
        deleted_files: open_report.deleted_files,
        materialized: open_report.rebuilt,
    }, open_report.database_generation))
}

pub fn materialize_seeds_and_repairs(conn: &mut Connection) -> crate::Result<()> {
    ensure_additive_schema(conn)?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO soul (id, name, alias, persona) VALUES (1, 'MyBuddy', '老板', '你是本地桌面助理，简洁、可靠、会动手。') ON CONFLICT (id) DO NOTHING",
        [],
    )?;
    let core_gen = crate::business_protocol::current_core_generation();
    tx.execute(
        "INSERT INTO core_event_meta (id, core_generation, min_available_seq, retention_limit) VALUES (1, ?1, 1, 4096)
         ON CONFLICT (id) DO UPDATE SET core_generation = excluded.core_generation",
        [&core_gen],
    )?;
    tx.commit()?;
    run_startup_repairs(conn)?;
    Ok(())
}

/// 老库不会重跑 `APP_SCHEMA_SQL`（版本匹配就跳过），所以新增的表和列要在这里补。
/// 全部幂等：表用 `IF NOT EXISTS`，列先查 `PRAGMA table_info` 再加。
fn ensure_additive_schema(conn: &Connection) -> crate::Result<()> {
    if !table_exists(conn, "tasks")? {
        return Ok(());
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS dots_todos (
           id TEXT PRIMARY KEY,
           title TEXT NOT NULL,
           body TEXT,
           source_kind TEXT NOT NULL CHECK (source_kind IN ('reminder','digest','task','manual')),
           source_id TEXT,
           merge_key TEXT,
           source_ref TEXT,
           status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox','doing','done','archived')),
           priority TEXT,
           due_at INTEGER,
           snoozed_until INTEGER,
           read_at INTEGER,
           claimed_at INTEGER,
           last_reminded_at INTEGER,
           follow_up_count INTEGER NOT NULL DEFAULT 0,
           merged_count INTEGER NOT NULL DEFAULT 1,
           task_id TEXT,
           project_todo_id TEXT,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL,
           done_at INTEGER
         );
         CREATE UNIQUE INDEX IF NOT EXISTS dots_todos_source
           ON dots_todos(source_id) WHERE source_id IS NOT NULL;
         CREATE UNIQUE INDEX IF NOT EXISTS dots_todos_active_merge
           ON dots_todos(merge_key) WHERE merge_key IS NOT NULL AND status IN ('inbox','doing');
         CREATE INDEX IF NOT EXISTS dots_todos_board
           ON dots_todos(status, created_at DESC);",
    )?;
    add_column_if_missing(conn, "dots_proactive_delivery", "todo_json", "TEXT")?;
    replace_table_if_missing_column(
        conn,
        "work_closure_review_corrections",
        "operation_id",
        "CREATE TABLE work_closure_review_corrections (
           operation_id TEXT PRIMARY KEY,
           work_id TEXT NOT NULL,
           binding_id TEXT NOT NULL,
           original_close_operation_id TEXT NOT NULL,
           original_conclusion TEXT NOT NULL,
           original_summary TEXT,
           original_closed_at INTEGER NOT NULL,
           evidence_json TEXT NOT NULL,
           decision_json TEXT NOT NULL,
           created_at INTEGER NOT NULL
         )",
    )?;
    replace_table_if_missing_column(
        conn,
        "work_report_contexts",
        "work_id",
        "CREATE TABLE work_report_contexts (
           binding_id TEXT PRIMARY KEY,
           work_id TEXT NOT NULL,
           task_id TEXT NOT NULL,
           intent_revision INTEGER NOT NULL,
           owner_epoch INTEGER NOT NULL,
           input_snapshot_id TEXT NOT NULL,
           context_json TEXT NOT NULL
         )",
    )?;
    Ok(())
}

fn replace_table_if_missing_column(
    conn: &Connection,
    table: &str,
    required_column: &str,
    create_sql: &str,
) -> crate::Result<()> {
    if !table_exists(conn, table)? {
        return Ok(());
    }
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let columns = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if !columns.iter().any(|name| name == required_column) {
        // Older generated app_schema.sql had incompatible 4-col / 3-col stubs that could never accept inserts.
        conn.execute_batch(&format!("DROP TABLE {table}; {create_sql};"))?;
    }
    Ok(())
}

fn add_column_if_missing(conn: &Connection, table: &str, column: &str, kind: &str) -> crate::Result<()> {
    if !table_exists(conn, table)? {
        return Ok(());
    }
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let columns = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if !columns.iter().any(|name| name == column) {
        conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {column} {kind}"), [])?;
    }
    Ok(())
}

pub fn run_startup_repairs(conn: &mut Connection) -> crate::Result<()> {
    if !table_exists(conn, "tasks")? {
        return Ok(());
    }
    let now = now_ms();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute(
        "UPDATE memory_turns SET extraction_state = 'failed' WHERE extraction_state = 'processing'",
        [],
    )?;
    {
        let mut stmt = tx.prepare(
            "SELECT id, state_json FROM memory_organization_runs
             WHERE json_valid(state_json) AND (state_json ->> '$.run.status') = 'scanning'",
        )?;
        let mut rows = stmt.query([])?;
        let mut updates = Vec::new();
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let raw: String = r.get(1)?;
            updates.push((id, patch_json_fields(&raw, &[("$.run.status", json!("paused"))])));
        }
        drop(rows);
        drop(stmt);
        for (id, state_json) in updates {
            tx.execute(
                "UPDATE memory_organization_runs SET state_json = ?1, updated_at = ?2 WHERE id = ?3",
                rusqlite::params![state_json, now, id],
            )?;
        }
    }
    tx.execute(
        "UPDATE conversation_interactions SET status = 'expired', version = version + 1, resolved_at = ?1 WHERE status = 'pending'",
        [now],
    )?;
    tx.execute(
        "INSERT INTO answer_rules(id, revision, enabled, config) VALUES ('dots-default-policy', 1, 1, ?1) ON CONFLICT (id) DO NOTHING",
        [DEFAULT_DOTS_RULE_CONFIG],
    )?;
    tx.execute(
        "INSERT INTO answer_rule_versions(rule_id, revision, \"at\", source, title, config)
         SELECT id, revision, ?1, 'baseline', COALESCE((config ->> '$.title'), ''), config
         FROM answer_rules r WHERE NOT EXISTS (SELECT 1 FROM answer_rule_versions v WHERE v.rule_id = r.id)
         ON CONFLICT (rule_id, revision) DO NOTHING",
        [now],
    )?;
    tx.execute(
        "UPDATE execution_failures SET dismissed_at = COALESCE(dismissed_at, ?1)
         WHERE cause_code IN ('shell-exit-nonzero', 'code-execution-exit-nonzero') AND resolved_at IS NULL AND dismissed_at IS NULL",
        [now],
    )?;
    {
        let mut stmt = tx.prepare(
            "SELECT request_id, record_json FROM task_request_diagnostics
             WHERE (record_json ->> '$.status') = 'running'",
        )?;
        let mut rows = stmt.query([])?;
        let mut patches = Vec::new();
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let raw: String = r.get(1)?;
            patches.push((id, patch_json_fields(&raw, &[("$.status", json!("interrupted"))])));
        }
        drop(rows);
        drop(stmt);
        for (id, raw) in patches {
            tx.execute(
                "UPDATE task_request_diagnostics SET record_json = ?1 WHERE request_id = ?2",
                rusqlite::params![raw, id],
            )?;
        }
    }
    for table in ["task_tool_diagnostics", "scope_tool_diagnostics"] {
        let sql = format!(
            "SELECT id, record_json FROM {table} WHERE (record_json ->> '$.status') = 'running'"
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut rows = stmt.query([])?;
        let mut patches = Vec::new();
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let raw: String = r.get(1)?;
            patches.push((
                id,
                patch_json_fields(
                    &raw,
                    &[
                        ("$.status", json!("interrupted")),
                        ("$.complete", json!(false)),
                        ("$.segmentStartedAt", serde_json::Value::Null),
                    ],
                ),
            ));
        }
        drop(rows);
        drop(stmt);
        let upd_sql = format!("UPDATE {table} SET record_json = ?1 WHERE id = ?2");
        for (id, raw) in patches {
            tx.execute(&upd_sql, rusqlite::params![raw, id])?;
        }
    }
    tx.execute(
        "UPDATE external_agent_runs
            SET status='failed',
                completed_at=COALESCE(completed_at, ?1),
                error=COALESCE(error, 'MyBuddy 已重启，上一轮外部子任务已中断。'),
                recovery_state=CASE
                  WHEN session_id IS NOT NULL AND resume_supported=1 THEN 'resume-available'
                  ELSE 'new-run-required'
                END,
                cancel_supported=0,
                recovery_message=CASE
                  WHEN session_id IS NOT NULL AND resume_supported=1 THEN '应用重启后原进程已不存在；可基于原 session 续聊，续聊前请先核对工作目录与已有产物。'
                  ELSE '应用重启后原进程已不存在，且没有可恢复 session；请核对已有输出/产物后新建执行。'
                END
          WHERE status IN ('starting','working','blocked')",
        [now],
    )?;
    tx.execute(
        "UPDATE external_agent_runs SET cancellation_evidence='unconfirmed' WHERE cancellation_evidence='requested'",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::APP_FORMAT_VERSION;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    struct Sandbox(PathBuf);
    impl Sandbox {
        fn new(label: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "mybuddy-db-schema-{label}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
    }
    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn initializes_fresh_database_with_expected_schema_and_is_idempotent() {
        let s = Sandbox::new("fresh");
        let data_dir = s.0.join("data");
        let db_path = data_dir.join("app.duckdb");
        let first = initialize_database(&data_dir, &db_path, SCHEMA_VERSION as u32, None).unwrap();
        assert!(!first.rebuilt);

        let (eng, _) = SqliteEngine::open_or_initialize(&db_path, SqlitePoolConfig::default()).unwrap();
        let r = eng.checkout_reader(std::time::Duration::from_secs(2)).unwrap();
        let soul_name: String = r
            .conn()
            .query_row("SELECT name FROM soul WHERE id = 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(soul_name, "MyBuddy");
        let fmt: String = r
            .conn()
            .query_row("SELECT format FROM database_meta WHERE id = 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(fmt, APP_FORMAT_VERSION);
        drop(r);
        drop(eng);

        let second = initialize_database(&data_dir, &db_path, SCHEMA_VERSION as u32, None).unwrap();
        assert!(!second.rebuilt);
    }

    #[test]
    fn rejects_incompatible_duckdb_and_preserves_unreadable_bytes() {
        let s = Sandbox::new("discard");
        let data_dir = s.0.join("data");
        let db_path = data_dir.join("old.duckdb");
        fs::create_dir_all(&data_dir).unwrap();
        {
            let old = Connection::open(&db_path).unwrap();
            old.execute_batch(
                "CREATE TABLE database_meta (id BIGINT PRIMARY KEY, format VARCHAR, schema_version BIGINT, database_generation VARCHAR, initialized BOOLEAN, created_at_ms BIGINT, updated_at_ms BIGINT);
                 INSERT INTO database_meta VALUES (1, 'legacy-v0', 0, 'old-gen', TRUE, 1, 1);",
            ).unwrap();
        }
        let original = fs::read(&db_path).unwrap();
        let err = initialize_database(&data_dir, &db_path, SCHEMA_VERSION as u32, None).unwrap_err();
        assert!(err.to_string().contains("legacy-v0"));
        assert_eq!(fs::read(&db_path).unwrap(), original);

        // Corrupt bytes must fail without deleting or pretending to be an old schema.
        let bad_path = data_dir.join("corrupt.duckdb");
        fs::write(&bad_path, b"not-a-duckdb-file").unwrap();
        assert!(initialize_database(&data_dir, &bad_path, SCHEMA_VERSION as u32, None).is_err());
        assert_eq!(fs::read(&bad_path).unwrap(), b"not-a-duckdb-file");
    }

    fn obsolete_sqlite(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = [0; 512];
        file[..16].copy_from_slice(b"SQLite format 3\0");
        file[16..18].copy_from_slice(&512u16.to_be_bytes());
        file[18..20].copy_from_slice(&[1, 1]);
        file[21..24].copy_from_slice(&[64, 32, 32]);
        fs::write(path, file).unwrap();
    }

    fn duckdb_magic(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let mut file = [0u8; 64];
        file[8..12].copy_from_slice(b"DUCK");
        fs::write(path, file).unwrap();
    }

    #[test]
    fn first_release_removes_legacy_duckdb_and_old_stores_once_and_keeps_current_data() {
        let s = Sandbox::new("release-upgrade");
        let data = s.0.join(".mybuddy");
        fs::create_dir(&data).unwrap();
        let db = data.join("app.db");
        let (_, generation) = open_and_materialize(&db).unwrap();
        Connection::open(&db).unwrap().execute(
            "INSERT INTO tasks (id, title, updated_at) VALUES ('retained', 'Keep', 1)", [],
        ).unwrap();
        let legacy_duckdb = data.join("app.duckdb");
        duckdb_magic(&legacy_duckdb);
        let legacy_wal = data.join("app.duckdb.wal");
        duckdb_magic(&legacy_wal);
        let hookd = data.join("native-hooks.sqlite");
        obsolete_sqlite(&hookd);
        let improvement = data.join("native-improvement.sqlite");
        obsolete_sqlite(&improvement);
        let lock = data.join(".mybuddy-writer-lock.sqlite");
        obsolete_sqlite(&lock);
        let durable = data.join("durable").join("a".repeat(64)).join("durable.sqlite");
        obsolete_sqlite(&durable);
        let gateway = data.join("gateway/spaces/qq-default").join("b".repeat(64)).join("durable.sqlite");
        obsolete_sqlite(&gateway);
        let retained = data.join("outside-cleanup.sqlite");
        obsolete_sqlite(&retained);

        let init = |version: &str| initialize_database(&data, &db, SCHEMA_VERSION as u32, Some(version)).unwrap();
        let first = init("0.1.1");
        assert_eq!(first.deleted_files.len(), 7);
        for path in [&legacy_duckdb, &legacy_wal, &hookd, &improvement, &lock, &durable, &gateway] {
            assert!(!path.exists(), "{} should be removed", path.display());
        }
        assert!(retained.exists());
        assert!(data.join("database-release.json").is_file());

        let read_stamp = || -> database_release::Stamp {
            serde_json::from_slice(&fs::read(data.join("database-release.json")).unwrap()).unwrap()
        };
        assert_eq!(read_stamp().release_version, "0.1.1");
        assert_eq!(read_stamp().database_generation, generation);
        for version in ["0.1.1", "0.1.2", "0.1.3"] {
            let report = init(version);
            assert!(report.deleted_files.is_empty());
            assert_eq!(read_stamp().release_version, version);
            assert_eq!(read_stamp().database_generation, generation);
            let conn = Connection::open(&db).unwrap();
            let count: i64 = conn.query_row("SELECT count(*) FROM tasks WHERE id='retained'", [], |r| r.get(0)).unwrap();
            assert_eq!(count, 1);
        }
    }

    #[test]
    fn an_orphan_legacy_sidecar_is_rejected_before_anything_is_removed() {
        let s = Sandbox::new("release-orphan");
        let data = s.0.join(".mybuddy");
        fs::create_dir(&data).unwrap();
        let db = data.join("app.db");
        fs::write(&db, "keep me").unwrap();
        let orphan = data.join("app.duckdb.wal");
        fs::write(&orphan, "not a duckdb wal").unwrap();
        let err = initialize_database(&data, &db, SCHEMA_VERSION as u32, Some("0.1.1")).unwrap_err().to_string();
        assert!(err.contains("Unrecognized database reset file"), "{err}");
        assert!(orphan.is_file());
        assert_eq!(fs::read_to_string(&db).unwrap(), "keep me");
        assert!(!data.join("database-release.json").exists());
    }

    #[test]
    fn an_unstamped_current_database_is_kept_and_legacy_cleanup_runs_once() {
        let s = Sandbox::new("release-unstamped");
        let data = s.0.join(".mybuddy");
        fs::create_dir(&data).unwrap();
        let db = data.join("app.db");
        let (_, generation) = open_and_materialize(&db).unwrap();
        Connection::open(&db).unwrap().execute(
            "INSERT INTO tasks (id, title, updated_at) VALUES ('unstamped', 'Keep', 1)", [],
        ).unwrap();
        let legacy = data.join("app.duckdb");
        duckdb_magic(&legacy);

        let report = initialize_database(&data, &db, SCHEMA_VERSION as u32, Some("0.1.1")).unwrap();
        assert_eq!(report.deleted_files.len(), 1);
        assert!(!legacy.exists());
        let saved: database_release::Stamp = serde_json::from_slice(
            &fs::read(data.join("database-release.json")).unwrap(),
        ).unwrap();
        assert_eq!(saved.database_generation, generation);
        let conn = Connection::open(&db).unwrap();
        let title: String = conn.query_row("SELECT title FROM tasks WHERE id='unstamped'", [], |r| r.get(0)).unwrap();
        assert_eq!(title, "Keep");
    }

    #[cfg(unix)]
    #[test]
    fn release_upgrade_refuses_linked_store_before_removing_other_databases() {
        use std::os::unix::fs::symlink;
        let s = Sandbox::new("release-link");
        let data = s.0.join(".mybuddy");
        let outside = s.0.join("outside");
        let db_path = data.join("app.duckdb");
        fs::create_dir_all(data.join("durable")).unwrap();
        obsolete_sqlite(&outside.join("durable.sqlite"));
        obsolete_sqlite(&data.join("app.db"));
        symlink(&outside, data.join("durable").join("a".repeat(64))).unwrap();
        assert!(initialize_database(&data, &db_path, SCHEMA_VERSION as u32, Some("0.1.1")).is_err());
        assert!(data.join("app.db").is_file());
        assert!(outside.join("durable.sqlite").is_file());
        assert!(!db_path.exists());
    }

    #[test]
    fn additive_schema_repairs_work_tables_and_learned_skill_read_uses_evidence_key() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(crate::database::APP_SCHEMA_SQL).unwrap();
        // Simulate an older app.db created before the work_closure_review_corrections &
        // work_report_contexts column fix.
        conn.execute_batch(
            "DROP TABLE work_closure_review_corrections;
             CREATE TABLE work_closure_review_corrections (
               binding_id TEXT PRIMARY KEY, action TEXT NOT NULL, detail_json TEXT NOT NULL, created_at INTEGER NOT NULL
             );
             DROP TABLE work_report_contexts;
             CREATE TABLE work_report_contexts (
               binding_id TEXT PRIMARY KEY, context_json TEXT NOT NULL, updated_at INTEGER NOT NULL
             );",
        )
        .unwrap();
        ensure_additive_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO work_closure_review_corrections VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            rusqlite::params!["op-1", "w-1", "b-1", "close-1", "failed", "sum", 1, "{}", "{}", 2],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO work_report_contexts (binding_id,work_id,task_id,intent_revision,owner_epoch,input_snapshot_id,context_json)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            rusqlite::params!["b-1", "w-1", "t-1", 1, 1, "snap-1", "{}"],
        )
        .unwrap();

        // Verify batch1_writes GoalActivityRecordAuthoredSkillRead uses real column `evidence_key`.
        conn.execute(
            "INSERT INTO conversation_goal_learned_skills VALUES (?1,?2,?3,?4,?5)",
            rusqlite::params![
                "t-1",
                "c-1",
                1,
                "k-1",
                r#"{"pathKey":"p-1","installedFingerprint":"fp-1","createdAt":10}"#
            ],
        )
        .unwrap();
        crate::batch1_writes::run(
            &mut conn,
            crate::batch1_writes::Request::GoalActivityRecordAuthoredSkillRead {
                path_key: "p-1".into(),
                fingerprint: "fp-1".into(),
                at: 20,
            },
        )
        .unwrap();
        let updated: String = conn
            .query_row(
                "SELECT evidence_json FROM conversation_goal_learned_skills WHERE evidence_key='k-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(parsed["laterInvokedAt"], serde_json::json!(20));
    }
}
