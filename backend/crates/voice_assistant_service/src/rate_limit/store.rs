use redis::{AsyncCommands, Script, aio::ConnectionManager, cluster_async::ClusterConnection};

/// Checks a sliding window and counts the hit in one step, so two requests at the same moment can't
/// both slip under the limit. KEYS: previous window, current window. ARGV: limit, weight of the
/// previous window, expiry. Returns 1 when allowed.
const HIT: &str = r"
local prev = tonumber(redis.call('GET', KEYS[1]) or '0')
local curr = tonumber(redis.call('GET', KEYS[2]) or '0')
if math.floor(prev * tonumber(ARGV[2])) + curr < tonumber(ARGV[1]) then
  redis.call('INCR', KEYS[2])
  redis.call('EXPIRE', KEYS[2], ARGV[3])
  return 1
end
return 0
";

/// A single Redis or a Redis Cluster (keys carry a {rider} hash tag, so both windows sit on one node).
#[derive(Clone)]
pub enum Redis {
    Single(ConnectionManager),
    Cluster(ClusterConnection),
}

impl Redis {
    pub async fn connect(url: &str, cluster: bool) -> redis::RedisResult<Self> {
        let mut redis = if cluster {
            Self::Cluster(redis::cluster::ClusterClient::new(vec![url])?.get_async_connection().await?)
        } else {
            Self::Single(redis::Client::open(url)?.get_connection_manager().await?)
        };
        redis.ping().await?;
        Ok(redis)
    }

    async fn ping(&mut self) -> redis::RedisResult<()> {
        match self {
            Self::Single(c) => c.ping::<String>().await.map(drop),
            Self::Cluster(c) => c.ping::<String>().await.map(drop),
        }
    }

    pub async fn hit(&self, prev_key: &str, curr_key: &str, limit: u32, weight: f64, expire_secs: u64) -> redis::RedisResult<bool> {
        let script = Script::new(HIT);
        let mut call = script.key(prev_key);
        call.key(curr_key).arg(limit).arg(weight).arg(expire_secs);
        let allowed: i32 = match self {
            Self::Single(c) => call.invoke_async(&mut c.clone()).await?,
            Self::Cluster(c) => call.invoke_async(&mut c.clone()).await?,
        };
        Ok(allowed == 1)
    }
}
