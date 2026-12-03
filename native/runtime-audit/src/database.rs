//! Native SQLite engine (rusqlite, bundled), bounded multi-connection pool, lifecycle locking,
//! safe startup/reset policy, and request-scoped interrupt safety (`DB-01`, `DB-05`, `DB-06`, `CC-06`).

use rusqlite::{Connection, InterruptHandle, OpenFlags};
use std::collections::VecDeque;
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

pub const APP_FORMAT_VERSION: &str = "mybuddy-sqlite-v1";
pub const SCHEMA_VERSION: u64 = 8;
// One SQLite file backs both the app tables and the Pi store tables. The two
// bundles stay in separate files so the standalone Pi store keeps its own DDL,
// but every engine open materializes both.
pub const APP_SCHEMA_SQL: &str = concat!(
    include_str!("app_schema.sql"),
    "\n",
    include_str!("pi_schema.sql")
);
pub const PI_SCHEMA_SQL: &str = include_str!("pi_schema.sql");
const GATEWAY_EXECUTION_SCHEMA_SQL: &str = include_str!("gateway_execution_schema.sql");

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationIdentity {
    format: String,
    schema_version: u64,
    database_generation: String,
}

pub fn read_application_identity(db: &Connection) -> rusqlite::Result<ApplicationIdentity> {
    db.query_row(
        "SELECT format, schema_version, database_generation FROM database_meta WHERE id=1 AND initialized",
        [],
        |row| Ok(ApplicationIdentity {
            format: row.get(0)?,
            schema_version: row.get(1)?,
            database_generation: row.get(2)?,
        }),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbError {
    Constraint(String),
    Interrupted(String),
    Permission(String),
    Io(String),
    Corrupt(String),
    Busy(String),
    Unavailable(String),
    SchemaMismatch {
        found_format: Option<String>,
        found_version: Option<u64>,
        expected_format: &'static str,
        expected_version: u64,
    },
    Query(String),
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Constraint(m) => write!(f, "SQLite constraint error: {m}"),
            Self::Interrupted(m) => write!(f, "SQLite query interrupted: {m}"),
            Self::Permission(m) => write!(f, "SQLite permission denied: {m}"),
            Self::Io(m) => write!(f, "SQLite I/O error: {m}"),
            Self::Corrupt(m) => write!(f, "SQLite corrupt or unreadable database: {m}"),
            Self::Busy(m) => write!(f, "SQLite database busy/locked: {m}"),
            Self::Unavailable(m) => write!(f, "SQLite unavailable: {m}"),
            Self::SchemaMismatch {
                found_format,
                found_version,
                expected_format,
                expected_version,
            } => write!(
                f,
                "SQLite format/schema mismatch (found {:?}/{:?}, expected {}/{})",
                found_format, found_version, expected_format, expected_version
            ),
            Self::Query(m) => write!(f, "SQLite error: {m}"),
        }
    }
}

impl std::error::Error for DbError {}

impl From<rusqlite::Error> for DbError {
    fn from(err: rusqlite::Error) -> Self {
        classify_db_error(&err.to_string())
    }
}

impl From<std::io::Error> for DbError {
    fn from(err: std::io::Error) -> Self {
        match err.kind() {
            ErrorKind::PermissionDenied => Self::Permission(err.to_string()),
            ErrorKind::WouldBlock => Self::Busy(err.to_string()),
            _ => Self::Io(err.to_string()),
        }
    }
}

