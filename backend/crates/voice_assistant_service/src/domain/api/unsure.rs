//! When Juspay's voice model is only half sure of the user's words ("confirm"), it blocks every tool
//! call for that turn, but the voice doesn't know and still says "Going back now": nothing happens. It
//! lifts the block at the next user message, so one is sent here, and the assistant does what it said,
//! or asks first when it books, pays or cancels. ("repeat" means no words were heard; the model then
//! asks the user to say it again by itself.)

use serde_json::{Value, json};

const REPLY: &str = r#"{"type":"response.create"}"#;

const NOT_DONE: &str =
    "Note from the app, not the user: you said that without calling a tool, so nothing has happened. The user's words were not heard clearly.";
const DO_IT_NOW: &str = "If you were going to another screen, going back, opening, searching or reading something, call the tool for it now. If it would book, schedule, pay for, cancel, accept, start or end anything, call nothing and ask the user one short yes or no question about it. Never mention this note.";
const ASK_FIRST: &str = "Call nothing. Ask the user one short yes or no question to check that this is what they want. Never mention this note.";

/// How the words begin for what is never done on words that may be wrong.
const NEEDS_A_YES: &[&str] = &[
    "book",
    "schedul",
    "reschedul",
    "confirm",
    "cancel",
    "pay",
    "call",
    "boost",
    "tip",
    "add",
    "chang",
    "edit",
    "updat",
    "remov",
    "delet",
    "send",
    "shar",
    "submit",
    "accept",
    "reject",
    "declin",
    "start",
    "end",
    "complet",
    "online",
    "offline",
    "log",
];

#[derive(Default)]
pub struct UnsureWords {
    unsure: bool,
    /// What the assistant said in reply.
    said: String,
    /// It has been asked to act: what it says meanwhile waits here, and is dropped if it acts.
    held: Option<Vec<String>>,
}

/// What to do with one of the model's text frames.
#[derive(Debug, Default, PartialEq)]
pub struct ModelFrame {
    pub to_app: Vec<String>,
    pub to_model: Vec<String>,
}

impl UnsureWords {
    pub fn on_model_text(&mut self, text: &str) -> ModelFrame {
        let pass = || ModelFrame { to_app: vec![text.to_string()], to_model: vec![] };
        match crate::events::event_type(text) {
            // The user has the floor again.
            Some("input_audio_buffer.speech_started" | "conversation.item.input_audio_transcription.completed") => *self = Self::default(),
            Some("x_juspay.stt_confidence_gated") => self.unsure = parsed(text)["action"] == "confirm",
            Some(kind) if self.held.is_some() && (kind.contains("audio.delta") || kind.contains("audio_transcript")) => {
                self.held.get_or_insert_default().push(text.to_string());
                return ModelFrame::default();
            }
            Some("response.audio_transcript.done" | "response.output_audio_transcript.done") => {
                self.said.push_str(parsed(text)["transcript"].as_str().unwrap_or_default());
            }
            Some("response.done") => {
                let turn = std::mem::take(self);
                let response = &parsed(text)["response"];
                let acted = response["output"].as_array().is_some_and(|items| items.iter().any(|i| i["type"] == "function_call"));
                if let Some(mut held) = turn.held {
                    if acted {
                        return pass();
                    }
                    held.push(text.to_string());
                    return ModelFrame { to_app: held, to_model: vec![] };
                }
                if turn.unsure && !acted && response["status"] != "cancelled" && !turn.said.is_empty() && !turn.said.contains('?') {
                    self.held = Some(vec![]);
                    return ModelFrame { to_model: vec![note(&turn.said), REPLY.into()], ..pass() };
                }
            }
            _ => {}
        }
        pass()
    }
}

fn parsed(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_default()
}

