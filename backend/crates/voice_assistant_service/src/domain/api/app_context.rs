//! Finds the app's <app-vars> and <app-context> in the session instructions and swaps the context.

use std::{cmp::Ordering, collections::HashMap};

const VARS: (&str, &str) = ("<app-vars>", "</app-vars>");
const CONTEXT: (&str, &str) = ("<app-context>", "</app-context>");

#[derive(Debug, Default, PartialEq)]
pub struct Marked {
    pub vars: HashMap<String, String>,
    before: String,
    context: Option<String>,
    after: String,
}

fn take<'a>(text: &'a str, (open, close): (&str, &str)) -> Option<(&'a str, &'a str, &'a str)> {
    let start = text.find(open)?;
    let inner = start + open.len();
    let end = inner + text[inner..].find(close)?;
    Some((&text[..start], &text[inner..end], &text[end + close.len()..]))
}

impl Marked {
    pub fn parse(instructions: &str) -> Self {
        let (text, vars) = match take(instructions, VARS) {
            Some((before, json, after)) => {
                let vars = serde_json::from_str::<HashMap<String, serde_json::Value>>(json)
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|(k, v)| match v {
                        serde_json::Value::String(s) => Some((k, s)),
                        serde_json::Value::Number(n) => Some((k, n.to_string())),
                        _ => None,
                    })
                    .collect();
                (format!("{before}{}", after.strip_prefix('\n').unwrap_or(after)), vars)
            }
            None => (instructions.to_string(), HashMap::new()),
        };
        match take(&text, CONTEXT) {
            Some((before, context, after)) => Self { vars, before: before.to_string(), context: Some(context.trim().to_string()), after: after.to_string() },
            None => Self { vars, before: text, context: None, after: String::new() },
        }
    }

    pub fn app_version(&self) -> Option<&str> {
        self.vars.get("appVersion").map(String::as_str)
    }

    pub fn render(&self, replacement: Option<&str>) -> String {
        match (&self.context, replacement.map(str::trim).filter(|r| !r.is_empty())) {
            (Some(_), Some(newer)) => format!("{}{}{}", self.before, fill(newer, &self.vars), self.after),
            (Some(own), None) => format!("{}{own}{}", self.before, self.after),
            (None, _) => self.before.clone(),
        }
    }

    pub fn has_context(&self) -> bool {
        self.context.is_some()
    }
}

pub fn fill(template: &str, vars: &HashMap<String, String>) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('}').map(|close| (&after[..close], close)) {
            Some((name, close)) if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') => {
                match vars.get(name) {
                    Some(value) => out.push_str(value),
                    None => out.push_str(&rest[open..open + close + 2]),
                }
                rest = &after[close + 1..];
            }
            _ => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

pub fn version_at_least(version: Option<&str>, min: &str) -> bool {
    let parts = |v: &str| v.trim().split(['.', '-', '+']).map(|p| p.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let Some(version) = version else { return false };
    let (v, m) = (parts(version), parts(min));
    for i in 0..v.len().max(m.len()) {
        match v.get(i).unwrap_or(&0).cmp(m.get(i).unwrap_or(&0)) {
            Ordering::Equal => continue,
            other => return other == Ordering::Greater,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "Agent rules.\n\n<app-vars>{\"appName\":\"Namma Yatri\",\"currency\":\"₹\",\"appVersion\":\"3.6.1\"}</app-vars>\n<app-context>\nAbout the app: Namma Yatri\nFares in ₹.\n</app-context>\n\nAbout the user: Asha";

    #[test]
    fn the_apps_own_description_passes_through_without_tags() {
        let marked = Marked::parse(APP);
        assert_eq!(marked.app_version(), Some("3.6.1"));
        assert_eq!(marked.vars["appName"], "Namma Yatri");
        assert_eq!(marked.render(None), "Agent rules.\n\nAbout the app: Namma Yatri\nFares in ₹.\n\nAbout the user: Asha");
    }

    #[test]
    fn a_newer_description_replaces_it_with_the_placeholders_filled() {
        let newer = "About the app: {appName}\nFares in {currency}. New: Intercity rides.\nKeep {unknown} as is.";
        assert_eq!(
            Marked::parse(APP).render(Some(newer)),
            "Agent rules.\n\nAbout the app: Namma Yatri\nFares in ₹. New: Intercity rides.\nKeep {unknown} as is.\n\nAbout the user: Asha"
        );
        assert_eq!(Marked::parse(APP).render(Some("  ")), Marked::parse(APP).render(None));
    }

    #[test]
    fn unmarked_instructions_from_older_apps_are_left_alone() {
        let old = "Agent rules.\nAbout the app: Namma Yatri";
        let marked = Marked::parse(old);
        assert!(!marked.has_context());
        assert_eq!(marked.render(Some("newer")), old);
    }

    #[test]
    fn broken_vars_are_ignored_not_fatal() {
        let marked = Marked::parse("<app-vars>not json</app-vars><app-context>own</app-context>");
        assert!(marked.vars.is_empty());
        assert_eq!(marked.render(None), "own");
    }

    #[test]
    fn fill_leaves_json_and_odd_braces() {
        let vars = HashMap::from([("a".to_string(), "1".to_string())]);
        assert_eq!(fill("{a} {\"k\": 2} {} { a } {a", &vars), "1 {\"k\": 2} {} { a } {a");
    }

    #[test]
    fn versions_compare_number_by_number() {
        assert!(version_at_least(Some("3.6.10"), "3.6.2"));
        assert!(version_at_least(Some("3.6"), "3.6.0"));
        assert!(version_at_least(Some("4.0.0"), "3.9.9"));
        assert!(!version_at_least(Some("3.5.9"), "3.6.0"));
        assert!(!version_at_least(None, "1.0.0"));
    }
}