pub fn classify_db_error(msg: &str) -> DbError {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("database is locked")
        || lower.contains("database table is locked")
    {
        DbError::Busy(msg.to_owned())
    } else if lower.contains("constraint failed")
        || lower.contains("unique constraint")
        || lower.contains("foreign key constraint")
        || lower.contains("not null constraint")
        || lower.contains("check constraint")
        || lower.contains("constraint error")
        || lower.contains("duplicate key")
    {
        DbError::Constraint(msg.to_owned())
    } else if lower.contains("interrupt") {
        DbError::Interrupted(msg.to_owned())
    } else if lower.contains("permission denied")
        || lower.contains("access is denied")
        || lower.contains("read-only")
        || lower.contains("readonly")
    {
        DbError::Permission(msg.to_owned())
    } else if lower.contains("file is not a database")
        || lower.contains("database disk image is malformed")
        || lower.contains("database corrupt")
        || lower.contains("wal file")
        || lower.contains("corrupt")
        || lower.contains("checksum")
        || lower.contains("invalid magic")
    {
        DbError::Corrupt(msg.to_owned())
    } else if lower.contains("io error") {
        DbError::Io(msg.to_owned())
    } else {
        DbError::Query(msg.to_owned())
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn next_generation_token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("ddb-gen-{}-{}-{seq}", std::process::id(), now_ms())
}

#[derive(Clone, Debug)]
pub struct SqlitePoolConfig {
    pub write_pool_size: usize,
    pub read_pool_size: usize,
    /// `PRAGMA busy_timeout` in milliseconds: how long a writer waits for the single write lock.
    pub busy_timeout_ms: u32,
    /// `PRAGMA cache_size` in KiB (negative = KiB). SQLite keeps the page cache per connection.
    pub cache_size_kib: i32,
    pub allow_reset_on_mismatch: bool,
    /// A file written by an engine this build does not read (the pre-SQLite store) is a
    /// confirmed format handover, not corruption: the desktop lets the engine rebuild it.
    pub allow_reset_on_foreign_format: bool,
}

impl Default for SqlitePoolConfig {
    fn default() -> Self {
        // SQLite allows one writer at a time; a second in-process writer connection would only
        // spin on SQLITE_BUSY, so the writer pool defaults to a single connection.
        let write_pool_size = std::env::var("MYBUDDY_DB_WRITE_WORKERS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(1)
            .clamp(1, 8);
        let read_pool_size = std::env::var("MYBUDDY_DB_READ_WORKERS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(4)
            .clamp(1, 8);
        let busy_timeout_ms = std::env::var("MYBUDDY_DB_BUSY_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(30_000)
            .clamp(100, 120_000);
        let cache_size_kib = std::env::var("MYBUDDY_DB_CACHE_KIB")
            .ok()
            .and_then(|v| v.parse::<i32>().ok())
            .unwrap_or(-32_000);
        Self {
            write_pool_size,
            read_pool_size,
            busy_timeout_ms,
            cache_size_kib,
            allow_reset_on_mismatch: false,
            allow_reset_on_foreign_format: false,
        }
    }
}

struct PoolInner {
    conns: VecDeque<(Connection, u64)>,
    next_epoch: u64,
    closed: bool,
}

pub struct BoundedConnPool {
    state: Arc<(Mutex<PoolInner>, Condvar)>,
    is_writer: bool,
}

pub struct PooledConnection {
    pool: Arc<(Mutex<PoolInner>, Condvar)>,
    conn: Option<Connection>,
    epoch: u64,
    is_writer: bool,
    interrupt_handle: Arc<InterruptHandle>,
    bound_request: Option<(String, Arc<crate::request_control::Control>)>,
}

impl PooledConnection {
    pub fn conn(&self) -> &Connection {
        self.conn.as_ref().expect("connection present")
    }

    pub fn conn_mut(&mut self) -> &mut Connection {
        self.conn.as_mut().expect("connection present")
    }

    /// Binds an active request so `Control::cancel(request_id)` interrupts this query ONLY while
    /// it runs on this `(request_id, epoch)`. Automatically unbound before returning to pool (`CC-06`).
    pub fn bind_request(&mut self, request_id: impl Into<String>, control: Arc<crate::request_control::Control>) {
        let req_id = request_id.into();
        let handle = Arc::clone(&self.interrupt_handle);
        control.bind_interrupt(&req_id, self.epoch, Arc::new(move || handle.interrupt()));
        self.bound_request = Some((req_id, control));
    }

    pub fn unbind_request(&mut self) {
        if let Some((req_id, control)) = self.bound_request.take() {
            control.unbind_interrupt(&req_id, self.epoch);
        }
    }
}

impl Drop for PooledConnection {
    fn drop(&mut self) {
        self.unbind_request();
        if let Some(conn) = self.conn.take() {
            if self.is_writer {
                let _ = conn.execute_batch("ROLLBACK");
            }
            let (lock, cv) = &*self.pool;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            inner.conns.push_back((conn, self.epoch));
            cv.notify_one();
        }
    }
}

impl BoundedConnPool {
    fn from_connections(conns: Vec<Connection>, is_writer: bool) -> Self {
        let capacity = conns.len();
        let deque = conns.into_iter().enumerate().map(|(idx, c)| (c, (idx as u64) + 1)).collect();
        Self {
            state: Arc::new((
                Mutex::new(PoolInner {
                    conns: deque,
                    next_epoch: (capacity as u64) + 1,
                    closed: false,
                }),
                Condvar::new(),
            )),
            is_writer,
        }
    }

    pub fn checkout(&self, timeout: Duration) -> Result<PooledConnection, DbError> {
        let deadline = std::time::Instant::now() + timeout;
        let (lock, cv) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if guard.closed {
                return Err(DbError::Unavailable("SQLite connection pool closed".into()));
            }
            if let Some((conn, _)) = guard.conns.pop_front() {
                let epoch = guard.next_epoch;
                guard.next_epoch += 1;
                let interrupt_handle = Arc::new(conn.get_interrupt_handle());
                return Ok(PooledConnection {
                    pool: Arc::clone(&self.state),
                    conn: Some(conn),
                    epoch,
                    is_writer: self.is_writer,
                    interrupt_handle,
                    bound_request: None,
                });
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return Err(DbError::Busy("Timed out waiting for SQLite connection".into()));
            }
            let (next_guard, wait_res) = cv
                .wait_timeout(guard, deadline.saturating_duration_since(now))
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
            if wait_res.timed_out() && guard.conns.is_empty() {
                return Err(DbError::Busy("Timed out waiting for SQLite connection".into()));
            }
        }
    }

    fn close(&self) {
        let (lock, cv) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.closed = true;
        guard.conns.clear();
        cv.notify_all();
    }
}

pub fn db_sidecars(db_path: &Path) -> [PathBuf; 3] {
    let raw = db_path.as_os_str();
    let suffix = |ext: &str| {
        let mut s = raw.to_os_string();
        s.push(ext);
        PathBuf::from(s)
    };
    [suffix("-wal"), suffix("-shm"), db_path.to_path_buf()]
}

fn legacy_duckdb_sidecars(db_path: &Path) -> [PathBuf; 2] {
    let raw = db_path.as_os_str();
    let suffix = |ext: &str| {
        let mut s = raw.to_os_string();
        s.push(ext);
        PathBuf::from(s)
    };
    [suffix(".wal"), suffix(".tmp")]
}

#[derive(Debug, Clone)]
pub struct OpenReport {
    pub database_generation: String,
    pub rebuilt: bool,
    pub deleted_files: Vec<String>,
}

/// Exclusive owner of one `app.db` SQLite database and its bounded independent connections.
pub struct SqliteEngine {
    #[cfg(test)]
    database_generation: String,
    config: SqlitePoolConfig,
    _root_conn: Mutex<Connection>,
    write_pool: BoundedConnPool,
    read_pool: BoundedConnPool,
    closed: AtomicBool,
}

impl SqliteEngine {
    /// Opens an existing current-format SQLite or initializes a fresh schema.
    ///
    /// Rules (`DB-05`, `DB-06`):
    /// - Confirmed incompatible format/version is deleted ONLY when `config.allow_reset_on_mismatch`
    ///   is true (removing ONLY confirmed SQLite file + `-wal` + `-shm` sidecars).
    /// - Existing valid databases keep all data across restarts.
    /// - I/O, permission, busy, and corrupt-file errors fail explicitly without wiping data.
    pub fn open_or_initialize(
        db_path: impl AsRef<Path>,
        config: SqlitePoolConfig,
    ) -> Result<(Arc<Self>, OpenReport), DbError> {
        let path = db_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }

        let mut rebuilt = false;
        let mut deleted_files = Vec::new();
        let sidecars = db_sidecars(&path);

        if path.exists() {
            // Ensure readable/writable check before opening; permission errors must fail without reset.
            match fs::OpenOptions::new().read(true).open(&path) {
                Ok(_) => {}
                Err(err) => return Err(DbError::from(err)),
            }
            match probe_existing_meta(&path) {
                Ok(Some((format, version, _gen)))
                    if format == APP_FORMAT_VERSION && version == SCHEMA_VERSION =>
                {
                    // Check write permissions upfront when directory/file is read-only.
                    if fs::metadata(&path)?.permissions().readonly() {
                        return Err(DbError::Permission(format!(
                            "Database file {} is read-only",
                            path.display()
                        )));
                    }
                }
                Ok(Some((format, version, _))) => {
                    if !config.allow_reset_on_mismatch && !(config.allow_reset_on_foreign_format && format != APP_FORMAT_VERSION) {
                        return Err(DbError::SchemaMismatch {
                            found_format: Some(format),
                            found_version: Some(version),
                            expected_format: APP_FORMAT_VERSION,
                            expected_version: SCHEMA_VERSION,
                        });
                    }
                    deleted_files = remove_database_files(&sidecars)?;
                    if format == "duckdb" {
                        deleted_files.extend(remove_database_files(&legacy_duckdb_sidecars(&path))?);
                    }
                    rebuilt = true;
                }
                Ok(None) => {
                    // File exists without initialized `database_meta`: only a zero-byte stub is
                    // uninitialized; any other content is a foreign database and needs reset policy.
                    let meta = fs::metadata(&path)?;
                    if meta.len() == 0 {
                        fs::remove_file(&path)?;
                    } else if !config.allow_reset_on_mismatch && !config.allow_reset_on_foreign_format {
                        return Err(DbError::SchemaMismatch {
                            found_format: None,
                            found_version: None,
                            expected_format: APP_FORMAT_VERSION,
                            expected_version: SCHEMA_VERSION,
                        });
                    } else {
                        deleted_files = remove_database_files(&sidecars)?;
                        rebuilt = true;
                    }
                }
                Err(err) => {
                    // Never auto-delete on IO, permission, busy, or corrupt file!
                    return Err(err);
                }
            }
        } else if sidecars.iter().any(|p| p.exists()) {
            // Orphan WAL/SHM without main db file
            if !config.allow_reset_on_mismatch {
                return Err(DbError::Corrupt(format!(
                    "Orphan SQLite sidecar (WAL/SHM) exists without main database file {}",
                    path.display()
                )));
            }
            deleted_files = remove_database_files(&sidecars)?;
            rebuilt = true;
        }

        let root_conn = open_connection(&path, false, &config)?;
        let db_gen = ensure_schema_and_meta(&root_conn)?;

        let mut writers = Vec::with_capacity(config.write_pool_size);
        for _ in 0..config.write_pool_size {
            writers.push(open_connection(&path, false, &config)?);
        }
        let mut readers = Vec::with_capacity(config.read_pool_size);
        for _ in 0..config.read_pool_size {
            readers.push(open_connection(&path, true, &config)?);
        }

        let engine = Arc::new(Self {
            #[cfg(test)]
            database_generation: db_gen.clone(),
            config,
            _root_conn: Mutex::new(root_conn),
            write_pool: BoundedConnPool::from_connections(writers, true),
            read_pool: BoundedConnPool::from_connections(readers, false),
            closed: AtomicBool::new(false),
        });
        let report = OpenReport {
            database_generation: db_gen,
            rebuilt,
            deleted_files,
        };
        Ok((engine, report))
    }

    #[cfg(test)]
    pub fn database_generation(&self) -> &str {
        &self.database_generation
    }

    pub fn config(&self) -> &SqlitePoolConfig {
        &self.config
    }

    pub fn checkout_writer(&self, timeout: Duration) -> Result<PooledConnection, DbError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(DbError::Unavailable("SqliteEngine closed".into()));
        }
        self.write_pool.checkout(timeout)
    }

    pub fn checkout_reader(&self, timeout: Duration) -> Result<PooledConnection, DbError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(DbError::Unavailable("SqliteEngine closed".into()));
        }
        self.read_pool.checkout(timeout)
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.write_pool.close();
        self.read_pool.close();
        if let Ok(conn) = self._root_conn.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
        }
    }
}

