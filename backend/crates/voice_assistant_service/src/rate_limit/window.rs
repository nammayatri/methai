use std::{
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use moka::future::Cache;

use super::store::Redis;
use crate::{common::log, environment::RateLimitOptions};

/// Namma Yatri's sliding window limiter (mobility-core Kernel.Utils.SlidingWindowLimiter): a hit is
/// allowed when hits in the previous window, weighted by how much of it is still inside the last
/// `limitResetTimeInSec`, plus hits in the current window stay under `limit`.
pub struct Window {
    name: &'static str,
    limit: u32,
    secs: u64,
    redis: Option<Redis>,
    memory: Cache<String, Arc<Mutex<Counts>>>,
}

/// Counts for one rider when there is no Redis (local runs; per pod).
#[derive(Default)]
struct Counts {
    frame: u64,
    prev: u64,
    curr: u64,
}

pub fn allowed(prev: u64, curr: u64, weight: f64, limit: u32) -> bool {
    (prev as f64 * weight).floor() as u64 + curr < u64::from(limit)
}

impl Window {
    /// None when the limit is 0 (off).
    pub fn new(name: &'static str, o: &RateLimitOptions, redis: Option<Redis>) -> Option<Self> {
        if o.limit == 0 {
            return None;
        }
        let secs = o.limit_reset_time_in_sec.max(1);
        let memory = Cache::builder().max_capacity(500_000).time_to_idle(Duration::from_secs(secs * 2)).build();
        Some(Self { name, limit: o.limit, secs, redis, memory })
    }

    /// Ok, or Err(seconds to tell the rider to wait). Lets the request through if Redis fails:
    /// a broken limiter must not lock every rider out.
    pub async fn hit(&self, rider: &str) -> Result<(), u64> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let frame = now / self.secs;
        let weight = 1.0 - (now % self.secs) as f64 / self.secs as f64;
        let ok = match &self.redis {
            Some(redis) => {
                let key = |f: u64| format!("BAP:VoiceAssistant:{}:{{{rider}}}:hitsCount:{f}", self.name);
                match redis.hit(&key(frame.saturating_sub(1)), &key(frame), self.limit, weight, self.secs * 2).await {
                    Ok(ok) => ok,
                    Err(e) => {
                        log(&format!("rate limit {}: redis error, letting it through: {e}", self.name));
                        true
                    }
                }
            }
            None => {
                let counts = self.memory.get_with(rider.to_string(), async { Arc::default() }).await;
                let mut c = counts.lock().unwrap_or_else(|e| e.into_inner());
                if frame != c.frame {
                    c.prev = if frame == c.frame + 1 { c.curr } else { 0 };
                    c.curr = 0;
                    c.frame = frame;
                }
                let ok = allowed(c.prev, c.curr, weight, self.limit);
                if ok {
                    c.curr += 1;
                }
                ok
            }
        };
        if ok { Ok(()) } else { Err(self.secs) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weighs_the_previous_window() {
        // 10 a minute; 10 hits last minute.
        assert!(!allowed(10, 0, 1.0, 10)); // the window just turned: all 10 still count
        assert!(allowed(10, 0, 0.5, 10)); // half way: 5 count
        assert!(!allowed(10, 5, 0.5, 10));
        assert!(allowed(10, 9, 0.0, 10)); // end of the window: none count
        assert!(!allowed(0, 10, 0.3, 10));
    }

    #[tokio::test]
    async fn counts_per_rider_in_memory_and_zero_is_off() {
        let opts = |limit| RateLimitOptions { limit, limit_reset_time_in_sec: 60 };
        assert!(Window::new("t", &opts(0), None).is_none());
        let w = Window::new("t", &opts(2), None).unwrap();
        assert!(w.hit("a").await.is_ok());
        assert!(w.hit("a").await.is_ok());
        assert_eq!(w.hit("a").await, Err(60));
        assert!(w.hit("b").await.is_ok());
    }

    /// Against a local Redis (REDIS_TEST_URL, e.g. redis://127.0.0.1:6379); skipped without one.
    #[tokio::test]
    async fn counts_in_redis() {
        let Ok(url) = std::env::var("REDIS_TEST_URL") else {
            return;
        };
        let redis = Redis::connect(&url, false).await.unwrap();
        let w = Window::new("test", &RateLimitOptions { limit: 3, limit_reset_time_in_sec: 60 }, Some(redis)).unwrap();
        let rider = format!("test-{}", fastrand::u64(..));
        for _ in 0..3 {
            assert!(w.hit(&rider).await.is_ok());
        }
        assert_eq!(w.hit(&rider).await, Err(60));
    }
}
