use std::time::Duration;

use rdkafka::{
    ClientConfig,
    producer::{FutureProducer, FutureRecord},
    util::Timeout,
};
use serde_json::{Value, json};
use tokio::time::Instant;

use crate::{
    common::{log, now_secs},
    middleware::auth::App,
};

#[derive(Debug)]
pub struct SessionStats {
    /// The session's id (a random UUID, like the backend's ids): `id` in rider_sessions / driver_sessions.
    pub id: String,
    /// The model's own id for the session, to look it up on the provider's side.
    pub model_session_id: String,
    /// The rider's places the model was last sent. Personal, like the conversation: in the event only when
    /// that is recorded, and only their number is logged.
    pub past_locations: Vec<Value>,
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
    conversation: Option<Conversation>,
}

impl Default for SessionStats {
    fn default() -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            model_session_id: String::new(),
            past_locations: vec![],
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
            conversation: None,
        }
    }
}

impl SessionStats {
    /// Also keep what was said, for the event's `conversation`.
    pub fn record_conversation(&mut self) {
        self.conversation = Some(Conversation::default());
    }

    /// A text frame from the app (before our edits): records tool results and typed messages.
    pub fn on_app_text(&mut self, text: &str) {
        let at_ms = self.started.elapsed().as_millis() as u64;
        if let Some(c) = self.conversation.as_mut() {
            c.on_app_text(text, at_ms);
        }
    }

    pub fn on_model_text(&mut self, text: &str) {
        let at_ms = self.started.elapsed().as_millis() as u64;
        if let Some(c) = self.conversation.as_mut() {
            c.on_model_text(text, at_ms);
        }
        match event_type(text) {
            Some("response.audio.delta" | "response.output_audio.delta") => {
                self.first_audio_ms.get_or_insert(self.started.elapsed().as_millis() as u64);
            }
            Some("session.created" | "session.updated") if self.model_session_id.is_empty() => {
                let event: Value = serde_json::from_str(text).unwrap_or_default();
                self.model_session_id = event["session"]["id"].as_str().unwrap_or_default().chars().take(100).collect();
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

    /// Where the session's app context came from (City, Default, App, Unmarked), the app's version and
    /// the places that went with it (an update without any keeps the earlier ones).
    pub fn on_instructions(&mut self, context: &str, app_version: Option<String>, past_locations: Vec<Value>) {
        if !past_locations.is_empty() {
            self.past_locations = past_locations;
        }
        self.context = context.to_string();
        self.app_version = app_version.map(|v| v.chars().take(40).collect());
    }

    fn recorded_places(&self) -> String {
        if self.conversation.is_none() || self.past_locations.is_empty() {
            return String::new();
        }
        serde_json::to_string(&self.past_locations).unwrap_or_default()
    }

    pub fn to_event(&self, who: &Who, model: &str, end_reason: &str) -> Value {
        json!({
            "id": self.id,
            "model_session_id": self.model_session_id,
            "past_locations": self.recorded_places(),
            "started_at": self.started_at,
            who.id_column(): who.id,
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
            "conversation": self.conversation.as_ref().map(Conversation::to_json).unwrap_or_default(),
        })
    }
}

/// Who the session was for: the person's id, which app (rider or driver) and their city.
pub struct Who<'a> {
    pub id: &'a str,
    pub app: App,
    pub city: Option<&'a str>,
}

impl Who<'_> {
    /// `rider_id` in rider_sessions, `driver_id` in driver_sessions.
    fn id_column(&self) -> &'static str {
        match self.app {
            App::Rider => "rider_id",
            App::Driver => "driver_id",
        }
    }
}

/// Longest text kept per message; tool results (often screen dumps) get less.
const MAX_TEXT: usize = 2000;
const MAX_TOOL_RESULT: usize = 500;

/// Most text kept for one session's conversation (Kafka takes up to 1 MB a message).
const MAX_CONVERSATION: usize = 100_000;

