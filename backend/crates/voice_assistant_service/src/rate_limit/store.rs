use std::time::Duration;

use redis::{ErrorKind, RedisError, RedisResult, Script, ScriptInvocation, aio::ConnectionManager, cluster_async::ClusterConnection};

/// The cluster client retries for minutes on its own; nobody waits longer than this for a count.
const ANSWER: Duration = Duration::from_millis(500);
const CONNECT: Duration = Duration::from_secs(5);

/// Seconds to wait when the count is at the limit, else 0. KEYS: the count. ARGV: limit.
const WAIT: &str = r"
if tonumber(redis.call('GET', KEYS[1]) or '0') < tonumber(ARGV[1]) then return 0 end
return math.max(redis.call('TTL', KEYS[1]), 1)
";

/// Adds one. The first one starts the clock, later ones leave it. KEYS: the count. ARGV: seconds.
const ADD: &str = r"
redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return 0
";

/// A single Redis (or Valkey) or a cluster of them. Every script uses one key, so both work the same.
#[derive(Clone)]
pub enum Redis {
    Single(ConnectionManager),
    Cluster(ClusterConnection),
}

impl Redis {
    pub async fn connect(url: &str, cluster: bool) -> RedisResult<Self> {
        let connect = async {
            Ok(if cluster {
                Self::Cluster(redis::cluster::ClusterClient::new(vec![url])?.get_async_connection().await?)
            } else {
                let mut c = redis::Client::open(url)?.get_connection_manager().await?;
                // One node of a cluster answers too, but only for its own share of the keys.
                let info: String = redis::cmd("INFO").arg("cluster").query_async(&mut c).await?;
                if info.contains("cluster_enabled:1") {
                    return Err(RedisError::from((ErrorKind::InvalidClientConfig, "it is a cluster: set REDIS_CLUSTER=true")));
                }
                Self::Single(c)
            })
        };
        let redis = in_time(CONNECT, connect).await?;
        redis.wait("BAP:VoiceAssistant:sessions:{start}", 1).await?;
        Ok(redis)
    }

    pub async fn wait(&self, key: &str, limit: u32) -> RedisResult<u64> {
        self.run(Script::new(WAIT).key(key).arg(limit)).await
    }

    pub async fn add(&self, key: &str, secs: u64) -> RedisResult<()> {
        self.run(Script::new(ADD).key(key).arg(secs)).await.map(drop)
    }

    async fn run(&self, call: &ScriptInvocation<'_>) -> RedisResult<u64> {
        let answer = async {
            match self {
                Self::Single(c) => call.invoke_async(&mut c.clone()).await,
                Self::Cluster(c) => call.invoke_async(&mut c.clone()).await,
            }
        };
        in_time(ANSWER, answer).await
    }
}

async fn in_time<T>(limit: Duration, work: impl Future<Output = RedisResult<T>>) -> RedisResult<T> {
    tokio::time::timeout(limit, work).await.unwrap_or_else(|_| Err(RedisError::from((ErrorKind::Io, "no answer in time"))))
}
