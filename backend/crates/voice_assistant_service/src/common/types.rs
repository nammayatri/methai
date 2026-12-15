//! Types shared by every route and provider: the request context and the error a call ends with.

use std::sync::Arc;

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::environment::Config;

#[derive(Clone)]
pub struct Ctx {
    pub cfg: Arc<Config>,
    pub http: reqwest::Client,
}

pub fn error_json(status: StatusCode, message: &str) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": { "message": message } })))
}

#[derive(Debug)]
pub struct Failure {
    pub status: StatusCode,
    pub message: String,
}

impl Failure {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
    pub fn upstream(what: &str, e: impl std::fmt::Display) -> Self {
        Self::new(StatusCode::BAD_GATEWAY, format!("{what} not reachable: {e}"))
    }
    pub fn no_key(provider: &str) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, format!("No {provider} key"))
    }
}

pub type Result<T> = std::result::Result<T, Failure>;

pub fn key<'a>(key: &'a Option<String>, provider: &str) -> Result<&'a str> {
    key.as_deref().ok_or_else(|| Failure::no_key(provider))
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        error_json(self.status, &self.message).into_response()
    }
}
