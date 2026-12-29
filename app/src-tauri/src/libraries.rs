//! Which library the app works with. The status of the client covers all connected ones, so
//! the app only needs one to start from: a chosen folder, or the first connected one that is
//! reachable.
use serde::Serialize;
use serde_json::{Map, Value};
use skillarium::app::{ConfiguredLibrary, Result, config_file, connected_libraries, create_folder, is_library, join, parent, read_text, variable, write_text};

#[derive(Serialize, Debug, PartialEq)]
pub struct Selection {
    /// A folder chosen for this app instead of the connected libraries; "" for none.
    #[serde(rename = "override")]
    chosen: String,
    /// The library commands start from; None when there is nothing to work with.
    pub base: Option<String>,
    libraries: Vec<ConfiguredLibrary>,
    /// Where the chosen folder comes from: "environment", "settings" or "".
    pub source: &'static str,
    valid: bool,
}

/// chosen: a folder, or like in the command the name of a connected library.
fn locate(chosen: &str, source: &'static str, libraries: Vec<ConfiguredLibrary>, check: fn(&str) -> bool) -> Selection {
    if chosen.is_empty() {
        let base = libraries.iter().find(|item| check(&item.path)).map(|item| item.path.clone());
        return Selection { chosen: String::new(), valid: base.is_some(), base, libraries, source };
    }
    let named = libraries.iter().find(|item| !chosen.contains(['\\', '/', ':']) && item.name == chosen);
    let folder = named.map_or(chosen, |item| &item.path).to_string();
    let base = Some(folder.clone()).filter(|folder| check(folder));
    Selection { chosen: folder, valid: base.is_some(), base, libraries, source }
}

pub fn selection() -> Selection {
    let settings = read_settings();
    let (chosen, source) = match variable("SKILLARIUM_LIBRARY").or_else(|| variable("AGENT_SKILLS_LIBRARY")) {
        Some(library) => (library, "environment"),
        None => match settings.get("library").and_then(Value::as_str) {
            Some(library) if !library.is_empty() => (library.to_string(), "settings"),
            _ => (String::new(), ""),
        },
    };
    locate(&chosen, source, connected_libraries(), is_library)
}

// --- The settings of the app -------------------------------------------------------------------

/// Where the app before 0.9.1 kept them.
fn settings_file() -> String {
    join(&parent(&parent(&config_file())), &["Skillarium", "settings.json"])
}

fn read_settings() -> Map<String, Value> {
    read_text(&settings_file()).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

/// None: back to the connected libraries of the Skillarium configuration.
pub fn choose(library: Option<&str>) -> Result<()> {
    let mut settings = read_settings();
    match library {
        Some(library) => settings.insert("library".into(), library.into()),
        None => settings.remove("library"),
    };
    create_folder(&parent(&settings_file()))?;
    write_text(&settings_file(), &format!("{:#}\n", Value::Object(settings)))
}

/// A chosen folder that is no library any more would keep hiding a new connection.
pub fn forget_lost_choice() -> Result<()> {
    match read_settings().get("library").and_then(Value::as_str) {
        Some(library) if !is_library(library) => choose(None),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(chosen: &str, reachable: fn(&str) -> bool) -> (String, Option<String>) {
        let library = |name: &str, path: &str| ConfiguredLibrary { name: name.into(), path: path.into(), url: String::new() };
        let result = locate(chosen, "", vec![library("team", "/t"), library("me", "/m")], reachable);
        assert_eq!((result.valid, result.libraries.len()), (result.base.is_some(), 2));
        (result.chosen, result.base)
    }

    #[test]
    fn the_client_starts_from_the_chosen_or_the_first_reachable_library() {
        let some = |path: &str| Some(path.to_string());
        assert_eq!(found("", |_| true), (String::new(), some("/t")));
        assert_eq!(found("", |path| path == "/m"), (String::new(), some("/m")));
        assert_eq!(found("", |_| false), (String::new(), None));
        // A chosen folder is never replaced by a connected library behind the user's back.
        assert_eq!(found("/x", |_| true), ("/x".into(), some("/x")));
        assert_eq!(found("/x", |path| path != "/x"), ("/x".into(), None));
        // A name stands for the connected library, as in the command.
        assert_eq!(found("me", |_| true), ("/m".into(), some("/m")));
        assert_eq!(found("other", |path| path.starts_with('/')), ("other".into(), None));
    }
}
