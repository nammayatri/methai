//! Small helpers: the log line.

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// One line on stdout, prefixed with the UTC time of day (hh:mm:ss).
pub fn log(message: &str) {
    let s = now_secs() % 86_400;
    println!("{:02}:{:02}:{:02} {message}", s / 3600, s / 60 % 60, s % 60);
}
