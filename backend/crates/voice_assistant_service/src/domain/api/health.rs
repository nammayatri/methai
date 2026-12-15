/// GET /health: no login needed.
pub async fn health() -> &'static str {
    "ok"
}
