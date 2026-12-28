use super::store::Redis;
use crate::{common::log, environment::RateLimitOptions};

/// Voice sessions per user: one count each in Redis, shared by all pods, which goes away
/// `limitResetTimeInSec` after the first session.
pub struct Sessions {
    limit: u32,
    secs: u64,
    redis: Redis,
}

fn key(user: &str) -> String {
    format!("BAP:VoiceAssistant:sessions:{{{user}}}")
}

impl Sessions {
    /// None when the limit is 0 (off).
    pub fn new(o: &RateLimitOptions, redis: Redis) -> Option<Self> {
        (o.limit != 0).then(|| Self { limit: o.limit, secs: o.limit_reset_time_in_sec.max(1), redis })
    }

    pub async fn connect(&self) {
        match self.redis.connect().await {
            Ok(()) => log("session limit in redis"),
            Err(e) => log(&format!("session limit: can't use redis, sessions go through uncounted until it answers: {e}")),
        }
    }

    /// Ok when the user may start another session, or Err(seconds until they can). Lets them through if
    /// Redis fails: a broken limiter must not lock every rider out.
    pub async fn check(&self, user: &str) -> Result<(), u64> {
        match self.redis.wait(&key(user), self.limit).await {
            Ok(0) => Ok(()),
            Ok(secs) => Err(secs),
            Err(e) => {
                log(&format!("session limit: redis error, letting it through: {e}"));
                Ok(())
            }
        }
    }

    /// Counts a session that did start (one the model refused costs the user nothing).
    pub async fn count(&self, user: &str) {
        if let Err(e) = self.redis.add(&key(user), self.secs).await {
            log(&format!("session limit: redis error, session not counted: {e}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn pod(limit: u32, url: &str, cluster: bool) -> Option<Sessions> {
        Sessions::new(&RateLimitOptions { limit, limit_reset_time_in_sec: 3 }, Redis::new(url, cluster))
    }

    #[tokio::test]
    async fn zero_is_off_and_no_redis_lets_everyone_through() {
        assert!(pod(0, "redis://127.0.0.1:1", false).is_none());
        for cluster in [false, true] {
            let pod = pod(1, "redis://127.0.0.1:1", cluster).unwrap();
            for _ in 0..2 {
                assert_eq!(pod.check("a").await, Ok(()));
                pod.count("a").await;
            }
        }
    }

    /// Two pods, 2 sessions in 3 seconds. Against a local Redis (REDIS_TEST_URL) and a local cluster
    /// (REDIS_CLUSTER_TEST_URL); skipped without.
    #[tokio::test]
    async fn pods_share_the_count_in_redis_and_in_a_cluster() {
        for (name, cluster) in [("REDIS_TEST_URL", false), ("REDIS_CLUSTER_TEST_URL", true)] {
            let Ok(url) = std::env::var(name) else { continue };
            let (a, b) = (pod(2, &url, cluster).unwrap(), pod(2, &url, cluster).unwrap());
            let user = format!("test-{}", fastrand::u64(..));
            assert_eq!(a.check(&user).await, Ok(()));
            a.count(&user).await;
            tokio::time::sleep(Duration::from_millis(1500)).await;
            assert_eq!(b.check(&user).await, Ok(()));
            b.count(&user).await;
            assert!(matches!(a.check(&user).await, Err(1..=2)));
            assert!(matches!(b.check(&user).await, Err(1..=2)));
            assert_eq!(a.check(&format!("{user}-other")).await, Ok(()));
            // 3 seconds after the first session, not the second.
            tokio::time::sleep(Duration::from_millis(1900)).await;
            assert_eq!(a.check(&user).await, Ok(()));
        }
    }
}
