//! Picks the prompt row for a session and builds the instructions the model gets.

use std::{cmp::Ordering, sync::Arc};

use super::{
    app_context::{Marked, version_at_least},
    past_locations,
    session::{InstructionsAt, edit_instructions, place},
};
use crate::prompts::Prompt;

pub struct SessionInstructions {
    rows: Arc<[Prompt]>,
    fallback_rules: String,
    at: InstructionsAt,
    past_locations: bool,
}

/// A session.update frame with our instructions in place, and what the session's event records of it.
pub struct Edited {
    pub frame: String,
    pub from: ContextFrom,
    pub app_version: Option<String>,
    pub past_locations: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ContextFrom {
    Unmarked,
    App,
    City,
    Default,
}

/// Numeric-part comparison ("3.6" == "3.6.0" == "3.6.0.1" > "3.6"): a proper total order,
/// unlike asking version_at_least both ways, which rates equal versions Greater each way.
fn cmp_version_str(a: &str, b: &str) -> Ordering {
    let parts = |v: &str| v.trim().split(['.', '-', '+']).map(|p| p.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (x, y) = (parts(a), parts(b));
    for i in 0..x.len().max(y.len()) {
        match x.get(i).unwrap_or(&0).cmp(y.get(i).unwrap_or(&0)) {
            Ordering::Equal => continue,
            other => return other,
        }
    }
    Ordering::Equal
}

fn by_min_version(a: &Prompt, b: &Prompt) -> Ordering {
    let by_min = match (a.min_app_version.as_deref(), b.min_app_version.as_deref()) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(x), Some(y)) => cmp_version_str(x, y),
    };
    // Equal minimums (incl. "3.6" vs "3.6.0"): the later-published row wins.
    by_min.then_with(|| a.version.cmp(&b.version))
}

pub fn pick<'a>(rows: &'a [Prompt], app_version: Option<&str>) -> Option<&'a Prompt> {
    let fits = |p: &&Prompt| p.min_app_version.as_deref().is_none_or(|min| version_at_least(app_version, min));
    let best = |for_city: bool| rows.iter().filter(|p| p.for_city == for_city).filter(fits).max_by(|a, b| by_min_version(a, b));
    best(true).or_else(|| best(false))
}

impl SessionInstructions {
    pub fn new(rows: Arc<[Prompt]>, fallback_rules: &str, at: InstructionsAt) -> Self {
        Self { rows, fallback_rules: fallback_rules.to_string(), at, past_locations: false }
    }

    /// Also sends the rider's places as `x_juspay.past_locations`, for a model that takes them.
    pub fn with_past_locations(self, on: bool) -> Self {
        Self { past_locations: on, ..self }
    }

    pub fn instructions(&self, app: &str) -> (String, ContextFrom) {
        self.instructions_for(&Marked::parse(app))
    }

    fn instructions_for(&self, marked: &Marked) -> (String, ContextFrom) {
        let row = pick(&self.rows, marked.app_version());
        let newer = row.and_then(|p| p.app_context.as_deref());
        let rules = row.and_then(|p| p.instructions.as_deref()).unwrap_or(&self.fallback_rules);
        let from = match (marked.has_context(), row.filter(|p| p.app_context.is_some())) {
            (false, _) => ContextFrom::Unmarked,
            (true, None) => ContextFrom::App,
            (true, Some(p)) if p.for_city => ContextFrom::City,
            (true, Some(_)) => ContextFrom::Default,
        };
        (place(&marked.render(newer), rules, self.at), from)
    }