/// Opens one connection and applies the database-wide pragmas.
///
/// SQLite allows exactly one writer at a time; WAL lets readers proceed while that writer runs, so
/// every pooled connection points at the same file and only the write pragmas differ. A competing
/// writer waits `busy_timeout_ms` instead of failing immediately.
fn open_connection(path: &Path, read_only: bool, config: &SqlitePoolConfig) -> Result<Connection, DbError> {
    let mut flags = OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_URI;
    flags |= if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
    };
    let conn = Connection::open_with_flags(path, flags)?;
    conn.busy_timeout(Duration::from_millis(u64::from(config.busy_timeout_ms)))?;
    if !read_only {
        // `journal_mode` reports the resulting mode as a row instead of returning no rows.
        let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(DbError::Unavailable(format!(
                "database {} refused WAL journal mode (got {mode})",
                path.display()
            )));
        }
        conn.execute_batch("PRAGMA synchronous = NORMAL")?;
    }
    // The DuckDB engine parsed these constraints but never enforced them, and the core keeps
    // referential integrity with explicit transactional cascades (`trigger_effects`) plus the
    // workspace authority checks. Enabling enforcement here would change behaviour beyond the
    // storage swap, so the pragma stays off and matches the previous semantics exactly.
    conn.execute_batch(&format!(
        "PRAGMA foreign_keys = OFF; PRAGMA temp_store = MEMORY; PRAGMA cache_size = {}",
        config.cache_size_kib
    ))?;
    register_sql_functions(&conn)?;
    Ok(conn)
}

