//! Our own rules for every realtime session (REALTIME_INSTRUCTIONS, e.g. how briefly to speak),
//! added to the end of the instructions the app sends, so they can be tuned without an app release.

use serde_json::Value;

/// The app's frame with `extra` added to its session instructions, or None when there's nothing to change.
pub fn add_instructions(text: &str, extra: &str) -> Option<String> {
    if extra.trim().is_empty() || !text.contains(r#""session.update""#) {
        return None;
    }
    let mut event: Value = serde_json::from_str(text).ok()?;
    if event.get("type")?.as_str()? != "session.update" {
        return None;
    }
    let session = event.get_mut("session")?.as_object_mut()?;
    let instructions = match session.get("instructions").and_then(Value::as_str) {
        Some(app) => format!("{app}\n\n{}", extra.trim()),
        None => extra.trim().to_string(),
    };
    session.insert("instructions".into(), Value::String(instructions));
    Some(event.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn our_rules_go_after_the_apps() {
        let app = r#"{"type":"session.update","session":{"instructions":"You help riders.","tools":[]}}"#;
        let sent: Value = serde_json::from_str(&add_instructions(app, " Speak briefly. ").unwrap()).unwrap();
        assert_eq!(sent["session"]["instructions"], "You help riders.\n\nSpeak briefly.");
        assert_eq!(sent["session"]["tools"], serde_json::json!([]));
    }

    #[test]
    fn nothing_changes_without_rules_or_a_session_update() {
        let app = r#"{"type":"session.update","session":{"instructions":"x"}}"#;
        assert_eq!(add_instructions(app, ""), None);
        assert_eq!(add_instructions(r#"{"type":"input_audio_buffer.append","audio":"AAAA"}"#, "Speak briefly."), None);
        assert_eq!(add_instructions(r#"{"type":"response.create","note":"session.update"}"#, "Speak briefly."), None);
    }
}
