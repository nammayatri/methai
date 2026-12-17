mod common;
mod domain;
mod environment;
mod events;
mod middleware;
mod prompts;
mod providers;
mod rate_limit;
mod server;

use std::{sync::Arc, time::Duration};

use common::log;
use environment::Config;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Values already set in the environment win over .env.
    dotenvy::dotenv().ok();
    let cfg = Arc::new(Config::from_env()?);
    let http = reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).pool_max_idle_per_host(256).build()?;
    let router = server::router(cfg.clone(), http).await;

    let listener = tokio::net::TcpListener::bind(("0.0.0.0", cfg.port)).await?;
    let key = if cfg.grid_key.is_some() { "key" } else { "NO KEY" };
    log(&format!("voice assistant service on :{} (auth {:?}; grid {key})", cfg.port, cfg.auth));
    axum::serve(listener, router).await?;
    Ok(())
}
