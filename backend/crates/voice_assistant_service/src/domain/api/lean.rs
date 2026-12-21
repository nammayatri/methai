//! A lean context for models that lose track of a long prompt (REALTIME_LEAN_MODELS). Everything the
//! app sends is shrunk on the way to the model: the app's long description is swapped for short notes
//! (REALTIME_LEAN_APP_NOTES), and every screen (the current one in the instructions, and the one after
//! each action in a tool result) keeps only what the model needs: no unlabeled controls, a few
//! off-screen ones, and capped lists. Old screens pile up in the conversation, so each must be small.

use serde_json::Value;

/// Where the app's description starts and ends in its instructions (the library's buildInstructions).
const APP_START: &str = "\nAbout the app";
const APP_END: &str = "use the app notes above to plan how to get where the user wants.";
/// Where a screen starts: in the instructions, and in a tool result.
const SCREEN_MARKERS: [&str; 2] = ["Current screen:\n", "Screen now:\n"];

/// Most lines of visible text kept per screen.
const MAX_TEXTS: usize = 20;
/// Most interactive elements kept per screen…
const MAX_ELEMENTS: usize = 20;
/// …of which off-screen ones.
const MAX_OFFSCREEN: usize = 4;

/// The app's frame made lean, or None when there's nothing to change.
pub fn lean_frame(text: &str, app_notes: &str) -> Option<String> {
    if !text.contains(r#""session.update""#) && !text.contains(r#""function_call_output""#) {
        return None;
    }
    let mut event: Value = serde_json::from_str(text).ok()?;
    match event.get("type")?.as_str()? {
        "session.update" => {
            let session = event.get_mut("session")?.as_object_mut()?;
            let instructions = session.get("instructions")?.as_str()?;
            let lean = lean_screens(&swap_app_description(instructions, app_notes));
            session.insert("instructions".into(), Value::String(lean));
        }
        "conversation.item.create" => {
            let item = event.get_mut("item")?.as_object_mut()?;
            if item.get("type")?.as_str()? != "function_call_output" {
                return None;
            }
            let output = item.get("output")?.as_str()?;
            item.insert("output".into(), Value::String(lean_screens(output)));
        }
        _ => return None,
    }
    Some(event.to_string())
}

/// The instructions with the app's long description replaced by `notes` (kept when not found).
fn swap_app_description(instructions: &str, notes: &str) -> String {
    let (Some(start), Some(end)) = (instructions.find(APP_START), instructions.find(APP_END)) else {
        return instructions.to_string();
    };
    if end < start {
        return instructions.to_string();
    }
    let notes = notes.trim();
    let middle = if notes.is_empty() { String::new() } else { format!("\nAbout the app:\n{notes}\n") };
    format!("{}{middle}{}", &instructions[..start], &instructions[end + APP_END.len()..])
}

/// Every screen in `text` made lean.
fn lean_screens(text: &str) -> String {
    for marker in SCREEN_MARKERS {
        if let Some(at) = text.find(marker) {
            let body = at + marker.len();
            return format!("{}{}", &text[..body], lean_screen(&text[body..]));
        }
    }
    text.to_string()
}

/// One screen (the library's formatSnapshot text) with only what the model needs.
fn lean_screen(screen: &str) -> String {
    #[derive(PartialEq)]
    enum Part {
        Head,
        Texts,
        Elements,
    }
    let mut part = Part::Head;
    let (mut out, mut texts, mut elements, mut offscreen) = (Vec::new(), 0, 0, 0);
    let (mut dropped_texts, mut dropped_elements) = (0, 0);
    for line in screen.lines() {
        if line == "Visible text:" {
            part = Part::Texts;
        } else if line.starts_with("Interactive elements") || line.starts_with("No interactive elements") {
            part = Part::Elements;
        } else if line.starts_with('(') && line.contains("more off-screen elements") {
            continue;
        } else if let Some(item) = line.strip_prefix("- ") {
            match part {
                Part::Texts => {
                    texts += 1;
                    if texts > MAX_TEXTS {
                        dropped_texts += 1;
                        continue;
                    }
                }
                Part::Elements => {
                    if unlabeled(item) {
                        continue;
                    }
                    let off = item.contains("[off-screen");
                    if off {
                        offscreen += 1;
                    }
                    if elements >= MAX_ELEMENTS || (off && offscreen > MAX_OFFSCREEN) {
                        dropped_elements += 1;
                        continue;
                    }
                    elements += 1;
                }
                Part::Head => {}
            }
        }
        out.push(line.to_string());
    }
    if dropped_texts > 0 || dropped_elements > 0 {
        out.push(format!("({dropped_texts} more texts and {dropped_elements} more elements not listed; scroll to see them.)"));
    }
    out.join("\n")
}

