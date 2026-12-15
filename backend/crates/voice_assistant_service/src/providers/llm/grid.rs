//! Grid (grid.ai.juspay.net): OpenAI-compatible chat completions, the key added here.

use serde_json::Value;

use super::{Step, forward};
use crate::common::{Ctx, Result, key};

pub async fn chat(ctx: &Ctx, body: &Value) -> Result<Step> {
    let key = key(&ctx.cfg.grid_key, "Grid")?;
    forward(ctx, "Grid", &format!("{}/chat/completions", ctx.cfg.grid_base_url), key, body).await
}
