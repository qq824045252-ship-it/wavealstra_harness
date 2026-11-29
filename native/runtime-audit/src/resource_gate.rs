//! Resource plans without a scheduler.
//!
//! The Core runs one SQLite writer. A single `BEGIN IMMEDIATE` transaction is the only
//! mutual exclusion that exists, so the previous multi-resource ordering lock (queues,
//! fairness tickets, waiter budgets) only added latency and a second way to say
//! "OVERLOADED" for a conflict SQLite already serializes.
//!
//! Call sites still describe which logical resources a write touches — that plan is what
//! tells the next reader why two requests must not interleave, and it remains part of the
//! request contract. The plan is no longer enforced here: [`ResourceGate::acquire`] hands
//! out an inert permit, and the writer pool queues requests in arrival order.

use std::error::Error;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

/// A logical resource a write touches.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum ResourceKey {
    DbLifecycle,
    CommitShare,
    PublisherOrder,
    ExecutionAdmission,
    Namespace(String, String),
    Entity(String, String),
    PiStore(String),
    MaintenanceCycle(String),
    ClaimPredicate(String),
    ContentHash(String),
}

impl ResourceKey {
    fn sort_key(&self) -> String {
        match self {
            Self::DbLifecycle => "0:db-lifecycle".into(),
            Self::CommitShare => "1:commit-share".into(),
            Self::PublisherOrder => "2:publisher-order".into(),
            Self::ExecutionAdmission => "3:execution-admission".into(),
            Self::Namespace(a, b) => format!("4:namespace:{a}:{b}"),
            Self::Entity(a, b) => format!("5:entity:{a}:{b}"),
            Self::PiStore(a) => format!("6:pi-store:{a}"),
            Self::MaintenanceCycle(a) => format!("7:maintenance-cycle:{a}"),
            Self::ClaimPredicate(a) => format!("8:claim-predicate:{a}"),
            Self::ContentHash(a) => format!("9:content-hash:{a}"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LockMode {
    Shared,
    Exclusive,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResourceRequirement {
    pub key: ResourceKey,
    pub mode: LockMode,
}

impl ResourceRequirement {
    pub fn shared(key: ResourceKey) -> Self {
        Self {
            key,
            mode: LockMode::Shared,
        }
    }

    pub fn exclusive(key: ResourceKey) -> Self {
        Self {
            key,
            mode: LockMode::Exclusive,
        }
    }
}

#[derive(Debug)]
pub enum GateAcquireError {
    /// The engine is shutting down and no new writes may start.
    Closed,
}

impl fmt::Display for GateAcquireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Closed => f.write_str("the database is shutting down"),
        }
    }
}

impl Error for GateAcquireError {}

/// Inert permit factory. It remembers nothing, queues nothing and never rejects for
/// capacity; it exists so call sites can keep expressing intent.
pub struct ResourceGate {}

impl ResourceGate {
    pub fn new(_queue_capacity: usize) -> Arc<Self> {
        Arc::new(Self {})
    }

    /// Hands out an inert permit. The cancellation callback is polled once so a request
    /// that was cancelled before it started still fails fast.
    pub fn acquire(
        &self,
        _plan: Vec<ResourceRequirement>,
        _timeout: Duration,
        cancelled: impl Fn() -> bool,
    ) -> Result<ResourceLease, GateAcquireError> {
        if cancelled() {
            return Err(GateAcquireError::Closed);
        }
        Ok(ResourceLease::default())
    }

    pub fn wake(&self) {}

}

/// A permit is a fact about the caller's lifetime, not a queue position: holding it keeps
/// nothing out, and dropping it frees nothing. It is `Default` so writer slots can mint one
/// when a request is dispatched.
#[derive(Default)]
pub struct ResourceLease;

impl ResourceLease {
    pub fn retain_only(&mut self, _key: &ResourceKey) {}

    pub fn suspend(self) -> SuspendedResourceLease {
        SuspendedResourceLease
    }
}

pub struct SuspendedResourceLease;

impl SuspendedResourceLease {
    pub fn resume(self, _timeout: Duration) -> Result<ResourceLease, GateAcquireError> {
        Ok(ResourceLease)
    }
}