/// DuckDB shipped `regexp_full_match(value, pattern)`; queries in the Core use it to recognise
/// gateway conversation ids and digests. SQLite has no regexp engine, so the same function is
/// registered on every connection with an anchored match over `regex-lite`.
pub(crate) fn register_sql_functions(conn: &Connection) -> rusqlite::Result<()> {
    use rusqlite::functions::FunctionFlags;
    conn.create_scalar_function(
        "regexp_full_match",
        2,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let value = ctx.get::<Option<String>>(0)?;
            let pattern = ctx.get::<Option<String>>(1)?;
            let (Some(value), Some(pattern)) = (value, pattern) else {
                return Ok(None::<bool>);
            };
            let anchored = format!("^(?:{pattern})$");
            Ok(regex_lite::Regex::new(&anchored)
                .map(|re| Some(re.is_match(&value)))
                .unwrap_or(Some(false)))
        },
    )?;
    // DuckDB defined `board_space` as a SQL macro over its `sha256` function; register the same
    // shape so board queries keep deriving the bot space id from the team or bot id.
    conn.create_scalar_function(
        "board_space",
        2,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            use sha2::{Digest, Sha256};
            let bot = ctx.get::<Option<String>>(0)?;
            let team = ctx.get::<Option<String>>(1)?;
            let prefix = |salt: &str, value: &str| {
                let digest = format!("{:x}", Sha256::digest(value.as_bytes()));
                format!("{salt}{}", &digest[..24])
            };
            Ok(match (bot, team) {
                (_, Some(team)) if !team.is_empty() => Some(prefix("bot-team-space-", &team)),
                (Some(bot), _) => Some(prefix("bot-space-", &bot)),
                _ => None,
            })
        },
    )?;
    // DuckDB ships `to_base64`/`from_base64`; code review rows keep their captures as base64 in
    // the JSON projection, so register the same pair over BLOB columns.
    conn.create_scalar_function(
        "to_base64",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            use base64::Engine as _;
            let bytes = ctx.get::<Option<Vec<u8>>>(0)?;
            Ok(bytes.map(|value| base64::engine::general_purpose::STANDARD.encode(value)))
        },
    )?;
    conn.create_scalar_function(
        "from_base64",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            use base64::Engine as _;
            let text = ctx.get::<Option<String>>(0)?;
            Ok(text.and_then(|value| base64::engine::general_purpose::STANDARD.decode(value).ok()))
        },
    )?;
    // DuckDB ships `repeat(text, count)`; the supervisor stream test uses it to grow a payload
    // large enough to fill a paused client's socket, so keep the same function name here.
    conn.create_scalar_function(
        "repeat",
        2,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let text = ctx.get::<Option<String>>(0)?;
            let count = ctx.get::<Option<i64>>(1)?;
            let (Some(text), Some(count)) = (text, count) else {
                return Ok(None::<String>);
            };
            if count <= 0 || text.is_empty() {
                return Ok(Some(String::new()));
            }
            // DuckDB refuses a repeat() result beyond 256 MiB; clamp instead of failing the query
            // so a runaway fixture cannot exhaust the worker's memory.
            const MAX_REPEAT_BYTES: i64 = 256 * 1024 * 1024;
            let allowed = (MAX_REPEAT_BYTES / text.len() as i64).max(1);
            Ok(Some(text.repeat(count.min(allowed) as usize)))
        },
    )?;
    // Two tables default their id columns to DuckDB's `uuid()`; SQLite has no such function and
    // does not accept `randomblob` in a DEFAULT, so register one that mints a v4-shaped id.
    conn.create_scalar_function("uuid", 0, FunctionFlags::SQLITE_UTF8, |_ctx| {
        use sha2::{Digest, Sha256};
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        let salt = COUNTER.fetch_add(1, Ordering::Relaxed);
        let digest = Sha256::digest(format!("{}:{nanos}:{salt}", std::process::id()).as_bytes());
        let mut bytes = [0u8; 16];
        bytes.copy_from_slice(&digest[..16]);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        let hex = bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        Ok::<Option<String>, rusqlite::Error>(Some(format!(
            "{}-{}-{}-{}-{}",
            &hex[0..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..32]
        )))
    })
}

