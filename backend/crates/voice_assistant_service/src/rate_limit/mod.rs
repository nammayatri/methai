//! Rate limits, counted in Redis (`store.rs`) for all pods; over one, the answer is Namma Yatri's 429
//! HITS_LIMIT_EXCEED.
//! - voice sessions per user (rider or driver): one count each (`sessions.rs`)
//! - requests per user, all routes together: a sliding window (`window.rs`)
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
        let redis = Arc::new(Redis::new(&l.redis_url, l.redis_cluster));
        let all = Window::new(&l.api, redis.clone());
        let sessions = Sessions::new(&l.sessions, redis.clone());
        if all.is_some() || sessions.is_some() {
            match redis.connect().await {
                Ok(()) => log("rate limits in redis"),
                Err(e) => log(&format!("rate limits: can't use redis, everything goes through uncounted until it answers: {e}")),
            }
        }
        Self {
            all,
            sessions,
            realtime_per_user: OpenPerKey::new(rt.max_per_user),
            realtime_open: Arc::new(Semaphore::new(if rt.max_open == 0 { Semaphore::MAX_PERMITS } else { rt.max_open as usize })),
        }
    }
}
