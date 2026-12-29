//! Manual turns, for realtime models that don't detect the end of the user's turn themselves
//! (REALTIME_MANUAL_TURNS). The app asks the model to detect turns, so its session.update is rewritten
//! to manual, and the end of each turn is found here from the loudness of the app's audio (speech,
//! then a pause), then committed with a request for the reply. The app is told when the user starts
//! and stops talking, as a model with its own turn detection would, so the apps need no change.

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;

use crate::environment::TurnSettings;

/// PCM16 mono at 24 kHz.
const SAMPLES_PER_MS: usize = 24;

/// The user's turn is over: their audio becomes a message…
const COMMIT: &str = r#"{"type":"input_audio_buffer.commit"}"#;
/// …and the model answers it (one reply at a time, so not while another is running).
const REPLY: &str = r#"{"type":"response.create"}"#;
/// For the app: the user started talking (it stops waiting for them, and stops the reply if one is playing)…
const SPEECH_STARTED: &str = r#"{"type":"input_audio_buffer.speech_started"}"#;
/// …and stopped.
const SPEECH_STOPPED: &str = r#"{"type":"input_audio_buffer.speech_stopped"}"#;

/// REALTIME_MODEL_TURNS: the model decides when the user's turn is over, with its own settings. The
/// app's turn detection is taken out of its session.update, and its own "the user is done" is dropped
/// (None). Everything else passes unchanged.
pub fn leave_to_model(text: String) -> Option<String> {
    // Most frames are audio: don't parse those.
    if !text.contains("turn_detection") && !text.contains("input_audio_buffer.commit") {
        return Some(text);
    }
    let Ok(mut event) = serde_json::from_str::<Value>(&text) else { return Some(text) };
    match event.get("type").and_then(Value::as_str) {
        Some("input_audio_buffer.commit") => None,
        Some("session.update") => {
            if let Some(session) = event.get_mut("session").and_then(Value::as_object_mut) {
                session.remove("turn_detection");
                if let Some(input) = session.get_mut("audio").and_then(|a| a.get_mut("input")).and_then(Value::as_object_mut) {
                    input.remove("turn_detection");
                }
            }
            Some(event.to_string())
        }
        _ => Some(text),
    }
}

/// What to do with one of the app's text frames.
#[derive(Debug, PartialEq)]
pub struct AppFrame {
    /// The frame to send the model.
    pub forward: String,
    /// Then these, to the model.
    pub to_model: Vec<&'static str>,
    /// And these, to the app.
    pub to_app: Vec<&'static str>,
}

/// What a chunk of the user's audio changed.
#[derive(Debug, PartialEq)]
enum Heard {
    Nothing,
    Started,
    Ended,
}

#[derive(Default)]
pub struct ManualTurns {
    settings: TurnSettings,
    talking: bool,
    loud_ms: u32,
    quiet_ms: u32,
    /// The model is answering (response.created, until its response.done).
    replying: bool,
    /// The user's turn ended while it was: ask for the reply once it's done.
    reply_owed: bool,
    /// The model called tools: the app runs them and asks for the next reply itself (response.create).
    tools_running: bool,
}

impl ManualTurns {
    pub fn new(settings: TurnSettings) -> Self {
        Self { settings, ..Self::default() }
    }

    /// A text frame from the app: what to send the model, and anything to send either side after it.
    pub fn on_app_text(&mut self, text: &str) -> AppFrame {
        if text.contains(r#""response.create""#) {
            self.tools_running = false;
        }
        let (forward, heard) = self.read_app_text(text);
        let (to_model, to_app) = match heard {
            Heard::Nothing => (vec![], vec![]),
            Heard::Started => (vec![], vec![SPEECH_STARTED]),
            // The app's own request for the reply, after the tools, answers this turn too.
            Heard::Ended if self.tools_running => (vec![COMMIT], vec![SPEECH_STOPPED]),
            Heard::Ended if self.replying => {
                self.reply_owed = true;
                (vec![COMMIT], vec![SPEECH_STOPPED])
            }
            Heard::Ended => (vec![COMMIT, REPLY], vec![SPEECH_STOPPED]),
        };
        AppFrame { forward, to_model, to_app }
    }

    /// A text frame from the model (passed on unchanged): anything to send the model now.
    pub fn on_model_text(&mut self, text: &str) -> Vec<&'static str> {
        if text.contains(r#""response.created""#) {
            self.replying = true;
        } else if text.contains(r#""response.done""#) {
            self.replying = false;
            self.tools_running = text.contains(r#""function_call""#);
            // A reply that called tools continues after the app sends their results (it asks for
            // the next reply itself); the owed one waits for a reply that's really over.
            if self.reply_owed && !text.contains(r#""function_call""#) {
                self.reply_owed = false;
                return vec![REPLY];
            }
        }
        vec![]
    }