/// Magic bytes of the DuckDB file format this engine replaced. DuckDB writes `"DUCK"` at offset 8
/// (after an 8-byte checksum) or offset 4 in older layouts; a file carrying it is a confirmed
/// legacy database, not a corrupt SQLite one, so reset policy decides what happens to it.
const LEGACY_DUCKDB_MAGIC: &[u8; 4] = b"DUCK";

fn is_legacy_duckdb_file(path: &Path) -> bool {
    use std::io::Read;
    let mut header = [0u8; 12];
    match fs::File::open(path).and_then(|mut f| f.read_exact(&mut header)) {
        Ok(()) => &header[8..12] == LEGACY_DUCKDB_MAGIC || &header[4..8] == LEGACY_DUCKDB_MAGIC,
        Err(_) => false,
    }
}

fn remove_database_files(targets: &[PathBuf]) -> Result<Vec<String>, DbError> {
    let mut removed = Vec::new();
    for target in targets {
        if !target.exists() {
            continue;
        }
        fs::remove_file(target)?;
        removed.push(target.display().to_string());
    }
    Ok(removed)
}

fn probe_existing_meta(db_path: &Path) -> Result<Option<(String, u64, String)>, DbError> {
    let meta = fs::metadata(db_path)?;
    if meta.len() == 0 {
        return Ok(None);
    }
    if is_legacy_duckdb_file(db_path) {
        // Confirmed legacy format: report it as a mismatching format so the reset policy decides.
        return Ok(Some(("duckdb".to_owned(), 0, String::new())));
    }
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let has_meta: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'database_meta'",
        [],
        |r| r.get(0),
    )?;
    if has_meta == 0 {
        // A readable SQLite file without `database_meta` was not created by this engine
        // (host-created fixture, interrupted migration, or an older TS writer). Report it
        // as a mismatching version so the reset policy decides; the foreign-engine reset
        // must never delete it. Zero-byte stubs and confirmed DuckDB files are handled
        // before this point.
        return Ok(Some((APP_FORMAT_VERSION.to_owned(), 0, String::new())));
    }
    let row = conn.query_row(
        "SELECT format, schema_version, database_generation, initialized FROM database_meta WHERE id = 1",
        [],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, bool>(3)?)),
    );
    match row {
        Ok((format, ver, gen_id, initialized)) => {
            if !initialized {
                Ok(None)
            } else {
                Ok(Some((format, ver.max(0) as u64, gen_id)))
            }
        }
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(DbError::from(e)),
    }
}

fn ensure_schema_and_meta(conn: &Connection) -> Result<String, DbError> {
    let already_init: Option<(String, i64, String, bool)> = {
        let exists: i64 = conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'database_meta'",
            [],
            |r| r.get(0),
        )?;
        if exists > 0 {
            match conn.query_row(
                "SELECT format, schema_version, database_generation, initialized FROM database_meta WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            ) {
                Ok(row) => Some(row),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(e) => return Err(DbError::from(e)),
            }
        } else {
            None
        }
    };

    if let Some((fmt, ver, gen_id, initialized)) = already_init
        && fmt == APP_FORMAT_VERSION
        && ver as u64 == SCHEMA_VERSION
        && initialized
    {
        // 已存在的库也要跑一遍 app_schema.sql。
        //
        // 它全是 `CREATE ... IF NOT EXISTS`（外加一条 `INSERT ... ON CONFLICT DO NOTHING`），
        // 对已有对象是空操作，但能把「后来加进 schema 却没人给老库建」的表补上。
        // 之前这里只重放 PI / GATEWAY 两份脚本，导致 app_schema.sql 里新增的
        // `core_cycle_state` 在老库上永远不存在，每次启动都报
        // `no such table: core_cycle_state`，Dots 周期调度静默不跑。
        conn.execute_batch(APP_SCHEMA_SQL)?;
        conn.execute_batch(PI_SCHEMA_SQL)?;
        conn.execute_batch(GATEWAY_EXECUTION_SCHEMA_SQL)?;
        return Ok(gen_id);
    }

    conn.execute_batch("BEGIN IMMEDIATE")?;
    if let Err(err) = conn.execute_batch(APP_SCHEMA_SQL)
        .and_then(|_| conn.execute_batch(PI_SCHEMA_SQL))
        .and_then(|_| conn.execute_batch(GATEWAY_EXECUTION_SCHEMA_SQL))
        .and_then(|_| conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS usage_event_coverage (
                entry_id TEXT PRIMARY KEY,
                input_known INTEGER NOT NULL,
                output_known INTEGER NOT NULL,
                cache_read_known INTEGER NOT NULL,
                cache_write_known INTEGER NOT NULL,
                cost_known INTEGER NOT NULL
            );",
        )) {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(DbError::from(err));
    }
    let gen_id = next_generation_token();
    let now = now_ms();
    if let Err(err) = conn.execute(
        "INSERT INTO database_meta (id, format, schema_version, database_generation, initialized, created_at_ms, updated_at_ms)
         VALUES (1, ?, ?, ?, TRUE, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           format = excluded.format,
           schema_version = excluded.schema_version,
           database_generation = excluded.database_generation,
           initialized = TRUE,
           updated_at_ms = excluded.updated_at_ms",
        rusqlite::params![APP_FORMAT_VERSION, SCHEMA_VERSION as i64, gen_id, now, now],
    ) {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(DbError::from(err));
    }
    conn.execute_batch("COMMIT")?;
    Ok(gen_id)
}

// =========================================================================
// Shared SQLite porting helpers (`IN-02` / 101-module migration layer)
// =========================================================================

