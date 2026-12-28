//! Rate limits; over one, the answer is Namma Yatri's 429 HITS_LIMIT_EXCEED.
//! - voice sessions per user (rider or driver): one count each in Redis, shared by all pods
//!   (`sessions.rs`, `store.rs`); without REDIS_URL each pod counts its own
//! - requests per user, all routes together: a sliding window in this pod's memory (`window.rs`)
//! - realtime: open sockets per user, and per pod (each holds one of the Grid key's parallel slots)
pub mod middleware;
mod open;
mod sessions;
mod store;
mod window;

use std::sync::Arc;

pub use open::OpenPerKey;
pub use sessions::Sessions;
use store::Redis;
use tokio::sync::Semaphore;
pub use window::Window;

use crate::{
    common::log,
    environment::{Limits, Realtime},
};

pub struct RateLimits {
    pub all: Option<Window>,
    pub sessions: Option<Sessions>,
    pub realtime_per_user: OpenPerKey,
    /// Realtime sockets open on this pod (0 in the config means no cap).
    pub realtime_open: Arc<Semaphore>,
}

impl RateLimits {
    pub async fn new(l: &Limits, rt: &Realtime) -> Self {
        let redis = match &l.redis_url {
            Some(url) => match Redis::connect(url, l.redis_cluster).await {
                Ok(r) => {
                    log(&format!("session limit in redis{}", if l.redis_cluster { " (cluster)" } else { "" }));
                    Some(r)
                }
                Err(e) => {
                    log(&format!("session limit: can't use redis ({e}); counting in memory on this pod"));
                    None
                }
            },
            None => None,
        };
        Self {
            all: Window::new(&l.api),
            sessions: Sessions::new(&l.sessions, redis),
            realtime_per_user: OpenPerKey::new(rt.max_per_user),
            realtime_open: Arc::new(Semaphore::new(if rt.max_open == 0 { Semaphore::MAX_PERMITS } else { rt.max_open as usize })),
        }
    }
}