/// A control without a name: the model can't tell what it does, so it must not press it.
fn unlabeled(item: &str) -> bool {
    item.contains("_unlabeled") || item.contains(r#" button """#) || item.contains(r#" action """#)
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP_PROMPT: &str = "You are a voice assistant.\n\nAbout the app: Namma Yatri\nA long description.\n\nScreens:\n- Home: …\n\nThe screen description in each message is the source of truth for what is visible right now; use the app notes above to plan how to get where the user wants.\n\nAbout the user: rides to Majestic";

    fn screen(texts: usize, buttons: usize) -> String {
        let mut lines = vec!["Screen: Search".to_string(), "Visible text:".to_string()];
        lines.extend((0..texts).map(|i| format!("- Place {i}")));
        lines.push("Interactive elements (refer to them by the id in brackets):".into());
        lines.push(r#"- [btn_unlabeled_button] button """#.into());
        lines.extend((0..buttons).map(|i| format!(r#"- [btn_place_{i}] button "Place {i}""#)));
        lines.push(r#"- [btn_far_1] button "Far 1" [off-screen; press works without scrolling]"#.into());
        lines.push("(3 more off-screen elements not listed; scroll to see them.)".into());
        lines.join("\n")
    }

    #[test]
    fn the_apps_description_becomes_the_short_notes() {
        let lean = swap_app_description(APP_PROMPT, "Book: Home → Where to → pick → Book.");
        assert_eq!(lean, "You are a voice assistant.\n\nAbout the app:\nBook: Home → Where to → pick → Book.\n\n\nAbout the user: rides to Majestic");
        assert_eq!(swap_app_description("No app part.", "notes"), "No app part.");
    }

    #[test]
    fn a_screen_keeps_only_what_the_model_needs() {
        let lean = lean_screen(&screen(30, 25));
        assert!(!lean.contains("unlabeled"), "no unnamed controls");
        assert_eq!(lean.lines().filter(|l| l.starts_with("- Place")).count(), MAX_TEXTS);
        assert_eq!(lean.lines().filter(|l| l.starts_with("- [")).count(), MAX_ELEMENTS);
        assert!(lean.ends_with("(10 more texts and 6 more elements not listed; scroll to see them.)"));
        assert!(lean.starts_with("Screen: Search\nVisible text:\n- Place 0"));

        let small = lean_screen(&screen(2, 2));
        assert!(small.contains("[btn_far_1]") && !small.contains("more texts"), "a small screen keeps everything named");
    }

    #[test]
    fn tool_results_and_the_session_get_lean_screens() {
        let output = format!("OK: press on btn_x.\n\nScreen now:\n{}", screen(30, 2));
        let frame = serde_json::json!({ "type": "conversation.item.create", "item": { "type": "function_call_output", "call_id": "c1", "output": output } });
        let sent: Value = serde_json::from_str(&lean_frame(&frame.to_string(), "").unwrap()).unwrap();
        let out = sent["item"]["output"].as_str().unwrap();
        assert!(out.starts_with("OK: press on btn_x.\n\nScreen now:\nScreen: Search"));
        assert!(!out.contains("unlabeled") && out.contains("10 more texts"));
        assert_eq!(sent["item"]["call_id"], "c1");

        let instructions = format!("{APP_PROMPT}\n\nCurrent screen:\n{}", screen(30, 2));
        let frame = serde_json::json!({ "type": "session.update", "session": { "instructions": instructions, "tools": [] } });
        let sent: Value = serde_json::from_str(&lean_frame(&frame.to_string(), "Short notes.").unwrap()).unwrap();
        let ins = sent["session"]["instructions"].as_str().unwrap();
        assert!(ins.contains("About the app:\nShort notes.") && !ins.contains("A long description"));
        assert!(ins.contains("Current screen:\nScreen: Search") && !ins.contains("unlabeled"));
        assert_eq!(sent["session"]["tools"], serde_json::json!([]));
    }

    #[test]
    fn other_frames_pass_unchanged() {
        assert_eq!(lean_frame(r#"{"type":"input_audio_buffer.append","audio":"AAAA"}"#, ""), None);
        let message = r#"{"type":"conversation.item.create","item":{"type":"message","role":"user","content":[]}}"#;
        assert_eq!(lean_frame(message, ""), None);
    }
}