    pub fn edit(&self, frame: &str) -> Option<Edited> {
        let mut from = ContextFrom::Unmarked;
        let mut app_version = None;
        let mut places = vec![];
        let frame = edit_instructions(frame, |app, session| {
            if self.past_locations {
                past_locations::add(session, app);
            }
            places = past_locations::sent(session);
            let marked = Marked::parse(app);
            app_version = marked.app_version().map(str::to_string);
            let (text, f) = self.instructions_for(&marked);
            from = f;
            text
        })?;
        Some(Edited { frame, from, app_version, past_locations: places })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(version: &str) -> String {
        format!(
            "Agent rules.\n<app-vars>{{\"appName\":\"Namma Yatri\",\"appVersion\":\"{version}\"}}</app-vars>\n<app-context>\nBuilt-in: {{appName}}\n</app-context>\nAbout the user: Asha"
        )
    }

    fn row(for_city: bool, context: Option<&str>, min: Option<&str>, rules: Option<&str>) -> Prompt {
        Prompt { for_city, instructions: rules.map(str::to_string), app_context: context.map(str::to_string), min_app_version: min.map(str::to_string), version: 0 }
    }

    fn session(rows: Vec<Prompt>) -> SessionInstructions {
        SessionInstructions::new(rows.into(), "Service rules.", InstructionsAt::End)
    }

    #[test]
    fn past_locations_only_for_a_model_that_takes_them() {
        let app = "Rules.\n\nAbout the user:\nSaved places: Home: HSR Layout";
        let frame = serde_json::json!({"type": "session.update", "session": {"instructions": app}}).to_string();
        let sent = |on| -> serde_json::Value { serde_json::from_str(&session(vec![]).with_past_locations(on).edit(&frame).unwrap().frame).unwrap() };
        assert_eq!(sent(true)["session"]["x_juspay"]["past_locations"][0]["name"], "HSR Layout");
        assert!(sent(true)["session"]["instructions"].as_str().unwrap().contains("Home: HSR Layout"));
        assert!(sent(false)["session"].get("x_juspay").is_none());
    }

    #[test]
    fn the_city_row_for_the_apps_version_wins() {
        let rows = vec![
            row(true, Some("BLR 3.6"), Some("3.6.0"), None),
            row(true, Some("BLR any"), None, None),
            row(true, Some("BLR 3.7, airport"), Some("3.7.0"), Some("Be brief.")),
            row(false, Some("Default"), None, None),
        ];
        let context = |v| pick(&rows, Some(v)).and_then(|p| p.app_context.as_deref());
        assert_eq!(context("3.7.2"), Some("BLR 3.7, airport"));
        assert_eq!(context("3.6.9"), Some("BLR 3.6"));
        assert_eq!(context("3.5.0"), Some("BLR any"));
        assert_eq!(pick(&rows, None).and_then(|p| p.app_context.as_deref()), Some("BLR any"));
        let (text, from) = session(rows.clone()).instructions(&app("3.7.2"));
        assert_eq!(text, "Agent rules.\nBLR 3.7, airport\nAbout the user: Asha\n\nBe brief.");
        assert_eq!(from, ContextFrom::City);
    }

    #[test]
    fn no_city_row_fits_then_the_default_ones() {
        let rows = vec![row(true, Some("BLR 3.7"), Some("3.7.0"), None), row(false, Some("{appName}, default."), None, Some("Default rules."))];
        let (text, from) = session(rows).instructions(&app("3.6.0"));
        assert_eq!(text, "Agent rules.\nNamma Yatri, default.\nAbout the user: Asha\n\nDefault rules.");
        assert_eq!(from, ContextFrom::Default);
    }

    #[test]
    fn nothing_fits_then_the_apps_own_and_the_service_rules() {
        let (text, from) = session(vec![row(false, Some("Default 4"), Some("4.0.0"), None)]).instructions(&app("3.6.0"));
        assert_eq!(text, "Agent rules.\nBuilt-in: {appName}\nAbout the user: Asha\n\nService rules.");
        assert_eq!(from, ContextFrom::App);
        let (text, from) = session(vec![row(true, None, None, Some("Be brief."))]).instructions(&app("3.6.0"));
        assert!(text.ends_with("Built-in: {appName}\nAbout the user: Asha\n\nBe brief."));
        assert_eq!(from, ContextFrom::App);
    }

    #[test]
    fn older_apps_without_marks_are_unchanged_but_for_our_rules() {
        let (text, from) = session(vec![row(true, Some("Newer."), None, None)]).instructions("Old app text.");
        assert_eq!((text.as_str(), from), ("Old app text.\n\nService rules.", ContextFrom::Unmarked));
    }

    #[test]
    fn equal_min_versions_pick_the_newest_row() {
        // "3.6" and "3.6.0" are the same minimum; the later-published row (higher
        // version) wins the tie regardless of list order.
        let mk = |context: &str, min: &str, version: i64| Prompt {
            for_city: false,
            instructions: None,
            app_context: Some(context.to_string()),
            min_app_version: Some(min.to_string()),
            version,
        };
        let rows = vec![mk("NEW context", "3.6.0", 10), mk("OLD context", "3.6", 9)];
        assert_eq!(pick(&rows, Some("3.7.0")).and_then(|p| p.app_context.as_deref()), Some("NEW context"));
        let rows_rev: Vec<Prompt> = rows.into_iter().rev().collect();
        assert_eq!(pick(&rows_rev, Some("3.7.0")).and_then(|p| p.app_context.as_deref()), Some("NEW context"));
    }

    #[test]
    fn edits_only_session_updates() {
        let s = session(vec![row(false, Some("Newer."), None, None)]);
        let frame = serde_json::json!({"type": "session.update", "session": {"instructions": app("3.6.0")}}).to_string();
        let Edited { frame: edited, from, app_version: version, .. } = s.edit(&frame).unwrap();
        assert_eq!(from, ContextFrom::Default);
        assert_eq!(version.as_deref(), Some("3.6.0"));
        let sent: serde_json::Value = serde_json::from_str(&edited).unwrap();
        assert_eq!(sent["session"]["instructions"], "Agent rules.\nNewer.\nAbout the user: Asha\n\nService rules.");
        assert!(s.edit(r#"{"type":"input_audio_buffer.append","audio":"AAAA"}"#).is_none());
    }
}