    /// The frame to send the model, and what the user's audio in it changed.
    fn read_app_text(&mut self, text: &str) -> (String, Heard) {
        let Ok(mut event) = serde_json::from_str::<Value>(text) else { return (text.to_string(), Heard::Nothing) };
        match event.get("type").and_then(Value::as_str) {
            Some("session.update") => {
                if let Some(session) = event.get_mut("session").and_then(Value::as_object_mut) {
                    match session.get_mut("audio").and_then(|a| a.get_mut("input")).and_then(Value::as_object_mut) {
                        Some(input) => {
                            input.insert("turn_detection".into(), Value::Null);
                        }
                        None => {
                            session.insert("turn_detection".into(), Value::Null);
                        }
                    }
                }
                (event.to_string(), Heard::Nothing)
            }
            Some("input_audio_buffer.append") => {
                let heard = match event.get("audio").and_then(Value::as_str).and_then(|a| STANDARD.decode(a).ok()) {
                    Some(pcm) => self.heard(&pcm),
                    None => Heard::Nothing,
                };
                (text.to_string(), heard)
            }
            _ => (text.to_string(), Heard::Nothing),
        }
    }

    /// One chunk of the user's audio: whether it starts or ends their turn.
    fn heard(&mut self, pcm: &[u8]) -> Heard {
        let samples = pcm.len() / 2;
        if samples == 0 {
            return Heard::Nothing;
        }
        let ms = (samples / SAMPLES_PER_MS) as u32;
        if level(pcm) >= self.settings.speech_level {
            self.loud_ms += ms;
            self.quiet_ms = 0;
            if !self.talking && self.loud_ms >= self.settings.start_ms {
                self.talking = true;
                return Heard::Started;
            }
            return Heard::Nothing;
        }
        self.loud_ms = 0;
        if !self.talking {
            return Heard::Nothing;
        }
        self.quiet_ms += ms;
        if self.quiet_ms < self.settings.end_ms {
            return Heard::Nothing;
        }
        self.talking = false;
        self.quiet_ms = 0;
        Heard::Ended
    }
}

