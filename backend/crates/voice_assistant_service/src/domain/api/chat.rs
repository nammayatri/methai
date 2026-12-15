use std::time::Instant;

use axum::{
    Extension, Json,
    body::Bytes,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::Value;

use crate::{
    common::{error_json, log},
    environment::AppState,
    middleware::auth::Rider,
    providers::llm,
};

/// POST /chat: one agent step. The body is an OpenAI chat-completions request (model, messages,
/// tools); the answer is the model's, unchanged.
pub async fn chat(State(s): State<AppState>, Extension(rider): Extension<Rider>, body: Bytes) -> Response {
    let t0 = Instant::now();
    let Ok(req) = serde_json::from_slice::<Value>(&body) else {
        return error_json(StatusCode::BAD_REQUEST, "Body is not JSON").into_response();
    };
    let model = req["model"].as_str().unwrap_or("").to_string();
    match llm::step(&s.ctx, &req).await {
        Ok(step) => {
            log(&format!("chat {model} {} {}ms  rider={} {}", step.status.as_u16(), t0.elapsed().as_millis(), rider.id, llm::summary(&step.answer)));
            (step.status, Json(step.answer)).into_response()
        }
        Err(f) => {
            log(&format!("chat {model} {} {}ms  rider={} {}", f.status.as_u16(), t0.elapsed().as_millis(), rider.id, f.message));
            f.into_response()
        }
    }
}