/// The session's conversation, sent in its one event when it ends: what the rider said, what the
/// assistant said, the tools it called and what they returned. Never the audio or the instructions.
#[derive(Debug, Default)]
pub struct Conversation {
    messages: Vec<Value>,
    chars: usize,
    full: bool,
}

impl Conversation {
    fn on_model_text(&mut self, text: &str, at_ms: u64) {
        if let Some((role, said)) = model_message(text) {
            self.add(role, said, at_ms);
        }
    }

    fn on_app_text(&mut self, text: &str, at_ms: u64) {
        if let Some((role, said)) = app_message(text) {
            self.add(role, said, at_ms);
        }
    }

    fn add(&mut self, role: &str, text: String, at_ms: u64) {
        if self.full {
            return;
        }
        self.chars += text.chars().count();
        if self.chars > MAX_CONVERSATION {
            self.full = true;
            self.messages.push(json!({ "at_ms": at_ms, "role": "note", "text": "the rest was cut: too long" }));
            return;
        }
        self.messages.push(json!({ "at_ms": at_ms, "role": role, "text": text }));
    }

    /// The messages as a JSON array (a string, for ClickHouse's `conversation` column).
    fn to_json(&self) -> String {
        serde_json::to_string(&self.messages).unwrap_or_default()
    }
}

fn cut(text: &str, max: usize) -> String {
    text.trim().chars().take(max).collect()
}

/// What the model said or did, from one of its events: the rider's words (transcribed), the
/// assistant's spoken words, or a tool call. Only those event types are parsed.
fn model_message(text: &str) -> Option<(&'static str, String)> {
    let kind = event_type(text)?;
    let wanted = matches!(
        kind,
        "conversation.item.input_audio_transcription.completed"
            | "response.output_audio_transcript.done"
            | "response.audio_transcript.done"
            | "response.function_call_arguments.done"
    );
    if !wanted {
        return None;
    }
    let event: Value = serde_json::from_str(text).ok()?;
    let (role, said) = match kind {
        "conversation.item.input_audio_transcription.completed" => ("user", cut(event["transcript"].as_str()?, MAX_TEXT)),
        "response.function_call_arguments.done" => {
            let name = event["name"].as_str().or(event["call_id"].as_str()).unwrap_or("tool");
            ("tool_call", cut(&format!("{name} {}", event["arguments"].as_str().unwrap_or("")), MAX_TEXT))
        }
        _ => ("assistant", cut(event["transcript"].as_str()?, MAX_TEXT)),
    };
    (!said.is_empty()).then_some((role, said))
}

/// What the app added to the conversation: a tool's result, or a message the rider typed.
fn app_message(text: &str) -> Option<(&'static str, String)> {
    if event_type(text)? != "conversation.item.create" {
        return None;
    }
    let event: Value = serde_json::from_str(text).ok()?;
    let item = &event["item"];
    let (role, said) = match item["type"].as_str()? {
        "function_call_output" => ("tool_result", cut(item["output"].as_str()?, MAX_TOOL_RESULT)),
        "message" if item["role"] == "user" => {
            let parts = item["content"].as_array()?;
            let typed: Vec<&str> = parts.iter().filter_map(|p| p["text"].as_str()).collect();
            ("user_text", cut(&typed.join(" "), MAX_TEXT))
        }
        _ => return None,
    };
    (!said.is_empty()).then_some((role, said))
}

pub fn event_type(text: &str) -> Option<&str> {
    let after_key = &text[text.find("\"type\"")? + 6..];
    let after_colon = after_key.trim_start().strip_prefix(':')?.trim_start().strip_prefix('"')?;
    after_colon.split('"').next()
}

#[derive(Clone)]
pub struct Publisher {
    producer: Option<FutureProducer>,
    rider_topic: String,
    driver_topic: String,
}

