use axum::{Json, extract::State};
use serde_json::{Value, json};

use crate::environment::AppState;

/// GET /models: the realtime models this deployment allows (REALTIME_MODELS), and whether the Grid key is set.
pub async fn models(State(s): State<AppState>) -> Json<Value> {
    Json(json!({
        "realtime": s.ctx.cfg.realtime.models,
        "keys": { "grid": s.ctx.cfg.grid_key.is_some() },
    }))
}
