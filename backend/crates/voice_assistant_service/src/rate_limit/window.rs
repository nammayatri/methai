use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use super::store::Redis;
use crate::{common::log, environment::RateLimitOptions};

/// Namma Yatri's sliding window limiter (mobility-core Kernel.Utils.SlidingWindowLimiter), one key per
/// user in Redis: a hit is allowed when hits in the previous window, weighted by how much of it is still
/// inside the last `limitResetTimeInSec`, plus hits in the current window stay under `limit`.
pub struct Window {
    limit: u32,
    secs: u64,
    redis: Arc<Redis>,
}

fn key(user: &str) -> String {
    format!("BAP:VoiceAssistant:api:{{{user}}}:hitsCount")
}

impl Window {
    /// None when the limit is 0 (off).
    pub fn new(o: &RateLimitOptions, redis: Arc<Redis>) -> Option<Self> {
        (o.limit != 0).then(|| Self { limit: o.limit, secs: o.limit_reset_time_in_sec.max(1), redis })
    }

    /// Ok, or Err(seconds to tell the user to wait). Lets the request through if Redis fails: a broken
    /// limiter must not lock every user out.
    pub async fn hit(&self, user: &str) -> Result<(), u64> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        self.hit_at(user, now).await
    }

    async fn hit_at(&self, user: &str, now: u64) -> Result<(), u64> {
        let weight = 1.0 - (now % self.secs) as f64 / self.secs as f64;
        match self.redis.hit(&key(user), self.limit, now / self.secs, weight, self.secs * 2).await {
            Ok(true) => Ok(()),
            Ok(false) => Err(self.secs),
            Err(e) => {
                log(&format!("api limit: redis error, letting it through: {e}"));
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pod(limit: u32, url: &str, cluster: bool) -> Option<Window> {
        Window::new(&RateLimitOptions { limit, limit_reset_time_in_sec: 60 }, Arc::new(Redis::new(url, cluster)))
    }

    #[tokio::test]
    async fn zero_is_off_and_no_redis_lets_everyone_through() {
        assert!(pod(0, "redis://127.0.0.1:1", false).is_none());
        let pod = pod(1, "redis://127.0.0.1:1", false).unwrap();
        for _ in 0..2 {
            assert_eq!(pod.hit("a").await, Ok(()));
        }
    }

    /// Two pods, 10 a minute. Against a local Redis (REDIS_TEST_URL) and a local cluster
    /// (REDIS_CLUSTER_TEST_URL); skipped without.
    #[tokio::test]
    async fn pods_share_the_window_in_redis_and_in_a_cluster() {
        for (name, cluster) in [("REDIS_TEST_URL", false), ("REDIS_CLUSTER_TEST_URL", true)] {
            let Ok(url) = std::env::var(name) else { continue };
            let (a, b) = (pod(10, &url, cluster).unwrap(), pod(10, &url, cluster).unwrap());
            let user = format!("test-{}", fastrand::u64(..));
            let minute = 6000;
            for _ in 0..5 {
                assert_eq!(a.hit_at(&user, minute).await, Ok(()));
                assert_eq!(b.hit_at(&user, minute + 59).await, Ok(()));
            }
            assert_eq!(a.hit_at(&user, minute + 59).await, Err(60));
            assert_eq!(a.hit_at(&format!("{user}-other"), minute).await, Ok(()));
            // The next minute has just started: all 10 still count. Half way through, 5 do.
            assert_eq!(b.hit_at(&user, minute + 60).await, Err(60));
            for _ in 0..5 {
                assert_eq!(b.hit_at(&user, minute + 90).await, Ok(()));
            }
            assert_eq!(a.hit_at(&user, minute + 90).await, Err(60));
            // Two minutes later the first one is forgotten.
            assert_eq!(a.hit_at(&user, minute + 180).await, Ok(()));
        }
    }
}