pub fn value_ref_to_json(v: rusqlite::types::ValueRef<'_>) -> crate::Result<serde_json::Value> {
    use rusqlite::types::ValueRef;
    use serde_json::{Number, Value};
    Ok(match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => Value::from(n),
        ValueRef::Real(f) => Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        ValueRef::Text(bytes) => Value::String(std::str::from_utf8(bytes)?.to_owned()),
        ValueRef::Blob(_) => return Err("unexpected binary column".into()),
    })
}

/// Converts one cell into JSON, restoring the boolean shape DuckDB produced. SQLite has no
/// boolean type, so a column declared `BOOLEAN` (or a `CAST(... AS BOOLEAN)` expression) is
/// reported back as `true`/`false` instead of `1`/`0`.
/// Restores the JSON boolean shape for flags computed by `CAST(... AS BOOLEAN)` expressions.
/// SQLite reports a declared type for table columns but not for expressions, so callers that
/// build flags in SQL pass each record through here.
pub fn coerce_int_to_bool(value: &mut serde_json::Value, field: &str) {
    let Some(object) = value.as_object_mut() else { return };
    let Some(flag) = object.get(field).and_then(serde_json::Value::as_i64) else { return };
    object.insert(field.to_owned(), serde_json::Value::Bool(flag != 0));
}

pub fn cell_to_json(row: &rusqlite::Row<'_>, index: usize) -> crate::Result<serde_json::Value> {
    let declared_boolean = row
        .as_ref()
        .columns()
        .get(index)
        .and_then(|column| column.decl_type())
        .is_some_and(|declared| {
            declared.eq_ignore_ascii_case("BOOLEAN") || declared.eq_ignore_ascii_case("BOOL")
        });
    let value = value_ref_to_json(row.get_ref(index)?)?;
    if declared_boolean && let Some(flag) = value.as_i64() {
        return Ok(serde_json::Value::Bool(flag != 0));
    }
    Ok(value)
}

/// Applies SQLite `json_set(raw, '$.path', val, ...)` patches cleanly in Rust without
/// relying on dialect-specific `json_set` SQL functions.
pub fn patch_json_fields(raw: &str, patches: &[(&str, serde_json::Value)]) -> String {
    let mut root = serde_json::from_str::<serde_json::Value>(raw)
        .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new()));
    if !root.is_object() {
        root = serde_json::Value::Object(serde_json::Map::new());
    }
    for (path, val) in patches {
        let trimmed = path.strip_prefix("$.").unwrap_or(path);
        let parts: Vec<&str> = trimmed.split('.').filter(|s| !s.is_empty()).collect();
        if parts.is_empty() {
            continue;
        }
        let mut cur = &mut root;
        for segment in &parts[..parts.len() - 1] {
            if !cur.is_object() {
                *cur = serde_json::Value::Object(serde_json::Map::new());
            }
            let obj = cur.as_object_mut().unwrap();
            if !obj.get(*segment).is_some_and(|v| v.is_object()) {
                obj.insert((*segment).to_owned(), serde_json::Value::Object(serde_json::Map::new()));
            }
            cur = obj.get_mut(*segment).unwrap();
        }
        if let Some(obj) = cur.as_object_mut() {
            obj.insert(parts[parts.len() - 1].to_owned(), val.clone());
        }
    }
    serde_json::to_string(&root).unwrap_or_else(|_| "{}".to_owned())
}

#[repr(C)]
#[derive(Default)]
struct LibcTm {
    tm_sec: i32,
    tm_min: i32,
    tm_hour: i32,
    tm_mday: i32,
    tm_mon: i32,
    tm_year: i32,
    tm_wday: i32,
    tm_yday: i32,
    tm_isdst: i32,
    #[cfg(not(windows))]
    tm_gmtoff: std::ffi::c_long,
    #[cfg(not(windows))]
    tm_zone: *const std::ffi::c_char,
}

#[cfg(windows)]
unsafe extern "C" {
    fn _localtime64_s(tm: *mut LibcTm, time: *const i64) -> i32;
}

#[cfg(not(windows))]
unsafe extern "C" {
    fn localtime_r(time: *const std::ffi::c_long, tm: *mut LibcTm) -> *mut LibcTm;
}

/// Computes the host local `YYYY-MM-DD` date string for a UTC epoch-millisecond timestamp,
/// matching SQLite `date(ms / 1000.0, 'unixepoch', 'localtime')`.
pub fn local_day_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let mut out = LibcTm::default();
    #[cfg(windows)]
    let ok = unsafe { _localtime64_s(&mut out, &secs) == 0 };
    #[cfg(not(windows))]
    let ok = {
        let t = secs as std::ffi::c_long;
        unsafe { !localtime_r(&t, &mut out).is_null() }
    };
    if ok {
        format!(
            "{:04}-{:02}-{:02}",
            out.tm_year + 1900,
            out.tm_mon + 1,
            out.tm_mday
        )
    } else {
        let lp = crate::work_scheduler::local_parts(ms, Some("UTC"));
        format!("{:04}-{:02}-{:02}", lp.year, lp.month, lp.day)
    }
}

pub fn placeholders(count: usize, start_one_based: usize) -> String {
    (0..count)
        .map(|i| format!("?{}", start_one_based + i))
        .collect::<Vec<_>>()
        .join(",")
}

pub fn anon_placeholders(count: usize) -> String {
    vec!["?"; count].join(",")
}

pub fn table_exists(conn: &Connection, name: &str) -> crate::Result<bool> {
    let found: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        rusqlite::params![name],
        |r| r.get(0),
    )?;
    Ok(found > 0)
}

