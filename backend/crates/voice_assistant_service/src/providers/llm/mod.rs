//! One agent step: the app's chat-completions body (instructions, screen, tools) goes to the model's
//! provider unchanged, and its answer (a reply or tool calls) comes back unchanged.

mod grid;

use std::time::Duration;

use axum::http::StatusCode;
use serde_json::{Value, json};

use crate::common::{Ctx, Failure, Result};

/// The models the apps use, all on Grid (the same request format for each; only `model` differs).
pub const MODELS: &[(&str, &str)] = &[
    ("ming-3", "Grid: Ming 3, hears audio too (2-4 s a step)"),
    ("open-large", "Grid LLM: GLM 5.3 / MiMo v2.6 Pro (2.6-5.5 s a step)"),
    ("glm-latest", "Grid LLM: GLM 5.3"),
    ("open-fast", "Grid LLM: DeepSeek V4.1 Flash, at times served by Gemma 4"),
];

/// A provider's answer, passed back to the app with the provider's status.
pub struct Step {
    pub status: StatusCode,
    pub answer: Value,
}

pub async fn step(ctx: &Ctx, body: &Value) -> Result<Step> {
    grid::chat(ctx, body).await
}

/// "name(args), …" for the tool calls in an answer, else its text: what the log line shows.
pub fn summary(answer: &Value) -> String {
    let msg = &answer["choices"][0]["message"];
    match msg["tool_calls"].as_array() {
        Some(calls) if !calls.is_empty() => calls
            .iter()
            .map(|c| format!("{}({})", c["function"]["name"].as_str().unwrap_or("?"), c["function"]["arguments"].as_str().unwrap_or("")))
            .collect::<Vec<_>>()
            .join(", "),
        _ => match msg.get("content") {
            Some(content) => content.to_string(),
            None => answer.to_string().chars().take(200).collect(),
        },
    }
}

async fn forward(ctx: &Ctx, what: &str, url: &str, key: &str, body: &Value) -> Result<Step> {
    let res = ctx.http.post(url).bearer_auth(key).timeout(Duration::from_secs(60)).json(body).send().await.map_err(|e| Failure::upstream(what, e))?;
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let text = res.text().await.unwrap_or_default();
    let answer =
        serde_json::from_str(&text).unwrap_or_else(|_| json!({ "error": { "message": format!("{what}: {}", text.chars().take(300).collect::<String>()) } }));
    Ok(Step { status, answer })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summarises_tool_calls() {
        let answer = json!({ "choices": [{ "message": { "tool_calls": [
            { "function": { "name": "press_element", "arguments": "{\"id\":\"btn_online\"}" } },
            { "function": { "name": "type_text", "arguments": "{}" } },
        ] } }] });
        assert_eq!(summary(&answer), "press_element({\"id\":\"btn_online\"}), type_text({})");
    }

    #[test]
    fn summarises_a_reply() {
        assert_eq!(summary(&json!({ "choices": [{ "message": { "content": "Done" } }] })), "\"Done\"");
        assert_eq!(summary(&json!({ "choices": [{ "message": { "tool_calls": [], "content": "Hi" } }] })), "\"Hi\"");
    }

    #[test]
    fn summarises_an_error_body() {
        let answer = json!({ "error": { "message": "budget_exceeded" } });
        assert_eq!(summary(&answer), answer.to_string());
    }
}
