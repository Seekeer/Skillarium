//! How an agent may start a skill, read from the frontmatter of its SKILL.md.
use std::collections::HashMap;

use serde_json::Value;
use skillarium::app::{is_skill_name, join, read_text};

/// Top-level "key: value" lines of the leading --- block, keys and values in lower case.
fn frontmatter(text: &str) -> HashMap<String, String> {
    let mut fields = HashMap::new();
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next() != Some("---") {
        return fields;
    }
    for line in lines {
        if line.trim_end_matches([' ', '\t']) == "---" {
            return fields;
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        if key.is_empty() || !key.bytes().all(|letter| letter.is_ascii_alphanumeric() || b"_-".contains(&letter)) {
            continue;
        }
        let value = value.trim();
        let unquoted = ['"', '\''].iter().find_map(|quote| value.strip_prefix(*quote)?.strip_suffix(*quote));
        fields.insert(key.to_lowercase(), unquoted.unwrap_or(value).to_lowercase());
    }
    // The block never ended.
    HashMap::new()
}

/// "manual": only the user's /name (disable-model-invocation: true); "model": only the agent
/// itself (user-invocable: false); "auto": both.
fn invocation_of(text: &str) -> &'static str {
    let fields = frontmatter(text);
    let is = |name: &str, wanted: &str| fields.get(name).is_some_and(|value| value == wanted);
    if is("disable-model-invocation", "true") {
        "manual"
    } else if is("user-invocable", "false") {
        "model"
    } else {
        "auto"
    }
}

/// Adds "invocation" to every skill of a status, read from the folder of its library; null when
/// its SKILL.md cannot be read.
pub fn add_invocation(status: &mut Value) {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
    let libraries = status["libraries"].as_array().into_iter().flatten();
    let folders: HashMap<String, String> = libraries.map(|library| (text(&library["name"]), text(&library["path"]))).collect();
    for skill in status["skills"].as_array_mut().into_iter().flatten() {
        let (name, folder) = (text(&skill["name"]), folders.get(&text(&skill["library"])));
        let file = folder.filter(|_| is_skill_name(&name)).map(|folder| join(folder, &["skills", &name, "SKILL.md"]));
        skill["invocation"] = file.and_then(|file| read_text(&file).ok()).map(|text| invocation_of(&text)).into();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn flags_of_the_frontmatter() {
        for (text, invocation) in [
            ("---\nname: a\ndescription: Test\n---\nBody\n", "auto"),
            ("---\nname: a\ndisable-model-invocation: true\n---\n", "manual"),
            ("\u{feff}---\r\nname: a\r\ndisable-model-invocation: \"True\"\r\n---\r\n", "manual"),
            ("---\nname: a\ndisable-model-invocation: false\n---\n", "auto"),
            ("---\nname: a\nuser-invocable: false\n---\n", "model"),
            ("---\nuser-invocable: 'false' \n--- \t", "model"),
            // Only the leading block counts, only when it ends, and only top-level keys.
            ("# Title\n---\ndisable-model-invocation: true\n---\n", "auto"),
            ("---\nmetadata:\n  disable-model-invocation: true\n---\n", "auto"),
            ("---\nname: a\n---\ndisable-model-invocation: true\n", "auto"),
            ("---\ndisable-model-invocation: true\n", "auto"),
            ("", "auto"),
        ] {
            assert_eq!(invocation_of(text), invocation, "{text:?}");
        }
    }

    #[test]
    fn every_library_skill_of_a_status() {
        let root = std::env::temp_dir().join(format!("skillarium-invocation-{}", std::process::id()));
        for (library, name, text) in [
            ("team", "auto-skill", "---\nname: auto-skill\n---\n"),
            ("team", "manual-skill", "---\ndisable-model-invocation: true\n---\n"),
            ("personal", "manual-skill", "---\nname: manual-skill\n---\n"),
        ] {
            let folder = root.join(library).join("skills").join(name);
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join("SKILL.md"), text).unwrap();
        }
        let skill = |name: &str, library: &str| json!({ "name": name, "library": library });
        let mut status = json!({
            "libraries": [{ "name": "team", "path": root.join("team") }, { "name": "personal", "path": root.join("personal") }],
            "skills": [skill("auto-skill", "team"), skill("manual-skill", "team"), skill("manual-skill", "personal"), skill("gone", "team"),
                skill("auto-skill", "unknown"), skill("../team", "team")],
        });
        add_invocation(&mut status);
        std::fs::remove_dir_all(&root).unwrap();
        let found: Vec<&Value> = status["skills"].as_array().unwrap().iter().map(|skill| &skill["invocation"]).collect();
        assert_eq!(found, [&json!("auto"), &json!("manual"), &json!("auto"), &Value::Null, &Value::Null, &Value::Null]);
    }
}