pub fn row_bool(row: &rusqlite::Row<'_>, idx: usize) -> rusqlite::Result<bool> {
    use rusqlite::types::ValueRef;
    match row.get_ref(idx)? {
        ValueRef::Null => Ok(false),
        ValueRef::Integer(n) => Ok(n != 0),
        ValueRef::Real(f) => Ok(f != 0.0),
        ValueRef::Text(bytes) => Ok(!matches!(
            std::str::from_utf8(bytes).unwrap_or(""),
            "" | "0" | "false"
        )),
        ValueRef::Blob(_) => Ok(false),
    }
}

/// Validates caller-provided SQL is a single read-only SELECT/WITH query without DML/stacked statements.
pub fn ensure_readonly_sql_safe(sql: &str) -> crate::Result<()> {
    let trimmed = sql.trim_start();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("select ")
        || lower.starts_with("select\n")
        || lower.starts_with("select\t")
        || lower.starts_with("with ")
        || lower.starts_with("with\n"))
    {
        return Err("expected a read-only SELECT query".into());
    }
    let mut in_single = false;
    for c in trimmed.chars() {
        if c == '\'' {
            in_single = !in_single;
        } else if !in_single && c == ';' {
            return Err("stacked statements are not allowed".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mybuddy-ddb-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn initializes_full_duckdb_schema_preserves_reopen_and_rejects_corrupt_or_readonly() {
        let dir = temp_dir("init-persist");
        let db_path = dir.join("app.db");
        let (engine, rep1) =
            SqliteEngine::open_or_initialize(&db_path, SqlitePoolConfig::default()).unwrap();
        assert!(!rep1.rebuilt);

        {
            let mut w = engine.checkout_writer(Duration::from_secs(2)).unwrap();
            let tx = w.conn_mut().transaction().unwrap();
            tx.execute(
                "INSERT INTO core_domain_notes (entity_id, owner_generation, revision, title, body_json, deleted, updated_at_ms)
                 VALUES ('n1', 'g1', 1, 'hello', '{}', 0, 100)",
                [],
            )
            .unwrap();
            tx.commit().unwrap();
        }
        let gen1 = engine.database_generation().to_owned();
        drop(engine);

        // Normal reopen preserves data and database_generation
        let (engine2, rep2) =
            SqliteEngine::open_or_initialize(&db_path, SqlitePoolConfig::default()).unwrap();
        assert!(!rep2.rebuilt);
        assert_eq!(engine2.database_generation(), gen1);
        {
            let r = engine2.checkout_reader(Duration::from_secs(2)).unwrap();
            let title: String = r
                .conn()
                .query_row(
                    "SELECT title FROM core_domain_notes WHERE entity_id = 'n1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(title, "hello");
        }
        drop(engine2);

        // Corrupt bytes file must fail WITHOUT auto-deleting!
        let corrupt_dir = temp_dir("corrupt");
        let corrupt_db = corrupt_dir.join("app.db");
        fs::write(&corrupt_db, b"NOT_A_DUCKDB_FILE_CORRUPT_HEADER").unwrap();
        let corrupt_res =
            SqliteEngine::open_or_initialize(&corrupt_db, SqlitePoolConfig { allow_reset_on_mismatch: true, ..Default::default() });
        assert!(corrupt_res.is_err(), "corrupt db must fail closed");
        assert!(corrupt_db.exists(), "corrupt db must NOT be silently deleted");

        // Permission/readonly error must fail WITHOUT deleting!
        let ro_dir = temp_dir("readonly");
        let ro_db = ro_dir.join("app.db");
        let (eng_ro, _) = SqliteEngine::open_or_initialize(&ro_db, SqlitePoolConfig::default()).unwrap();
        drop(eng_ro);
        let mut perms = fs::metadata(&ro_db).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ro_db, perms).unwrap();
        let ro_res = SqliteEngine::open_or_initialize(
            &ro_db,
            SqlitePoolConfig { allow_reset_on_mismatch: true, ..Default::default() },
        );
        assert!(matches!(ro_res, Err(DbError::Permission(_))));
        assert!(ro_db.exists());
        let mut perms2 = fs::metadata(&ro_db).unwrap().permissions();
        perms2.set_readonly(false);
        fs::set_permissions(&ro_db, perms2).unwrap();

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&corrupt_dir);
        let _ = fs::remove_dir_all(&ro_dir);
    }

    #[test]
    fn committed_writer_rows_are_visible_to_fresh_readers() {
        let dir = temp_dir("visibility");
        let (engine, _) = SqliteEngine::open_or_initialize(dir.join("app.db"), SqlitePoolConfig::default()).unwrap();
        {
            let mut w = engine.checkout_writer(Duration::from_secs(2)).unwrap();
            let tx = w.conn_mut().transaction().unwrap();
            tx.execute(
                "INSERT INTO tasks (id, title, updated_at) VALUES ('visible', 'Visible', 1)",
                [],
            ).unwrap();
            tx.commit().unwrap();
        }
        let r = engine.checkout_reader(Duration::from_secs(2)).unwrap();
        let stored: i64 = r.conn().query_row("SELECT COUNT(*) FROM tasks WHERE id='visible'", [], |row| row.get(0)).unwrap();
        assert_eq!(stored, 1, "a committed write must be visible to a fresh reader");
        drop(r);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 老库缺表要能自愈。
    ///
    /// 现场：线上库 schema_version 已是 8，却**没有** `core_cycle_state` —— 因为它是
    /// 后来加进 app_schema.sql 的，而已有库的打开路径只重放 PI / GATEWAY 两份脚本。
    /// 结果每次启动都报 `no such table: core_cycle_state`，Dots 周期调度静默不跑。
    #[test]
    fn reopening_an_existing_database_restores_tables_added_to_the_app_schema() {
        let dir = temp_dir("schema-self-heal");
        let db_path = dir.join("app.db");
        {
            let (engine, _) =
                SqliteEngine::open_or_initialize(&db_path, SqlitePoolConfig::default()).unwrap();
            let w = engine.checkout_writer(Duration::from_secs(2)).unwrap();
            // 模拟「这个库建于该表加入 schema 之前」：删掉它，但保留数据库身份与版本。
            w.conn().execute("DROP TABLE core_cycle_state", []).unwrap();
            drop(w);
        }
        {
            let (engine, _) =
                SqliteEngine::open_or_initialize(&db_path, SqlitePoolConfig::default()).unwrap();
            let r = engine.checkout_reader(Duration::from_secs(2)).unwrap();
            let restored: i64 = r
                .conn()
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='core_cycle_state'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(
                restored, 1,
                "重开老库必须把 app_schema.sql 里后加的表补齐，否则调度器永远报 no such table"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn independent_write_connections_queue_without_a_global_writer_mutex() {
        // SQLite admits a single writer at a time, so the invariant worth pinning is not
        // "four transactions overlap" (that was the DuckDB model) but "four independent
        // connections all make progress without a global mutex deadlocking them".
        let dir = temp_dir("concurrent-conns");
        let db_path = dir.join("app.db");
        let (engine, _) =
            SqliteEngine::open_or_initialize(&db_path, SqlitePoolConfig::default()).unwrap();
        let mut handles = Vec::new();
        for i in 0..4 {
            let eng = Arc::clone(&engine);
            handles.push(std::thread::spawn(move || {
                let mut w = eng.checkout_writer(Duration::from_secs(10)).unwrap();
                let tx = w.conn_mut().transaction().unwrap();
                tx.execute(
                    "INSERT INTO core_domain_notes (entity_id, owner_generation, revision, title, body_json, deleted, updated_at_ms)
                     VALUES (?, 'g1', 1, 'conc', '{}', 0, 100)",
                    rusqlite::params![format!("entity-{i}")],
                )
                .unwrap();
                tx.commit().unwrap();
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let r = engine.checkout_reader(Duration::from_secs(2)).unwrap();
        let cnt: i64 = r
            .conn()
            .query_row("SELECT COUNT(*) FROM core_domain_notes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(cnt, 4);
        drop(r);

        drop(engine);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn uninitialized_sqlite_without_meta_is_rejected_instead_of_deleted() {
        let dir = temp_dir("no-meta-preserved");
        let db_path = dir.join("app.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE host_fixture (id INTEGER PRIMARY KEY, note TEXT);
                 INSERT INTO host_fixture(note) VALUES ('keep-me');",
            )
            .unwrap();
        }
        let result = SqliteEngine::open_or_initialize(
            &db_path,
            SqlitePoolConfig { allow_reset_on_foreign_format: true, ..Default::default() },
        );
        let error = result.err().expect("a host-created SQLite file must not be adopted silently");
        assert!(
            matches!(error, DbError::SchemaMismatch { found_version: Some(0), .. }),
            "expected schema mismatch, got {error:?}"
        );
        assert!(db_path.exists(), "a valid SQLite file without database_meta must never be deleted");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let note: String = conn
            .query_row("SELECT note FROM host_fixture", [], |row| row.get(0))
            .unwrap();
        assert_eq!(note, "keep-me");
        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn orphan_sqlite_wal_sidecar_fails_closed_without_reset_and_resets_when_allowed() {
        let dir = temp_dir("orphan-wal");
        let db_path = dir.join("app.db");
        let wal_path = dir.join("app.db-wal");
        fs::write(&wal_path, b"stale-wal-bytes").unwrap();

        let err = SqliteEngine::open_or_initialize(&db_path, SqlitePoolConfig::default())
            .err()
            .expect("orphan app.db-wal without app.db must fail closed");
        assert!(matches!(err, DbError::Corrupt(_)), "got {err:?}");
        assert!(wal_path.exists());

        let (engine, report) = SqliteEngine::open_or_initialize(
            &db_path,
            SqlitePoolConfig { allow_reset_on_mismatch: true, ..Default::default() },
        )
        .unwrap();
        assert!(report.rebuilt);
        assert!(report.deleted_files.iter().any(|p| p.ends_with("app.db-wal")));
        drop(engine);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_duckdb_magic_at_offset_8_triggers_foreign_format_reset() {
        let dir = temp_dir("duckdb-offset8");
        let db_path = dir.join("app.db");
        let legacy_wal = dir.join("app.db.wal");
        let mut bytes = [0u8; 64];
        bytes[8..12].copy_from_slice(b"DUCK");
        fs::write(&db_path, bytes).unwrap();
        fs::write(&legacy_wal, bytes).unwrap();

        let err = SqliteEngine::open_or_initialize(&db_path, SqlitePoolConfig::default())
            .err()
            .expect("legacy DuckDB file must fail closed when reset is disabled");
        assert!(
            matches!(err, DbError::SchemaMismatch { found_format: Some(ref f), .. } if f == "duckdb"),
            "expected duckdb schema mismatch, got {err:?}"
        );
        assert!(db_path.exists());

        let (engine, report) = SqliteEngine::open_or_initialize(
            &db_path,
            SqlitePoolConfig { allow_reset_on_foreign_format: true, ..Default::default() },
        )
        .unwrap();
        assert!(report.rebuilt);
        assert!(!legacy_wal.exists(), "legacy .wal sidecar should be removed with DuckDB reset");
        drop(engine);
        let _ = fs::remove_dir_all(&dir);
    }
}
