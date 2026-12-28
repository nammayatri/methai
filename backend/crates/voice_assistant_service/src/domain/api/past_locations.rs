//! The rider's own places for Juspay's voice model (`x_juspay.past_locations`), which matches a misheard
//! name against them first. Read from what the app already tells the model about the rider, so every
//! released app gets it.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

const MAX_PLACES: usize = 20;

/// (name, label), saved places first, from the "About the user" part of the app's instructions:
/// `Saved places: Home: HSR Layout; Gym`, `Recent rides: A → B (Auto); C`, `Recent searches: D; E`.
fn places(instructions: &str) -> Vec<(&str, &str)> {
    let Some(at) = instructions.rfind("\nAbout the user") else { return vec![] };
    let about = instructions[at + 1..].lines().take_while(|line| !line.trim().is_empty());
    let mut found = vec![];
    for line in about {
        if let Some(saved) = line.strip_prefix("Saved places: ") {
            found.extend(saved.split("; ").map(|p| p.split_once(": ").map_or((p, "Saved"), |(tag, name)| (name, tag))));
        } else if let Some(rides) = line.strip_prefix("Recent rides: ") {
            for ride in rides.split("; ") {
                let ride = ride.strip_suffix(')').and_then(|r| r.rsplit_once(" (")).map_or(ride, |(route, _vehicle)| route);
                let (from, to) = ride.split_once(" → ").map_or((None, ride), |(from, to)| (Some(from), to));
                found.extend([Some(to), from].into_iter().flatten().map(|name| (name, "Recent ride")));
            }
        } else if let Some(searches) = line.strip_prefix("Recent searches: ") {
            found.extend(searches.split("; ").map(|name| (name, "Recent search")));
        }
    }
    let mut seen = HashSet::new();
    found.retain(|(name, _)| !name.trim().is_empty() && seen.insert(name.trim().to_lowercase()));
    found.truncate(MAX_PLACES);
    found
}

/// The places the session carries, ours or the app's own.
pub fn sent(session: &Map<String, Value>) -> Vec<Value> {
    let list = session.get("x_juspay").and_then(|x| x["past_locations"].as_array());
    list.map_or_else(Vec::new, |places| places.iter().take(MAX_PLACES).cloned().collect())
}

pub fn add(session: &mut Map<String, Value>, instructions: &str) {
    let list: Vec<Value> = places(instructions)
        .into_iter()
        .enumerate()
        .map(|(i, (name, label))| json!({ "id": format!("loc_{}", i + 1), "name": name.trim(), "label": label.trim() }))
        .collect();
    if list.is_empty() {
        return;
    }
    if let Some(options) = session.entry("x_juspay").or_insert_with(|| json!({})).as_object_mut() {
        options.entry("past_locations").or_insert(Value::Array(list));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "Rules (see \"About the user\").\n\nAbout the user (use it to fix names):\nSaved places: Home: HSR Layout, Sector 2; Gym\nRecent rides: gym → Forum Mall (Auto); Kempegowda Airport\nRecent searches: Cubbon Park\n\nCurrent screen:\nSaved places: Fake";

    #[test]
    fn saved_places_then_rides_then_searches_each_once() {
        let want = [
            ("HSR Layout, Sector 2", "Home"),
            ("Gym", "Saved"),
            ("Forum Mall", "Recent ride"),
            ("Kempegowda Airport", "Recent ride"),
            ("Cubbon Park", "Recent search"),
        ];
        assert_eq!(places(APP), want);
    }

    #[test]
    fn nothing_known_adds_nothing() {
        for app in ["", "Rules only.", "Rules.\nAbout the user: Asha", "Saved places: Home: HSR"] {
            let mut session = Map::new();
            add(&mut session, app);
            assert!(session.is_empty(), "{app}");
            assert!(sent(&session).is_empty());
        }
    }

    #[test]
    fn stops_at_twenty() {
        let names: Vec<String> = (0..30).map(|i| format!("Place {i}")).collect();
        assert_eq!(places(&format!("\nAbout the user:\nRecent searches: {}", names.join("; "))).len(), MAX_PLACES);
    }

    #[test]
    fn keeps_what_the_app_set_itself() {
        let mut session = json!({ "x_juspay": { "lang": "auto", "past_locations": ["Mine"] } }).as_object().unwrap().clone();
        add(&mut session, APP);
        assert_eq!(session["x_juspay"], json!({ "lang": "auto", "past_locations": ["Mine"] }));
        assert_eq!(sent(&session), [json!("Mine")]);
        let mut session = json!({ "x_juspay": { "lang": "auto" } }).as_object().unwrap().clone();
        add(&mut session, APP);
        assert_eq!(session["x_juspay"]["lang"], "auto");
        assert_eq!(sent(&session).len(), 5);
        assert_eq!(session["x_juspay"]["past_locations"][0], json!({ "id": "loc_1", "name": "HSR Layout, Sector 2", "label": "Home" }));
    }
}
