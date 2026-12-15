//! Rate limits, done the Namma Yatri way (mobility-core's sliding window, counts in Redis, 429
//! HITS_LIMIT_EXCEED) so they hold across all pods. Without REDIS_URL the counts stay in memory.
//! - per user (rider or driver): all routes together (`window.rs`, counts in `store.rs`)
//! - realtime: open sockets per user, and per pod (each holds one of the Grid key's parallel slots)
pub mod middleware;
mod open;
mod store;
mod window;

use std::sync::Arc;

pub use open::OpenPerKey;
use store::Redis;
use tokio::sync::Semaphore;
pub use window::Window;

use crate::{
    common::log,
    environment::{Limits, Realtime},
};

pub struct RateLimits {
    pub all: Option<Window>,
    pub realtime_per_user: OpenPerKey,
    /// Realtime sockets open on this pod (0 in the config means no cap).
    pub realtime_open: Arc<Semaphore>,
}

impl RateLimits {
    pub async fn new(l: &Limits, rt: &Realtime) -> Self {
        let redis = match &l.redis_url {
            Some(url) => match Redis::connect(url, l.redis_cluster).await {
                Ok(r) => {
                    log(&format!("rate limits in redis{}", if l.redis_cluster { " (cluster)" } else { "" }));
                    Some(r)
                }
                Err(e) => {
                    log(&format!("rate limits: can't reach redis ({e}); counting in memory on this pod"));
                    None
                }
            },
            None => None,
        };
        Self {
            all: Window::new("api", &l.api, redis),
            realtime_per_user: OpenPerKey::new(rt.max_per_user),
            realtime_open: Arc::new(Semaphore::new(if rt.max_open == 0 { Semaphore::MAX_PERMITS } else { rt.max_open as usize })),
        }
    }
}
