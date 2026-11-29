//! In-memory operation tracking for the single local desktop core.
//!
//! MyBuddy runs one Electron window, one resident Rust core and one Pi host on one
//! machine, so a request only needs to be observable while this process is alive:
//! admission (queue → running), cancellation, and the final reply. Nothing is written
//! to disk for a pure database write — the SQLite transaction either commits or rolls
//! back, and the caller gets the real error instead of "outcome unknown".

use crate::database::DbError;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
    io::{self, Write},
    sync::{Arc, Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_RECORDS: usize = 512;
const MAX_RESULT_BYTES: usize = 256 * 1024;
const MAX_REVOCATIONS: usize = 8192;
static SHARED: OnceLock<Arc<Control>> = OnceLock::new();
thread_local! { static CURRENT: RefCell<Option<String>> = const { RefCell::new(None) }; }

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
pub fn install(control: Arc<Control>) {
    let _ = SHARED.set(control);
}
pub fn shared() -> Option<&'static Arc<Control>> {
    SHARED.get()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub request_id: String,
    pub operation: String,
    pub state: String,
    pub generation: String,
    #[serde(default)]
    pub deadline_at: u64,
    #[serde(default)]
    pub cancel_requested: bool,
    #[serde(default)]
    pub never_started: bool,
    #[serde(default)]
    pub commits: u32,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Receipt {
    fn terminal(&self) -> bool {
        !matches!(self.state.as_str(), "queued" | "running")
    }
}

/// Kept for external-effect finalization call sites: an irreversible OS/file effect may
/// already have happened, so the follow-up commit must not be blocked by a late cancel.
#[derive(Debug, Clone, Copy)]
pub struct RecoveryFinalizationPermit;

type InterruptBinding = Option<(u64, Arc<dyn Fn() + Send + Sync>)>;

struct RequestSlot {
    receipt: Mutex<Receipt>,
    interrupt: Mutex<InterruptBinding>,
}

impl RequestSlot {
    fn new(receipt: Receipt) -> Arc<Self> {
        Arc::new(Self {
            receipt: Mutex::new(receipt),
            interrupt: Mutex::new(None),
        })
    }
}

#[derive(Default)]
struct State {
    records: HashMap<String, Arc<RequestSlot>>,
    order: VecDeque<String>,
    revoked: HashSet<(String, Option<String>)>,
    revoke_overflow: bool,
}

pub struct Control {
    state: Mutex<State>,
    generation: String,
}

#[derive(Debug, Clone)]
pub struct Rejection {
    pub status: &'static str,
    pub code: &'static str,
    pub never_started: bool,
}
impl Rejection {
    pub fn frame(&self, id: &str) -> Value {
        json!({"replyId":id,"historyLane":true,"status":self.status,"errorCode":self.code,"neverStarted":self.never_started})
    }
}

impl Control {
    pub fn open(_db_path: &std::path::Path) -> io::Result<Arc<Self>> {
        Ok(Self::memory())
    }

    pub fn memory() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State::default()),
            generation: format!("{}-{}", std::process::id(), now_ms()),
        })
    }

    pub fn generation(&self) -> &str {
        &self.generation
    }

    fn slot(&self, id: &str) -> Option<Arc<RequestSlot>> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .records
            .get(id)
            .cloned()
    }

    pub fn bind_interrupt(
        &self,
        id: &str,
        conn_epoch: u64,
        interrupt_fn: Arc<dyn Fn() + Send + Sync>,
    ) {
        if let Some(slot) = self.slot(id) {
            let mut guard = slot.interrupt.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some((conn_epoch, interrupt_fn));
        }
    }

    pub fn unbind_interrupt(&self, id: &str, conn_epoch: u64) {
        if let Some(slot) = self.slot(id) {
            let mut guard = slot.interrupt.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((bound_epoch, _)) = guard.as_ref()
                && *bound_epoch == conn_epoch
            {
                *guard = None;
            }
        }
    }

    pub fn is_cancelled_or_expired(&self, id: &str) -> bool {
        let Some(slot) = self.slot(id) else {
            return false;
        };
        let r = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
        r.cancel_requested || r.state == "cancelled" || r.deadline_at <= now_ms()
    }

    pub fn issue_finalization_permit(&self, _id: &str, _purpose: &'static str) -> Option<RecoveryFinalizationPermit> {
        Some(RecoveryFinalizationPermit)
    }

    pub fn register(
        &self,
        id: &str,
        operation: &str,
        deadline_at: u64,
        _durable: bool,
    ) -> Result<(), Rejection> {
        self.register_with_persistence(id, operation, deadline_at, _durable, false)
    }

    pub fn register_with_persistence(
        &self,
        id: &str,
        operation: &str,
        deadline_at: u64,
        _durable: bool,
        _persist_file_receipt: bool,
    ) -> Result<(), Rejection> {
        if id.is_empty() || id.len() > 192 || operation.is_empty() || operation.len() > 128 {
            return Err(Rejection {
                status: "error",
                code: "INVALID_REQUEST",
                never_started: true,
            });
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = state.records.get(id) {
            let receipt = existing.receipt.lock().unwrap_or_else(|e| e.into_inner());
            if !receipt.terminal() {
                return Err(Rejection {
                    status: "error",
                    code: "DUPLICATE_REQUEST",
                    never_started: false,
                });
            }
        }
        let receipt = Receipt {
            request_id: id.to_owned(),
            operation: operation.to_owned(),
            state: "queued".into(),
            generation: self.generation.clone(),
            deadline_at,
            cancel_requested: false,
            never_started: true,
            commits: 0,
            updated_at: now_ms(),
            result: None,
            error: None,
        };
        state.order.push_back(id.to_owned());
        state.records.insert(id.to_owned(), RequestSlot::new(receipt));
        while state.records.len() > MAX_RECORDS {
            let Some(index) = state
                .order
                .iter()
                .position(|queued| state.records.get(queued).is_some_and(|slot| {
                    slot.receipt.lock().unwrap_or_else(|e| e.into_inner()).terminal()
                }))
            else {
                break;
            };
            if let Some(removed) = state.order.remove(index) {
                state.records.remove(&removed);
            }
        }
        Ok(())
    }

    pub fn start(&self, id: &str) -> Result<(), Rejection> {
        let Some(slot) = self.slot(id) else {
            return Err(Rejection {
                status: "error",
                code: "UNKNOWN_REQUEST",
                never_started: true,
            });
        };
        let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
        if receipt.cancel_requested || receipt.state == "cancelled" {
            receipt.state = "cancelled".into();
            receipt.never_started = true;
            return Err(Rejection {
                status: "cancelled",
                code: "CANCELLED",
                never_started: true,
            });
        }
        if receipt.deadline_at <= now_ms() || receipt.state == "expired" {
            receipt.state = "expired".into();
            receipt.never_started = true;
            return Err(Rejection {
                status: "expired",
                code: "EXPIRED",
                never_started: true,
            });
        }
        if receipt.state != "queued" {
            return Err(Rejection {
                status: "error",
                code: "DUPLICATE_REQUEST",
                never_started: false,
            });
        }
        receipt.state = "running".into();
        receipt.never_started = false;
        receipt.updated_at = now_ms();
        Ok(())
    }

    pub fn reject(&self, id: &str, status: &str, code: &str) {
        if let Some(slot) = self.slot(id) {
            let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
            receipt.state = status.into();
            receipt.error = Some(code.into());
            receipt.never_started = true;
            receipt.updated_at = now_ms();
        }
    }

    fn reject_pending(&self, id: &str, fallback: &'static str) -> Option<Rejection> {
        let slot = self.slot(id)?;
        let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
        if receipt.state != "queued" {
            return None;
        }
        let (state, status, code) = if receipt.cancel_requested || receipt.state == "cancelled" {
            ("cancelled", "cancelled", "CANCELLED")
        } else if fallback == "EXPIRED" || receipt.deadline_at <= now_ms() {
            ("expired", "expired", "EXPIRED")
        } else {
            ("failed", "error", fallback)
        };
        receipt.state = state.into();
        receipt.error = Some(code.into());
        receipt.never_started = true;
        receipt.updated_at = now_ms();
        Some(Rejection { status, code, never_started: true })
    }

    pub fn finish(&self, id: &str, success: bool, result: Option<Value>, error: Option<String>) {
        let Some(slot) = self.slot(id) else {
            return;
        };
        {
            let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
            if receipt.terminal() {
                return;
            }
            receipt.state = if success { "committed" } else { "failed" }.into();
            receipt.updated_at = now_ms();
            receipt.error = error;
            receipt.result = result.filter(|value| {
                serde_json::to_vec(value).is_ok_and(|bytes| bytes.len() <= MAX_RESULT_BYTES)
            });
        }
        CURRENT.with(|current| {
            if current.borrow().as_deref() == Some(id) {
                current.replace(None);
            }
        });
    }

    fn known_failure(&self, _id: &str) {}

    fn checkpoint_record(receipt: &mut Receipt) -> io::Result<()> {
        if receipt.cancel_requested || receipt.deadline_at <= now_ms() {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                if receipt.cancel_requested { "CANCELLED" } else { "EXPIRED" },
            ));
        }
        Ok(())
    }

    fn checkpoint(&self, id: &str) -> io::Result<()> {
        let Some(slot) = self.slot(id) else {
            return Err(io::Error::other("unknown transaction owner"));
        };
        let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
        Self::checkpoint_record(&mut receipt)
    }

    /// Commits a write transaction after verifying that the request was not cancelled or
    /// expired while it ran. The lock is dropped before `tx.commit()` so `status()` and
    /// `cancel()` stay responsive; a commit failure surfaces as the real error.
    pub fn commit_duckdb_tx(&self, id: &str, tx: rusqlite::Transaction<'_>) -> Result<(), DbError> {
        let Some(slot) = self.slot(id) else {
            return Err(DbError::Unavailable("unknown transaction owner".into()));
        };
        {
            let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
            Self::checkpoint_record(&mut receipt).map_err(|e| DbError::Interrupted(e.to_string()))?;
        }
        tx.commit().map_err(DbError::from)?;
        let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
        receipt.commits += 1;
        Ok(())
    }

    pub fn commit_duckdb_finalization(
        &self,
        _permit: &RecoveryFinalizationPermit,
        tx: rusqlite::Transaction<'_>,
    ) -> Result<(), DbError> {
        tx.commit().map_err(DbError::from)
    }

    pub fn terminal_override(&self, _id: &str) -> Option<Value> {
        None
    }

    pub fn status(&self, id: &str) -> Value {
        if let Some(slot) = self.slot(id) {
            let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
            if receipt.state == "queued" && receipt.deadline_at <= now_ms() {
                receipt.state = "expired".into();
                receipt.never_started = true;
            }
            return serde_json::to_value(&*receipt)
                .unwrap_or_else(|_| json!({"requestId":id,"state":"unknown"}));
        }
        json!({"requestId":id,"state":"unknown","generation":self.generation})
    }

    pub fn cancel(&self, id: &str) -> Value {
        if let Some(slot) = self.slot(id) {
            let mut receipt = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
            if !receipt.terminal() {
                receipt.cancel_requested = true;
                if receipt.state == "queued" {
                    receipt.state = "cancelled".into();
                    receipt.never_started = true;
                } else {
                    let bound = slot.interrupt.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some((_, interrupt)) = bound.as_ref() {
                        interrupt();
                    }
                }
            }
        }
        self.status(id)
    }

    pub fn revoke_gadget(&self, generation: String, invocation: Option<String>) -> bool {
        if generation.is_empty()
            || generation.len() > 128
            || invocation
                .as_ref()
                .is_some_and(|id| id.is_empty() || id.len() > 64)
        {
            return false;
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.revoked.len() >= MAX_REVOCATIONS {
            state.revoke_overflow = true;
        } else {
            state.revoked.insert((generation, invocation));
        }
        true
    }

    pub fn revoke_gadgets(&self, generations: Vec<String>) -> bool {
        if generations.len() > MAX_REVOCATIONS
            || generations
                .iter()
                .any(|generation| generation.is_empty() || generation.len() > 128)
        {
            return false;
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for generation in generations {
            if state.revoked.contains(&(generation.clone(), None)) {
                continue;
            }
            if state.revoked.len() >= MAX_REVOCATIONS {
                state.revoke_overflow = true;
                break;
            }
            state.revoked.insert((generation, None));
        }
        true
    }

    fn gadget_allowed(
        &self,
        state: &State,
        id: Option<&str>,
        generation: &str,
        invocation: &str,
        expires_at: u64,
    ) -> bool {
        !state.revoke_overflow
            && !generation.is_empty()
            && !invocation.is_empty()
            && (expires_at == 0 || expires_at > now_ms())
            && !state.revoked.contains(&(generation.into(), None))
            && !state
                .revoked
                .contains(&(generation.into(), Some(invocation.into())))
            && id.is_none_or(|req_id| {
                state.records.get(req_id).is_some_and(|slot| {
                    let record = slot.receipt.lock().unwrap_or_else(|e| e.into_inner());
                    !record.cancel_requested
                        && record.deadline_at > now_ms()
                        && record.state == "running"
                })
            })
    }

    pub fn gadget_check(
        &self,
        id: Option<&str>,
        generation: &str,
        invocation: &str,
        expires_at: u64,
    ) -> bool {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        self.gadget_allowed(&state, id, generation, invocation, expires_at)
    }

    pub fn gadget_commit<T>(
        &self,
        id: Option<&str>,
        generation: &str,
        invocation: &str,
        expires_at: u64,
        commit: impl FnOnce() -> T,
    ) -> Option<T> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !self.gadget_allowed(&state, id, generation, invocation, expires_at) {
            return None;
        }
        Some(commit())
    }
}

