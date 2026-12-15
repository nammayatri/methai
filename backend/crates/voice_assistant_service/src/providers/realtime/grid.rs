//! Grid's /realtime (OpenAI Realtime, beta events): the key is added here.

use std::time::Duration;

use axum::http::StatusCode;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Error, client::IntoClientRequest, http::HeaderValue},
};

use super::Upstream;
use crate::common::{Ctx, Failure, Result, key};

pub async fn connect(ctx: &Ctx, model: &str) -> Result<Upstream> {
    let key = key(&ctx.cfg.grid_key, "Grid")?;
    let url = format!("{}/realtime?model={model}", ctx.cfg.grid_base_url.replacen("http", "ws", 1));
    let internal = |e: String| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, e);
    let mut req = url.into_client_request().map_err(|e| internal(format!("Grid realtime URL: {e}")))?;
    let headers = req.headers_mut();
    headers.insert("Authorization", HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| internal("Grid key isn't a valid header".into()))?);
    // Beta event format (top-level turn_detection): what Grid's realtime models take.
    headers.insert("OpenAI-Beta", HeaderValue::from_static("realtime=v1"));
    match tokio::time::timeout(Duration::from_secs(10), connect_async(req)).await {
        Ok(Ok((ws, _))) => Ok(ws),
        // Grid's 429: every parallel slot of the key is in use.
        Ok(Err(Error::Http(res))) if res.status().as_u16() == 429 => {
            Err(Failure::new(StatusCode::SERVICE_UNAVAILABLE, "Grid realtime: all of the key's slots are in use"))
        }
        Ok(Err(Error::Http(res))) => Err(Failure::new(StatusCode::BAD_GATEWAY, format!("Grid realtime: HTTP {}", res.status().as_u16()))),
        Ok(Err(e)) => Err(Failure::upstream("Grid realtime", e)),
        Err(_) => Err(Failure::new(StatusCode::GATEWAY_TIMEOUT, "Grid realtime: no answer in 10 s")),
    }
}
