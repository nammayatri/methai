//! The router: which path goes to which handler (domain/api), and the layers around them.

use std::sync::Arc;

use axum::{
    Router,
    middleware::from_fn_with_state,
    routing::{get, post},
};
use tower_http::limit::RequestBodyLimitLayer;

use crate::{
    common::Ctx,
    domain::api,
    environment::{AppState, Config},
    events::Publisher,
    middleware::auth::{self, Auth},
    prompts::Prompts,
    rate_limit::{self, RateLimits},
};

pub async fn router(cfg: Arc<Config>, http: reqwest::Client) -> Router {
    let auth = Arc::new(Auth::new(cfg.auth.clone(), http.clone(), cfg.auth_cache));
    let limits = Arc::new(RateLimits::new(&cfg.limits, &cfg.realtime).await);
    let prompts = Arc::new(Prompts::new(&cfg.prompts));
    let events = Publisher::new(cfg.events.kafka_brokers.as_deref(), &cfg.events.rider_topic, &cfg.events.driver_topic);
    let state = AppState { ctx: Ctx { cfg, http }, auth, limits, prompts, events };

    Router::new()
        .route("/chat", post(api::chat::chat))
        .route("/models", get(api::models::models))
        .route("/realtime", get(api::realtime::realtime))
        // Outer layers run first: the login check, then the per-rider limit for all routes.
        .route_layer(from_fn_with_state(state.clone(), rate_limit::middleware::all))
        .route_layer(from_fn_with_state(state.clone(), auth::require_rider))
        .route("/health", get(api::health::health))
        // A step carries the screen and the conversation so far: well under 1 MB.
        .layer(RequestBodyLimitLayer::new(2 * 1024 * 1024))
        .with_state(state)
}
