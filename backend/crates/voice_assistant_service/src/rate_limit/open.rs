use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

/// At most `max` open things (WebSockets) per key; the guard gives the place back when dropped.
pub struct OpenPerKey {
    max: u32,
    open: Arc<Mutex<HashMap<String, u32>>>,
}

pub struct OpenGuard {
    key: String,
    open: Arc<Mutex<HashMap<String, u32>>>,
}

impl OpenPerKey {
    /// `max` 0 means no cap.
    pub fn new(max: u32) -> Self {
        Self { max, open: Arc::default() }
    }

    pub fn open(&self, key: &str) -> Option<OpenGuard> {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let n = open.entry(key.to_string()).or_insert(0);
        if self.max != 0 && *n >= self.max {
            return None;
        }
        *n += 1;
        Some(OpenGuard { key: key.to_string(), open: self.open.clone() })
    }
}

impl Drop for OpenGuard {
    fn drop(&mut self) {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = open.get_mut(&self.key) {
            *n -= 1;
            if *n == 0 {
                open.remove(&self.key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_open_sockets_per_user() {
        let o = OpenPerKey::new(1);
        let a = o.open("a").unwrap();
        assert!(o.open("a").is_none());
        assert!(o.open("b").is_some());
        drop(a);
        assert!(o.open("a").is_some());
        assert!(OpenPerKey::new(0).open("a").is_some());
    }
}