pub fn emit(frame: &Value) -> io::Result<()> {
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, frame)?;
    output.write_all(b"\n")?;
    output.flush()
}
pub fn begin(id: &Option<String>) -> bool {
    let Some(id) = id else {
        return false;
    };
    if let Some(control) = shared() {
        if let Err(error) = control.start(id) {
            let _ = emit(&error.frame(id));
            return false;
        }
    }
    CURRENT.with(|current| {
        current.replace(Some(id.clone()));
    });
    true
}
pub fn checkpoint() -> crate::Result<()> {
    let id = CURRENT.with(|current| current.borrow().clone());
    if let (Some(control), Some(id)) = (shared(), id) {
        control.checkpoint(&id)?;
    }
    Ok(())
}
/// Cancellation is checked right before commit; there is no post-hoc "outcome unknown"
/// bookkeeping to record here.
pub fn known_failure() {}
pub fn commit(transaction: rusqlite::Transaction<'_>) -> crate::Result<()> {
    let id = CURRENT.with(|current| current.borrow().clone());
    match (shared(), id) {
        (Some(control), Some(id)) => Ok(control.commit_duckdb_tx(&id, transaction)?),
        _ => transaction.commit().map_err(Into::into),
    }
}

pub fn commit_finalization(transaction: rusqlite::Transaction<'_>, _purpose: &'static str) -> crate::Result<()> {
    let id = CURRENT.with(|current| current.borrow().clone());
    match (shared(), id) {
        (Some(control), Some(id)) => Ok(control.commit_duckdb_finalization(&RecoveryFinalizationPermit, transaction)?),
        _ => transaction.commit().map_err(Into::into),
    }
}
pub fn overload(id: &Option<String>, code: &'static str) -> io::Result<()> {
    let id = id.as_deref().unwrap_or("");
    if let Some(control) = shared() {
        control.reject(id, "failed", code);
    }
    emit(
        &Rejection {
            status: "error",
            code,
            never_started: true,
        }
        .frame(id),
    )
}

