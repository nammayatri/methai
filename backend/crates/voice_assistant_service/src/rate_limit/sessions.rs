use std::{
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};

use moka::future::Cache;

use super::store::Redis;
use crate::{common::log, environment::RateLimitOptions};

/// Voice sessions per user: one count each, which goes away `limitResetTimeInSec` after the first
/// session. In Redis the count is shared by all pods; without it each pod keeps its own.
pub struct Sessions {
    limit: u32,
    secs: u64,
    redis: Option<Redis>,
    memory: Cache<String, Arc<(Instant, AtomicU32)>>,
}

fn key(user: &str) -> String {
    format!("BAP:VoiceAssistant:sessions:{{{user}}}")
}

impl Sessions {
    /// None when the limit is 0 (off).
    pub fn new(o: &RateLimitOptions, redis: Option<Redis>) -> Option<Self> {
        if o.limit == 0 {
            return None;
        }
        let secs = o.limit_reset_time_in_sec.max(1);
        let memory = Cache::builder().max_capacity(500_000).time_to_live(Duration::from_secs(secs)).build();
        Some(Self { limit: o.limit, secs, redis, memory })
    }

    /// Ok when the user may start another session, or Err(seconds until they can). Lets them through if
    /// Redis fails: a broken limiter must not lock every rider out.
    pub async fn check(&self, user: &str) -> Result<(), u64> {
        let wait = match &self.redis {
            Some(redis) => redis.wait(&key(user), self.limit).await.unwrap_or_else(|e| {
                log(&format!("session limit: redis error, letting it through: {e}"));
                0
            }),
            None => match self.memory.get(user).await {
                Some(m) if m.1.load(Ordering::Relaxed) >= self.limit => self.secs.saturating_sub(m.0.elapsed().as_secs()).max(1),
                _ => 0,
            },
        };
        if wait == 0 { Ok(()) } else { Err(wait) }
    }

    /// Counts a session that did start (one the model refused costs the user nothing).
    pub async fn count(&self, user: &str) {
        if let Some(redis) = &self.redis {
            if let Err(e) = redis.add(&key(user), self.secs).await {
                log(&format!("session limit: redis error, session not counted: {e}"));
            }
            return;
        }
        let count = self.memory.get_with(user.to_string(), async { Arc::new((Instant::now(), AtomicU32::new(0))) }).await;
        count.1.fetch_add(1, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(limit: u32, limit_reset_time_in_sec: u64) -> RateLimitOptions {
        RateLimitOptions { limit, limit_reset_time_in_sec }
    }

    /// Two "pods" with the same limit of 2 in 3 seconds.
    async fn two_then_wait_then_two_again(pod_a: Sessions, pod_b: Sessions) {
        let user = format!("test-{}", fastrand::u64(..));
        assert_eq!(pod_a.check(&user).await, Ok(()));
        pod_a.count(&user).await;
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(pod_b.check(&user).await, Ok(()));
        pod_b.count(&user).await;
        assert!(matches!(pod_a.check(&user).await, Err(1..=2)));
        assert!(matches!(pod_b.check(&user).await, Err(1..=2)));
        assert_eq!(pod_a.check(&format!("{user}-other")).await, Ok(()));
        // 3 seconds after the first session, not the second.
        tokio::time::sleep(Duration::from_millis(1900)).await;
        assert_eq!(pod_a.check(&user).await, Ok(()));
    }

    #[tokio::test]
    async fn counts_in_memory_and_zero_is_off() {
        assert!(Sessions::new(&opts(0, 60), None).is_none());
        let pod = || Sessions::new(&opts(2, 3), None).unwrap();
        let one = pod();
        let same = Sessions { memory: one.memory.clone(), ..pod() };
        two_then_wait_then_two_again(one, same).await;
    }

    /// Against a local Redis (REDIS_TEST_URL) and a local cluster (REDIS_CLUSTER_TEST_URL); skipped without.
    #[tokio::test]
    async fn pods_share_the_count_in_redis_and_in_a_cluster() {
        for (name, cluster) in [("REDIS_TEST_URL", false), ("REDIS_CLUSTER_TEST_URL", true)] {
            let Ok(url) = std::env::var(name) else { continue };
            let pod = async || Sessions::new(&opts(2, 3), Some(Redis::connect(&url, cluster).await.unwrap())).unwrap();
            two_then_wait_then_two_again(pod().await, pod().await).await;
        }
    }
}
