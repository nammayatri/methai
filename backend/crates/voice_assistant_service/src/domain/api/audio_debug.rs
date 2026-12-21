//! Temporary: logs what the app's mic sends and what the model answers, to find why speech isn't heard.

use std::time::Instant;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;

use crate::common::log;

pub struct AudioDebug {
    rider: String,
    t0: Instant,
    last_report: Instant,
    chunks: u32,
    samples: u64,
    sum_sq: f64,
    peak: f32,
    silent: u32,
    total_chunks: u32,
}

impl AudioDebug {
    pub fn new(rider: &str) -> Self {
        let now = Instant::now();
        Self { rider: rider.to_string(), t0: now, last_report: now, chunks: 0, samples: 0, sum_sq: 0.0, peak: 0.0, silent: 0, total_chunks: 0 }
    }

    fn at(&self) -> f64 {
        self.t0.elapsed().as_secs_f64()
    }

    pub fn on_app(&mut self, text: &str) {
        let Ok(v) = serde_json::from_str::<Value>(text) else { return };
        let kind = v["type"].as_str().unwrap_or("?");
        if kind != "input_audio_buffer.append" {
            let extra = match kind {
                "session.update" => format!(
                    " turn_detection={} input_format={} transcription={}",
                    v["session"]["turn_detection"], v["session"]["input_audio_format"], v["session"]["input_audio_transcription"]
                ),
                _ => String::new(),
            };
            log(&format!("audio-debug {:.1}s rider={} app→ {kind}{extra}", self.at(), self.rider));
            return;
        }
        let Some(b64) = v["audio"].as_str() else { return };
        let Ok(bytes) = STANDARD.decode(b64) else {
            log(&format!("audio-debug {:.1}s rider={} app→ append with bad base64", self.at(), self.rider));
            return;
        };
        let mut chunk_peak = 0f32;
        for pair in bytes.as_chunks::<2>().0 {
            let s = i16::from_le_bytes(*pair) as f32 / 32768.0;
            self.sum_sq += (s * s) as f64;
            chunk_peak = chunk_peak.max(s.abs());
        }
        self.samples += (bytes.len() / 2) as u64;
        self.peak = self.peak.max(chunk_peak);
        if chunk_peak < 0.001 {
            self.silent += 1;
        }
        self.chunks += 1;
        self.total_chunks += 1;
        if self.last_report.elapsed().as_secs_f64() >= 2.0 {
            self.report();
        }
    }

    fn report(&mut self) {
        let rms = if self.samples > 0 { (self.sum_sq / self.samples as f64).sqrt() } else { 0.0 };
        log(&format!(
            "audio-debug {:.1}s rider={} mic: {} chunks, {} samples, rms={:.4} peak={:.4} all-zero chunks={}",
            self.at(),
            self.rider,
            self.chunks,
            self.samples,
            rms,
            self.peak,
            self.silent
        ));
        self.last_report = Instant::now();
        (self.chunks, self.samples, self.sum_sq, self.peak, self.silent) = (0, 0, 0.0, 0.0, 0);
    }

    pub fn on_model(&mut self, text: &str) {
        let Ok(v) = serde_json::from_str::<Value>(text) else { return };
        let kind = v["type"].as_str().unwrap_or("?");
        let detail = match kind {
            "response.audio.delta" | "response.output_audio.delta" | "response.audio_transcript.delta" | "response.output_audio_transcript.delta" => return,
            "error" => format!(" {}", v["error"]),
            "conversation.item.input_audio_transcription.completed" => format!(" heard={}", v["transcript"]),
            "conversation.item.input_audio_transcription.failed" => format!(" {}", v["error"]),
            "response.audio_transcript.done" | "response.output_audio_transcript.done" => format!(" said={}", v["transcript"]),
            _ => String::new(),
        };
        log(&format!("audio-debug {:.1}s rider={} ←model {kind}{detail}", self.at(), self.rider));
    }

    pub fn finish(&mut self) {
        if self.chunks > 0 {
            self.report();
        }
        log(&format!("audio-debug {:.1}s rider={} total mic chunks={}", self.at(), self.rider, self.total_chunks));
    }
}
