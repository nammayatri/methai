use std::time::Duration;

use redis::{ErrorKind, RedisError, RedisResult, Script, ScriptInvocation, aio::ConnectionManager, cluster_async::ClusterConnection};
use tokio::sync::OnceCell;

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

/// Checks a sliding window and counts the hit in one step, so two requests at the same moment can't both
/// slip under the limit. KEYS: the user's hits, a hash of window -> hits. ARGV: limit, current window,
/// weight of the previous one, expiry. Returns 1 when allowed.
const HIT: &str = r"
local hits, prev, curr = redis.call('HGETALL', KEYS[1]), 0, 0
for i = 1, #hits, 2 do
  if hits[i] == ARGV[2] then curr = tonumber(hits[i + 1])
  elseif tonumber(hits[i]) == tonumber(ARGV[2]) - 1 then prev = tonumber(hits[i + 1])
  else redis.call('HDEL', KEYS[1], hits[i]) end
end
if math.floor(prev * tonumber(ARGV[3])) + curr >= tonumber(ARGV[1]) then return 0 end
redis.call('HINCRBY', KEYS[1], ARGV[2], 1)
redis.call('EXPIRE', KEYS[1], ARGV[4])
return 1
";

/// A single Redis (or Valkey) or a cluster of them. Every script uses one key, so both work the same.
/// If it can't be reached, the next call tries again.
pub struct Redis {
    url: String,
    cluster: bool,
    connection: OnceCell<Connection>,
}

#[derive(Clone)]
enum Connection {
    Single(ConnectionManager),
    Cluster(ClusterConnection),
}

impl Redis {
    pub fn new(url: &str, cluster: bool) -> Self {
        Self { url: url.to_string(), cluster, connection: OnceCell::new() }
    }

    /// Connects ahead of the first session, so a wrong address or REDIS_CLUSTER shows at start.
    pub async fn connect(&self) -> RedisResult<()> {
        in_time(CONNECT, self.connection()).await.map(drop)
    }

    async fn connection(&self) -> RedisResult<Connection> {
        self.connection.get_or_try_init(|| open(&self.url, self.cluster)).await.cloned()
    }

    pub async fn wait(&self, key: &str, limit: u32) -> RedisResult<u64> {
        self.run(Script::new(WAIT).key(key).arg(limit)).await
    }

    pub async fn add(&self, key: &str, secs: u64) -> RedisResult<()> {
        self.run(Script::new(ADD).key(key).arg(secs)).await.map(drop)
    }

    pub async fn hit(&self, key: &str, limit: u32, window: u64, prev_weight: f64, expire_secs: u64) -> RedisResult<bool> {
        self.run(Script::new(HIT).key(key).arg(limit).arg(window).arg(prev_weight).arg(expire_secs)).await.map(|ok| ok == 1)
    }

    async fn run(&self, call: &ScriptInvocation<'_>) -> RedisResult<u64> {
        let answer = async {
            match self.connection().await? {
                Connection::Single(mut c) => call.invoke_async(&mut c).await,
                Connection::Cluster(mut c) => call.invoke_async(&mut c).await,
            }
        };
        in_time(ANSWER, answer).await
    }
}

async fn open(url: &str, cluster: bool) -> RedisResult<Connection> {
    if cluster {
        return Ok(Connection::Cluster(redis::cluster::ClusterClient::new(vec![url])?.get_async_connection().await?));
    }
    let mut c = redis::Client::open(url)?.get_connection_manager().await?;
    // One node of a cluster answers too, but only for its own share of the keys.
    let info: String = redis::cmd("INFO").arg("cluster").query_async(&mut c).await?;
    if info.contains("cluster_enabled:1") {
        return Err(RedisError::from((ErrorKind::InvalidClientConfig, "it is a cluster: set REDIS_CLUSTER=true")));
    }
    Ok(Connection::Single(c))
}

async fn in_time<T>(limit: Duration, work: impl Future<Output = RedisResult<T>>) -> RedisResult<T> {
    tokio::time::timeout(limit, work).await.unwrap_or_else(|_| Err(RedisError::from((ErrorKind::Io, "no answer in time"))))
}
