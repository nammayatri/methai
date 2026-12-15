use axum::{Json, extract::State};
use serde_json::{Value, json};

use crate::{environment::AppState, providers::llm};

/// GET /models: the models the apps use, and whether the Grid key is set.
pub async fn models(State(s): State<AppState>) -> Json<Value> {
    Json(json!({
        "llm": llm::MODELS.iter().map(|(name, about)| json!({ "model": name, "about": about })).collect::<Vec<_>>(),
        "keys": { "grid": s.ctx.cfg.grid_key.is_some() },
    }))
}
