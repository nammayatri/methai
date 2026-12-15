use std::time::Duration;

use axum::{
    extract::{Request, State},
    http::{HeaderValue, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::json;

use super::Window;
use crate::{environment::AppState, middleware::auth::Rider};

/// 429 in Namma Yatri's error shape (HitsLimitError), plus Retry-After.
pub fn too_many(retry: Duration) -> Response {
    let secs = retry.as_secs_f64().ceil().max(1.0) as u64;
    let body = json!({ "errorCode": "HITS_LIMIT_EXCEED", "errorMessage": format!("Hits limit reached. Try again in {secs} sec."), "errorPayload": {} });
    let mut res = (StatusCode::TOO_MANY_REQUESTS, axum::Json(body)).into_response();
    res.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(secs));
    res
}

async fn check(limiter: Option<&Window>, req: Request, next: Next) -> Response {
    // Runs after the login check, which puts the rider on the request.
    let rider = req.extensions().get::<Rider>().map(|r| r.id.clone()).unwrap_or_default();
    if let Some(l) = limiter
        && let Err(secs) = l.hit(&rider).await
    {
        return too_many(Duration::from_secs(secs));
    }
    next.run(req).await
}

/// Every route: API_RATE_LIMIT per rider.
pub async fn all(State(s): State<AppState>, req: Request, next: Next) -> Response {
    check(s.limits.all.as_ref(), req, next).await
}