impl Publisher {
    /// Rider sessions go to `rider_topic`, driver sessions to `driver_topic`.
    pub fn new(brokers: Option<&str>, rider_topic: &str, driver_topic: &str) -> Self {
        let producer = brokers.and_then(|brokers| {
            let created = ClientConfig::new()
                .set("bootstrap.servers", brokers)
                .set("client.id", "voice-assistant-service")
                .set("compression.type", "lz4")
                .set("message.timeout.ms", "10000")
                .create();
            match created {
                Ok(producer) => {
                    log(&format!("session events to kafka topics {rider_topic} and {driver_topic}"));
                    Some(producer)
                }
                Err(e) => {
                    log(&format!("session events off: can't set up kafka ({e})"));
                    None
                }
            }
        });
        Self { producer, rider_topic: rider_topic.to_string(), driver_topic: driver_topic.to_string() }
    }

    pub fn publish(&self, app: App, key: String, event: Value) {
        let Some(producer) = self.producer.clone() else { return };
        let topic = match app {
            App::Rider => self.rider_topic.clone(),
            App::Driver => self.driver_topic.clone(),
        };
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
        s.on_instructions("City", Some("3.6.1".into()), vec![]);

        let e = s.to_event(&Who { id: "r1", app: App::Rider, city: Some("c1") }, "ming-3", "ModelClosed");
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
        let id = e["id"].as_str().unwrap();
        assert_eq!(uuid::Uuid::parse_str(id).map(|u| u.get_version_num()), Ok(4));
        assert_eq!(e["city_id"], "c1");
        assert_eq!(e["context"], "City");
        assert_eq!(e["app_version"], "3.6.1");
    }

