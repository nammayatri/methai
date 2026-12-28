use std::{
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use moka::future::Cache;

use crate::environment::RateLimitOptions;

/// Namma Yatri's sliding window limiter (mobility-core Kernel.Utils.SlidingWindowLimiter): a hit is
/// allowed when hits in the previous window, weighted by how much of it is still inside the last
/// `limitResetTimeInSec`, plus hits in the current window stay under `limit`.
pub struct Window {
    limit: u32,
    secs: u64,
    memory: Cache<String, Arc<Mutex<Counts>>>,
}

/// Counts for one rider, on this pod.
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
    pub fn new(o: &RateLimitOptions) -> Option<Self> {
        if o.limit == 0 {
            return None;
        }
        let secs = o.limit_reset_time_in_sec.max(1);
        let memory = Cache::builder().max_capacity(500_000).time_to_idle(Duration::from_secs(secs * 2)).build();
        Some(Self { limit: o.limit, secs, memory })
    }

    /// Ok, or Err(seconds to tell the rider to wait).
    pub async fn hit(&self, rider: &str) -> Result<(), u64> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let frame = now / self.secs;
        let weight = 1.0 - (now % self.secs) as f64 / self.secs as f64;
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
        assert!(Window::new(&opts(0)).is_none());
        let w = Window::new(&opts(2)).unwrap();
        assert!(w.hit("a").await.is_ok());
        assert!(w.hit("a").await.is_ok());
        assert_eq!(w.hit("a").await, Err(60));
        assert!(w.hit("b").await.is_ok());
    }
}
