//! One agent step: the app's chat-completions body (instructions, screen, tools) goes to the model's
//! provider unchanged, and its answer (a reply or tool calls) comes back unchanged.

mod grid;

use std::time::Duration;

use axum::http::StatusCode;
use serde_json::{Value, json};

use crate::common::{Ctx, Failure, Result};

/// A provider's answer, passed back to the app with the provider's status.
pub struct Step {
    pub status: StatusCode,
    pub answer: Value,
}

pub async fn step(ctx: &Ctx, body: &Value) -> Result<Step> {
    grid::chat(ctx, body).await
}

/// "name(args), …" for the tool calls in an answer, else its text: what the log line shows.
/// Bounded and single-line: arguments/content are user-influenced text going to retained logs.
pub fn summary(answer: &Value) -> String {
    let msg = &answer["choices"][0]["message"];
    let out = match msg["tool_calls"].as_array() {
        Some(calls) if !calls.is_empty() => calls
            .iter()
            .map(|c| format!("{}({})", c["function"]["name"].as_str().unwrap_or("?"), c["function"]["arguments"].as_str().unwrap_or("")))
            .collect::<Vec<_>>()
            .join(", "),
        _ => match msg.get("content") {
            Some(content) => content.to_string(),
            None => answer.to_string().chars().take(200).collect(),
        },
    };
    out.chars().take(300).collect::<String>().replace('\n', " ")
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
    fn summary_is_bounded_and_single_line_for_logs() {
        let big = "x".repeat(5000);
        let with_args = json!({ "choices": [{ "message": { "tool_calls": [
            { "function": { "name": "type_text", "arguments": big } },
        ] } }] });
        assert!(summary(&with_args).len() <= 300);
        let with_content = json!({ "choices": [{ "message": { "content": "line1\nline2\n".repeat(200) } }] });
        let logged = summary(&with_content);
        assert!(logged.len() <= 300);
        assert!(!logged.contains('\n'));
    }

    #[test]
    fn summarises_an_error_body() {
        let answer = json!({ "error": { "message": "budget_exceeded" } });
        assert_eq!(summary(&answer), answer.to_string());
    }
}