    #[test]
    fn keeps_the_models_own_session_id() {
        let mut s = SessionStats::default();
        s.on_model_text(r#"{"type":"session.created","event_id":"event_1","session":{"type":"realtime","id":"sess_1"}}"#);
        s.on_model_text(r#"{"type":"session.updated","session":{"id":"sess_2"}}"#);
        assert_eq!(s.model_session_id, "sess_1");
        let e = s.to_event(&Who { id: "r1", app: App::Rider, city: None }, "m", "AppClosed");
        assert_eq!(e["model_session_id"], "sess_1");
        assert_ne!(e["id"], "sess_1");
    }

    #[test]
    fn the_places_sent_are_kept_only_with_the_conversation() {
        let places = vec![json!({ "id": "loc_1", "name": "Majestic", "label": "Recent ride" })];
        let event = |record: bool| {
            let mut s = SessionStats::default();
            if record {
                s.record_conversation();
            }
            s.on_instructions("City", None, places.clone());
            s.on_instructions("City", None, vec![]);
            assert_eq!(s.past_locations.len(), 1);
            s.to_event(&Who { id: "r1", app: App::Rider, city: None }, "m", "AppClosed")["past_locations"].as_str().unwrap().to_string()
        };
        assert_eq!(serde_json::from_str::<Vec<Value>>(&event(true)).unwrap(), places);
        assert_eq!(event(false), "");
    }

    #[test]
    fn a_quiet_session_has_no_first_audio_and_no_close() {
        let e = SessionStats::default().to_event(&Who { id: "d1", app: App::Driver, city: None }, "juspay-sts", "AppClosed");
        assert!(e["first_audio_ms"].is_null());
        assert_eq!(e["driver_id"], "d1");
        assert!(e.get("rider_id").is_none());
        assert_eq!(e["city_id"], "");
        assert_eq!(e["context"], "Unmarked");
        assert_eq!(e["app_version"], "");
        assert!(e["model_close_code"].is_null());
        assert_eq!(e["model_close_reason"], "");
        assert_eq!(e["tool_calls"], 0);
        assert_eq!(e["model_session_id"], "");
        assert_eq!(e["past_locations"], "");
    }

    #[test]
    fn no_brokers_means_nothing_is_sent() {
        Publisher::new(None, "voice-assistant-rider-sessions", "voice-assistant-driver-sessions").publish(App::Driver, "d1".into(), json!({}));
    }

    #[test]
    fn reads_what_the_rider_and_assistant_said() {
        let user = r#"{"type":"conversation.item.input_audio_transcription.completed","item_id":"i1","transcript":" book a ride to Majestic "}"#;
        assert_eq!(model_message(user), Some(("user", "book a ride to Majestic".to_string())));
        let said = r#"{"type":"response.output_audio_transcript.done","transcript":"Opening the booking screen."}"#;
        assert_eq!(model_message(said), Some(("assistant", "Opening the booking screen.".to_string())));
        let older = r#"{"type":"response.audio_transcript.done","transcript":"Done."}"#;
        assert_eq!(model_message(older), Some(("assistant", "Done.".to_string())));
        let call = r#"{"type":"response.function_call_arguments.done","name":"press_element","call_id":"c1","arguments":"{\"id\":\"book\"}"}"#;
        assert_eq!(model_message(call), Some(("tool_call", r#"press_element {"id":"book"}"#.to_string())));
    }

    #[test]
    fn skips_audio_deltas_and_empty_text() {
        assert_eq!(model_message(r#"{"type":"response.output_audio.delta","delta":"AAAA"}"#), None);
        assert_eq!(model_message(r#"{"type":"response.output_audio_transcript.delta","delta":"Op"}"#), None);
        assert_eq!(model_message(r#"{"type":"conversation.item.input_audio_transcription.completed","transcript":"  "}"#), None);
        assert_eq!(model_message("not json"), None);
    }

    #[test]
    fn reads_tool_results_and_typed_messages_from_the_app() {
        let result = format!(r#"{{"type":"conversation.item.create","item":{{"type":"function_call_output","call_id":"c1","output":"{}"}}}}"#, "x".repeat(900));
        let (role, text) = app_message(&result).unwrap();
        assert_eq!((role, text.len()), ("tool_result", MAX_TOOL_RESULT));
        let typed = r#"{"type":"conversation.item.create","item":{"type":"message","role":"user","content":[{"type":"input_text","text":"go home"}]}}"#;
        assert_eq!(app_message(typed), Some(("user_text", "go home".to_string())));
        assert_eq!(app_message(r#"{"type":"input_audio_buffer.append","audio":"AAAA"}"#), None);
        assert_eq!(app_message(r#"{"type":"session.update","session":{"instructions":"About the user: Asha"}}"#), None);
    }

    #[test]
    fn the_conversation_goes_in_the_session_event_in_order() {
        let mut s = SessionStats::default();
        s.record_conversation();
        s.on_model_text(r#"{"type":"conversation.item.input_audio_transcription.completed","transcript":"book a ride"}"#);
        s.on_model_text(r#"{"type":"response.function_call_arguments.done","name":"press_element","arguments":"{}"}"#);
        s.on_app_text(r#"{"type":"conversation.item.create","item":{"type":"function_call_output","output":"ok"}}"#);
        s.on_model_text(r#"{"type":"response.output_audio_transcript.done","transcript":"Booking it."}"#);
        let e = s.to_event(&Who { id: "r1", app: App::Rider, city: None }, "m", "AppClosed");
        let said: Vec<Value> = serde_json::from_str(e["conversation"].as_str().unwrap()).unwrap();
        let roles: Vec<&str> = said.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["user", "tool_call", "tool_result", "assistant"]);
        assert_eq!(said[0]["text"], "book a ride");
        assert!(said[3]["at_ms"].is_u64());
        assert_eq!(e["id"], s.id.as_str());
    }

    #[test]
    fn without_transcripts_the_conversation_is_empty() {
        let mut s = SessionStats::default();
        s.on_model_text(r#"{"type":"conversation.item.input_audio_transcription.completed","transcript":"book a ride"}"#);
        assert_eq!(s.to_event(&Who { id: "r1", app: App::Rider, city: None }, "m", "AppClosed")["conversation"], "");
    }

    #[test]
    fn a_very_long_conversation_is_cut() {
        let mut c = Conversation::default();
        for i in 0..60 {
            c.add("user", "x".repeat(MAX_TEXT), i);
        }
        let said: Vec<Value> = serde_json::from_str(&c.to_json()).unwrap();
        assert_eq!(said.len(), MAX_CONVERSATION / MAX_TEXT + 1);
        assert_eq!(said.last().unwrap()["role"], "note");
    }
}
