//! Our own rules for every realtime session (REALTIME_INSTRUCTIONS, e.g. how briefly to speak),
//! added to the instructions the app sends, so they can be tuned without an app release. Where they
//! go is set by REALTIME_INSTRUCTIONS_AT: some models heed the start of a long prompt more than its end.

use serde_json::Value;

pub use crate::environment::InstructionsAt;

/// The app's frame with `extra` added to its session instructions, or None when there's nothing to change.
pub fn add_instructions(text: &str, extra: &str, at: InstructionsAt) -> Option<String> {
    if extra.trim().is_empty() || !text.contains(r#""session.update""#) {
        return None;
    }
    let mut event: Value = serde_json::from_str(text).ok()?;
    if event.get("type")?.as_str()? != "session.update" {
        return None;
    }
    let session = event.get_mut("session")?.as_object_mut()?;
    let instructions = match session.get("instructions").and_then(Value::as_str) {
        Some(app) => {
            let extra = extra.trim();
            match at {
                InstructionsAt::End => format!("{app}\n\n{extra}"),
                InstructionsAt::Start => format!("{extra}\n\n{app}"),
                InstructionsAt::Both => format!("{extra}\n\n{app}\n\nAgain, most important:\n{extra}"),
            }
        }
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
        let sent: Value = serde_json::from_str(&add_instructions(app, " Speak briefly. ", InstructionsAt::End).unwrap()).unwrap();
        assert_eq!(sent["session"]["instructions"], "You help riders.\n\nSpeak briefly.");
        assert_eq!(sent["session"]["tools"], serde_json::json!([]));
    }

    #[test]
    fn nothing_changes_without_rules_or_a_session_update() {
        let app = r#"{"type":"session.update","session":{"instructions":"x"}}"#;
        assert_eq!(add_instructions(app, "", InstructionsAt::End), None);
        assert_eq!(add_instructions(r#"{"type":"input_audio_buffer.append","audio":"AAAA"}"#, "Speak briefly.", InstructionsAt::End), None);
        assert_eq!(add_instructions(r#"{"type":"response.create","note":"session.update"}"#, "Speak briefly.", InstructionsAt::End), None);
    }

    #[test]
    fn our_rules_can_go_first_or_both_ends() {
        let app = r#"{"type":"session.update","session":{"instructions":"You help riders."}}"#;
        let at = |at| {
            let sent: Value = serde_json::from_str(&add_instructions(app, "Speak briefly.", at).unwrap()).unwrap();
            sent["session"]["instructions"].as_str().unwrap().to_string()
        };
        assert_eq!(at(InstructionsAt::Start), "Speak briefly.\n\nYou help riders.");
        assert_eq!(at(InstructionsAt::Both), "Speak briefly.\n\nYou help riders.\n\nAgain, most important:\nSpeak briefly.");
    }
}
