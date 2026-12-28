//! Rate limits; over one, the answer is Namma Yatri's 429 HITS_LIMIT_EXCEED.
//! - voice sessions per user (rider or driver): one count each in Redis, shared by all pods
//!   (`sessions.rs`, `store.rs`)
//! - realtime: open sockets per user, and per pod (each holds one of the Grid key's parallel slots)
mod open;
mod sessions;
mod store;

use std::sync::Arc;

use axum::{
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
pub use open::OpenPerKey;
use serde_json::json;
pub use sessions::Sessions;
use store::Redis;
use tokio::sync::Semaphore;

use crate::environment::{Limits, Realtime};

/// 429 in Namma Yatri's error shape (HitsLimitError), plus Retry-After.
pub fn too_many(secs: u64) -> Response {
    let body = json!({ "errorCode": "HITS_LIMIT_EXCEED", "errorMessage": format!("Hits limit reached. Try again in {secs} sec."), "errorPayload": {} });
    let mut res = (StatusCode::TOO_MANY_REQUESTS, axum::Json(body)).into_response();
    res.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(secs));
    res
}

pub struct RateLimits {
    pub sessions: Option<Sessions>,
    pub realtime_per_user: OpenPerKey,
    /// Realtime sockets open on this pod (0 in the config means no cap).
    pub realtime_open: Arc<Semaphore>,
}

impl RateLimits {
    pub async fn new(l: &Limits, rt: &Realtime) -> Self {
        let sessions = Sessions::new(&l.sessions, Redis::new(&l.redis_url, l.redis_cluster));
        if let Some(sessions) = &sessions {
            sessions.connect().await;
        }
        Self {
            sessions,
            realtime_per_user: OpenPerKey::new(rt.max_per_user),
            realtime_open: Arc::new(Semaphore::new(if rt.max_open == 0 { Semaphore::MAX_PERMITS } else { rt.max_open as usize })),
        }
    }
}
