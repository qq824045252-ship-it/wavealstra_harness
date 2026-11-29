//! In-memory fan-out for "something changed" hints inside this process.
//!
//! One Core owns the database, so there is no cross-process delivery to keep:
//! a write that touches a domain simply tells the subscriptions currently
//! attached to this process, and the desktop pulls the fresh view again. No
//! outbox rows, no publisher worker, no retry state.

use std::sync::{Arc, Mutex};

type Subscriber = Arc<dyn Fn(&[serde_json::Value]) + Send + Sync>;

pub struct DomainNotify {
    subscribers: Mutex<Vec<Subscriber>>,
}

impl DomainNotify {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            subscribers: Mutex::new(Vec::new()),
        })
    }

    pub fn subscribe(&self, listener: Subscriber) {
        if let Ok(mut subscribers) = self.subscribers.lock() {
            subscribers.push(listener);
        }
    }

    /// Fans the notification out to whoever is listening right now. Delivery is
    /// best effort and never queued: a subscriber that is gone stays gone.
    pub fn publish(&self, events: &[serde_json::Value]) {
        if events.is_empty() {
            return;
        }
        let listeners: Vec<Subscriber> = match self.subscribers.lock() {
            Ok(subscribers) => subscribers.clone(),
            Err(_) => return,
        };
        for listener in listeners {
            listener(events);
        }
    }

    /// Kept for callers that only need to signal "work became available": with
    /// nothing persisted there is no queue to wake, so this is a no-op.
    pub fn wake(&self) {}
}

impl Default for DomainNotify {
    fn default() -> Self {
        Self {
            subscribers: Mutex::new(Vec::new()),
        }
    }
}
