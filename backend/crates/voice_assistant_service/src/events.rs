use std::time::Duration;

use rdkafka::{
    ClientConfig,
    producer::{FutureProducer, FutureRecord},
    util::Timeout,
};
use serde_json::{Value, json};
use tokio::time::Instant;

use crate::common::{log, now_secs};

#[derive(Debug)]
pub struct SessionStats {
    started: Instant,
    started_at: u64,
    first_audio_ms: Option<u64>,
    user_turns: u32,
    responses: u32,
    tool_calls: u32,
    errors: u32,
    last_error: String,
    model_close: Option<(u16, String)>,
    context: String,
    app_version: Option<String>,
}

impl Default for SessionStats {
    fn default() -> Self {
        Self {
            started: Instant::now(),
            started_at: now_secs(),
            first_audio_ms: None,
            user_turns: 0,
            responses: 0,
            tool_calls: 0,
            errors: 0,
            last_error: String::new(),
            model_close: None,
            context: "Unmarked".to_string(),
            app_version: None,
        }
    }
}

impl SessionStats {
    pub fn on_model_text(&mut self, text: &str) {
        match event_type(text) {
            Some("response.audio.delta" | "response.output_audio.delta") => {
                self.first_audio_ms.get_or_insert(self.started.elapsed().as_millis() as u64);
            }
            Some("input_audio_buffer.committed") => self.user_turns += 1,
            Some("response.done") => {
                self.responses += 1;
                let done: Value = serde_json::from_str(text).unwrap_or_default();
                let calls = done["response"]["output"].as_array().map_or(0, |items| items.iter().filter(|i| i["type"] == "function_call").count());
                self.tool_calls += calls as u32;
            }
            Some("error") => {
                self.errors += 1;
                let error: Value = serde_json::from_str(text).unwrap_or_default();
                self.last_error = error["error"]["message"].as_str().unwrap_or_default().chars().take(300).collect();
            }
            _ => {}
        }
    }

    pub fn on_model_close(&mut self, code: u16, reason: &str) {
        self.model_close = Some((code, reason.chars().take(300).collect()));
    }

    /// Where the session's app context came from (City, Default, App, Unmarked) and the app's version.
    pub fn on_instructions(&mut self, context: &str, app_version: Option<String>) {
        self.context = context.to_string();
        self.app_version = app_version.map(|v| v.chars().take(40).collect());
    }

    pub fn to_event(&self, who: &Who, model: &str, end_reason: &str) -> Value {
        json!({
            "event_id": format!("{:016x}", fastrand::u64(..)),
            "started_at": self.started_at,
            "rider_id": who.id,
            "app": who.app,
            "city_id": who.city.unwrap_or_default(),
            "app_version": self.app_version.as_deref().unwrap_or_default(),
            "context": self.context,
            "model": model,
            "end_reason": end_reason,
            "duration_ms": self.started.elapsed().as_millis() as u64,
            "first_audio_ms": self.first_audio_ms,
            "user_turns": self.user_turns,
            "responses": self.responses,
            "tool_calls": self.tool_calls,
            "errors": self.errors,
            "last_error": self.last_error,
            "model_close_code": self.model_close.as_ref().map(|(code, _)| code),
            "model_close_reason": self.model_close.as_ref().map_or("", |(_, reason)| reason.as_str()),
            "pod": std::env::var("HOSTNAME").unwrap_or_default(),
        })
    }
}

/// Who the session was for: the person's id, which app (rider or driver) and their city.
pub struct Who<'a> {
    pub id: &'a str,
    pub app: &'a str,
    pub city: Option<&'a str>,
}

fn event_type(text: &str) -> Option<&str> {
    let after_key = &text[text.find("\"type\"")? + 6..];
    let after_colon = after_key.trim_start().strip_prefix(':')?.trim_start().strip_prefix('"')?;
    after_colon.split('"').next()
}

#[derive(Clone)]
pub struct Publisher {
    producer: Option<FutureProducer>,
    topic: String,
}