/// Loudness of PCM16 audio mapped to 0–1, as the apps measure it (speech RMS sits around 0.02–0.3).
fn level(pcm: &[u8]) -> f32 {
    let samples: Vec<f32> = pcm.as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b) as f32 / 32768.0).collect();
    let picked: Vec<f32> = samples.iter().step_by(4).copied().collect();
    let rms = (picked.iter().map(|s| s * s).sum::<f32>() / picked.len().max(1) as f32).sqrt();
    (rms.sqrt() * 1.6).min(1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_model_uses_its_own_turn_detection() {
        for sent in [
            r#"{"type":"session.update","session":{"instructions":"hi","turn_detection":{"type":"server_vad","silence_duration_ms":1500}}}"#,
            r#"{"type":"session.update","session":{"instructions":"hi","audio":{"input":{"turn_detection":{"type":"semantic_vad"}}}}}"#,
        ] {
            let got = leave_to_model(sent.into()).unwrap();
            assert!(!got.contains("turn_detection"), "{got}");
            assert_eq!(serde_json::from_str::<Value>(&got).unwrap()["session"]["instructions"], "hi");
        }
    }

    #[test]
    fn the_apps_end_of_turn_is_dropped_and_the_rest_passes() {
        assert_eq!(leave_to_model(r#"{"type":"input_audio_buffer.commit"}"#.into()), None);
        for text in [
            append(0.1),
            r#"{"type":"response.create"}"#.into(),
            "not json, input_audio_buffer.commit".into(),
            r#"{"type":"conversation.item.create","item":{"text":"turn_detection input_audio_buffer.commit"}}"#.into(),
        ] {
            assert_eq!(leave_to_model(text.clone()), Some(text));
        }
    }

    /// 100 ms of audio at a constant amplitude, as the app sends it.
    fn append(amplitude: f32) -> String {
        let sample = ((amplitude * 32767.0) as i16).to_le_bytes();
        let pcm: Vec<u8> = (0..2400).flat_map(|_| sample).collect();
        serde_json::json!({ "type": "input_audio_buffer.append", "audio": STANDARD.encode(pcm) }).to_string()
    }

    /// How many turn ends `chunks` of audio at `amplitude` give.
    fn ends(turns: &mut ManualTurns, amplitude: f32, chunks: usize) -> usize {
        (0..chunks).filter(|_| turns.on_app_text(&append(amplitude)).to_model.contains(&COMMIT)).count()
    }

    #[test]
    fn the_apps_turn_detection_is_turned_off() {
        let mut turns = ManualTurns::default();
        let ga = r#"{"type":"session.update","session":{"instructions":"hi","audio":{"input":{"format":{"type":"audio/pcm"},"turn_detection":{"type":"semantic_vad"}}}}}"#;
        let sent: Value = serde_json::from_str(&turns.on_app_text(ga).forward).unwrap();
        assert_eq!(sent["session"]["audio"]["input"]["turn_detection"], Value::Null);
        assert_eq!(sent["session"]["audio"]["input"]["format"]["type"], "audio/pcm");
        assert_eq!(sent["session"]["instructions"], "hi");

        let beta = r#"{"type":"session.update","session":{"turn_detection":{"type":"server_vad"}}}"#;
        let sent: Value = serde_json::from_str(&turns.on_app_text(beta).forward).unwrap();
        assert_eq!(sent["session"]["turn_detection"], Value::Null);
    }

    #[test]
    fn other_frames_pass_unchanged() {
        let mut turns = ManualTurns::default();
        for text in [r#"{"type":"response.cancel"}"#, "not json", r#"{"type":"input_audio_buffer.append","audio":"%%%"}"#] {
            assert_eq!(turns.on_app_text(text), AppFrame { forward: text.to_string(), to_model: vec![], to_app: vec![] });
        }
    }

    #[test]
    fn a_turn_ends_after_speech_then_a_pause() {
        let mut turns = ManualTurns::default();
        assert_eq!(ends(&mut turns, 0.0, 20), 0, "quiet before anyone talks");
        assert_eq!(ends(&mut turns, 0.5, 2), 0);
        assert_eq!(ends(&mut turns, 0.0, 10), 0, "a 200 ms noise is not speech");
        assert_eq!(ends(&mut turns, 0.5, 5), 0);
        assert_eq!(ends(&mut turns, 0.0, 5), 0, "a short pause mid-sentence");
        assert_eq!(ends(&mut turns, 0.5, 3), 0);
        assert_eq!(ends(&mut turns, 0.0, 20), 1, "0.8 s of quiet ends it, once");
        assert_eq!(ends(&mut turns, 0.5, 4) + ends(&mut turns, 0.0, 8), 1, "the next turn");
    }

    #[test]
    fn a_turn_that_ends_mid_reply_is_answered_after_it() {
        let mut turns = ManualTurns::default();
        let talk = |turns: &mut ManualTurns| {
            (0..4).for_each(|_| assert!(turns.on_app_text(&append(0.5)).to_model.is_empty()));
            (0..8).map(|_| turns.on_app_text(&append(0.0)).to_model).filter(|sent| !sent.is_empty()).collect::<Vec<_>>()
        };
        assert_eq!(talk(&mut turns), vec![vec![COMMIT, REPLY]], "no reply running: answered at once");

        assert!(turns.on_model_text(r#"{"type":"response.created"}"#).is_empty());
        assert_eq!(talk(&mut turns), vec![vec![COMMIT]], "mid-reply: only committed");
        assert!(turns.on_model_text(r#"{"type":"response.output_audio.delta","delta":"AAAA"}"#).is_empty());
        let tool_call = r#"{"type":"response.done","response":{"output":[{"type":"function_call","name":"press_element"}]}}"#;
        assert!(turns.on_model_text(tool_call).is_empty(), "a tool call: the app asks for the next reply");
        turns.on_model_text(r#"{"type":"response.created"}"#);
        assert_eq!(turns.on_model_text(r#"{"type":"response.done","response":{"output":[]}}"#), vec![REPLY], "then answered");
        assert!(turns.on_model_text(r#"{"type":"response.done","response":{"output":[]}}"#).is_empty(), "once");
    }

    #[test]
    fn the_app_hears_when_the_user_starts_and_stops() {
        let mut turns = ManualTurns::default();
        let to_app =
            |turns: &mut ManualTurns, amplitude: f32, chunks: usize| (0..chunks).flat_map(|_| turns.on_app_text(&append(amplitude)).to_app).collect::<Vec<_>>();
        assert!(to_app(&mut turns, 0.0, 10).is_empty());
        assert_eq!(to_app(&mut turns, 0.5, 10), vec![SPEECH_STARTED], "once, 300 ms in");
        assert_eq!(to_app(&mut turns, 0.0, 10), vec![SPEECH_STOPPED]);
    }

    #[test]
    fn quiet_speech_counts_at_the_set_level() {
        // About 0.2 on the apps' scale: an emulator's mic, or someone speaking softly.
        let soft = 0.016;
        let mut turns = ManualTurns::default();
        assert_eq!(ends(&mut turns, soft, 5) + ends(&mut turns, 0.0, 10), 1, "heard at the default level");
        let mut deaf = ManualTurns::new(TurnSettings { speech_level: 0.3, ..TurnSettings::default() });
        assert_eq!(ends(&mut deaf, soft, 5) + ends(&mut deaf, 0.0, 10), 0, "not at 0.3");
    }

    #[test]
    fn a_turn_that_ends_while_tools_run_waits_for_the_apps_request() {
        let mut turns = ManualTurns::default();
        let talk = |turns: &mut ManualTurns| {
            (0..4).for_each(|_| assert!(turns.on_app_text(&append(0.5)).to_model.is_empty()));
            (0..8).map(|_| turns.on_app_text(&append(0.0)).to_model).filter(|sent| !sent.is_empty()).collect::<Vec<_>>()
        };
        turns.on_model_text(r#"{"type":"response.created"}"#);
        let tool_call = r#"{"type":"response.done","response":{"output":[{"type":"function_call","name":"wait_for_screen"}]}}"#;
        assert!(turns.on_model_text(tool_call).is_empty());
        assert_eq!(talk(&mut turns), vec![vec![COMMIT]], "the app asks for the reply after the tool");
        assert!(turns.on_app_text(r#"{"type":"response.create"}"#).to_model.is_empty());
        assert_eq!(talk(&mut turns), vec![vec![COMMIT, REPLY]], "tools done: answered at once");
    }
}
