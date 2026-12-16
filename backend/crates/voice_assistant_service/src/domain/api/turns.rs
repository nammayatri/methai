//! Manual turns, for realtime models that don't detect the end of the user's turn themselves
//! (REALTIME_MANUAL_TURNS). The app asks the model to detect turns, so its session.update is rewritten
//! to manual, and the end of each turn is found here from the loudness of the app's audio (speech,
//! then a pause), then committed with a request for the reply. The apps need no change.

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;

/// Mic loudness (0–1, as the apps measure it) that counts as the user talking.
const SPEECH_LEVEL: f32 = 0.3;
/// Loud for this long in a row: the user is talking.
const SPEECH_START_MS: u32 = 300;
/// Then quiet for this long: their turn is over.
const SPEECH_END_MS: u32 = 800;
/// PCM16 mono at 24 kHz.
const SAMPLES_PER_MS: usize = 24;

/// The user's turn is over: their audio becomes a message…
const COMMIT: &str = r#"{"type":"input_audio_buffer.commit"}"#;
/// …and the model answers it (one reply at a time, so not while another is running).
const REPLY: &str = r#"{"type":"response.create"}"#;

#[derive(Default)]
pub struct ManualTurns {
    talking: bool,
    loud_ms: u32,
    quiet_ms: u32,
    /// The model is answering (response.created, until its response.done).
    replying: bool,
    /// The user's turn ended while it was: ask for the reply once it's done.
    reply_owed: bool,
}

impl ManualTurns {
    /// A text frame from the app: what to send the model, then anything to send after it.
    pub fn on_app_text(&mut self, text: &str) -> (String, Vec<&'static str>) {
        let (forward, ended) = self.read_app_text(text);
        if !ended {
            return (forward, vec![]);
        }
        if self.replying {
            self.reply_owed = true;
            return (forward, vec![COMMIT]);
        }
        (forward, vec![COMMIT, REPLY])
    }

    /// A text frame from the model (passed on unchanged): anything to send the model now.
    pub fn on_model_text(&mut self, text: &str) -> Vec<&'static str> {
        if text.contains(r#""response.created""#) {
            self.replying = true;
        } else if text.contains(r#""response.done""#) {
            self.replying = false;
            // A reply that called tools continues after the app sends their results (it asks for
            // the next reply itself); the owed one waits for a reply that's really over.
            if self.reply_owed && !text.contains(r#""function_call""#) {
                self.reply_owed = false;
                return vec![REPLY];
            }
        }
        vec![]
    }

    /// The frame to send the model, and whether the user's turn just ended.
    fn read_app_text(&mut self, text: &str) -> (String, bool) {
        let Ok(mut event) = serde_json::from_str::<Value>(text) else { return (text.to_string(), false) };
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
                (event.to_string(), false)
            }
            Some("input_audio_buffer.append") => {
                let ended = match event.get("audio").and_then(Value::as_str).and_then(|a| STANDARD.decode(a).ok()) {
                    Some(pcm) => self.heard(&pcm),
                    None => false,
                };
                (text.to_string(), ended)
            }
            _ => (text.to_string(), false),
        }
    }

    /// One chunk of the user's audio; true when it ends their turn.
    fn heard(&mut self, pcm: &[u8]) -> bool {
        let samples = pcm.len() / 2;
        if samples == 0 {
            return false;
        }
        let ms = (samples / SAMPLES_PER_MS) as u32;
        if level(pcm) >= SPEECH_LEVEL {
            self.loud_ms += ms;
            self.quiet_ms = 0;
            if self.loud_ms >= SPEECH_START_MS {
                self.talking = true;
            }
            return false;
        }
        self.loud_ms = 0;
        if !self.talking {
            return false;
        }
        self.quiet_ms += ms;
        if self.quiet_ms < SPEECH_END_MS {
            return false;
        }
        self.talking = false;
        self.quiet_ms = 0;
        true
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

    /// 100 ms of audio at a constant amplitude, as the app sends it.
    fn append(amplitude: f32) -> String {
        let sample = ((amplitude * 32767.0) as i16).to_le_bytes();
        let pcm: Vec<u8> = (0..2400).flat_map(|_| sample).collect();
        serde_json::json!({ "type": "input_audio_buffer.append", "audio": STANDARD.encode(pcm) }).to_string()
    }

    /// How many turn ends `chunks` of audio at `amplitude` give.
    fn ends(turns: &mut ManualTurns, amplitude: f32, chunks: usize) -> usize {
        (0..chunks).filter(|_| turns.on_app_text(&append(amplitude)).1.contains(&COMMIT)).count()
    }

    #[test]
    fn the_apps_turn_detection_is_turned_off() {
        let mut turns = ManualTurns::default();
        let ga = r#"{"type":"session.update","session":{"instructions":"hi","audio":{"input":{"format":{"type":"audio/pcm"},"turn_detection":{"type":"semantic_vad"}}}}}"#;
        let (sent, _) = turns.on_app_text(ga);
        let sent: Value = serde_json::from_str(&sent).unwrap();
        assert_eq!(sent["session"]["audio"]["input"]["turn_detection"], Value::Null);
        assert_eq!(sent["session"]["audio"]["input"]["format"]["type"], "audio/pcm");
        assert_eq!(sent["session"]["instructions"], "hi");

        let beta = r#"{"type":"session.update","session":{"turn_detection":{"type":"server_vad"}}}"#;
        let sent: Value = serde_json::from_str(&turns.on_app_text(beta).0).unwrap();
        assert_eq!(sent["session"]["turn_detection"], Value::Null);
    }

    #[test]
    fn other_frames_pass_unchanged() {
        let mut turns = ManualTurns::default();
        for text in [r#"{"type":"response.cancel"}"#, "not json", r#"{"type":"input_audio_buffer.append","audio":"%%%"}"#] {
            assert_eq!(turns.on_app_text(text), (text.to_string(), vec![]));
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
            (0..4).for_each(|_| assert!(turns.on_app_text(&append(0.5)).1.is_empty()));
            (0..8).map(|_| turns.on_app_text(&append(0.0)).1).filter(|sent| !sent.is_empty()).collect::<Vec<_>>()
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
}