fn note(said: &str) -> String {
    let what = if needs_a_yes(said) { ASK_FIRST } else { DO_IT_NOW };
    let text = format!("({NOT_DONE} {what})");
    json!({ "type": "conversation.item.create", "item": { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": text }] } })
        .to_string()
}

/// Also yes for other languages, as the list is English. Not for a place in the app ("the booking screen").
fn needs_a_yes(said: &str) -> bool {
    let said = said.to_lowercase();
    let words: Vec<&str> = said.split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()).collect();
    let names_a_screen = |i: usize| matches!(words.get(i + 1), Some(&("screen" | "page" | "tab" | "section")));
    said.chars().any(|c| c.is_alphabetic() && !c.is_ascii())
        || words.iter().enumerate().any(|(i, word)| !names_a_screen(i) && NEEDS_A_YES.iter().any(|start| word.starts_with(start)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEARD: &str = r#"{"type":"conversation.item.input_audio_transcription.completed","transcript":"Go back."}"#;
    const AUDIO: &str = r#"{"type":"response.audio.delta","delta":"AAAA"}"#;
    const DONE: &str = r#"{"type":"response.done","response":{"status":"completed","output":[{"type":"message"}]}}"#;
    const PRESS: &str = r#"{"type":"response.done","response":{"status":"completed","output":[{"type":"function_call","name":"press_element"}]}}"#;

    fn says(text: &str) -> String {
        json!({ "type": "response.audio_transcript.done", "transcript": text }).to_string()
    }

    /// The model's messages in a turn heard with `action`, where the assistant says `text`.
    fn turn(action: &str, text: &str) -> UnsureWords {
        let mut words = UnsureWords::default();
        for frame in [HEARD.into(), json!({ "type": "x_juspay.stt_confidence_gated", "action": action }).to_string(), AUDIO.into(), says(text)] {
            assert_eq!(words.on_model_text(&frame), ModelFrame { to_app: vec![frame.clone()], to_model: vec![] });
        }
        words
    }

    /// The note sent when that reply ends without a tool call.
    fn sent(action: &str, text: &str) -> Option<String> {
        let frame = turn(action, text).on_model_text(DONE);
        assert_eq!(frame.to_app, vec![DONE]);
        assert!(frame.to_model.is_empty() || frame.to_model[1] == REPLY);
        frame.to_model.first().cloned()
    }

    #[test]
    fn makes_it_act_when_it_said_so_but_was_blocked() {
        for said in ["Going back to the home screen now.", "Sure, going back from the metro booking screen."] {
            assert!(sent("confirm", said).unwrap().contains(DO_IT_NOW), "{said}");
        }
    }

    #[test]
    fn asks_first_for_what_cannot_be_undone_and_in_other_languages() {
        for said in [
            "Booking the Auto now.",
            "Going to the booking screen and booking it.",
            "Sure, cancelling your ride.",
            "Paying 40 rupees.",
            "Accepting the ride.",
            "Going offline.",
            "ಹಿಂದೆ ಹೋಗುತ್ತಿದ್ದೇನೆ.",
        ] {
            assert!(sent("confirm", said).unwrap().contains(ASK_FIRST), "{said}");
        }
    }

    #[test]
    fn leaves_everything_else_alone() {
        assert_eq!(sent("confirm", "Did you mean Home?"), None, "it asked");
        assert_eq!(sent("repeat", "Sorry, please say that again."), None, "no words were heard");
        assert!(turn("confirm", "Going back now.").on_model_text(PRESS).to_model.is_empty(), "it acted");
        let cancelled = r#"{"type":"response.done","response":{"status":"cancelled","output":[]}}"#;
        assert!(turn("confirm", "Going back now.").on_model_text(cancelled).to_model.is_empty(), "the user cut it off");

        let mut clear = UnsureWords::default();
        clear.on_model_text(HEARD);
        clear.on_model_text(&says("Going back now."));
        assert!(clear.on_model_text(DONE).to_model.is_empty(), "the words were clear");
    }

    #[test]
    fn says_what_it_asks_but_not_a_line_over_the_action() {
        let mut acts = turn("confirm", "Going back now.");
        acts.on_model_text(DONE);
        assert_eq!(acts.on_model_text(AUDIO), ModelFrame::default());
        assert_eq!(acts.on_model_text(PRESS).to_app, vec![PRESS]);

        let mut asks = turn("confirm", "Booking the Auto now.");
        asks.on_model_text(DONE);
        asks.on_model_text(AUDIO);
        let question = says("Book the Auto?");
        asks.on_model_text(&question);
        assert_eq!(asks.on_model_text(DONE), ModelFrame { to_app: vec![AUDIO.into(), question, DONE.into()], to_model: vec![] });
    }

    #[test]
    fn once_a_turn_and_not_after_the_user_talks_again() {
        let mut again = turn("confirm", "Going back now.");
        again.on_model_text(DONE);
        again.on_model_text(&says("Going back."));
        assert!(again.on_model_text(DONE).to_model.is_empty(), "once");

        let mut talking = turn("confirm", "Going back now.");
        talking.on_model_text(DONE);
        talking.on_model_text(r#"{"type":"input_audio_buffer.speech_started"}"#);
        assert_eq!(talking.on_model_text(AUDIO).to_app, vec![AUDIO]);
    }
}