impl Publisher {
    pub fn new(brokers: Option<&str>, topic: &str) -> Self {
        let producer = brokers.and_then(|brokers| {
            let created = ClientConfig::new()
                .set("bootstrap.servers", brokers)
                .set("client.id", "voice-assistant-service")
                .set("compression.type", "lz4")
                .set("message.timeout.ms", "10000")
                .create();
            match created {
                Ok(producer) => {
                    log(&format!("session events to kafka topic {topic}"));
                    Some(producer)
                }
                Err(e) => {
                    log(&format!("session events off: can't set up kafka ({e})"));
                    None
                }
            }
        });
        Self { producer, topic: topic.to_string() }
    }

    pub fn publish(&self, key: String, event: Value) {
        let Some(producer) = self.producer.clone() else { return };
        let topic = self.topic.clone();
        tokio::spawn(async move {
            let payload = event.to_string();
            let record = FutureRecord::to(&topic).key(&key).payload(&payload);
            if let Err((e, _)) = producer.send(record, Timeout::After(Duration::from_secs(5))).await {
                log(&format!("session event not sent to {topic}: {e}"));
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_event_type_with_or_without_spaces() {
        assert_eq!(event_type(r#"{"type":"response.done","response":{}}"#), Some("response.done"));
        assert_eq!(event_type(r#"{ "type" : "error" }"#), Some("error"));
        assert_eq!(event_type(r#"{"event_id":"e1","type":"response.output_audio.delta","delta":"AAAA"}"#), Some("response.output_audio.delta"));
        assert_eq!(event_type("not json"), None);
        assert_eq!(event_type(r#"{"type":5}"#), None);
    }

    #[test]
    fn counts_turns_replies_tool_calls_and_errors() {
        let mut s = SessionStats::default();
        s.on_model_text(r#"{"type":"response.output_audio.delta","delta":"AAAA"}"#);
        s.on_model_text(r#"{"type":"response.output_audio.delta","delta":"BBBB"}"#);
        s.on_model_text(r#"{"type":"input_audio_buffer.committed"}"#);
        s.on_model_text(r#"{"type":"response.done","response":{"output":[{"type":"function_call","name":"press"},{"type":"message"}]}}"#);
        s.on_model_text(r#"{"type":"response.done","response":{"output":[{"type":"message"}]}}"#);
        s.on_model_text(r#"{"type":"error","error":{"message":"a response is already in progress"}}"#);
        s.on_model_close(1011, "timed out during opening handshake");
        s.on_instructions("City", Some("3.6.1".into()));

        let e = s.to_event(&Who { id: "r1", app: "rider", city: Some("c1") }, "ming-3", "ModelClosed");
        assert!(e["first_audio_ms"].is_u64());
        assert_eq!(e["user_turns"], 1);
        assert_eq!(e["responses"], 2);
        assert_eq!(e["tool_calls"], 1);
        assert_eq!(e["errors"], 1);
        assert_eq!(e["last_error"], "a response is already in progress");
        assert_eq!(e["model_close_code"], 1011);
        assert_eq!(e["model_close_reason"], "timed out during opening handshake");
        assert_eq!(e["rider_id"], "r1");
        assert_eq!(e["model"], "ming-3");
        assert_eq!(e["end_reason"], "ModelClosed");
        assert_eq!(e["event_id"].as_str().map(str::len), Some(16));
        assert_eq!(e["app"], "rider");
        assert_eq!(e["city_id"], "c1");
        assert_eq!(e["context"], "City");
        assert_eq!(e["app_version"], "3.6.1");
    }

    #[test]
    fn a_quiet_session_has_no_first_audio_and_no_close() {
        let e = SessionStats::default().to_event(&Who { id: "d1", app: "driver", city: None }, "juspay-sts", "AppClosed");
        assert!(e["first_audio_ms"].is_null());
        assert_eq!(e["city_id"], "");
        assert_eq!(e["context"], "Unmarked");
        assert_eq!(e["app_version"], "");
        assert!(e["model_close_code"].is_null());
        assert_eq!(e["model_close_reason"], "");
        assert_eq!(e["tool_calls"], 0);
    }

    #[test]
    fn no_brokers_means_nothing_is_sent() {
        Publisher::new(None, "voice-assistant-sessions").publish("r1".into(), json!({}));
    }
}