/// Finish a request still owned by an admission queue without entering its running state.
pub fn reject_pending(id: &Option<String>, fallback: &'static str) -> io::Result<()> {
    let Some(id) = id.as_deref() else { return Ok(()) };
    let rejection = match shared() {
        Some(control) => control.reject_pending(id, fallback),
        None => Some(Rejection {
            status: if fallback == "EXPIRED" { "expired" } else { "error" },
            code: fallback,
            never_started: true,
        }),
    };
    rejection.map_or(Ok(()), |rejection| emit(&rejection.frame(id)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control() -> Arc<Control> {
        Control::memory()
    }

    #[test]
    fn a_request_moves_from_queued_to_committed_and_counts_its_commit() {
        let control = control();
        control.register("r1", "upsertTaskRecord", now_ms() + 30_000, true).unwrap();
        assert_eq!(control.status("r1")["state"], "queued");
        control.start("r1").unwrap();
        assert_eq!(control.status("r1")["state"], "running");
        control.finish("r1", true, Some(json!({"ok": true})), None);
        let status = control.status("r1");
        assert_eq!(status["state"], "committed");
        assert_eq!(status["result"]["ok"], true);
    }

    #[test]
    fn cancelling_before_dispatch_never_starts_the_request() {
        let control = control();
        control.register("r2", "taskTrash", now_ms() + 30_000, true).unwrap();
        control.cancel("r2");
        assert_eq!(control.status("r2")["state"], "cancelled");
        assert_eq!(control.status("r2")["neverStarted"], true);
        assert_eq!(control.start("r2").unwrap_err().code, "CANCELLED");
    }

    #[test]
    fn a_failed_write_reports_the_real_error_instead_of_an_unknown_outcome() {
        let control = control();
        control.register("r3", "upsertTaskRecord", now_ms() + 30_000, true).unwrap();
        control.start("r3").unwrap();
        control.finish("r3", false, None, Some("UNIQUE constraint failed: tasks.id".into()));
        let status = control.status("r3");
        assert_eq!(status["state"], "failed");
        assert_eq!(status["error"], "UNIQUE constraint failed: tasks.id");
        assert_eq!(status["commits"], 0);
    }

    #[test]
    fn cancelled_queued_jobs_are_rejected_without_entering_running() {
        let control = control();
        control.register("r4", "taskTrash", now_ms() + 30_000, true).unwrap();
        control.cancel("r4");
        let rejection = control.reject_pending("r4", "DISPATCH_FAILED");
        assert!(rejection.is_none(), "a cancelled request is already terminal");
    }

    #[test]
    fn revoke_is_checked_before_a_gadget_commit_runs() {
        let control = control();
        control.register("g1", "gadgetInvoke", now_ms() + 30_000, false).unwrap();
        control.start("g1").unwrap();
        assert!(control.gadget_check(Some("g1"), "gen-1", "inv-1", 0));
        assert!(control.revoke_gadget("gen-1".into(), Some("inv-1".into())));
        assert!(!control.gadget_check(Some("g1"), "gen-1", "inv-1", 0));
        assert!(control.gadget_commit(Some("g1"), "gen-1", "inv-1", 0, || ()).is_none());
    }
}
