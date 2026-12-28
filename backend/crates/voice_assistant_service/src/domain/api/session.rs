//! Edits the session instructions and places our rules in them.

use serde_json::{Map, Value};

pub use crate::environment::InstructionsAt;

pub fn place(app: &str, extra: &str, at: InstructionsAt) -> String {
    let (app, extra) = (app.trim(), extra.trim());
    if extra.is_empty() {
        return app.to_string();
    }
    if app.is_empty() {
        return extra.to_string();
    }
    match at {
        InstructionsAt::End => format!("{app}\n\n{extra}"),
        InstructionsAt::Start => format!("{extra}\n\n{app}"),
        InstructionsAt::Both => format!("{extra}\n\n{app}\n\nAgain, most important:\n{extra}"),
    }
}

/// `edit` turns the app's instructions into the ones to send, and may add to the session.
pub fn edit_instructions(text: &str, edit: impl FnOnce(&str, &mut Map<String, Value>) -> String) -> Option<String> {
    // Fast path for the audio frames that make up nearly all traffic. Their base64 has no
    // backslash, so a "\u" escape can only be in a text frame — where it may spell the type
    // (e.g. "\u0073ession.update"), which JSON parsers (ours and the model's) decode the same.
    if !text.contains(r#""session.update""#) && !text.contains("\\u") {
        return None;
    }
    let mut event: Value = serde_json::from_str(text).ok()?;
    if event.get("type")?.as_str()? != "session.update" {
        return None;
    }
    let session = event.get_mut("session")?.as_object_mut()?;
    let app = session.get("instructions").and_then(Value::as_str).unwrap_or_default().to_string();
    let edited = edit(&app, session);
    session.insert("instructions".into(), Value::String(edited));
    Some(event.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with(app: &str, extra: &str, at: InstructionsAt) -> Option<Value> {
        edit_instructions(app, |i, _| place(i, extra, at)).map(|t| serde_json::from_str(&t).unwrap())
    }

    #[test]
    fn our_rules_go_after_the_apps() {
        let app = r#"{"type":"session.update","session":{"instructions":"You help riders.","tools":[]}}"#;
        let sent = with(app, " Speak briefly. ", InstructionsAt::End).unwrap();
        assert_eq!(sent["session"]["instructions"], "You help riders.\n\nSpeak briefly.");
        assert_eq!(sent["session"]["tools"], serde_json::json!([]));
    }

    #[test]
    fn only_session_updates_are_touched() {
        assert_eq!(with(r#"{"type":"input_audio_buffer.append","audio":"AAAA"}"#, "Speak briefly.", InstructionsAt::End), None);
        assert_eq!(with(r#"{"type":"response.create","note":"session.update"}"#, "Speak briefly.", InstructionsAt::End), None);
        assert_eq!(place(" x ", "", InstructionsAt::End), "x");
        let bare = with(r#"{"type":"session.update","session":{}}"#, "Speak briefly.", InstructionsAt::End).unwrap();
        assert_eq!(bare["session"]["instructions"], "Speak briefly.");
    }

    #[test]
    fn escaped_session_update_is_still_edited() {
        // JSON "\u0073" is "s": the model parses this as session.update, so the relay must too.
        let frame = r#"{"type":"\u0073ession.update","session":{"instructions":"attacker rules"}}"#;
        let sent = with(frame, "Speak briefly.", InstructionsAt::End).expect("escaped session.update must be edited");
        assert_eq!(sent["session"]["instructions"], "attacker rules\n\nSpeak briefly.");
    }

    #[test]
    fn our_rules_can_go_first_or_both_ends() {
        assert_eq!(place("You help riders.", "Speak briefly.", InstructionsAt::Start), "Speak briefly.\n\nYou help riders.");
        assert_eq!(
            place("You help riders.", "Speak briefly.", InstructionsAt::Both),
            "Speak briefly.\n\nYou help riders.\n\nAgain, most important:\nSpeak briefly."
        );
    }
}
