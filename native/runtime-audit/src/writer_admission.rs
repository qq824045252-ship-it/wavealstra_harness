//! Single-writer write queue.
//!
//! One SQLite writer means the database itself serializes every write; the only job left
//! here is to hand queued requests to the writer slots in arrival order and to fail them
//! when their deadline passes. There is no admission policy, no capacity rejection and no
//! resource ordering: a request that arrives waits its turn or expires.

use crate::resource_gate::ResourceLease;
use crate::request_control;
use crate::{DB_WRITE_POOL_METRICS, Request, RequestId, Result, WorkerPool};
use std::collections::VecDeque;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const ADMISSION_TIMEOUT: Duration = Duration::from_secs(30);

struct PendingWrite {
    id: RequestId,
    request: Request,
    deadline: Instant,
}

#[derive(Default)]
struct Queue {
    jobs: VecDeque<PendingWrite>,
    closed: bool,
}

struct Admission {
    queue: Mutex<Queue>,
    ready: Condvar,
    writer_count: usize,
    granted: AtomicUsize,
    failed: AtomicBool,
}

struct WriterSlot(Arc<Admission>);

impl Drop for WriterSlot {
    fn drop(&mut self) {
        if thread::panicking() {
            self.0.failed.store(true, Ordering::Release);
        }
        self.0.granted.fetch_sub(1, Ordering::AcqRel);
        self.0.ready.notify_all();
    }
}

struct GrantedWrite {
    request: Request,
    _slot: WriterSlot,
}

pub(super) struct DatabaseWriter {
    admission: Arc<Admission>,
    dispatcher: JoinHandle<io::Result<()>>,
}

impl DatabaseWriter {
    pub fn spawn<S: Send + 'static>(
        workers: usize,
        make_state: impl Fn() -> S,
        handle: impl Fn(&mut S, RequestId, Request, ResourceLease) -> bool + Send + Sync + 'static,
    ) -> io::Result<Self> {
        let admission = Arc::new(Admission {
            queue: Mutex::default(),
            ready: Condvar::new(),
            writer_count: workers.max(1),
            granted: AtomicUsize::new(0),
            failed: AtomicBool::new(false),
        });
        let pool = WorkerPool::spawn(
            "db-writer",
            workers.max(1),
            workers.max(1),
            &DB_WRITE_POOL_METRICS,
            make_state,
            move |state, id, granted: GrantedWrite| {
                handle(state, id, granted.request, ResourceLease)
            },
        )?;
        let dispatcher = {
            let admission = Arc::clone(&admission);
            thread::Builder::new()
                .name("db-writer-dispatch".into())
                .spawn(move || admission.run(pool))?
        };
        Ok(Self {
            admission,
            dispatcher,
        })
    }

    pub fn try_send(
        &self,
        id: RequestId,
        request: Request,
    ) -> std::result::Result<(), (RequestId, &'static str)> {
        {
            let mut queue = self
                .admission
                .queue
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if queue.closed || self.admission.failed.load(Ordering::Acquire) {
                return Err((id, "UNAVAILABLE"));
            }
            queue.jobs.push_back(PendingWrite {
                id,
                request,
                deadline: Instant::now() + ADMISSION_TIMEOUT,
            });
            let queued = queue.jobs.len();
            DB_WRITE_POOL_METRICS
                .queued
                .store(queued, Ordering::Release);
            DB_WRITE_POOL_METRICS
                .max_queued
                .fetch_max(queued, Ordering::AcqRel);
        }
        self.admission.ready.notify_all();
        Ok(())
    }

    pub fn shutdown(self) -> Result<()> {
        self.admission
            .queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .closed = true;
        self.admission.ready.notify_all();
        self.dispatcher
            .join()
            .map_err(|_| "database admission panicked")?
            .map_err(Into::into)
    }
}

impl Admission {
    fn take_next(
        self: &Arc<Self>,
    ) -> (
        Option<(RequestId, GrantedWrite)>,
        Vec<(RequestId, &'static str)>,
        bool,
    ) {
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        let control = request_control::shared();
        let now = Instant::now();
        let failed = self.failed.load(Ordering::Acquire);
        let mut rejected = Vec::new();
        queue.jobs.retain(|job| {
            if job.deadline <= now
                || job.id.as_deref().is_some_and(|id| {
                    control
                        .as_ref()
                        .is_some_and(|control| control.is_cancelled_or_expired(id))
                })
            {
                rejected.push((job.id.clone(), "EXPIRED"));
            } else if failed {
                rejected.push((job.id.clone(), "UNAVAILABLE"));
            } else {
                return true;
            }
            false
        });
        let next = if !failed && self.granted.load(Ordering::Acquire) < self.writer_count {
            queue.jobs.pop_front().map(|job| {
                self.granted.fetch_add(1, Ordering::AcqRel);
                (
                    job.id,
                    GrantedWrite {
                        request: job.request,
                        _slot: WriterSlot(Arc::clone(self)),
                    },
                )
            })
        } else {
            None
        };
        let queued = queue.jobs.len();
        DB_WRITE_POOL_METRICS
            .queued
            .store(queued, Ordering::Release);
        let drained = (queue.closed || failed) && queued == 0;
        (next, rejected, drained)
    }

    fn run(self: Arc<Self>, pool: WorkerPool<GrantedWrite>) -> io::Result<()> {
        loop {
            let (next, rejected, drained) = self.take_next();
            for (id, code) in rejected {
                if request_control::reject_pending(&id, code).is_err() {
                    self.failed.store(true, Ordering::Release);
                }
                DB_WRITE_POOL_METRICS
                    .completed
                    .fetch_add(1, Ordering::AcqRel);
            }
            match next {
                Some((id, granted)) => {
                    if let Err((id, code)) = pool.try_send(id, granted) {
                        self.failed.store(true, Ordering::Release);
                        let _ = request_control::reject_pending(&id, code);
                        DB_WRITE_POOL_METRICS
                            .completed
                            .fetch_add(1, Ordering::AcqRel);
                    }
                }
                None if !drained => {
                    let queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = self
                        .ready
                        .wait_timeout(queue, Duration::from_millis(25))
                        .unwrap_or_else(|e| e.into_inner());
                }
                None => {}
            }
            if drained {
                break;
            }
        }
        if self.failed.load(Ordering::Acquire) {
            let ready = {
                let (lock, cv) = &*pool.shared;
                let mut queue = lock.lock().unwrap_or_else(|e| e.into_inner());
                queue.closed = true;
                cv.notify_all();
                std::mem::take(&mut queue.items)
            };
            for (id, _granted) in ready {
                let _ = request_control::reject_pending(&id, "UNAVAILABLE");
                DB_WRITE_POOL_METRICS
                    .completed
                    .fetch_add(1, Ordering::AcqRel);
            }
        }
        pool.shutdown()
            .map_err(|error| io::Error::other(error.to_string()))
    }
}
